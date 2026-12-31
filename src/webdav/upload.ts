import { type IndexedDriveClient } from '../drive/client';
import { addressKey, isRootAddress, FOLDER_MIME, UPLOAD_RESULT_FIELDS, type UploadedDriveFile, targetDetails } from '../drive/types';
import { StatusError } from '../http';
import { hasHttpPreconditions } from '../http-preconditions';
import {
    type ExpectedChecksum,
    applyCompletionHeaders,
    parseNonNegativeInt,
    parseOcChecksum,
    parseUnixMtime,
    requestDriveUpload,
    verifyDriveChecksums,
} from '../tus/protocol';
import { type DavMount } from './mount';
import { checkWritePreconditions } from './preconditions';
import { uploadChunks } from './upload-stream';

async function finalizePutSuccess(
    drive: IndexedDriveClient,
    fpath: string,
    parentId: string | null,
    existingFileId: string | null,
    file: UploadedDriveFile | null,
    expectedChecksum?: ExpectedChecksum,
    indexedFile: UploadedDriveFile | null = file,
): Promise<Response> {
    const fileId = existingFileId ?? file?.id ?? null;
    if (expectedChecksum && !verifyDriveChecksums([expectedChecksum], file, false)) {
        if (!existingFileId && file?.id) {
            await drive.trashFile(file.id).catch(() => undefined);
        }
        await drive.notifySync({ items: [], invalidate: [parentId ?? existingFileId!] })
            .catch(() => undefined);
        await drive.cache.invalidateFileAndParent(fpath).catch(() => undefined);
        return new Response('Checksum mismatch', { status: 400 });
    }
    await drive.notifySync({
        items: indexedFile?.id ? [{ ...indexedFile, id: indexedFile.id }] : [],
        ...(!indexedFile?.id ? { invalidate: [parentId ?? existingFileId!] } : {}),
    });
    await drive.cache.invalidateFileAndParent(fpath);
    const headers = new Headers();
    applyCompletionHeaders(headers, { ...file, ...(fileId ? { id: fileId } : {}) });
    return new Response(null, { status: existingFileId ? 204 : 201, headers });
}

async function emptyPutFailure(response: Response): Promise<Response> {
    await response.body?.cancel().catch(() => undefined);
    return new Response(null, { status: response.status });
}

export async function putEmpty(
    drive: IndexedDriveClient,
    fpath: string,
    name: string,
    parentId: string | null,
    existingFileId: string | null,
    mimeType: string,
    modifiedTime?: string,
    onDriveFailure = emptyPutFailure,
): Promise<Response> {
    if (existingFileId) {
        const response = await requestDriveUpload(() => drive.truncateFile(existingFileId, mimeType));
        if (!response.ok) return onDriveFailure(response);
        let file = await response.json<UploadedDriveFile>().catch(() => null);
        let indexedFile = file;
        let metadataFailure: Response | undefined;
        if (modifiedTime !== undefined) {
            const updated = await requestDriveUpload(() => drive.updateFileMetadata(
                existingFileId,
                { modifiedTime },
                'fields=' + encodeURIComponent(UPLOAD_RESULT_FIELDS),
            ));
            if (!updated.ok) {
                metadataFailure = await onDriveFailure(updated);
            } else {
                indexedFile = await updated.json<UploadedDriveFile>().catch(() => null);
                file = indexedFile ?? file;
            }
        }
        await drive.notifySync({
            items: indexedFile?.id ? [{ ...indexedFile, id: indexedFile.id }] : [],
            ...(!indexedFile?.id ? { invalidate: [parentId ?? existingFileId!] } : {}),
        });
        await drive.cache.invalidateFileAndParent(fpath);
        if (metadataFailure) return metadataFailure;
        const headers = new Headers();
        applyCompletionHeaders(headers, { ...file, id: existingFileId });
        return new Response(null, { status: 204, headers });
    }
    const response = await requestDriveUpload(() => drive.createEmptyFile(name, parentId!, mimeType, modifiedTime));
    if (!response.ok) return onDriveFailure(response);
    const created = await response.json<UploadedDriveFile>().catch(() => null);
    await drive.notifySync({
        items: created?.id ? [{ ...created, id: created.id }] : [],
        ...(!created?.id ? { invalidate: [parentId ?? existingFileId!] } : {}),
    });
    await drive.cache.invalidateFileAndParent(fpath);
    const headers = new Headers();
    applyCompletionHeaders(headers, created);
    return new Response(null, { status: 201, headers });
}

