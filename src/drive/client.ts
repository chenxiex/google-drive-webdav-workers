import type { RuntimeConfig } from '../config';
import { StatusError, escapeQuery, splitPath } from '../http';
import { safeResourceName, virtualParentId } from '../ocis/ids';
import { SyncIndexClient } from '../sync/client';
import type { IndexedPathItem, SyncFile, SyncMutation } from '../sync/types';
import { DriveApi, LIVE_FIELDS } from './api';
import { isolateCache, scopedCacheKey } from './cache';
import {
    type DriveAddress, type DriveResource, type DriveTarget,
    addressKey, fileEtag, FOLDER_MIME, PROPERTY_FIELDS, isRootAddress, isVirtualParent, isVisibleDriveItem,
} from './types';

const FOLDER_META_TTL = 300_000;
const FILE_META_TTL = 30_000;

// This is a hint for ID-only DAV properties and root guards. Never cache a failed lookup.
let rootHint: { account: string; id: string; expires: number } | undefined;

interface Resolution {
    file: DriveResource | null;
    children?: IndexedPathItem[];
    singleChild?: DriveResource;
    missingLeafParentId?: string;
    folderEtag?: string;
}

export function createDriveClient(config: RuntimeConfig, env: Env): IndexedDriveClient {
    if (!env.SYNC_INDEX) throw new StatusError('Server not configured: missing SYNC_INDEX', 500);
    return new IndexedDriveClient(config, new SyncIndexClient(env.SYNC_INDEX));
}

export class IndexedDriveClient extends DriveApi {
    readonly cache = isolateCache;

    constructor(config: RuntimeConfig, readonly sync: SyncIndexClient) {
        super(config);
    }

    notifySync(mutation: SyncMutation): Promise<void> {
        return this.sync.mutate(mutation);
    }

    async driveRoot(): Promise<string> {
        const account = this.config.client_id + '\0' + this.config.refresh_token;
        const known = this.sync.driveRootId;
        if (!known && rootHint?.account === account && rootHint.expires > Date.now()) return rootHint.id;
        const id = known ?? (await this.getPropertyMetadata('root')).id;
        if (!id) throw new StatusError('Missing Drive root identity', 502);
        rootHint = { account, id, expires: Date.now() + FOLDER_META_TTL };
        return id;
    }

    /** Raw root IDs must not turn the protected root into a movable directory. */
    async checkMutable(file: DriveResource): Promise<void> {
        if (file.mimeType === FOLDER_MIME && !file.parents?.length && file.id === await this.driveRoot()) {
            throw new StatusError('Cannot replace the Drive root', 403);
        }
    }

    async resolveTarget(address: DriveAddress, bypassLeafCache: boolean): Promise<DriveTarget> {
        if (isRootAddress(address) || isVirtualParent(address)) throw new StatusError('Protected directory', 403);
        const { file, missingLeafParentId } = await this.resolve(address, bypassLeafCache);
        if (file) return { kind: 'existing', file };
        if (address.fpath === '/' || (address.singleId && !splitPath(address.fpath).parent)) {
            throw new StatusError('Resource not found', 404);
        }
        if (!missingLeafParentId) throw new StatusError('Missing destination parent', 409);
        return { kind: 'create', name: splitPath(address.fpath).name, parentId: missingLeafParentId };
    }

    async resolveResource(address: DriveAddress, options?: { bypassLeafCache?: boolean }): Promise<DriveResource | null> {
        return (await this.resolve(address, options?.bypassLeafCache ?? false)).file;
    }

    async getResourceEtag(address: DriveAddress): Promise<string | undefined> {
        const { file, folderEtag } = await this.resolve(address, true, { etagOnly: true });
        if (!file) return undefined;
        if (file.mimeType !== FOLDER_MIME || isVirtualParent(address)) return fileEtag(file);
        return folderEtag ?? (await this.sync.getFolderEtags([file.id])).get(file.id);
    }

    async resolveProperties(address: DriveAddress, list: boolean): Promise<Resolution> {
        const result = await this.resolve(address, false, { list });
        const { file } = result;
        if (file?.mimeType === FOLDER_MIME && !result.singleChild && list && !result.children) {
            // An exact ID is read live. Only the directory contents need the index.
            const dir = await this.sync.resolve([], {}, file.id, true);
            result.children = dir.children;
            result.folderEtag = dir.folderEtag;
        }
        return result;
    }

