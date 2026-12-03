import { DurableObject } from 'cloudflare:workers';
import { FOLDER_MIME, isVisibleDriveItem } from '../drive/types';
import { StatusError, encodeQueryString, errorStatus, escapeQuery } from '../http';
import { type SyncMutation, folderEtag } from './types';

export { type SyncMutation, folderEtag } from './types';

export const SYNC_POLL_INTERVAL_MS = 30_000;
const MAX_CHANGE_PAGES = 50;
const SCAN_CONCURRENCY = 6;
const MAX_RETRIES = 2;
const MAX_RETRY_DELAY_MS = 1000;
const CHANGES_FIELDS = 'nextPageToken,newStartPageToken,changes(changeType,fileId,removed,file(mimeType,parents,trashed))';
const INDEX_LIST_FIELDS = 'nextPageToken,incompleteSearch,files(id,mimeType,parents)';
const INDEX_SCOPE = 'account';

interface ItemRow extends Record<string, SqlStorageValue> {
    id: string;
    parent_id: string | null;
    is_folder: number;
    etag_gen: number;
}

interface MetaRow extends Record<string, SqlStorageValue> {
    key: string;
    value: string;
}

interface DriveChangeFile {
    mimeType?: string;
    parents?: string[];
    trashed?: boolean;
}

interface DriveChange {
    changeType?: string;
    fileId?: string;
    removed?: boolean;
    file?: DriveChangeFile;
}

interface IndexedItem {
    id: string;
    parentId: string | null;
    isFolder: boolean;
}

function generateEpoch(previousEpoch: string): string {
    for (let attempt = 0; attempt < 8; attempt++) {
        const bytes = new Uint8Array(4);
        crypto.getRandomValues(bytes);
        const candidate = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
        if (candidate !== previousEpoch) return candidate;
    }
    return ((Date.now() >>> 0).toString(16)).padStart(8, '0');
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
        },
    });
}

function retryDelayMs(attempt: number, retryAfter: string | null): number {
    if (retryAfter && /^\d+$/.test(retryAfter.trim())) {
        return Math.min(MAX_RETRY_DELAY_MS, Number(retryAfter.trim()) * 1000);
    }
    return Math.min(MAX_RETRY_DELAY_MS, 50 * (attempt + 1));
}

async function fetchDriveJson<T = any>(
    url: string,
    accessToken: string,
    attempt = 0,
): Promise<{ status: number; ok: boolean; data: T | null }> {
    const response = await fetch(url, {
        headers: { Authorization: 'Bearer ' + accessToken },
    });
    if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        throw new StatusError('Drive unauthorized', 401);
    }
    if ((response.status === 429 || response.status >= 500) && attempt < MAX_RETRIES) {
        const delayMs = retryDelayMs(attempt, response.headers.get('Retry-After'));
        await response.body?.cancel().catch(() => undefined);
        if (delayMs > 0) {
            await new Promise(resolve => setTimeout(resolve, delayMs));
        }
        return fetchDriveJson<T>(url, accessToken, attempt + 1);
    }
    const data = await response.json<T>().catch(() => null);
    return { status: response.status, ok: response.ok, data };
}

function extractDriveError(data: any, fallback: string): string {
    const message = data?.error?.message;
    return typeof message === 'string' && message ? message : fallback;
}

/**
 * SQLite-backed Durable Object maintaining a lightweight visible folder/file
 * index and Drive changes cursor with selective ancestor ETag bubbling.
 */
export class SyncIndex extends DurableObject {
    private queue: Promise<unknown> = Promise.resolve();
    private loaded = false;
    private configRootId = '';
    private resolvedRootId = '';
    private indexScope = '';
    private pageToken = '';
    private epoch = '';
    private genSeq = 0;
    private rootEtagGen = 1;
    private lastPollAt = 0;

    constructor(ctx: DurableObjectState, env: Env) {
        super(ctx, env);
        this.ctx.storage.sql.exec(`
            CREATE TABLE IF NOT EXISTS sync_meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS items (
                id TEXT PRIMARY KEY,
                parent_id TEXT,
                is_folder INTEGER NOT NULL,
                etag_gen INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_items_parent ON items(parent_id);
            CREATE TABLE IF NOT EXISTS pending_folders (
                id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS seed_items (
                id TEXT PRIMARY KEY,
                parent_id TEXT,
                is_folder INTEGER NOT NULL,
                etag_gen INTEGER NOT NULL
            );
        `);
    }

