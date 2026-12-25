import { type CacheScope } from '../drive/cache';
import { StatusError } from '../http';
import { type SyncIndex } from './index-do';
import { type IndexedCopyItem, type IndexedFolderPath, type IndexedPathItem, type PathResolution, type SyncMutation, folderEtag } from './types';

interface Snapshot {
    epoch: string;
    rootId: string;
    rootGen: number;
    rootEtag: string;
    generations?: Record<string, number>;
}

interface DirectorySnapshot extends Snapshot {
    children: IndexedPathItem[];
}

const WAIT_LIMIT_MS = 60_000;
const WAIT_POLL_MS = 1000;

/** Keep the generations associated with an in-flight metadata read or listing. */
export class SyncIndexClient {
    private readonly namespace: DurableObjectNamespace<SyncIndex>;
    private readonly id: DurableObjectId;
    private epoch: string | null = null;
    private resolvedRootId: string | null = null;
    private readonly generations = new Map<string, CacheScope>();

    constructor(namespace: DurableObjectNamespace<SyncIndex>, private readonly rootId: string) {
        this.namespace = namespace;
        this.id = namespace.idFromName(`sync:${rootId}`);
    }

    private request(path: string, body: object): Promise<Response> {
        // Reacquire the stub so a transport exception cannot poison the retry.
        return this.namespace.get(this.id).fetch(`https://sync.internal${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ rootId: this.rootId, ...body }),
        });
    }

    private async ready<T extends Snapshot>(path: string, body: object): Promise<T | null> {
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
            this.pin(data);
            return data;
        }
    }

    private pin(data: Snapshot): void {
        if (this.epoch !== null && this.epoch !== data.epoch) this.generations.clear();
        this.epoch = data.epoch;
        this.resolvedRootId = data.rootId;
        const generations = { [this.rootId]: data.rootGen, [data.rootId]: data.rootGen, ...data.generations };
        for (const [id, gen] of Object.entries(generations)) {
            if (!this.generations.has(id)) this.generations.set(id, { epoch: data.epoch, gen });
        }
    }

    async poll(): Promise<Snapshot> {
        const snapshot = await this.ready<Snapshot>('/poll', {});
        if (!snapshot) throw new StatusError('Drive mount is unavailable', 404);
        return snapshot;
    }

    async canonicalRootId(): Promise<string> {
        return this.resolvedRootId ?? (await this.poll()).rootId;
    }

    async resolve(segments: string[], selections: Record<string, string> = {}, anchorId?: string): Promise<PathResolution & { folderEtag?: string }> {
        const snapshot = await this.ready<Snapshot & PathResolution>('/resolve', { segments, selections, anchorId });
        if (!snapshot) return { item: null };
        const { item, ambiguity, missingLeafParentId } = snapshot;
        // Use the generation that resolved this path, even if the request pinned an earlier one.
        const gen = item ? snapshot.generations?.[item.id] : undefined;
        return {
            item,
            ambiguity,
            missingLeafParentId,
            folderEtag: item && typeof gen === 'number' ? folderEtag(item.id, snapshot.epoch, gen) : undefined,
        };
    }

    async isWithin(id: string, ancestorId: string): Promise<boolean> {
        const snapshot = await this.ready<Snapshot & { within: boolean }>('/is-within', { id, ancestorId });
        if (!snapshot) throw new StatusError('Resource not found', 404);
        return snapshot.within;
    }

    async getCopySubtree(id: string): Promise<IndexedCopyItem[] | null> {
        const snapshot = await this.ready<Snapshot & { items: IndexedCopyItem[] | null }>('/copy-subtree', { id });
        if (!snapshot) throw new StatusError('Source collection not found', 404);
        return snapshot.items;
    }

    async resolveParentPaths(parentIds: string[], folderIds: string[] = []): Promise<Map<string, IndexedFolderPath | null>> {
        const ids = [...new Set([...parentIds, ...folderIds])];
        if (ids.length === 0) return new Map();
        const snapshot = await this.ready<Snapshot & { paths: Record<string, string[] | null> }>('/parent-paths', { ids });
        if (!snapshot) throw new StatusError('Drive mount is unavailable', 404);
        return new Map(ids.map(id => {
            const segments = snapshot.paths[id];
            const generation = snapshot.generations?.[id];
            const canonical = id === this.rootId ? snapshot.rootId : id;
            return [id, segments ? {
                segments,
                folderEtag: typeof generation === 'number' ? folderEtag(canonical, snapshot.epoch, generation) : undefined,
            } : null];
        }));
    }

    async resolvePathById(id: string): Promise<{ segments: string[]; folder: boolean } | null> {
        const snapshot = await this.ready<Snapshot & { resource: { segments: string[]; folder: boolean } | null }>('/path-by-id', { id });
        if (!snapshot) throw new StatusError('Drive mount is unavailable', 404);
        return snapshot.resource;
    }

    async getGeneration(folderId: string): Promise<CacheScope | null> {
        if (!this.generations.has(folderId)) await this.ready<Snapshot>('/generations', { ids: [folderId] });
        return this.generations.get(folderId) ?? null;
    }

    async getDirectory(folderId: string): Promise<IndexedPathItem[] | null> {
        const pinned = this.generations.get(folderId);
        const data = await this.ready<DirectorySnapshot>('/directory', { id: folderId });
        const currentGen = data?.generations?.[folderId];
        if (!data || currentGen === undefined) return null;
        // The directory endpoint pins the contents and their generations
        // together. A newer snapshot must use that same snapshot's validator.
        const scope = { epoch: data.epoch, gen: currentGen };
        if (pinned && (pinned.epoch !== scope.epoch || pinned.gen !== scope.gen)) {
            this.generations.set(folderId, scope);
            for (const [id, gen] of Object.entries(data.generations ?? {})) {
                this.generations.set(id, { epoch: data.epoch, gen });
            }
        }
        return data.children;
    }

    async getFolderEtags(folderIds: string[]): Promise<Map<string, string>> {
        const missing = [...new Set(folderIds)].filter(id => !this.generations.has(id));
        if (missing.length > 0) await this.ready<Snapshot>('/generations', { ids: missing });
        const etags = new Map<string, string>();
        for (const id of folderIds) {
            const scope = this.generations.get(id);
            if (!scope) continue;
            const canonical = id === this.rootId ? this.resolvedRootId ?? id : id;
            etags.set(id, folderEtag(canonical, scope.epoch, scope.gen));
        }
        return etags;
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
