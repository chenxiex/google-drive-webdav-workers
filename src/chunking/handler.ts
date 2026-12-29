import { type IndexedDriveClient } from '../drive/client';
import { FOLDER_MIME, targetDetails } from '../drive/types';
import { decodeRelativeSegments } from '../http';
import { type AuthPrincipal } from '../ocis/profile';
import { parseUnixMtime } from '../tus/protocol';
import { evaluateIfHeader } from '../webdav/if-header';
import { matchesDavUser, resolveDestinationMount } from '../webdav/mount';
import { checkWritePreconditions } from '../webdav/preconditions';
import { publishChunkUpload } from '../webdav/transfer';
import { type ChunkUpload, type Publication } from './upload-do';

export const CHUNK_PREFIX = '/remote.php/dav/uploads/';

export async function handleChunkRequest(
    request: Request,
    drive: IndexedDriveClient,
    principal: AuthPrincipal,
    namespace: DurableObjectNamespace<ChunkUpload>,
): Promise<Response> {
    const path = new URL(request.url).pathname.slice(CHUNK_PREFIX.length);
    const { segments, hasTrailingSlash } = decodeRelativeSegments(path);
    const [user, transfer, part] = segments;
    if (!user || !matchesDavUser(user, principal) || !transfer || segments.length > 3 || (part && hasTrailingSlash)) {
        return new Response(null, { status: 404 });
    }
    const methods = !part ? ['MKCOL', 'PROPFIND', 'DELETE'] : part === '.file' ? ['MOVE'] : ['PUT'];
    if (!methods.includes(request.method)) {
        return new Response(null, {
            status: request.method === 'OPTIONS' ? 204 : 405,
            headers: { Allow: methods.join(', ') },
        });
    }

    // A transfer ID is client-chosen. Never let it address another user's session.
    const id = namespace.idFromName(JSON.stringify([principal.owner, transfer]));
    const stub = namespace.get(id);
    const headers = new Headers();
    for (const key of ['Content-Type', 'Content-Length', 'Depth', 'OC-Total-Length', 'OC-Checksum']) {
        const value = request.headers.get(key);
        if (value !== null) headers.set(key, value);
    }
    if (request.method !== 'MOVE') {
        return stub.fetch(new Request(request.url, { method: request.method, headers, body: request.body }));
    }

    const destination = request.headers.get('Destination');
    if (!destination) return new Response(null, { status: 403 });
    const mount = resolveDestinationMount(destination, request.url, { kind: 'remote-files' }, drive.config, principal);
    if (!mount.segments.length || mount.hasTrailingSlash || mount.isTusPath) return new Response(null, { status: 403 });
    const targetPath = mount.fpath;
    const rawMtime = request.headers.get('X-OC-Mtime');
    const modifiedTime = rawMtime === null ? undefined : parseUnixMtime(rawMtime);
    const { parentId, existing: target } = targetDetails(await drive.resolveTarget(mount, true));
    if (!parentId) return new Response('Destination parent is unavailable', { status: 409 });
    if (target?.capabilities?.canTrash === false) return new Response(null, { status: 403 });
    if (target && request.headers.get('Overwrite')?.toUpperCase() === 'F') return new Response(null, { status: 412 });
    if (target?.mimeType === FOLDER_MIME) return new Response('Cannot overwrite a collection', { status: 409 });
    const precondition = await checkWritePreconditions(drive, request, target);
    if (precondition) return precondition;
    if (!(await evaluateIfHeader(drive, request, mount, principal))) return new Response(null, { status: 412 });

    if (target) headers.set('x-chunk-target-id', target.id);
    const ready = await stub.fetch(new Request(request.url, { method: 'MOVE', headers, body: request.body }));
    if (!ready.ok) return ready;
    const { file, claim, expires } = await ready.json<Publication>();
    const { response, uncertain } = await publishChunkUpload(drive, {
        file, stagePath: '/' + file.name, targetPath, parentId, targetId: target?.id, modifiedTime, expires,
    });
    // If this acknowledgement is lost, the existing alarm will reconcile the
    // stage against live Drive metadata. Never replay the MOVE automatically.
    await stub.finish(claim, response.ok ? 'published' : uncertain ? 'uncertain' : 'rejected')
        .catch(() => console.warn('Chunk publication acknowledgement lost', { stageId: file.id }));
    return response;
}
