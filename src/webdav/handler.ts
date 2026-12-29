import { type IndexedDriveClient } from '../drive/client';
import { addressKey, isRootAddress, isVirtualParent, FOLDER_MIME, type UploadedDriveFile, fileEtag } from '../drive/types';
import { StatusError, errorStatus, retryAfterHeaders } from '../http';
import { evaluateHttpPreconditions, hasHttpPreconditions, lastModifiedTimestamp } from '../http-preconditions';
import { resourceId, ROOT_RESOURCE_ID } from '../ocis/ids';
import { type AuthPrincipal } from '../ocis/profile';
import { TUS_CHECKSUM_ALGORITHMS, TUS_EXTENSIONS, TUS_VERSION } from '../tus/protocol';
import { evaluateIfHeader } from './if-header';
import { type DavMount } from './mount';
import { checkWritePreconditions } from './preconditions';
import { handlePreview } from './preview';

export function handleOptions(isTusPath = false): Response {
    // Locking (Class 2) is not implemented; PATCH is supported only on TUS upload URLs.
    const allowed_methods = [
        'GET', 'HEAD', 'OPTIONS', 'PUT', 'PROPFIND', 'PROPPATCH', 'MKCOL', 'DELETE', 'MOVE', 'COPY', 'POST',
        isTusPath ? 'PATCH' : 'REPORT',
    ].join(',');
    return new Response(null, {
        status: 200,
        headers: {
            Allow: allowed_methods,
            DAV: '1',
            'MS-Author-Via': 'DAV',
            'Accept-Ranges': 'bytes',
            'Tus-Resumable': TUS_VERSION,
            'Tus-Version': TUS_VERSION,
            'Tus-Extension': TUS_EXTENSIONS,
            'Tus-Checksum-Algorithm': TUS_CHECKSUM_ALGORITHMS,
        },
    });
}

export async function handleMkcol(drive: IndexedDriveClient, request: Request, mount: DavMount): Promise<Response> {
    if (request.body) {
        const reader = request.body.getReader();
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value.byteLength) {
                    try { await reader.cancel(); } catch {}
                    return new Response('MKCOL request bodies are not supported', { status: 415 });
                }
            }
        } finally {
            reader.releaseLock();
        }
    }

    if (isRootAddress(mount) || isVirtualParent(mount)) return new Response(null, { status: 405 });
    const target = await drive.resolveTarget(mount, hasHttpPreconditions(request));
    if (target.kind === 'existing') return new Response('<D:error xmlns:D="DAV:"><D:exception>MethodNotAllowed</D:exception><D:message>The resource you tried to create already exists</D:message></D:error>', { status: 405 });

    const precondition = await checkWritePreconditions(drive, request, null);
    if (precondition) return precondition;

    const { name, parentId } = target;
    const response = await drive.createFolder(name, parentId);

    if (response.ok) {
        const created = await response.json<UploadedDriveFile>().catch(() => null);
        await drive.notifySync({
            items: created?.id ? [{ ...created, id: created.id }] : [],
            ...(!created?.id ? { invalidate: [parentId] } : {}),
        });
        await drive.cache.invalidateFileAndParent(addressKey(mount));
        return new Response(null, { status: 201 });
    }
    return new Response(await response.text(), { status: response.status });
}

function methodNotAllowedOnCollection(): Response {
    return new Response('Method Not Allowed', {
        status: 405,
        headers: { Allow: 'HEAD, OPTIONS, PROPFIND, PROPPATCH, DELETE, MOVE, POST' },
    });
}

function setFileValidators(headers: Headers, etag: string | undefined, lastModified: number | undefined): void {
    if (etag) headers.set('ETag', etag);
    if (lastModified !== undefined) headers.set('Last-Modified', new Date(lastModified).toUTCString());
}

function conditionalReadResponse(status: 304 | 412, etag: string | undefined, lastModified: number | undefined): Response {
    const response = new Response(null, { status });
    if (status === 304) setFileValidators(response.headers, etag, lastModified);
    return response;
}