    fetch(request: Request): Promise<Response> {
        const result = this.queue.then(() => this.handle(request));
        this.queue = result.catch(() => undefined);
        return result;
    }

    private loadFromStorage(): void {
        const currentEpoch = this.ctx.storage.sql.exec<{ value: string }>(
            "SELECT value FROM sync_meta WHERE key = 'epoch'",
        ).toArray()[0]?.value ?? '';
        if (this.loaded && currentEpoch === this.epoch) return;
        const rows = this.ctx.storage.sql.exec<MetaRow>('SELECT key, value FROM sync_meta').toArray();
        const meta = new Map(rows.map(row => [row.key, row.value]));
        this.configRootId = meta.get('config_root_id') ?? '';
        this.resolvedRootId = meta.get('resolved_root_id') ?? '';
        this.indexScope = meta.get('index_scope') ?? '';
        this.pageToken = meta.get('page_token') ?? '';
        this.epoch = meta.get('epoch') ?? '';
        const genSeq = Number(meta.get('gen_seq') ?? '0');
        this.genSeq = Number.isSafeInteger(genSeq) && genSeq >= 0 ? genSeq : 0;
        const lastPoll = Number(meta.get('last_poll_at') ?? '0');
        this.lastPollAt = Number.isFinite(lastPoll) && lastPoll >= 0 ? lastPoll : 0;
        this.refreshRootEtagGen();
        this.loaded = true;
    }

    private refreshRootEtagGen(): void {
        if (!this.resolvedRootId) {
            this.rootEtagGen = 1;
            return;
        }
        const row = this.getItemRow(this.resolvedRootId);
        this.rootEtagGen = row?.etag_gen ?? 1;
    }

    private setMeta(key: string, value: string): void {
        this.ctx.storage.sql.exec(
            'INSERT INTO sync_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
            key,
            value,
        );
    }

    private getItemRow(id: string): ItemRow | undefined {
        return this.ctx.storage.sql.exec<ItemRow>(
            'SELECT id, parent_id, is_folder, etag_gen FROM items WHERE id = ?',
            id,
        ).toArray()[0];
    }

    private putItem(table: 'items' | 'seed_items', item: IndexedItem, folderGen: number): void {
        this.ctx.storage.sql.exec(
            `INSERT INTO ${table} (id, parent_id, is_folder, etag_gen) VALUES (?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET parent_id = excluded.parent_id, is_folder = excluded.is_folder`,
            item.id,
            item.parentId,
            item.isFolder ? 1 : 0,
            item.isFolder ? folderGen : 0,
        );
    }

    private normalizeId(id: string): string {
        if (id === this.configRootId && this.resolvedRootId) {
            return this.resolvedRootId;
        }
        return id;
    }

    private collectAncestors(startId: string | null | undefined, out: Set<string>): void {
        let current = startId ? this.normalizeId(startId) : null;
        while (current && !out.has(current)) {
            const row = this.getItemRow(current);
            if (!row || !row.is_folder) break;
            out.add(row.id);
            if (current === this.resolvedRootId) break;
            current = row.parent_id;
        }
    }

    private folderInRoot(
        id: string,
        membership: Map<string, boolean>,
        parentOf = (folderId: string): string | null => {
            const row = this.getItemRow(folderId);
            return row?.is_folder ? row.parent_id : null;
        },
    ): boolean {
        const traversed = new Set<string>();
        let current: string | null = id;
        let inside = false;
        while (current && !traversed.has(current)) {
            const cached = membership.get(current);
            if (cached !== undefined) {
                inside = cached;
                break;
            }
            traversed.add(current);
            current = parentOf(current);
        }
        for (const folderId of traversed) membership.set(folderId, inside);
        return inside;
    }

    private deleteSubtree(rootId: string): void {
        const stack = [rootId];
        const seen = new Set<string>();
        while (stack.length > 0) {
            const current = stack.pop()!;
            if (seen.has(current)) continue;
            seen.add(current);
            const children = this.ctx.storage.sql.exec<{ id: string }>(
                'SELECT id FROM items WHERE parent_id = ?',
                current,
            ).toArray();
            for (const child of children) {
                stack.push(child.id);
            }
            this.ctx.storage.sql.exec('DELETE FROM items WHERE id = ?', current);
        }
    }