    private async resolve(address: DriveAddress, bypass: boolean, options: { list?: boolean; etagOnly?: boolean } = {}): Promise<Resolution> {
        const { list = false, etagOnly = false } = options;
        const { singleId, anchorId, fpath } = address;
        const segments = fpath.split('/').filter(Boolean);
        if (singleId) {
            const live = await this.getLiveMetadata(singleId);
            if (!live) return { file: null };
            const name = safeResourceName(live.name, live.id);
            if (!segments.length) {
                return {
                    file: {
                        id: virtualParentId(singleId), mimeType: FOLDER_MIME, name: virtualParentId(singleId),
                        version: live.version, modifiedTime: live.modifiedTime, capabilities: { canEdit: false },
                    },
                    singleChild: { ...live, name },
                };
            }
            if (segments.shift() !== name) return { file: null };
            if (!segments.length) return { file: live };
            if (live.mimeType !== FOLDER_MIME) return { file: null };
            return this.resolve({ anchorId: singleId, fpath: '/' + segments.join('/') }, bypass, options);
        }
        if (anchorId && !segments.length) {
            if (anchorId === 'root') return this.resolve({ fpath: '/' }, bypass, options);
            return { file: await this.getLiveMetadata(anchorId) };
        }

        const selections: Record<number, string> = {};
        let result = await this.sync.resolve(segments, selections, anchorId, list);
        while (result.ambiguity) {
            const { parentId, name, ids, segmentIndex } = result.ambiguity;
            const chosen = await this.findChild(parentId, name, ids);
            if (!chosen) return { file: null };
            selections[segmentIndex] = chosen.id;
            result = await this.sync.resolve(segments, selections, anchorId, list);
        }
        if (result.missingAnchor && anchorId) return this.resolveLiveRelative(anchorId, segments);
        const { item, children, missingLeafParentId, folderEtag } = result;
        if (!item) return { file: null, missingLeafParentId };
        let file: DriveResource | null;
        if (isRootAddress(address)) {
            if (!result.rootMetadata) throw new StatusError('Index is missing root metadata', 502);
            file = result.rootMetadata;
        } else if (etagOnly && item.mimeType === FOLDER_MIME) {
            file = item;
        } else {
            file = await this.indexedMetadata(address, item, bypass);
        }
        return { file, children, folderEtag };
    }

    private async findChild(parentId: string, name: string, ids?: string[]): Promise<DriveResource | null> {
        let pageToken: string | undefined;
        do {
            const page = await this.queryDrive({
                pageSize: 1000,
                q: `'${escapeQuery(parentId)}' in parents and name = '${escapeQuery(name)}' and trashed = false`,
                fields: ids ? 'nextPageToken,files(id,mimeType)' : `nextPageToken,files(${LIVE_FIELDS})`,
                ...(pageToken ? { pageToken } : {}),
            });
            const file = page.files?.find((f: SyncFile) => (!ids || ids.includes(f.id)) && isVisibleDriveItem(f));
            if (file) return file;
            pageToken = page.nextPageToken;
        } while (pageToken);
        return null;
    }

    private async resolveLiveRelative(anchor: string, segments: string[]): Promise<Resolution> {
        let file = await this.getLiveMetadata(anchor);
        if (!file) return { file: null };
        await this.sync.refresh();
        for (const [i, name] of segments.entries()) {
            if (!file || file.mimeType !== FOLDER_MIME) return { file: null };
            if (file.capabilities?.canListChildren === false) throw new StatusError('Cannot list directory', 403);
            const parent = file;
            file = await this.findChild(parent.id, name);
            if (!file && i === segments.length - 1) {
                if (parent.capabilities?.canAddChildren === false) throw new StatusError('Cannot create child', 403);
                return { file: null, missingLeafParentId: parent.id };
            }
        }
        return { file };
    }

    private async indexedMetadata(address: DriveAddress, item: IndexedPathItem, bypass: boolean): Promise<DriveResource | null> {
        const path = addressKey({ ...address, fpath: address.fpath.endsWith('/') ? address.fpath : address.fpath + '/' });
        const scope = await this.sync.getGeneration(item.parentId ?? item.id);
        const key = scopedCacheKey(path, scope);
        let metadata: DriveResource | null = scope && !bypass ? await this.cache.get(key) : null;
        if (metadata?.id !== item.id) {
            metadata = await this.getLiveMetadata(item.id);
            if (!metadata) {
                await this.cache.delete(path);
                return null;
            }
            if (scope) await this.cache.put(key, metadata, item.mimeType === FOLDER_MIME ? FOLDER_META_TTL : FILE_META_TTL);
        }
        // Keep the path and identity together for the duration of the snapshot.
        return {
            ...metadata, name: item.name, mimeType: item.mimeType,
            parents: item.parentId ? [item.parentId] : [],
        };
    }

    async getObjects(folder: DriveResource, children?: IndexedPathItem[]): Promise<DriveResource[]> {
        if (folder.capabilities?.canListChildren === false) throw new StatusError('Cannot list directory', 403);
        if (!children) await this.sync.refresh();
        const indexed = children && new Map(children.map(child => [child.id, child]));
        const list: DriveResource[] = [];
        let pageToken: string | undefined;
        do {
            const page = await this.queryDrive({
                pageSize: 1000, q: `'${escapeQuery(folder.id)}' in parents and trashed = false`,
                fields: `nextPageToken, files(${PROPERTY_FIELDS},thumbnailLink,imageMediaMetadata)`,
                orderBy: 'folder, name', ...(pageToken ? { pageToken } : {}),
            });
            pageToken = page.nextPageToken;
            for (const file of page.files ?? []) {
                if (!isVisibleDriveItem(file)) continue;
                const child = indexed?.get(file.id);
                if (child) list.push({ ...file, name: child.name, mimeType: child.mimeType, parents: [folder.id] });
                else if (!indexed) list.push(file);
            }
        } while (pageToken);
        return list;
    }
}