export async function handleGet(drive: IndexedDriveClient, request: Request, mount: DavMount, principal: AuthPrincipal): Promise<Response> {
    const url = new URL(request.url);
    if (url.searchParams.get('preview') === '1') {
        return await handlePreview(drive, request, mount);
    }
    const range = request.headers.get('Range');
    const ifRange = request.headers.get('If-Range');
    const bypassLeafCache = !range || ifRange !== null || hasHttpPreconditions(request);
    let metadata = await drive.resolveResource(mount, { bypassLeafCache });
    const abuse = url.searchParams.get('abuse') === 'true';
    let failedRevision: { fileId: string; revisionId: string; error: StatusError } | undefined;

    try {
        while (metadata) {
            if (metadata.mimeType === FOLDER_MIME) return methodNotAllowedOnCollection();

            if (metadata.capabilities?.canDownload === false) return new Response(null, { status: 403 });
            const etag = fileEtag(metadata);
            if (failedRevision && !(await evaluateIfHeader(drive, request, mount, principal, { etag }))) {
                return new Response('Precondition Failed', { status: 412 });
            }

            const lastModified = lastModifiedTimestamp(metadata.modifiedTime);
            const status = evaluateHttpPreconditions(request, { etag, lastModified });
            if (status) return conditionalReadResponse(status, etag, lastModified);

            let effectiveRange = range;
            if (range && ifRange !== null) {
                const matches = /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(ifRange) && ifRange === etag;
                if (!matches) effectiveRange = null;
            }

            const revisionId = typeof metadata.headRevisionId === 'string' && metadata.headRevisionId
                ? metadata.headRevisionId
                : null;
            if (failedRevision && (!revisionId
                || (failedRevision.fileId === metadata.id && failedRevision.revisionId === revisionId))) {
                throw failedRevision.error;
            }

            const response = revisionId
                ? await drive.getRevisionContent(metadata.id, revisionId, effectiveRange, abuse)
                : await drive.getFileContent(metadata.id, effectiveRange, abuse);
            if (response.status < 400 || response.status === 416) {
                const result = new Response(response.body, response);
                // A downloaded HTML or SVG document must not execute in the Web client's origin.
                result.headers.set('Content-Security-Policy', "sandbox; default-src 'none'");
                result.headers.set('X-Content-Type-Options', 'nosniff');
                result.headers.set('Accept-Ranges', 'bytes');
                if (response.ok) result.headers.set('OC-FileID', resourceId(metadata.id));
                setFileValidators(result.headers, etag, lastModified);
                return result;
            }

            // The body is not always JSON, and `errors` is not always
            // populated; either would otherwise turn into a 500 that
            // hides Drive's real status.
            const result: any = await response.json().catch(() => ({}));
            const reason = result?.error?.errors?.[0]?.reason;
            if (!abuse && response.status === 403 && reason === 'cannotDownloadAbusiveFile') {
                return Response.redirect(url.origin + url.pathname + '?abuse=true', 302);
            }
            const missingRevision = revisionId !== null && response.status === 404;
            const headers = retryAfterHeaders(response.headers.get('Retry-After'));
            const failure = missingRevision
                ? new StatusError('Drive file revision is unavailable', 502, headers)
                : new StatusError(result?.error?.message || response.statusText || 'Drive error', response.status, headers);
            if (!failedRevision && revisionId
                && (missingRevision || (response.status === 403 && reason === 'download_restricted_for_revision'))) {
                failedRevision = { fileId: metadata.id, revisionId, error: failure };
                metadata = await drive.resolveResource(mount, { bypassLeafCache: true });
                continue;
            }
            throw failure;
        }
        return new Response(null, { status: 404 });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return new Response(message, {
            status: errorStatus(error),
            headers: error instanceof StatusError ? error.headers : undefined,
        });
    }
}

export async function handleHead(drive: IndexedDriveClient, request: Request, mount: DavMount): Promise<Response> {
    const metadata = await drive.resolveResource(mount, { bypassLeafCache: true });
    if (metadata) {
        const size = metadata.size ? metadata.size.toString() : '0';
        const mimeType = metadata.mimeType || 'application/octet-stream';
        const isFile = metadata.mimeType !== FOLDER_MIME;
        const lastModified = lastModifiedTimestamp(metadata.modifiedTime);
        const etag = isFile ? fileEtag(metadata) : undefined;
        if (isFile) {
            const status = evaluateHttpPreconditions(request, { etag, lastModified });
            if (status) return conditionalReadResponse(status, etag, lastModified);
        }
        return new Response(null, {
            status: 200,
            headers: {
                'OC-FileID': isRootAddress(mount) ? ROOT_RESOURCE_ID : resourceId(metadata.id),
                'Content-Length': size,
                'Content-Type': mimeType,
                'Last-Modified': new Date(lastModified ?? Date.now()).toUTCString(),
                ...(isFile ? { 'Accept-Ranges': 'bytes' } : {}),
                ...(etag ? { 'ETag': etag } : {}),
            },
        });
    }
    return new Response(null, { status: 404 });
}

export async function handleDelete(drive: IndexedDriveClient, request: Request, mount: DavMount): Promise<Response> {
    if (isRootAddress(mount) || isVirtualParent(mount)) return new Response(null, { status: 403 });
    const metadata = await drive.resolveResource(mount, { bypassLeafCache: hasHttpPreconditions(request) });
    if (metadata) {
        const precondition = await checkWritePreconditions(drive, request, metadata);
        if (precondition) return precondition;

        await drive.checkMutable(metadata);
        if (metadata.capabilities?.canTrash === false) return new Response(null, { status: 403 });
        let confirmed = false;
        let deleted: UploadedDriveFile | null = null;
        let uncertain = false;
        try {
            const response = await drive.trashFile(metadata.id);
            if (response.ok) {
                confirmed = true;
                deleted = await response.json<UploadedDriveFile>().catch(() => null);
                return new Response(null, { status: 204 });
            }
            return new Response(await response.text(), { status: response.status });
        } catch (error) {
            uncertain = true;
            throw error;
        } finally {
            if (confirmed) {
                await drive.notifySync({
                    items: deleted?.id ? [{ ...deleted, id: deleted.id }] : [],
                    ...(!deleted?.id ? { invalidate: [metadata.parents?.[0] ?? metadata.id] } : {}),
                }).catch(error => console.error('DELETE sync update failed:', error));
            } else if (uncertain) {
                await drive.notifySync({
                    items: [],
                    invalidate: [metadata.parents?.[0] ?? metadata.id],
                }).catch(error => console.error('DELETE sync touch failed:', error));
            }
            // Evict even after an ambiguous upstream failure. Clear local paths
            // first, and never replace the Drive outcome with a cache error.
            await drive.cache.invalidateTransferPath(addressKey(mount), metadata.mimeType === FOLDER_MIME)
                .catch(error => console.error('DELETE cache invalidation failed:', error));
        }
    }
    return new Response(null, { status: 404 });
}

export function handleLock(): Response {
    return new Response('WebDAV locking is not supported', { status: 501 });
}