    private bumpTargets(targets: Set<string>): number {
        if (targets.size === 0) return this.genSeq;
        const nextGen = this.genSeq + 1;
        for (const folderId of targets) {
            this.ctx.storage.sql.exec(
                'UPDATE items SET etag_gen = ? WHERE id = ? AND is_folder = 1',
                nextGen,
                folderId,
            );
        }
        this.genSeq = nextGen;
        this.setMeta('gen_seq', String(nextGen));
        this.refreshRootEtagGen();
        return nextGen;
    }

    private async *listIndexPages(
        accessToken: string,
        scope: { corpora: 'user' } | { corpora: 'drive'; driveId: string } | { parentId: string },
    ): AsyncGenerator<Array<DriveChangeFile & { id?: string }>> {
        let pageToken: string | undefined;
        do {
            const query = encodeQueryString({
                includeItemsFromAllDrives: 'true',
                supportsAllDrives: 'true',
                spaces: 'drive',
                pageSize: '1000',
                ...('parentId' in scope
                    ? { q: `'${escapeQuery(scope.parentId)}' in parents and trashed = false` }
                    : { ...scope, q: 'trashed = false' }),
                fields: INDEX_LIST_FIELDS,
                ...(pageToken ? { pageToken } : {}),
            });
            const res = await fetchDriveJson<{
                incompleteSearch?: boolean;
                nextPageToken?: string;
                files?: Array<DriveChangeFile & { id?: string }>;
            }>('https://www.googleapis.com/drive/v3/files?' + query, accessToken);
            if (!res.ok || !res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
                throw new StatusError(extractDriveError(res.data, 'Drive index listing failed'), res.ok ? 502 : res.status);
            }
            if (res.data.incompleteSearch) {
                throw new StatusError('Drive index listing was incomplete', 502);
            }
            if (res.data.files !== undefined && !Array.isArray(res.data.files)) {
                throw new StatusError('Drive index listing returned invalid files', 502);
            }
            yield res.data.files ?? [];
            pageToken = typeof res.data.nextPageToken === 'string' && res.data.nextPageToken
                ? res.data.nextPageToken
                : undefined;
        } while (pageToken);
    }

    private async scanSubtree(
        startFolderIds: string[],
        accessToken: string,
        skipFolder: (id: string) => boolean,
    ): Promise<IndexedItem[]> {
        const discovered: IndexedItem[] = [];
        const visited = new Set(startFolderIds);
        let frontier = [...visited];
        while (frontier.length > 0) {
            const nextFrontier: string[] = [];
            for (let i = 0; i < frontier.length; i += SCAN_CONCURRENCY) {
                const batch = frontier.slice(i, i + SCAN_CONCURRENCY);
                await Promise.all(batch.map(async parentId => {
                    for await (const children of this.listIndexPages(accessToken, { parentId })) {
                        for (const child of children) {
                            if (!child.id || !isVisibleDriveItem(child) || visited.has(child.id)) continue;
                            visited.add(child.id);
                            const isFolder = child.mimeType === FOLDER_MIME;
                            discovered.push({ id: child.id, parentId, isFolder });
                            if (isFolder && !skipFolder(child.id)) nextFrontier.push(child.id);
                        }
                    }
                }));
            }
            frontier = nextFrontier;
        }
        return discovered;
    }

    private async stageIndexPages(
        accessToken: string,
        scope: { corpora: 'user' } | { corpora: 'drive'; driveId: string },
        rootId: string,
    ): Promise<void> {
        for await (const files of this.listIndexPages(accessToken, scope)) {
            this.ctx.storage.transactionSync(() => {
                for (const file of files) {
                    if (!file.id || file.id === rootId || !isVisibleDriveItem(file)) continue;
                    this.putItem('seed_items', {
                        id: file.id,
                        parentId: file.parents?.[0] ?? null,
                        isFolder: file.mimeType === FOLDER_MIME,
                    }, 1);
                }
            });
        }
    }

