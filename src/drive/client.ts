import { type RuntimeConfig } from '../config';
import { StatusError, TransferError, encodeQueryString, escapeQuery, retryAfterHeaders, splitPath, trimString } from '../http';
import { SyncIndexClient } from '../sync/client';
import { type IndexedPathItem, type SyncFile, type SyncMutation } from '../sync/types';
import { type MemoryCache, isolateCache, scopedCacheKey } from './cache';
import { DriveOAuthError, getAccessToken } from './oauth';
import {
    type DriveAddress, type DriveResource, type DriveTarget, type StorageQuota, type UploadedDriveFile,
    FOLDER_MIME, PROPERTY_FIELDS, SYNC_FILE_FIELDS, UPLOAD_RESULT_FIELDS,
    addressKey, fileEtag, isGoogleThumbnailHost, isRootAddress, isVisibleDriveItem, parseThumbnailUrl,
} from './types';

const FOLDER_META_TTL = 300000;
const FILE_META_TTL = 30000;
const MAX_THUMBNAIL_REDIRECTS = 2;
const THUMBNAIL_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const UPLOAD_STAGE_REQUEST_TIMEOUT_MS = 10_000;

function normalizeMetadataPath(path: string): string {
    path = path.startsWith('/') ? path : '/' + path;
    return path.endsWith('/') ? path : path + '/';
}

function parseNonNegativeBigInt(value: unknown): bigint | undefined {
    if (typeof value === 'string') {
        const trimmed = value.trim();
        return /^\d+$/.test(trimmed) ? BigInt(trimmed) : undefined;
    }
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
        return BigInt(value);
    }
    return undefined;
}

export function createDriveClient(config: RuntimeConfig, env: Env): DriveClient {
    const sync = env.SYNC_INDEX
        ? new SyncIndexClient(env.SYNC_INDEX, config.rootId)
        : null;
    return new DriveClient(config, sync);
}

export class DriveClient {
    readonly config: RuntimeConfig;
    readonly cache: MemoryCache;
    readonly sync: SyncIndexClient | null;
    private resolvedRoot?: Promise<string>;

    constructor(config: RuntimeConfig, sync: SyncIndexClient | null = null) {
        this.config = config;
        this.cache = isolateCache;
        this.sync = sync;
    }

    getAccessToken(): Promise<string> {
        return getAccessToken(this.config);
    }

    async notifySync(mutation: SyncMutation): Promise<void> {
        await this.sync?.mutate(mutation);
    }

    async canonicalRootId(): Promise<string> {
        if (this.config.rootId !== 'root') return this.config.rootId;
        return this.resolvedRoot ??= this.sync
            ? this.sync.canonicalRootId()
            : this.getPropertyMetadata('root').then(file => file.id);
    }

    private rootMetadata(id = this.config.rootId): DriveResource {
        return { id, name: '', mimeType: FOLDER_MIME, size: 0 };
    }

    async jsonHeaders(): Promise<Record<string, string>> {
        return {
            'Content-Type': 'application/json; charset=UTF-8',
            Authorization: 'Bearer ' + (await this.getAccessToken()),
        };
    }

