import { type DriveResource } from '../drive/types';
import { type CacheScope } from '../drive/cache';
import { StatusError } from '../http';
import { type SyncIndex } from './index-do';
import { type SearchPathInput, type SearchPath, type IndexedCopyItem, type IndexedPathItem, type PathResolution, type SyncMutation, folderEtag } from './types';

interface Snapshot {
    epoch: string;
    rootId: string;
    rootGen: number;
    rootEtag: string;
    rootMetadata?: DriveResource;
    generations?: Record<string, number>;
}

interface ResolvedPath extends PathResolution {
    folderEtag?: string;
    children?: IndexedPathItem[];
    rootMetadata?: DriveResource;
}

const WAIT_LIMIT_MS = 60_000;
const WAIT_POLL_MS = 1000;

/** Keep the generations associated with an in-flight metadata read or listing. */
export class SyncIndexClient {
    private readonly namespace: DurableObjectNamespace<SyncIndex>;
    private readonly id: DurableObjectId;
    private epoch: string | null = null;
    driveRootId: string | null = null;
    private readonly generations = new Map<string, CacheScope>();

    constructor(namespace: DurableObjectNamespace<SyncIndex>) {
        this.namespace = namespace;
        this.id = namespace.idFromName('sync');
    }

    private request(path: string, body: object): Promise<Response> {
        // Reacquire the stub so a transport exception cannot poison the retry.
        return this.namespace.get(this.id).fetch(`https://sync.internal${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
    }

    private async ready<T extends Snapshot>(path: string, body: object, replace = false): Promise<T | null> {
        const started = Date.now();
        const deadline = started + WAIT_LIMIT_MS;
        let delay = 25;
        let pending: { snapshotAgeMs?: number | null } | null = null;
        while (true) {
            const response = await this.request(path, body);
            if (response.status === 202) {
                if (pending === null) pending = await response.json<typeof pending>().catch(() => ({}));
                else await response.body?.cancel();
                const remaining = deadline - Date.now();
                if (remaining <= 0) {
                    console.warn('Drive index request timed out', { waitMs: Date.now() - started, snapshotAgeMs: pending?.snapshotAgeMs });
                    throw new StatusError('Drive index refresh timed out', 504);
                }
                await new Promise<void>(resolve => setTimeout(resolve, Math.min(delay, remaining)));
                delay = Math.min(delay * 2, WAIT_POLL_MS);
                continue;
            }
            if (pending) console.info('Drive index request finished waiting', { waitMs: Date.now() - started, snapshotAgeMs: pending.snapshotAgeMs, status: response.status });
            if (response.status === 404 && path !== '/poll') {
                await response.body?.cancel();
                return null;
            }
            const data = await response.json<T & { error?: string }>().catch(() => null);
            if (!response.ok || !data) throw new StatusError(data?.error ?? 'Drive index request failed', response.ok ? 502 : response.status);
            this.pin(data, replace);
            return data;
        }
    }

    private pin(data: Snapshot, replace = false): void {
        if (this.epoch !== null && this.epoch !== data.epoch) this.generations.clear();
        this.epoch = data.epoch;
        this.driveRootId = data.rootId;
        const generations = { root: data.rootGen, [data.rootId]: data.rootGen, ...data.generations };
        for (const [id, gen] of Object.entries(generations)) {
            if (replace || !this.generations.has(id)) this.generations.set(id, { epoch: data.epoch, gen });
        }
    }

    async poll(): Promise<Snapshot & { rootMetadata: DriveResource }> {
        const snapshot = await this.ready<Snapshot & { rootMetadata: DriveResource }>('/poll', {});
        if (!snapshot) throw new StatusError('Drive index is unavailable', 404);
        return snapshot;
    }

    async resolve(segments: string[], selections: Record<string, string> = {}, anchorId?: string, includeChildren = false): Promise<ResolvedPath> {
        const snapshot = await this.ready<Snapshot & ResolvedPath>('/resolve', { segments, selections, anchorId, includeChildren }, includeChildren);
        if (!snapshot) return { item: null };
        const { item, ambiguity, missingLeafParentId } = snapshot;
        // Use the generation that resolved this path, even if the request pinned an earlier one.
        const gen = item ? snapshot.generations?.[item.id] : undefined;
        return {
            item,
            children: snapshot.children,
            rootMetadata: item?.id === snapshot.rootId ? snapshot.rootMetadata : undefined,
            missingAnchor: snapshot.missingAnchor,
            ambiguity,
            missingLeafParentId,
            folderEtag: item && typeof gen === 'number' ? folderEtag(item.id === snapshot.rootId ? 'root' : item.id, snapshot.epoch, gen) : undefined,
        };
    }

    async transferOverlap(sourceId: string, parentId: string, targetFolderId?: string): Promise<boolean> {
        const snapshot = await this.ready<Snapshot & { overlap: boolean }>('/transfer-overlap', { sourceId, parentId, targetFolderId });
        if (!snapshot) throw new StatusError('Resource not found', 404);
        return snapshot.overlap;
    }

    async getCopySubtree(id: string): Promise<IndexedCopyItem[]> {
        const snapshot = await this.ready<Snapshot & { items: IndexedCopyItem[] }>('/copy-subtree', { id });
        if (!snapshot) throw new StatusError('Source collection not found', 404);
        return snapshot.items;
    }

    async resolveSearchPaths(files: SearchPathInput[]): Promise<Map<string, SearchPath>> {
        if (!files.length) return new Map();
        const snapshot = await this.ready<Snapshot & { paths: Record<string, Omit<SearchPath, 'folderEtag'>> }>('/search-paths', { files });
        if (!snapshot) throw new StatusError('Drive index is unavailable', 503);
        return new Map(files.map(file => {
            const path = snapshot.paths[file.id];
            const gen = snapshot.generations?.[file.id];
            return [file.id, { ...path, folderEtag: gen === undefined ? undefined : folderEtag(file.id, snapshot.epoch, gen) }];
        }));
    }

    async getGeneration(folderId: string): Promise<CacheScope | null> {
        if (!this.generations.has(folderId)) await this.ready<Snapshot>('/generations', { ids: [folderId] });
        return this.generations.get(folderId) ?? null;
    }

    async getFolderEtags(folderIds: string[]): Promise<Map<string, string>> {
        const missing = [...new Set(folderIds)].filter(id => !this.generations.has(id));
        if (missing.length > 0) await this.ready<Snapshot>('/generations', { ids: missing });
        const etags = new Map<string, string>();
        for (const id of folderIds) {
            const scope = this.generations.get(id);
            if (!scope) continue;
            const canonical = id === this.driveRootId ? 'root' : id;
            etags.set(id, folderEtag(canonical, scope.epoch, scope.gen));
        }
        return etags;
    }

    async refresh(): Promise<void> {
        const response = await this.request('/refresh', {});
        await response.body?.cancel();
        if (!response.ok) throw new StatusError('Drive index refresh failed', response.status);
    }

    async mutate(mutation: SyncMutation): Promise<void> {
        const body = { mutation, operationId: crypto.randomUUID() };
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const response = await this.request('/mutate', body);
                await response.body?.cancel();
                if (response.ok) {
                    this.epoch = null;
                    this.generations.clear();
                    return;
                }
            } catch {
                // Retry the index commit with the same operation ID.
            }
        }
        console.warn('Drive index write-through failed');
        try {
            const response = await this.request('/refresh', {});
            await response.body?.cancel();
        } catch {
            // The scheduled change feed will recover the confirmed Drive write.
        }
    }
}