    private async seed(configRootId: string, accessToken: string): Promise<void> {
        // Fetch startPageToken before scanning so any concurrent edits during
        // the scan are picked up on the next poll without gaps.
        const tokenRes = await fetchDriveJson<{ startPageToken?: string }>(
            'https://www.googleapis.com/drive/v3/changes/startPageToken?supportsAllDrives=true&fields=startPageToken',
            accessToken,
        );
        if (!tokenRes.ok || typeof tokenRes.data?.startPageToken !== 'string' || !tokenRes.data.startPageToken) {
            throw new StatusError(extractDriveError(tokenRes.data, 'Drive changes startPageToken failed'), tokenRes.ok ? 502 : tokenRes.status || 502);
        }
        const startPageToken = tokenRes.data.startPageToken;

        const rootRes = await fetchDriveJson<DriveChangeFile & { id?: string; driveId?: string }>(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(configRootId)}?supportsAllDrives=true&fields=id,mimeType,parents,trashed,driveId`,
            accessToken,
        );
        if (!rootRes.ok || !rootRes.data) {
            throw new StatusError(extractDriveError(rootRes.data, 'Drive root metadata failed'), rootRes.status || 502);
        }
        if (rootRes.data.trashed === true) {
            throw new StatusError('Configured ROOT_ID is trashed', 404);
        }
        if (rootRes.data.mimeType !== FOLDER_MIME) {
            throw new StatusError('Configured ROOT_ID is not a folder', 500);
        }
        const resolvedRootId = typeof rootRes.data.id === 'string' && rootRes.data.id ? rootRes.data.id : configRootId;
        const root: IndexedItem = { id: resolvedRootId, parentId: rootRes.data.parents?.[0] ?? null, isFolder: true };
        const nextEpoch = generateEpoch(this.epoch);
        // Stage pages in SQLite so larger accounts do not need to hold their
        // full file list in Worker memory. Publish the tree and cursor together.
        this.ctx.storage.sql.exec('DELETE FROM seed_items');
        let now: number;
        try {
            await this.stageIndexPages(accessToken, { corpora: 'user' }, root.id);
            if (rootRes.data.driveId) {
                try {
                    await this.stageIndexPages(accessToken, { corpora: 'drive', driveId: rootRes.data.driveId }, root.id);
                } catch (error) {
                    if (!(error instanceof StatusError) || (error.status !== 403 && error.status !== 404)) throw error;
                    // A user can access a shared-drive folder without being
                    // allowed to enumerate the shared drive itself.
                    const subtree = await this.scanSubtree([root.id], accessToken, () => false);
                    this.ctx.storage.transactionSync(() => {
                        for (const item of subtree) this.putItem('seed_items', item, 1);
                    });
                }
            }
            now = Date.now();
            this.ctx.storage.transactionSync(() => {
                this.putItem('seed_items', root, 1);
                this.ctx.storage.sql.exec('DELETE FROM items');
                this.ctx.storage.sql.exec('INSERT INTO items SELECT id, parent_id, is_folder, etag_gen FROM seed_items');
                this.setMeta('config_root_id', configRootId);
                this.setMeta('resolved_root_id', resolvedRootId);
                this.setMeta('index_scope', INDEX_SCOPE);
                this.setMeta('page_token', startPageToken);
                this.setMeta('epoch', nextEpoch);
                this.setMeta('gen_seq', '1');
                this.setMeta('last_poll_at', String(now));
                this.ctx.storage.sql.exec('DELETE FROM seed_items');
            });
        } catch (error) {
            this.ctx.storage.sql.exec('DELETE FROM seed_items');
            throw error;
        }

        this.configRootId = configRootId;
        this.resolvedRootId = resolvedRootId;
        this.indexScope = INDEX_SCOPE;
        this.pageToken = startPageToken;
        this.epoch = nextEpoch;
        this.genSeq = 1;
        this.rootEtagGen = 1;
        this.lastPollAt = now;
    }

    private async ensureSeeded(configRootId: string, accessToken: string): Promise<boolean> {
        this.loadFromStorage();
        if (this.indexScope !== INDEX_SCOPE || !this.pageToken || !this.resolvedRootId || this.configRootId !== configRootId) {
            await this.seed(configRootId, accessToken);
            return true;
        }
        return false;
    }

    private async pollChanges(
        configRootId: string,
        accessToken: string,
    ): Promise<{ reseeded: boolean; polled: boolean }> {
        let cursor = this.pageToken;
        let newStartPageToken = '';
        const allChanges: DriveChange[] = [];

        for (let page = 0; page < MAX_CHANGE_PAGES; page++) {
            const query = encodeQueryString({
                pageToken: cursor,
                spaces: 'drive',
                pageSize: '1000',
                includeItemsFromAllDrives: 'true',
                supportsAllDrives: 'true',
                includeRemoved: 'true',
                fields: CHANGES_FIELDS,
            });
            const res = await fetchDriveJson<{
                nextPageToken?: string;
                newStartPageToken?: string;
                changes?: DriveChange[];
            }>('https://www.googleapis.com/drive/v3/changes?' + query, accessToken);

            if (res.status === 400 || res.status === 410) {
                await this.seed(configRootId, accessToken);
                return { reseeded: true, polled: true };
            }
            if (!res.ok || !res.data) {
                throw new StatusError(extractDriveError(res.data, 'Drive changes.list failed'), res.status || 502);
            }
            if (Array.isArray(res.data.changes)) {
                allChanges.push(...res.data.changes);
            }
            if (typeof res.data.nextPageToken === 'string' && res.data.nextPageToken) {
                cursor = res.data.nextPageToken;
                continue;
            }
            if (typeof res.data.newStartPageToken === 'string' && res.data.newStartPageToken) {
                newStartPageToken = res.data.newStartPageToken;
                break;
            }
            await this.seed(configRootId, accessToken);
            return { reseeded: true, polled: true };
        }

        if (!newStartPageToken) {
            await this.seed(configRootId, accessToken);
            return { reseeded: true, polled: true };
        }

        const latestById = new Map<string, DriveChange>();
        for (const change of allChanges) {
            if (!change || typeof change.fileId !== 'string' || !change.fileId) continue;
            if (change.changeType && change.changeType !== 'file') continue;
            latestById.set(change.fileId, change);
        }

        const rootChange = latestById.get(this.resolvedRootId);
        if (rootChange && (rootChange.removed || !rootChange.file || rootChange.file.trashed === true || !isVisibleDriveItem(rootChange.file))) {
            await this.seed(configRootId, accessToken);
            return { reseeded: true, polled: true };
        }

        const removedIds = new Set<string>();
        const liveItems = new Map<string, IndexedItem>();
        const newFolders: string[] = [];
        const oldAncestors = new Set<string>();
        for (const [id, change] of latestById) {
            const existing = this.getItemRow(id);
            if (existing) this.collectAncestors(existing.parent_id, oldAncestors);

            const file = change.file;
            if (change.removed || !file || file.trashed === true || !isVisibleDriveItem(file)) {
                removedIds.add(id);
                continue;
            }
            const isFolder = file.mimeType === FOLDER_MIME;
            liveItems.set(id, { id, parentId: file.parents?.[0] ? this.normalizeId(file.parents[0]) : null, isFolder });
            if (isFolder && !existing?.is_folder) newFolders.push(id);
        }

        const pending = new Set(this.ctx.storage.sql.exec<{ id: string }>('SELECT id FROM pending_folders').toArray().map(row => row.id));
        for (const id of newFolders) pending.add(id);
        const membership = new Map([[this.resolvedRootId, true]]);
        const needsScan = new Set([...pending].filter(id => this.folderInRoot(id, membership, folderId => {
            if (removedIds.has(folderId)) return null;
            const changed = liveItems.get(folderId);
            if (changed) return changed.isFolder ? changed.parentId : null;
            const row = this.getItemRow(folderId);
            return row?.is_folder ? row.parent_id : null;
        })));
        // Defer discovery of previously unseen descendants until the folder is
        // reachable from ROOT_ID. Known subtrees retain their relationships.
        const scannedChildren = await this.scanSubtree([...needsScan], accessToken,
            id => !pending.has(id) && Boolean(this.getItemRow(id)?.is_folder));
        const now = Date.now();
        this.ctx.storage.transactionSync(() => {
            const nextGen = this.genSeq + 1;
            for (const item of scannedChildren) this.putItem('items', item, nextGen);
            for (const item of liveItems.values()) this.putItem('items', item, nextGen);
            for (const id of newFolders) {
                if (!needsScan.has(id)) this.ctx.storage.sql.exec('INSERT OR IGNORE INTO pending_folders (id) VALUES (?)', id);
            }
            for (const id of needsScan) this.ctx.storage.sql.exec('DELETE FROM pending_folders WHERE id = ?', id);

            // Apply reparenting before deleting subtrees so a surviving folder
            // that moved away keeps the descendants that had no change record.
            for (const id of removedIds) {
                if (this.getItemRow(id)) this.deleteSubtree(id);
            }

            const newAncestors = new Set<string>();
            for (const item of [...scannedChildren, ...liveItems.values()]) {
                this.collectAncestors(item.isFolder ? item.id : item.parentId, newAncestors);
            }
            for (const id of oldAncestors) newAncestors.add(id);
            this.bumpTargets(newAncestors);
            this.setMeta('page_token', newStartPageToken);
            this.setMeta('last_poll_at', String(now));
            this.pageToken = newStartPageToken;
            this.lastPollAt = now;
        });

        return { reseeded: false, polled: true };
    }

    private applyMutation(configRootId: string, mutation: SyncMutation): { initialized: boolean } {
        this.loadFromStorage();
        if (this.indexScope !== INDEX_SCOPE || !this.pageToken || !this.resolvedRootId || this.configRootId !== configRootId) {
            return { initialized: false };
        }

        this.ctx.storage.transactionSync(() => {
            const bubbleTargets = new Set<string>();
            const nextGenCandidate = this.genSeq + 1;

            switch (mutation.type) {
                case 'upsert': {
                    const id = this.normalizeId(mutation.id);
                    const parentId = this.normalizeId(mutation.parentId);
                    const existing = this.getItemRow(id);
                    if (existing) this.collectAncestors(existing.parent_id, bubbleTargets);
                    const parentRow = this.getItemRow(parentId);
                    if (parentRow?.is_folder) {
                        this.putItem('items', { id, parentId, isFolder: mutation.isFolder }, nextGenCandidate);
                        if (mutation.isFolder) bubbleTargets.add(id);
                        this.collectAncestors(parentId, bubbleTargets);
                    }
                    break;
                }
                case 'upsert_tree': {
                    const parentId = this.normalizeId(mutation.parentId);
                    if (mutation.replacedId) {
                        const replacedId = this.normalizeId(mutation.replacedId);
                        const repRow = this.getItemRow(replacedId);
                        if (repRow) this.collectAncestors(repRow.parent_id, bubbleTargets);
                        this.deleteSubtree(replacedId);
                    }
                    if (this.getItemRow(parentId)?.is_folder) {
                        for (const item of mutation.items) {
                            const itemId = this.normalizeId(item.id);
                            const itemParentId = this.normalizeId(item.parentId);
                            this.putItem('items', { id: itemId, parentId: itemParentId, isFolder: item.isFolder }, nextGenCandidate);
                            if (item.isFolder && itemParentId === parentId) {
                                bubbleTargets.add(itemId);
                            }
                        }
                        this.collectAncestors(parentId, bubbleTargets);
                    }
                    break;
                }
                case 'touch': {
                    const id = this.normalizeId(mutation.id);
                    const existing = this.getItemRow(id);
                    if (mutation.isFolder) {
                        if (existing?.is_folder || id === this.resolvedRootId) {
                            bubbleTargets.add(id);
                            this.collectAncestors(existing?.parent_id, bubbleTargets);
                        } else if (mutation.parentId) {
                            this.collectAncestors(this.normalizeId(mutation.parentId), bubbleTargets);
                        }
                    } else {
                        const pid = existing?.parent_id ?? (mutation.parentId ? this.normalizeId(mutation.parentId) : null);
                        if (pid) {
                            this.collectAncestors(pid, bubbleTargets);
                            if (!existing && this.getItemRow(pid)?.is_folder) {
                                this.ctx.storage.sql.exec(
                                    'INSERT OR IGNORE INTO items (id, parent_id, is_folder, etag_gen) VALUES (?, ?, 0, 0)',
                                    id,
                                    pid,
                                );
                            }
                        }
                    }
                    break;
                }
                case 'delete': {
                    const id = this.normalizeId(mutation.id);
                    if (id === this.resolvedRootId) break;
                    const existing = this.getItemRow(id);
                    const pid = existing?.parent_id ?? (mutation.parentId ? this.normalizeId(mutation.parentId) : null);
                    if (pid) this.collectAncestors(pid, bubbleTargets);
                    this.deleteSubtree(id);
                    break;
                }
                case 'move': {
                    const id = this.normalizeId(mutation.id);
                    const newParentId = this.normalizeId(mutation.newParentId);
                    if (mutation.replacedId) {
                        const replacedId = this.normalizeId(mutation.replacedId);
                        const repRow = this.getItemRow(replacedId);
                        if (repRow) this.collectAncestors(repRow.parent_id, bubbleTargets);
                        this.deleteSubtree(replacedId);
                    }
                    const existing = this.getItemRow(id);
                    const oldParentId = existing?.parent_id ?? (mutation.oldParentId ? this.normalizeId(mutation.oldParentId) : null);
                    if (oldParentId) this.collectAncestors(oldParentId, bubbleTargets);
                    if (this.getItemRow(newParentId)?.is_folder) {
                        this.putItem('items', { id, parentId: newParentId, isFolder: mutation.isFolder }, nextGenCandidate);
                        if (mutation.isFolder) bubbleTargets.add(id);
                        this.collectAncestors(newParentId, bubbleTargets);
                    }
                    break;
                }
            }

            this.bumpTargets(bubbleTargets);
        });

        return { initialized: true };
    }

    private async handle(request: Request): Promise<Response> {
        if (request.method !== 'POST') {
            return new Response('Method Not Allowed', { status: 405 });
        }
        const { pathname } = new URL(request.url);
        try {
            switch (pathname) {
                case '/poll': {
                    const body = await request.json<{ rootId: string; accessToken: string; force?: boolean }>();
                    let reseeded = await this.ensureSeeded(body.rootId, body.accessToken);
                    let polled = reseeded;
                    if (!reseeded && (body.force || Date.now() - this.lastPollAt >= SYNC_POLL_INTERVAL_MS)) {
                        const result = await this.pollChanges(body.rootId, body.accessToken);
                        reseeded = result.reseeded;
                        polled = result.polled;
                    }
                    return jsonResponse({
                        epoch: this.epoch,
                        rootId: this.resolvedRootId,
                        rootGen: this.rootEtagGen,
                        rootEtag: folderEtag(this.resolvedRootId, this.epoch, this.rootEtagGen),
                        reseeded,
                        polled,
                    });
                }
                case '/generations': {
                    const body = await request.json<{ rootId: string; accessToken: string; ids: string[]; poll?: boolean }>();
                    const reseeded = await this.ensureSeeded(body.rootId, body.accessToken);
                    if (!reseeded && body.poll && Date.now() - this.lastPollAt >= SYNC_POLL_INTERVAL_MS) {
                        await this.pollChanges(body.rootId, body.accessToken);
                    }
                    const generations: Record<string, number> = Object.create(null);
                    const membership = new Map([[this.resolvedRootId, true]]);
                    for (const rawId of body.ids) {
                        const id = this.normalizeId(rawId);
                        const row = this.getItemRow(id);
                        if (row?.is_folder && this.folderInRoot(id, membership)) {
                            generations[rawId] = row.etag_gen;
                        }
                    }
                    return jsonResponse({
                        epoch: this.epoch,
                        rootId: this.resolvedRootId,
                        rootGen: this.rootEtagGen,
                        generations,
                    });
                }
                case '/mutate': {
                    const body = await request.json<{ rootId: string; mutation: SyncMutation }>();
                    const result = this.applyMutation(body.rootId, body.mutation);
                    return jsonResponse({
                        ...result,
                        ...(result.initialized ? {
                            epoch: this.epoch,
                            rootId: this.resolvedRootId,
                            rootGen: this.rootEtagGen,
                        } : {}),
                    });
                }
                default:
                    return new Response('Not Found', { status: 404 });
            }
        } catch (error) {
            const status = errorStatus(error);
            const message = error instanceof Error ? error.message : String(error);
            return jsonResponse({ error: message }, status);
        }
    }
}
