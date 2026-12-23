import { type RuntimeConfig } from '../config';
import { isolateCache } from '../drive/cache';
import { decodeRelativeSegments } from '../http';
import { type AuthPrincipal } from '../ocis/profile';
import { matchesDavUser, resolveDestinationMount } from '../webdav/mount';
import { type ChunkUpload } from './upload-do';

export const CHUNK_PREFIX = '/remote.php/dav/uploads/';

export async function handleChunkRequest(
    request: Request,
    config: RuntimeConfig,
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

    const headers = new Headers();
    for (const key of ['Content-Type', 'Content-Length', 'Depth', 'If', 'If-Match', 'If-None-Match', 'If-Unmodified-Since',
        'OC-Total-Length', 'OC-Checksum', 'X-OC-Mtime', 'Overwrite']) {
        const value = request.headers.get(key);
        if (value !== null) headers.set(key, value);
    }
    let targetPath: string | undefined;
    if (request.method === 'MOVE') {
        const destination = request.headers.get('Destination');
        if (!destination) return new Response(null, { status: 403 });
        const mount = resolveDestinationMount(destination, request.url, { kind: 'remote-files' }, config, principal);
        if (!mount.segments.length || mount.hasTrailingSlash || mount.isTusPath) return new Response(null, { status: 403 });
        targetPath = mount.fpath;
        headers.set('x-chunk-target', encodeURIComponent(targetPath));
        headers.set('x-chunk-principal', encodeURIComponent(JSON.stringify(principal)));
    }
    // A transfer ID is client-chosen. Never let it address another user's session.
    const id = namespace.idFromName(JSON.stringify([config.rootId, principal.owner, transfer]));
    try {
        return await namespace.get(id).fetch(new Request(request.url, {
            method: request.method, headers, body: request.body,
        }));
    } finally {
        if (targetPath) await isolateCache.invalidateFileAndParent(targetPath);
    }
}