async function putSmallKnownLength(
    drive: IndexedDriveClient,
    body: ReadableStream<Uint8Array>,
    fpath: string,
    name: string,
    parentId: string | null,
    existingFileId: string | null,
    mimeType: string,
    contentLength: number,
    modifiedTime?: string,
    expectedChecksum?: ExpectedChecksum,
): Promise<Response> {
    const boundary = '-------webdav_boundary';
    let prefix: Uint8Array | null = null;
    let suffix: Uint8Array | null = null;
    let totalLength = contentLength;
    if (!existingFileId) {
        const fileMetadata = JSON.stringify({
            name,
            parents: [parentId],
            mimeType,
            ...(modifiedTime !== undefined ? { modifiedTime } : {}),
        });
        const encoder = new TextEncoder();
        prefix = encoder.encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${fileMetadata}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`);
        suffix = encoder.encode(`\r\n--${boundary}--`);
        totalLength += prefix.byteLength + suffix.byteLength;
    }

    const { readable, writable } = new FixedLengthStream(totalLength);
    const writer = writable.getWriter();
    const uploadPromise = existingFileId
        ? drive.uploadMediaStream(existingFileId, mimeType, readable)
        : drive.uploadMultipartStream(boundary, readable);
    // Unblock writer backpressure if the upstream request rejects without consuming the stream.
    void uploadPromise.then(
        res => (!res.ok ? readable.cancel().catch(() => undefined) : undefined),
        () => readable.cancel().catch(() => undefined),
    );

    const reader = body.getReader();
    let clientError: StatusError | null = null;
    let finishedReading = false;
    try {
        if (prefix) await writer.write(prefix);
        let received = 0;
        while (true) {
            let next: ReadableStreamReadResult<Uint8Array>;
            try {
                next = await reader.read();
            } catch {
                clientError = new StatusError('Upload failed', 502);
                throw clientError;
            }
            if (next.done) {
                finishedReading = true;
                break;
            }
            const value = next.value;
            if (!value.length) continue;
            if (value.length > contentLength - received) {
                clientError = new StatusError('Request body exceeds Content-Length', 400);
                throw clientError;
            }
            await writer.write(value);
            received += value.length;
        }
        if (received !== contentLength) {
            clientError = new StatusError('Incomplete request body', 400);
            throw clientError;
        }
        if (suffix) await writer.write(suffix);
        await writer.close();
    } catch (err) {
        if (!finishedReading) {
            try { await reader.cancel(); } catch {}
        }
        try { await writer.abort(err); } catch {}
        if (clientError) {
            await uploadPromise.catch(() => undefined);
            return new Response(clientError.message, { status: clientError.status });
        }
    } finally {
        reader.releaseLock();
    }

    let res: Response;
    try {
        res = await uploadPromise;
    } catch {
        return new Response('Upload failed', { status: 502 });
    }
    if (!res.ok) {
        return new Response(await res.text(), { status: res.status });
    }

    let uploaded = await res.json<UploadedDriveFile>().catch(() => null);
    let indexedFile = uploaded;
    if (expectedChecksum && !verifyDriveChecksums([expectedChecksum], uploaded, false)) {
        return finalizePutSuccess(drive, fpath, parentId, existingFileId, uploaded, expectedChecksum);
    }
    if (existingFileId && modifiedTime !== undefined) {
        const updated = await drive.updateFileMetadata(
            existingFileId,
            { modifiedTime },
            'fields=' + encodeURIComponent(UPLOAD_RESULT_FIELDS),
        );
        if (!updated.ok) {
            await drive.notifySync({
                items: uploaded?.id ? [{ ...uploaded, id: uploaded.id }] : [],
                invalidate: [parentId ?? existingFileId!],
            });
            await drive.cache.invalidateFileAndParent(fpath).catch(() => undefined);
            return new Response(await updated.text(), { status: updated.status });
        }
        indexedFile = await updated.json<UploadedDriveFile>().catch(() => null);
        uploaded = indexedFile ?? uploaded;
    }
    return finalizePutSuccess(drive, fpath, parentId, existingFileId, uploaded, undefined, indexedFile);
}

async function putResumable(
    drive: IndexedDriveClient,
    body: ReadableStream<Uint8Array>,
    fpath: string,
    name: string,
    parentId: string | null,
    existingFileId: string | null,
    mimeType: string,
    contentLength?: number,
    modifiedTime?: string,
    expectedChecksum?: ExpectedChecksum,
): Promise<Response> {
    let uploadUrl: string | null = null;
    let offset = 0;
    let completedFile: UploadedDriveFile | null = null;
    try {
        for await (const { bytes, final } of uploadChunks(body)) {
            if (!bytes.length) {
                if (contentLength !== undefined) {
                    return new Response('Incomplete request body', { status: 400 });
                }
                if (expectedChecksum && !verifyDriveChecksums([expectedChecksum], null, true)) {
                    return new Response('Checksum mismatch', { status: 400 });
                }
                return putEmpty(drive, fpath, name, parentId, existingFileId, mimeType, modifiedTime);
            }
            const end = offset + bytes.length;
            if (contentLength !== undefined && (end > contentLength || (final ? end !== contentLength : end === contentLength))) {
                return new Response('Request body does not match Content-Length', { status: 400 });
            }
            if (!uploadUrl) {
                const init = await drive.initResumableUpload({
                    existingFileId,
                    name,
                    parentId,
                    mimeType,
                    contentLength,
                    modifiedTime,
                });
                await init.body?.cancel().catch(() => undefined);
                if (!init.ok) {
                    return new Response('Failed to initiate Google Drive upload', {
                        status: init.status >= 400 && init.status <= 599 ? init.status : 502,
                    });
                }
                uploadUrl = init.headers.get('Location');
                if (!uploadUrl) return new Response('Failed to get Resumable Upload URL', { status: 502 });
            }
            const total = contentLength ?? (final ? end : '*');
            const response = await drive.uploadResumableChunk(
                uploadUrl,
                bytes.length,
                `bytes ${offset}-${end - 1}/${total}`,
                bytes,
            );
            // Never report success or continue from an unconfirmed offset.
            // Ambiguous failures are not retried: the upload may have committed.
            if (final ? response.status !== 200 && response.status !== 201 : response.status !== 308) {
                await response.body?.cancel().catch(() => undefined);
                return new Response('Google Drive upload did not confirm the chunk', {
                    status: response.status >= 400 && response.status <= 599 ? response.status : 502,
                });
            }
            if (!final && response.headers.get('Range') !== `bytes=0-${end - 1}`) {
                await response.body?.cancel().catch(() => undefined);
                return new Response('Google Drive upload offset mismatch', { status: 502 });
            }
            if (final) {
                completedFile = await response.json<UploadedDriveFile>().catch(() => null);
            } else {
                await response.body?.cancel().catch(() => undefined);
            }
            offset = end;
        }
        return finalizePutSuccess(drive, fpath, parentId, existingFileId, completedFile, expectedChecksum);
    } catch {
        // Do not expose the resumable session URL in errors or logs.
        return new Response('Upload failed', { status: 502 });
    }
}

export async function handlePut(drive: IndexedDriveClient, request: Request, mount: DavMount): Promise<Response> {
    const fpath = addressKey(mount);
    if (mount.hasTrailingSlash || isRootAddress(mount)) return new Response(null, { status: 405 });
    const rawContentLength = request.headers.get('Content-Length');
    const contentLength = parseNonNegativeInt(rawContentLength);
    if (rawContentLength !== null && contentLength === null) {
        return new Response('Content-Length must be a nonnegative safe integer', { status: 400 });
    }

    let modifiedTime: string | undefined;
    let expectedChecksum: ExpectedChecksum | undefined;
    try {
        const rawMtime = request.headers.get('X-OC-Mtime');
        if (rawMtime !== null) modifiedTime = parseUnixMtime(rawMtime);
        const rawChecksum = request.headers.get('OC-Checksum');
        if (rawChecksum !== null) expectedChecksum = parseOcChecksum(rawChecksum);
    } catch (error) {
        if (error instanceof StatusError) return new Response(error.message, { status: error.status });
        throw error;
    }

    const mimeType = request.headers.get('Content-Type') || 'application/octet-stream';
    const body: ReadableStream<Uint8Array> | null = request.body;

    const { name, parentId, existing: metadata } = targetDetails(await drive.resolveTarget(mount, hasHttpPreconditions(request)));
    if (metadata?.capabilities?.canModifyContent === false) return new Response(null, { status: 403 });
    if (metadata?.mimeType === FOLDER_MIME) {
        return new Response('Cannot overwrite a collection', {
            status: 405,
            headers: { Allow: 'HEAD, OPTIONS, PROPFIND, PROPPATCH, DELETE, MOVE, COPY, POST' },
        });
    }
    const existingFileId = metadata?.id || null;
    if (contentLength !== null && contentLength > 0 && !body) return new Response('Incomplete request body', { status: 400 });
    const precondition = await checkWritePreconditions(drive, request, metadata);
    if (precondition) return precondition;

    if (!body) {
        if (expectedChecksum && !verifyDriveChecksums([expectedChecksum], null, true)) {
            return new Response('Checksum mismatch', { status: 400 });
        }
        return putEmpty(drive, fpath, name, parentId, existingFileId, mimeType, modifiedTime);
    }
    if (contentLength === null) {
        return putResumable(drive, body, fpath, name, parentId, existingFileId, mimeType, undefined, modifiedTime, expectedChecksum);
    }
    if (contentLength === 0) {
        const reader = body.getReader();
        let done = false;
        try {
            while (true) {
                const next = await reader.read();
                if (next.done) { done = true; break; }
                if (next.value.length) return new Response('Request body exceeds Content-Length', { status: 400 });
            }
        } catch {
            return new Response('Upload failed', { status: 502 });
        } finally {
            if (!done) { try { await reader.cancel(); } catch {} }
            reader.releaseLock();
        }
        if (expectedChecksum && !verifyDriveChecksums([expectedChecksum], null, true)) {
            return new Response('Checksum mismatch', { status: 400 });
        }
        return putEmpty(drive, fpath, name, parentId, existingFileId, mimeType, modifiedTime);
    }
    if (contentLength <= 5 * 1024 * 1024) {
        return putSmallKnownLength(drive, body, fpath, name, parentId, existingFileId, mimeType, contentLength, modifiedTime, expectedChecksum);
    }
    return putResumable(drive, body, fpath, name, parentId, existingFileId, mimeType, contentLength, modifiedTime, expectedChecksum);
}