    async getPropertyMetadata(id: string): Promise<DriveResource> {
        const response = await fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id)
            + '?fields=' + encodeURIComponent(PROPERTY_FIELDS), {
            headers: { Authorization: 'Bearer ' + (await this.getAccessToken()) },
        });
        if (!response.ok) throw new StatusError('Drive property read failed: ' + await response.text(), response.status);
        return response.json();
    }

    /** Read the upload's actual Drive state, including Trash and parent information. */
    async getUploadStage(id: string): Promise<UploadedDriveFile> {
        const response = await this.requestUploadStage(id, 'GET');
        const file = await response.json<UploadedDriveFile>().catch(() => null);
        if (!file || typeof file.id !== 'string' || !file.id || (id !== 'root' && file.id !== id)) {
            throw new StatusError('Drive upload state response unreadable', 502);
        }
        return file;
    }

    async trashUploadStage(id: string): Promise<void> {
        const response = await this.requestUploadStage(id, 'PATCH');
        await response.body?.cancel().catch(() => undefined);
    }

    private async requestUploadStage(id: string, method: 'GET' | 'PATCH'): Promise<Response> {
        let response: Response;
        try {
            const token = await getAccessToken(this.config, {
                timeoutMs: UPLOAD_STAGE_REQUEST_TIMEOUT_MS,
                onFetch: () => undefined,
            });
            response = await fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id)
                + '?fields=' + encodeURIComponent(UPLOAD_RESULT_FIELDS), {
                method,
                headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
                ...(method === 'PATCH' ? { body: JSON.stringify({ trashed: true }) } : {}),
                signal: AbortSignal.timeout(UPLOAD_STAGE_REQUEST_TIMEOUT_MS),
            });
        } catch (error) {
            if (error instanceof DriveOAuthError) {
                throw new StatusError('Drive upload cleanup authentication failed', error.status,
                    retryAfterHeaders(error.retryAfter));
            }
            throw new StatusError('Drive upload cleanup connection failed', 502);
        }
        if (response.ok) return response;
        let status = response.status;
        if (status === 403) {
            const body = await response.json<{ error?: { errors?: Array<{ reason?: string }> } }>().catch(error => {
                if (error instanceof SyntaxError) return null;
                throw new StatusError('Drive upload cleanup response interrupted', 502);
            });
            if (body?.error?.errors?.some(({ reason }) => reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded')) {
                status = 429;
            }
        } else {
            await response.body?.cancel().catch(() => undefined);
        }
        throw new StatusError('Drive upload cleanup request failed', status >= 400 && status <= 599 ? status : 502,
            retryAfterHeaders(response.headers.get('Retry-After')));
    }

    async createFolder(name: string, parentId: string): Promise<Response> {
        return fetch('https://www.googleapis.com/drive/v3/files?fields=' + encodeURIComponent(SYNC_FILE_FIELDS), {
            method: 'POST',
            headers: await this.jsonHeaders(),
            body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] }),
        });
    }

    async createEmptyFile(name: string, parentId: string, mimeType: string, modifiedTime?: string): Promise<Response> {
        return fetch('https://www.googleapis.com/drive/v3/files?fields=' + encodeURIComponent(UPLOAD_RESULT_FIELDS), {
            method: 'POST',
            headers: await this.jsonHeaders(),
            body: JSON.stringify({ name, parents: [parentId], mimeType, modifiedTime }),
        });
    }

    async truncateFile(fileId: string, mimeType: string): Promise<Response> {
        // A JSON PATCH with "{}" only touches metadata and would leave the
        // previous bytes behind, so truncate through the media endpoint.
        return fetch(`https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=media&fields=${encodeURIComponent(UPLOAD_RESULT_FIELDS)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': mimeType, Authorization: 'Bearer ' + (await this.getAccessToken()) },
            body: new Uint8Array(0),
        });
    }

    async updateFileMetadata(fileId: string, body: Record<string, unknown>, query?: string): Promise<Response> {
        const suffix = query ? '?' + query : '';
        return fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(fileId) + suffix, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (await this.getAccessToken()) },
            body: JSON.stringify(body),
        });
    }

    async trashFile(id: string): Promise<Response> {
        return this.updateFileMetadata(id, { trashed: true }, 'fields=' + encodeURIComponent(SYNC_FILE_FIELDS));
    }

    async initResumableUpload(options: {
        existingFileId: string | null;
        name: string;
        parentId: string;
        mimeType: string;
        contentLength?: number;
        modifiedTime?: string;
    }): Promise<Response> {
        const { existingFileId, name, parentId, mimeType, contentLength, modifiedTime } = options;
        const api = 'https://www.googleapis.com/upload/drive/v3/files';
        const initUrl = `${api}${existingFileId ? '/' + existingFileId : ''}?uploadType=resumable&fields=${encodeURIComponent(UPLOAD_RESULT_FIELDS)}`;
        const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            'X-Upload-Content-Type': mimeType,
            Authorization: 'Bearer ' + (await this.getAccessToken()),
        };
        if (contentLength !== undefined) {
            headers['X-Upload-Content-Length'] = String(contentLength);
        }
        const body = existingFileId
            ? (modifiedTime !== undefined ? { modifiedTime } : {})
            : { name, parents: [parentId], mimeType, ...(modifiedTime !== undefined ? { modifiedTime } : {}) };
        return fetch(initUrl, {
            method: existingFileId ? 'PATCH' : 'POST',
            headers,
            body: JSON.stringify(body),
        });
    }

    async uploadMediaStream(fileId: string, mimeType: string, body: ReadableStream<Uint8Array>): Promise<Response> {
        return fetch(`https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=media&fields=${encodeURIComponent(UPLOAD_RESULT_FIELDS)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': mimeType, Authorization: 'Bearer ' + (await this.getAccessToken()) },
            body,
            // @ts-expect-error RequestInit lacks Fetch half-duplex typing
            duplex: 'half',
        });
    }

    async uploadMultipartStream(boundary: string, body: ReadableStream<Uint8Array>): Promise<Response> {
        return fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=' + encodeURIComponent(UPLOAD_RESULT_FIELDS), {
            method: 'POST',
            headers: { 'Content-Type': `multipart/related; boundary=${boundary}`, Authorization: 'Bearer ' + (await this.getAccessToken()) },
            body,
            // @ts-expect-error RequestInit lacks Fetch half-duplex typing
            duplex: 'half',
        });
    }

    async uploadResumableChunk(
        uploadUrl: string,
        contentLength: number,
        contentRange: string,
        body: Uint8Array | ReadableStream<Uint8Array>,
        streaming = false,
        signal?: AbortSignal,
    ): Promise<Response> {
        return fetch(uploadUrl, {
            method: 'PUT',
            headers: {
                'Content-Length': String(contentLength),
                'Content-Range': contentRange,
            },
            body,
            signal,
            ...(streaming ? { duplex: 'half' } : {}),
        });
    }

    private async parseTransferResult(response: Response, label: string, expectedNotId?: string, expectedId?: string): Promise<SyncFile> {
        if (!response.ok) {
            throw new TransferError(label + ' failed: ' + await response.text(), response.status,
                response.status >= 400 && response.status < 500 && response.status !== 408);
        }
        let result: any;
        try { result = await response.json(); } catch { /* success with an unreadable body is ambiguous */ }
        if (!result || typeof result.id !== 'string' || !result.id
            || (expectedNotId !== undefined && result.id === expectedNotId)
            || (expectedId !== undefined && result.id !== expectedId)) {
            throw new TransferError(label + ' returned no valid ID; outcome uncertain', 502, false);
        }
        return result;
    }

    async transferCreate(body: Record<string, unknown>, headers: Record<string, string>): Promise<SyncFile> {
        const response = await fetch('https://www.googleapis.com/drive/v3/files?fields=' + encodeURIComponent(SYNC_FILE_FIELDS), {
            method: 'POST', headers, body: JSON.stringify(body),
        });
        return this.parseTransferResult(response, 'Drive create');
    }

    async transferWrite(id: string, body: Record<string, unknown>, headers: Record<string, string>, copy = false, parents = '', signal?: AbortSignal): Promise<SyncFile> {
        const response = await fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id)
            + (copy ? '/copy' : '') + '?fields=' + encodeURIComponent(SYNC_FILE_FIELDS) + parents, {
            method: copy ? 'POST' : 'PATCH', headers, body: JSON.stringify(body), signal,
        });
        return this.parseTransferResult(response, 'Drive write for ' + id, copy ? id : undefined, copy ? undefined : id);
    }

    /** Resolve an existing item or a named creation slot in a visible parent. */
    async resolveTarget(address: DriveAddress, bypassLeafCache: boolean): Promise<DriveTarget> {
        if (this.sync) {
            // Resolve the parent and leaf together. Only named targets can be created.
            const { item, missingLeafParentId } = await this.resolveIndexedPath(address);
            const existing = item ? await this.getIndexedMetadata(address, item, bypassLeafCache) : null;
            if (address.fpath === '/' && !existing) throw new StatusError('Resource not found', 404);
            const parentId = item?.parentId ?? missingLeafParentId;
            if (!parentId || isRootAddress(address)) throw new StatusError('Missing destination parent', 409);
            return { name: item?.name ?? splitPath(address.fpath).name, parentId, existing };
        }
        if (address.anchorId) throw new StatusError('Resource ID addressing requires SyncIndex', 503);
        // Resolve the public identity before the first write, even without the index.
        await this.canonicalRootId();
        const { name, parent } = splitPath(address.fpath);
        const folder = await this.resolveResource({ fpath: parent || '/' });
        if (folder?.mimeType !== FOLDER_MIME) throw new StatusError('Parent collection is missing or not a collection', 409);
        const existing = await this.resolveResource(address, { bypassLeafCache });
        return { name, parentId: folder.id, existing };
    }

    async resolveResource(address: DriveAddress, options?: { bypassLeafCache?: boolean }): Promise<DriveResource | null> {
        const bypassLeafCache = options?.bypassLeafCache ?? false;
        if (this.sync) {
            const { item } = await this.resolveIndexedPath(address);
            return item ? this.getIndexedMetadata(address, item, bypassLeafCache) : null;
        }
        if (address.anchorId) throw new StatusError('Resource ID addressing requires SyncIndex', 503);
        return this.resolveUnindexedPath(address.fpath, bypassLeafCache);
    }

    private async resolveUnindexedPath(fpath: string, bypassLeafCache: boolean): Promise<DriveResource | null> {
        const path = normalizeMetadataPath(fpath);
        if (path === '/') return this.rootMetadata(await this.canonicalRootId());
        if (!bypassLeafCache) {
            const cached = await this.cache.get(path);
            if (cached) return cached;
        }

        let fullpath = '/';
        let metadata: any = this.rootMetadata();

        const fragments = trimString(path, '/').split('/').filter(Boolean);

        for (let i = 0; i < fragments.length; i++) {
            const name = fragments[i];
            const isLeaf = i === fragments.length - 1;
            if (metadata.mimeType !== FOLDER_MIME) return null;
            fullpath += name + '/';
            let meta = !(isLeaf && bypassLeafCache) ? await this.cache.get(fullpath) : null;
            if (!meta) {
                // `getUrl` already decoded the path once; decoding again here
                // threw a URIError for any name containing a literal "%".
                let pageToken: string | undefined;
                let visible: any;
                do {
                    const result = await this.queryDrive({
                        pageSize: 1000,
                        q: `'${metadata.id}' in parents and name = '${escapeQuery(name)}' and trashed = false`,
                        fields: `nextPageToken, files(${PROPERTY_FIELDS},thumbnailLink,imageMediaMetadata)`,
                        ...(pageToken ? { pageToken } : {}),
                    });
                    visible = result.files?.find(isVisibleDriveItem) ?? null;
                    pageToken = result.nextPageToken;
                } while (!visible && pageToken);
                if (!visible) {
                    if (isLeaf && bypassLeafCache) await this.cache.delete(fullpath);
                    return null;
                }
                const ttl = visible.mimeType === FOLDER_MIME ? FOLDER_META_TTL : FILE_META_TTL;
                await this.cache.put(fullpath, visible, ttl);
                meta = visible;
            }
            metadata = meta;
        }
        return metadata;
    }

    /** Reads a collection validator from the path snapshot or a file validator from Drive. */
    async getResourceEtag(address: DriveAddress): Promise<string | undefined> {
        if (this.sync) {
            const { item, folderEtag } = await this.resolveIndexedPath(address);
            if (!item) return undefined;
            if (item.mimeType === FOLDER_MIME) return folderEtag;
            const metadata = await this.getIndexedMetadata(address, item, true);
            return metadata ? fileEtag(metadata) : undefined;
        }

        const metadata = await this.resolveResource(address, { bypassLeafCache: true });
        if (!metadata) return undefined;
        return fileEtag(address.fpath === '/' ? await this.getPropertyMetadata(metadata.id) : metadata);
    }

    private async resolveIndexedPath({ anchorId, fpath }: DriveAddress) {
        const sync = this.sync!;
        const fragments = trimString(fpath, '/').split('/').filter(Boolean);
        const selections: Record<string, string> = {};
        let resolved = await sync.resolve(fragments, selections, anchorId);
        while (resolved.ambiguity) {
            const { parentId, name, ids, segmentIndex } = resolved.ambiguity;
            let pageToken: string | undefined;
            let chosen: string | undefined;
            do {
                const result = await this.queryDrive({
                    pageSize: 1000,
                    q: `'${escapeQuery(parentId)}' in parents and name = '${escapeQuery(name)}' and trashed = false`,
                    fields: 'nextPageToken,files(id,mimeType)',
                    ...(pageToken ? { pageToken } : {}),
                });
                chosen = result.files?.find((file: SyncFile) => ids.includes(file.id) && isVisibleDriveItem(file))?.id;
                pageToken = result.nextPageToken;
            } while (!chosen && pageToken);
            if (!chosen) return { item: null };
            selections[String(segmentIndex)] = chosen;
            resolved = await sync.resolve(fragments, selections, anchorId);
        }
        return resolved;
    }

    private async getIndexedMetadata(address: DriveAddress, item: IndexedPathItem, bypassLeafCache: boolean): Promise<DriveResource | null> {
        if (isRootAddress(address)) return this.rootMetadata(item.id);

        const path = addressKey({ anchorId: address.anchorId, fpath: normalizeMetadataPath(address.fpath) });
        const sync = this.sync!;
        const scope = await sync.getGeneration(item.parentId ?? item.id);
        const cacheKey = scopedCacheKey(path, scope);
        let metadata: DriveResource | null = scope && !bypassLeafCache ? await this.cache.get(cacheKey) : null;
        if (metadata?.id !== item.id) {
            const response = await fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(item.id)
                + '?fields=' + encodeURIComponent(`${PROPERTY_FIELDS},thumbnailLink,imageMediaMetadata,trashed`), {
                headers: { Authorization: 'Bearer ' + (await this.getAccessToken()) },
            });
            if (response.status === 404) {
                await response.body?.cancel();
                await this.cache.delete(path);
                return null;
            }
            if (!response.ok) throw new StatusError('Drive metadata read failed: ' + await response.text(), response.status);
            metadata = await response.json<DriveResource>();
            if (metadata.id !== item.id) throw new StatusError('Unexpected Drive resource ID', 502);
            if (metadata.trashed || !isVisibleDriveItem(metadata)) {
                await this.cache.delete(path);
                return null;
            }
            if (scope) {
                const ttl = item.mimeType === FOLDER_MIME ? FOLDER_META_TTL : FILE_META_TTL;
                await this.cache.put(cacheKey, metadata, ttl);
            }
        }
        // The published index determines the path during its freshness window.
        // Live metadata supplies content validators and properties for that ID.
        return {
            ...metadata,
            id: item.id,
            name: item.name,
            mimeType: item.mimeType,
            parents: item.parentId ? [item.parentId] : [],
        };
    }

    async getObjects(id: string): Promise<any[]> {
        const children = this.sync ? await this.sync.getDirectory(id) : null;
        if (this.sync && !children) return [];
        const indexedChildren = children ? new Map(children.map(child => [child.id, child])) : null;

        let pageToken: string | undefined;
        const list: any[] = [];
        const params: any = {
            pageSize: 1000,
            q: `'${id}' in parents and trashed = false`,
            fields: `nextPageToken, files(${PROPERTY_FIELDS},thumbnailLink,imageMediaMetadata)`,
            orderBy: 'folder, name',
        };
        do {
            if (pageToken) params.pageToken = pageToken;
            const result = await this.queryDrive(params);
            pageToken = result.nextPageToken;
            for (const file of result.files ?? []) {
                if (!isVisibleDriveItem(file)) continue;
                if (!indexedChildren) {
                    list.push(file);
                    continue;
                }
                const indexed = indexedChildren.get(file.id);
                if (indexed) list.push({ ...file, name: indexed.name, mimeType: indexed.mimeType, parents: [id] });
            }
        } while (pageToken);

        return list;
    }

    private async fetchMedia(url: URL, range: string | null, abuse: boolean): Promise<Response> {
        const headers: Record<string, string> = { Authorization: 'Bearer ' + (await this.getAccessToken()) };
        if (range) headers['Range'] = range;
        url.searchParams.set('alt', 'media');
        url.searchParams.set('acknowledgeAbuse', abuse ? 'true' : 'false');
        return fetch(url.toString(), { headers });
    }

    getRevisionContent(id: string, revisionId: string, range: string | null, abuse: boolean): Promise<Response> {
        const url = new URL(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}/revisions/${encodeURIComponent(revisionId)}`);
        return this.fetchMedia(url, range, abuse);
    }

    getFileContent(id: string, range: string | null, abuse: boolean): Promise<Response> {
        const url = new URL(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}`);
        return this.fetchMedia(url, range, abuse);
    }

    async fetchThumbnail(url: URL): Promise<Response> {
        let currentUrl = url;
        for (let hop = 0; hop <= MAX_THUMBNAIL_REDIRECTS; hop++) {
            const isGoogle = isGoogleThumbnailHost(currentUrl.hostname);
            let response: Response;
            try {
                response = await fetch(currentUrl.toString(), {
                    method: 'GET',
                    redirect: 'manual',
                });
            } catch {
                throw new StatusError('Preview upstream request failed', 502);
            }
            if (!THUMBNAIL_REDIRECT_STATUSES.has(response.status)) {
                return response;
            }
            const location = response.headers.get('Location');
            await response.body?.cancel();
            if (!isGoogle || !location || hop === MAX_THUMBNAIL_REDIRECTS) {
                throw new StatusError('Preview thumbnail redirect blocked', 502);
            }
            let nextUrl: URL;
            try {
                nextUrl = new URL(location, currentUrl);
            } catch {
                throw new StatusError('Preview thumbnail redirect invalid', 502);
            }
            const parsed = parseThumbnailUrl(nextUrl.toString());
            if (!parsed || !isGoogleThumbnailHost(parsed.hostname)) {
                throw new StatusError('Preview thumbnail redirect blocked', 502);
            }
            currentUrl = parsed;
        }
        throw new StatusError('Preview thumbnail redirect blocked', 502);
    }

    async queryDrive(params: Record<string, any>): Promise<any> {
        const driveUrl = 'https://www.googleapis.com/drive/v3/files?' + encodeQueryString(params);
        const response = await fetch(driveUrl, { headers: { Authorization: 'Bearer ' + (await this.getAccessToken()) } });
        const result = await response.json<any>().catch(() => null);
        if (!response.ok) {
            throw new StatusError(result?.error?.message || response.statusText || 'Drive files.list failed', response.status);
        }
        if (!result || result.error) {
            throw new StatusError(result?.error?.message || 'Invalid Drive files.list response', 502);
        }
        return result;
    }

    async getQuota(): Promise<StorageQuota | undefined> {
        const response = await fetch('https://www.googleapis.com/drive/v3/about?fields=storageQuota', {
            headers: { Authorization: 'Bearer ' + (await this.getAccessToken()) },
        });
        if (!response.ok) {
            await response.body?.cancel();
            return undefined;
        }
        const result: any = await response.json().catch(() => null);
        const quota = result?.storageQuota;
        if (!quota || typeof quota !== 'object') {
            return undefined;
        }
        const used = parseNonNegativeBigInt(quota.usage);
        if (used === undefined) {
            return undefined;
        }
        const limit = parseNonNegativeBigInt(quota.limit);
        if (limit === undefined) {
            return { used: used.toString() };
        }
        const available = limit > used ? limit - used : 0n;
        return { limit: limit.toString(), available: available.toString(), used: used.toString() };
    }
}
