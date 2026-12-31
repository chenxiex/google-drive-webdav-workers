import type { RuntimeConfig } from '../config';
import { StatusError, TransferError, encodeQueryString, retryAfterHeaders } from '../http';
import { DriveOAuthError, getAccessToken } from './oauth';
import {
    type DriveResource, type StorageQuota, type UploadedDriveFile,
    FOLDER_MIME, PROPERTY_FIELDS, SYNC_FILE_FIELDS, UPLOAD_RESULT_FIELDS,
    isGoogleThumbnailHost, isVisibleDriveItem, parseThumbnailUrl,
} from './types';
import type { SyncFile } from '../sync/types';

export const LIVE_FIELDS = PROPERTY_FIELDS + ',thumbnailLink,imageMediaMetadata,trashed,explicitlyTrashed';
const MAX_THUMBNAIL_REDIRECTS = 2;
const THUMBNAIL_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const UPLOAD_STAGE_REQUEST_TIMEOUT_MS = 10_000;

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

export class DriveApi {
    constructor(readonly config: RuntimeConfig) {}

    getAccessToken(): Promise<string> {
        return getAccessToken(this.config);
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

    async getLiveMetadata(id: string): Promise<DriveResource | null> {
        const response = await fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id)
            + '?fields=' + encodeURIComponent(LIVE_FIELDS), {
            headers: { Authorization: 'Bearer ' + (await this.getAccessToken()) },
        });
        if (response.status === 404) {
            await response.body?.cancel();
            return null;
        }
        if (!response.ok) throw new StatusError('Drive metadata read failed: ' + await response.text(), response.status);
        const file = await response.json<DriveResource>();
        if (file.id !== id) throw new StatusError('Unexpected Drive resource ID', 502);
        return file.trashed || file.explicitlyTrashed || !isVisibleDriveItem(file) ? null : file;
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
        parentId: string | null;
        mimeType: string;
        contentLength?: number;
        modifiedTime?: string;
    }): Promise<Response> {
        const { existingFileId, name, parentId, mimeType, contentLength, modifiedTime } = options;
        if (!existingFileId && !parentId) throw new StatusError('Missing upload parent', 409);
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
