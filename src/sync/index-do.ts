import { DurableObject } from 'cloudflare:workers';
import { resolveConfig } from '../config';
import { DriveOAuthError, getAccessToken, invalidateAccessToken } from '../drive/oauth';
import { FOLDER_MIME, PROPERTY_FIELDS, SYNC_FILE_FIELDS, type DriveResource, isVisibleDriveItem } from '../drive/types';
import { errorStatus } from '../http';
import { type SearchPathInput, type SearchPath, type CopyMetadata, type IndexedCopyItem, type IndexedPathItem, MAX_FOLDER_COPY_ITEMS, type SyncFile, type SyncMutation, folderEtag } from './types';

export const SYNC_POLL_INTERVAL_MS = 150_000;
export const SYNC_MAX_AGE_MS = 300_000;
export const SYNC_IDLE_MS = 600_000;

const ALARM_REQUEST_LIMIT = 8;
const ALARM_TIME_MS = 10_000;
const DRIVE_TIMEOUT_MS = 8000;
const RETRY_MAX_MS = 300_000;
const MUTATION_HISTORY_MS = 24 * 60 * 60 * 1000;
const DRIVE = 'https://www.googleapis.com/drive/v3/';
const STATE_KEY = 'path_index_v2';

interface ItemRow extends Record<string, SqlStorageValue> {
    id: string;
    parent_id: string | null;
    name: string;
    mime_type: string;
    version: string;
    trashed: number;
    explicitly_trashed: number;
    etag_gen: number;
}

type ItemWriteRow = ItemRow & { copy_metadata: string | null };

interface SnapshotState {
    rootId: string | null;
    rootMetadata: DriveResource | null;
    epoch: string;
    generation: number;
    rootGen: number;
    localSeq: number;
    cursor: string | null;
    publishedAt: number;
    activeUntil: number;
    dueAt: number | null;
    job: RefreshJob | null;
    issue: { status: number; message: string } | null;
}

interface RefreshJob {
    rootMetadata?: DriveResource;
    kind: 'seed' | 'changes';
    phase: 'start' | 'root' | 'list' | 'changes' | 'verify';
    rootId: string | null;
    cursor: string | null;
    listPage: string | null;
    retries: number;
    pages: number;
    startedAt: number;
}

interface DrivePayload {
    error?: { error?: string; errors?: Array<{ reason?: string; location?: string }> };
    startPageToken?: string;
    nextPageToken?: string;
    newStartPageToken?: string;
    incompleteSearch?: boolean;
    files?: SyncFile[];
    changes?: Array<{ changeType?: string; fileId?: string; removed?: boolean; file?: SyncFile }>;
}

interface Budget {
    remaining: number;
    deadline: number;
    refreshedToken: boolean;
}

const PATH_COLUMNS = 'id, parent_id, name, mime_type, version, trashed, explicitly_trashed, etag_gen';
const ITEM_COLUMNS = `${PATH_COLUMNS}, copy_metadata`;
const ITEM_VALUES = '?, ?, ?, ?, ?, ?, ?, ?, ?';
const ITEM_UPDATE = `
    parent_id = excluded.parent_id, name = excluded.name, mime_type = excluded.mime_type,
    version = excluded.version, trashed = excluded.trashed, explicitly_trashed = excluded.explicitly_trashed,
    copy_metadata = excluded.copy_metadata
`;
const REQUIRED_COLUMNS = `
    id TEXT PRIMARY KEY,
    parent_id TEXT,
    name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    version TEXT NOT NULL,
    trashed INTEGER NOT NULL,
    explicitly_trashed INTEGER NOT NULL,
    etag_gen INTEGER NOT NULL,
    copy_metadata TEXT
`;

class DriveFailure extends Error {
    constructor(
        readonly status: number,
        readonly reason: string,
        readonly retryable: boolean,
        readonly retryAfter = 0,
        readonly location?: string,
    ) {
        super(`Drive index request failed (${status} ${reason})`);
    }
}

class YieldAlarm extends Error {}

function retryAfterMs(value: string | null): number {
    if (!value) return 0;
    if (/^\d+$/.test(value)) {
        const milliseconds = Number(value) * 1000;
        return Number.isSafeInteger(milliseconds) ? milliseconds : 0;
    }
    return Math.max(0, (Date.parse(value) || 0) - Date.now());
}

function fileVersion(value: SyncFile['version']): string | null {
    const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
    return typeof text === 'string' && /^\d{1,19}$/.test(text) ? text.padStart(19, '0') : null;
}

function indexItem(file: SyncFile, rootId: string | null): ItemWriteRow | null {
    const version = fileVersion(file.version);
    if (!file.id || typeof file.name !== 'string' || !file.mimeType || version === null
        || typeof file.trashed !== 'boolean' || typeof file.explicitlyTrashed !== 'boolean') return null;
    const parent = file.parents?.[0] ?? null;
    const { modifiedTime, description, starred, folderColorRgb, appProperties } = file;
    const properties = appProperties && Object.keys(appProperties).length > 0 ? appProperties : undefined;
    const metadata = JSON.stringify(file.mimeType === FOLDER_MIME
        ? { modifiedTime, description, starred, folderColorRgb, appProperties: properties }
        : { appProperties: properties });
    return {
        id: file.id,
        parent_id: parent === 'root' && rootId ? rootId : parent,
        name: file.name,
        mime_type: file.mimeType,
        version,
        trashed: Number(file.trashed === true),
        explicitly_trashed: Number(file.explicitlyTrashed === true),
        etag_gen: 1,
        copy_metadata: metadata === '{}' ? null : metadata,
    };
}

function pathItem(row: ItemRow): IndexedPathItem {
    return { id: row.id, name: row.name, mimeType: row.mime_type, parentId: row.parent_id };
}

/** Durable Drive refresh checkpoints and the published SQLite view for the account. */
export class SyncIndex extends DurableObject<Env> {
    private readonly config: ReturnType<typeof resolveConfig>;
    private running = false;
    private alarmUpdates: Promise<unknown> = Promise.resolve();

    constructor(ctx: DurableObjectState, env: Env) {
        super(ctx, env);
        this.config = resolveConfig(env);
        this.ctx.storage.sql.exec(`
            CREATE TABLE IF NOT EXISTS sync_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS path_items (${REQUIRED_COLUMNS});
            CREATE INDEX IF NOT EXISTS path_items_children ON path_items(parent_id, name);
            CREATE TABLE IF NOT EXISTS path_seed (${REQUIRED_COLUMNS});
            CREATE TABLE IF NOT EXISTS path_delta (
                ${REQUIRED_COLUMNS}, removed INTEGER NOT NULL, checked_seq INTEGER, verified INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS path_changed_ids (id TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS path_local (id TEXT PRIMARY KEY, seq INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS path_mutations (id TEXT PRIMARY KEY, committed_at INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS path_mutations_committed ON path_mutations(committed_at);
        `);
    }

    private state(): SnapshotState {
        const row = this.ctx.storage.sql.exec<{ value: string }>(
            'SELECT value FROM sync_meta WHERE key = ?', STATE_KEY,
        ).toArray()[0];
        if (row) return JSON.parse(row.value) as SnapshotState;
        return {
            rootId: null, rootMetadata: null, epoch: '', generation: 1, rootGen: 1, localSeq: 0, cursor: null,
            publishedAt: 0, activeUntil: 0, dueAt: null, job: null, issue: null,
        };
    }

    private save(state: SnapshotState): void {
        this.ctx.storage.sql.exec('INSERT OR REPLACE INTO sync_meta(key, value) VALUES (?, ?)', STATE_KEY, JSON.stringify(state));
    }

    private item(id: string | null): ItemRow | undefined {
        if (id === null) return undefined;
        return this.ctx.storage.sql.exec<ItemRow>(`SELECT ${PATH_COLUMNS} FROM path_items WHERE id = ?`, id).toArray()[0];
    }

    private put(table: 'path_items' | 'path_seed', row: ItemWriteRow): void {
        this.ctx.storage.sql.exec(
            `INSERT INTO ${table} (${ITEM_COLUMNS}) VALUES (${ITEM_VALUES}) ON CONFLICT(id) DO UPDATE SET ${ITEM_UPDATE}
             WHERE excluded.version >= ${table}.version`,
            row.id, row.parent_id, row.name, row.mime_type, row.version, row.trashed, row.explicitly_trashed, row.etag_gen,
            row.copy_metadata,
        );
    }

    private stage(id: string, row: ItemWriteRow | null, checkedSeq: number | null = null): void {
        this.ctx.storage.sql.exec(`
            INSERT INTO path_delta (${ITEM_COLUMNS}, removed, checked_seq, verified)
            VALUES (${ITEM_VALUES}, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET ${ITEM_UPDATE}, removed = excluded.removed,
                checked_seq = excluded.checked_seq, verified = excluded.verified
            WHERE excluded.verified OR excluded.removed OR path_delta.removed OR excluded.version >= path_delta.version
        `, id, row?.parent_id ?? null, row?.name ?? '', row?.mime_type ?? '', row?.version ?? '',
        row?.trashed ?? 0, row?.explicitly_trashed ?? 0, row?.etag_gen ?? 1, row?.copy_metadata ?? null,
        Number(row === null), checkedSeq, Number(checkedSeq !== null));
    }

    private fresh(state: SnapshotState, now: number): boolean {
        return state.cursor !== null && now - state.publishedAt < SYNC_MAX_AGE_MS;
    }

    private activate(state: SnapshotState, force = false): boolean {
        const now = Date.now();
        const previousActiveUntil = state.activeUntil;
        const previousDueAt = state.dueAt;
        state.activeUntil = Math.ceil((now + SYNC_IDLE_MS) / 30_000) * 30_000;
        if (!state.job && (force || !this.fresh(state, now))) {
            if (state.issue === null) state.dueAt = Math.min(state.dueAt ?? now, now);
        } else if (state.dueAt === null) {
            state.dueAt = state.publishedAt + SYNC_POLL_INTERVAL_MS;
        }
        return state.activeUntil !== previousActiveUntil || state.dueAt !== previousDueAt;
    }

    private schedule(): Promise<unknown> {
        const update = this.alarmUpdates.then(async () => {
            if (this.running) return;
            const state = this.state();
            if (state.dueAt === null || ((!state.job || state.issue) && Date.now() >= state.activeUntil)) return;
            const due = state.dueAt;
            const previous = await this.ctx.storage.getAlarm();
            if (!this.running && previous !== due) await this.ctx.storage.setAlarm(due);
        });
        this.alarmUpdates = update.catch(() => undefined);
        return update;
    }

    private startJob(state: SnapshotState, reseed = false): void {
        this.ctx.storage.sql.exec('DELETE FROM path_delta; DELETE FROM path_seed');
        const kind = !reseed && state.cursor ? 'changes' : 'seed';
        state.job = {
            kind, phase: kind === 'seed' ? 'start' : 'changes',
            rootId: state.rootId, cursor: state.cursor, listPage: null,
            retries: 0, pages: 0, startedAt: Date.now(),
        };
        state.dueAt = Date.now();
        this.save(state);
    }

    private async drive<T extends DrivePayload | SyncFile>(path: string, params: Record<string, string>, budget: Budget): Promise<T> {
        if (budget.remaining <= 0 || Date.now() >= budget.deadline) throw new YieldAlarm();
        const getToken = async () => {
            try {
                return await getAccessToken(this.config, {
                    timeoutMs: DRIVE_TIMEOUT_MS,
                    onFetch: () => {
                        if (budget.remaining <= 0 || Date.now() >= budget.deadline) throw new YieldAlarm();
                        budget.remaining--;
                    },
                });
            } catch (error) {
                if (error instanceof YieldAlarm) throw error;
                const status = errorStatus(error);
                const retryable = status === 429 || status >= 500;
                const retryAfter = error instanceof DriveOAuthError ? retryAfterMs(error.retryAfter) : 0;
                throw new DriveFailure(status, 'oauth', retryable, retryAfter);
            }
        };
        for (let attempt = 0; attempt < 2; attempt++) {
            const token = await getToken();
            if (budget.remaining <= 0 || Date.now() >= budget.deadline) throw new YieldAlarm();
            budget.remaining--;
            let response: Response;
            try {
                response = await fetch(DRIVE + path + '?' + new URLSearchParams(params), {
                    headers: { Authorization: 'Bearer ' + token },
                    signal: AbortSignal.timeout(DRIVE_TIMEOUT_MS),
                });
            } catch (error) {
                if (error instanceof DriveFailure) throw error;
                throw new DriveFailure(502, 'transport', true);
            }
            if (response.status === 401 && !budget.refreshedToken) {
                await response.body?.cancel();
                invalidateAccessToken(this.config);
                budget.refreshedToken = true;
                continue;
            }
            const payload = await response.json<T>().catch(() => null);
            if (response.ok && payload) return payload;
            const details = (payload as DrivePayload | null)?.error?.errors?.[0];
            const reason = details?.reason ?? 'unknown';
            const status = response.ok ? 502 : response.status;
            const retryable = status === 429 || status >= 500
                || (status === 403 && ['rateLimitExceeded', 'userRateLimitExceeded'].includes(reason));
            throw new DriveFailure(status, reason, retryable, retryAfterMs(response.headers.get('Retry-After')), details?.location);
        }
        throw new DriveFailure(401, 'credentials', false);
    }

    private checkpoint(job: RefreshJob, mutate: () => void = () => undefined): void {
        this.ctx.storage.transactionSync(() => {
            const state = this.state();
            mutate();
            job.retries = 0;
            state.job = job;
            state.dueAt = Date.now();
            state.issue = null;
            this.save(state);
        });
    }

    private async seedPage(job: RefreshJob, budget: Budget): Promise<void> {
        if (job.phase === 'start') {
            const result = await this.drive<DrivePayload>('changes/startPageToken', { fields: 'startPageToken' }, budget);
            if (!result.startPageToken) throw new DriveFailure(502, 'missing-start-token', true);
            job.cursor = result.startPageToken;
            job.phase = 'root';
            this.checkpoint(job);
        } else if (job.phase === 'root') {
            const file = await this.drive<SyncFile>('files/root', { fields: `${PROPERTY_FIELDS},trashed,explicitlyTrashed` }, budget);
            const row = indexItem(file, file.id);
            if (!row) throw new DriveFailure(502, 'invalid-root', true);
            if (row.mime_type !== FOLDER_MIME) throw new DriveFailure(422, 'root-not-folder', false);
            job.rootId = row.id;
            job.rootMetadata = file as DriveResource;
            job.phase = 'list';
            this.checkpoint(job);
        } else {
            let page: DrivePayload;
            try {
                page = await this.drive<DrivePayload>('files', {
                    corpora: 'user', spaces: 'drive', pageSize: '1000',
                    fields: `nextPageToken,incompleteSearch,files(${SYNC_FILE_FIELDS})`,
                    ...(job.listPage ? { pageToken: job.listPage } : {}),
                }, budget);
            } catch (error) {
                if (job.listPage && error instanceof DriveFailure && error.status === 400 && error.location === 'pageToken') {
                    this.ctx.storage.transactionSync(() => this.startJob(this.state(), true));
                    return;
                }
                throw error;
            }
            if (page.incompleteSearch || (page.files !== undefined && !Array.isArray(page.files))) {
                throw new DriveFailure(502, 'incomplete-file-list', true);
            }
            job.listPage = page.nextPageToken ?? null;
            job.pages++;
            if (!job.listPage) job.phase = 'changes';
            this.checkpoint(job, () => {
                for (const file of page.files ?? []) {
                    if (file.id === job.rootId || !isVisibleDriveItem(file)) continue;
                    const row = indexItem(file, job.rootId);
                    if (!row) throw new DriveFailure(502, 'invalid-index-item', true);
                    this.put('path_seed', row);
                }
            });
        }
    }

    private async changesPage(job: RefreshJob, budget: Budget): Promise<void> {
        let page: DrivePayload;
        try {
            page = await this.drive<DrivePayload>('changes', {
                pageToken: job.cursor ?? '', pageSize: '1000', spaces: 'drive', includeRemoved: 'true',
                fields: `nextPageToken,newStartPageToken,changes(changeType,fileId,removed,file(${SYNC_FILE_FIELDS}))`,
            }, budget);
        } catch (error) {
            if (error instanceof DriveFailure && (error.status === 410 || (error.status === 400 && error.location === 'pageToken'))) {
                this.ctx.storage.transactionSync(() => this.startJob(this.state(), true));
                return;
            }
            throw error;
        }
        if ((!page.nextPageToken && !page.newStartPageToken) || (page.changes !== undefined && !Array.isArray(page.changes))) {
            throw new DriveFailure(502, 'invalid-change-page', true);
        }
        if (page.changes?.some(change => change.fileId === job.rootId
            && (change.removed || !change.file || change.file.trashed || change.file.mimeType !== FOLDER_MIME))) {
            this.ctx.storage.transactionSync(() => this.startJob(this.state(), true));
            return;
        }
        job.cursor = page.nextPageToken ?? page.newStartPageToken!;
        job.pages++;
        if (!page.nextPageToken) job.phase = 'verify';
        this.checkpoint(job, () => {
            for (const change of page.changes ?? []) {
                if ((change.changeType && change.changeType !== 'file') || !change.fileId) continue;
                const file = change.file;
                if (change.fileId === job.rootId) {
                    if (file && (!job.rootMetadata || (fileVersion(file.version) ?? '') > (fileVersion(job.rootMetadata.version) ?? ''))) {
                        job.rootMetadata = { ...file, id: change.fileId } as DriveResource;
                    }
                    continue;
                }
                if (change.removed || (file && !isVisibleDriveItem(file))) {
                    this.stage(change.fileId, null);
                    continue;
                }
                const row = file && indexItem({ ...file, id: change.fileId }, job.rootId);
                if (!row) throw new DriveFailure(502, 'invalid-change-item', true);
                this.stage(change.fileId, row);
            }
        });
    }

    private needVerification(job: RefreshJob): { id: string; seq: number } | undefined {
        return this.ctx.storage.sql.exec<{ id: string; seq: number }>(`
            SELECT l.id, l.seq FROM path_local l
            LEFT JOIN path_delta d ON d.id = l.id
            LEFT JOIN path_seed s ON s.id = l.id
            WHERE (
                (d.removed = 1 OR d.verified = 1) AND (d.checked_seq IS NULL OR d.checked_seq <> l.seq)
                OR (? AND s.id IS NULL AND d.id IS NULL)
            ) LIMIT 1
        `, Number(job.kind === 'seed')).toArray()[0];
    }

    private async verifyOne(job: RefreshJob, entry: { id: string; seq: number }, budget: Budget): Promise<void> {
        let row: ItemWriteRow | null = null;
        try {
            const file = await this.drive<SyncFile>('files/' + encodeURIComponent(entry.id), { fields: SYNC_FILE_FIELDS }, budget);
            if (isVisibleDriveItem(file)) {
                row = indexItem(file, job.rootId);
                if (!row) throw new DriveFailure(502, 'invalid-conflict-item', true);
            }
        } catch (error) {
            if (!(error instanceof DriveFailure) || error.status !== 404) throw error;
        }
        this.checkpoint(job, () => {
            const current = this.ctx.storage.sql.exec<{ seq: number }>('SELECT seq FROM path_local WHERE id = ?', entry.id).toArray()[0];
            if (current?.seq === entry.seq) this.stage(entry.id, row, entry.seq);
        });
    }

    private collectAncestors(
        item: ItemRow | undefined,
        rootId: string,
        affected: Set<string>,
        visitedFolders: Set<string>,
    ): void {
        if (!item || item.trashed || item.explicitly_trashed) return;
        let id = item.mime_type === FOLDER_MIME ? item.id : item.parent_id;
        while (id) {
            if (id === rootId || id === 'root') {
                affected.add(rootId);
                break;
            }
            if (visitedFolders.has(id)) break;
            const row = this.item(id);
            if (!row || row.mime_type !== FOLDER_MIME || row.trashed || row.explicitly_trashed) break;
            affected.add(id);
            visitedFolders.add(id);
            id = row.parent_id;
        }
    }

    private bump(state: SnapshotState, affected: Set<string>): void {
        if (!affected.size) return;
        state.generation++;
        for (const id of affected) {
            if (id === state.rootId || id === 'root') {
                state.rootGen = state.generation;
                continue;
            }
            this.ctx.storage.sql.exec('UPDATE path_items SET etag_gen = ? WHERE id = ?', state.generation, id);
        }
    }

    private applyStaged(table: 'path_items' | 'path_seed', rootId: string, state: SnapshotState, rootChanged = false): void {
        const sql = this.ctx.storage.sql;
        const affected = new Set<string>();
        const incremental = table === 'path_items';
        if (incremental) {
            // Keep the exact write set so an equal-version feed entry does not
            // invalidate the generations already published by a local write.
            sql.exec(`
                DELETE FROM path_changed_ids;
                INSERT INTO path_changed_ids
                SELECT d.id FROM path_delta d LEFT JOIN path_items i ON i.id = d.id
                WHERE (d.removed = 1 AND i.id IS NOT NULL) OR (d.removed = 0 AND (
                    i.id IS NULL OR d.version > i.version OR (
                        d.version = i.version AND (d.parent_id IS NOT i.parent_id OR d.name <> i.name
                            OR d.mime_type <> i.mime_type OR d.trashed <> i.trashed
                            OR d.explicitly_trashed <> i.explicitly_trashed)
                    )
                ));
            `);
            const visitedFolders = new Set<string>();
            for (const row of sql.exec<ItemRow>(`SELECT ${PATH_COLUMNS} FROM path_items WHERE id IN (SELECT id FROM path_changed_ids)`)) {
                this.collectAncestors(row, rootId, affected, visitedFolders);
            }
        }
        sql.exec(`
            INSERT INTO ${table} (${ITEM_COLUMNS})
            SELECT ${ITEM_COLUMNS.split(', ').map(column => 'd.' + column).join(', ')} FROM path_delta d
            LEFT JOIN path_local l ON l.id = d.id
            LEFT JOIN path_items published ON published.id = l.id
            WHERE d.removed = 0 AND (l.id IS NULL OR d.version >= published.version)
            ON CONFLICT(id) DO UPDATE SET ${ITEM_UPDATE}
            WHERE excluded.version >= ${table}.version
        `);
        sql.exec(`DELETE FROM ${table} WHERE id IN (SELECT id FROM path_delta WHERE removed = 1)`);
        if (incremental) {
            const visitedFolders = new Set<string>();
            for (const row of sql.exec<ItemRow>(`SELECT ${PATH_COLUMNS} FROM path_items WHERE id IN (SELECT id FROM path_changed_ids)`)) {
                this.collectAncestors(row, rootId, affected, visitedFolders);
            }
            if (rootChanged) affected.add(rootId);
            this.bump(state, affected);
            sql.exec('DELETE FROM path_changed_ids');
        }
    }

    private publish(job: RefreshJob): void {
        const now = Date.now();
        let previousAgeMs: number | null = null;
        this.ctx.storage.transactionSync(() => {
            const state = this.state();
            previousAgeMs = state.cursor === null ? null : now - state.publishedAt;
            const rootId = job.rootId!;
            const rootVersion = fileVersion(job.rootMetadata?.version);
            const previousVersion = state.rootId === rootId ? fileVersion(state.rootMetadata?.version) : null;
            const rootChanged = rootVersion !== null && (previousVersion === null || rootVersion > previousVersion);
            if (job.kind === 'seed') {
                this.applyStaged('path_seed', rootId, state);
                this.ctx.storage.sql.exec(`
                    INSERT INTO path_seed (${ITEM_COLUMNS})
                    SELECT ${ITEM_COLUMNS.split(', ').map(column => 'i.' + column).join(', ')} FROM path_items i
                    JOIN path_local l ON l.id = i.id
                    LEFT JOIN path_delta d ON d.id = i.id
                    WHERE d.removed IS NULL OR d.removed = 0
                    ON CONFLICT(id) DO UPDATE SET ${ITEM_UPDATE}
                    WHERE excluded.version > path_seed.version
                `);
                this.ctx.storage.sql.exec(`
                    DELETE FROM path_items;
                    INSERT INTO path_items (${ITEM_COLUMNS})
                    SELECT id, parent_id, name, mime_type, version, trashed, explicitly_trashed, 1, copy_metadata FROM path_seed;
                `);
                state.epoch = Array.from(crypto.getRandomValues(new Uint8Array(4)), byte => byte.toString(16).padStart(2, '0')).join('');
                state.generation = 1;
                state.rootGen = 1;
            } else {
                this.applyStaged('path_items', rootId, state, rootChanged);
            }
            this.ctx.storage.sql.exec(`
                DELETE FROM path_local WHERE id IN (
                    SELECT l.id FROM path_local l JOIN path_delta d ON d.id = l.id
                    LEFT JOIN path_items i ON i.id = l.id
                    WHERE (d.removed = 1 AND d.checked_seq = l.seq) OR (d.verified = 0 AND d.removed = 0 AND i.version <= d.version)
                );
                DELETE FROM path_seed;
                DELETE FROM path_delta;
            `);
            this.ctx.storage.sql.exec('DELETE FROM path_mutations WHERE committed_at < ?', now - MUTATION_HISTORY_MS);
            if (job.rootMetadata && (rootChanged || rootVersion === previousVersion)) {
                state.rootMetadata = {
                    ...job.rootMetadata,
                    capabilities: job.rootMetadata.capabilities ?? state.rootMetadata?.capabilities,
                };
            }
            Object.assign(state, {
                rootId,
                cursor: job.cursor, publishedAt: now, dueAt: now + SYNC_POLL_INTERVAL_MS, job: null, issue: null,
            });
            this.save(state);
        });
        console.info('Drive index refresh completed', { type: job.kind, pages: job.pages, durationMs: now - job.startedAt, previousAgeMs });
    }

    async alarm(): Promise<void> {
        if (this.running) return;
        this.running = true;
        const started = Date.now();
        try {
            const state = this.state();
            if (state.dueAt === null || ((!state.job || state.issue) && started >= state.activeUntil) || started < state.dueAt) return;
            // Leave a watchdog before any remote work so a crash can resume a
            // checkpoint even if the end of this invocation is never reached.
            await this.ctx.storage.setAlarm(started + 30_000);
            if (!state.job) this.ctx.storage.transactionSync(() => this.startJob(this.state()));
            const budget: Budget = { remaining: ALARM_REQUEST_LIMIT, deadline: started + ALARM_TIME_MS, refreshedToken: false };
            while (budget.remaining > 0 && Date.now() < budget.deadline) {
                const job = this.state().job;
                if (!job) break;
                if (job.phase === 'verify') {
                    const target = this.needVerification(job);
                    if (!target) {
                        this.publish(job);
                        break;
                    }
                    await this.verifyOne(job, target, budget);
                } else if (job.phase === 'changes') {
                    await this.changesPage(job, budget);
                } else {
                    await this.seedPage(job, budget);
                }
            }
        } catch (error) {
            if (!(error instanceof YieldAlarm)) {
                const failure = error instanceof DriveFailure ? error : new DriveFailure(502, 'refresh', true);
                const state = this.state();
                const retries = state.job ? ++state.job.retries : 1;
                const base = Math.min(RETRY_MAX_MS, 1000 * 2 ** Math.min(retries - 1, 9));
                const pause = Math.max(failure.retryAfter, Math.min(RETRY_MAX_MS, base + Math.floor(base * Math.random() / 2)));
                state.dueAt = Date.now() + (failure.retryable ? pause : SYNC_POLL_INTERVAL_MS);
                if (!failure.retryable) {
                    const status = failure.status === 404 ? 404 : failure.status === 422 ? 500 : 502;
                    state.issue = { status, message: status === 404 ? 'Drive mount not found' : failure.message };
                    if (state.job?.phase === 'root') state.job = null;
                }
                this.save(state);
                console.warn('Drive index refresh failed', { status: failure.status, reason: failure.reason, retries });
            }
        } finally {
            this.running = false;
            await this.schedule();
        }
    }

    private applyLocal(state: SnapshotState, mutation: SyncMutation, operationId?: string): boolean {
        if (operationId && this.ctx.storage.sql.exec('SELECT id FROM path_mutations WHERE id = ?', operationId).toArray().length) {
            return false;
        }
        const rootId = state.rootId ?? state.job?.rootId ?? 'root';
        const affected = new Set<string>();
        const visitedFolders = new Set<string>();
        const accepted: ItemWriteRow[] = [];
        let needsRefresh = Boolean(mutation.invalidate?.length);
        for (const file of mutation.items) {
            const row = indexItem(file, rootId);
            if (!row) {
                needsRefresh = true;
                continue;
            }
            if (!isVisibleDriveItem(file)) continue;
            if (row.id === rootId || row.id === 'root') {
                if (!state.rootMetadata || row.version > fileVersion(state.rootMetadata.version)!) {
                    state.rootMetadata = { ...file, id: rootId, capabilities: state.rootMetadata?.capabilities } as DriveResource;
                    affected.add(rootId);
                }
                continue;
            }
            const previous = this.item(row.id);
            if (previous && previous.version >= row.version) continue;
            this.collectAncestors(previous, rootId, affected, visitedFolders);
            accepted.push(row);
        }
        for (const row of accepted) {
            this.put('path_items', row);
            this.ctx.storage.sql.exec('INSERT OR REPLACE INTO path_local(id, seq) VALUES (?, ?)', row.id, ++state.localSeq);
        }
        const updatedFolders = new Set<string>();
        for (const row of accepted) this.collectAncestors(row, rootId, affected, updatedFolders);
        for (const id of mutation.invalidate ?? []) {
            if (id === rootId || id === 'root') affected.add(rootId);
            else this.collectAncestors(this.item(id), rootId, affected, updatedFolders);
        }
        this.bump(state, affected);
        if (operationId) {
            this.ctx.storage.sql.exec('INSERT INTO path_mutations(id, committed_at) VALUES (?, ?)', operationId, Date.now());
        }
        this.activate(state, needsRefresh);
        this.save(state);
        return true;
    }

    private visibleItem(id: string): ItemRow | undefined {
        const row = this.item(id);
        return row && !row.trashed && !row.explicitly_trashed ? row : undefined;
    }

    private pathRows(ids: string[], rootId: string, includeAmbiguity = true): Map<string, ItemRow & { ambiguous: number }> {
        const columns = PATH_COLUMNS.split(', ').map(column => `i.${column}`).join(', ');
        const rows = this.ctx.storage.sql.exec<ItemRow & { ambiguous: number }>(`
            WITH RECURSIVE ancestors AS (
                SELECT ${columns} FROM path_items i
                JOIN json_each(?) requested ON i.id = requested.value
                UNION
                SELECT ${columns} FROM path_items i JOIN ancestors a ON i.id = a.parent_id
                WHERE a.id <> ?
            )
            SELECT a.*, ${includeAmbiguity ? `EXISTS (
                SELECT 1 FROM path_items sibling
                WHERE sibling.parent_id IS a.parent_id AND sibling.name = a.name AND sibling.id <> a.id
                AND sibling.trashed = 0 AND sibling.explicitly_trashed = 0
            )` : '0'} AS ambiguous FROM ancestors a
        `, JSON.stringify([...new Set(ids)]), rootId).toArray();
        return new Map(rows.map(row => [row.id, row]));
    }

    private parentPaths(ids: string[], rootId: string, rows: Map<string, ItemRow & { ambiguous: number }>): Record<string, string[] | null> {
        const paths: Record<string, string[] | null> = Object.create(null);
        const resolved = new Map<string, string[] | null>([[rootId, []], ['root', []]]);
        for (const id of new Set(ids)) {
            let currentId: string | null = id;
            const chain: ItemRow[] = [];
            const seen = new Set<string>();
            while (currentId && !resolved.has(currentId)) {
                if (seen.has(currentId)) break;
                seen.add(currentId);
                const row = rows.get(currentId);
                if (!row || row.mime_type !== FOLDER_MIME || row.trashed || row.explicitly_trashed || row.ambiguous) break;
                chain.push(row);
                currentId = row.parent_id;
            }
            let segments = currentId ? resolved.get(currentId) ?? null : null;
            for (const row of chain.reverse()) {
                segments = segments === null ? null : [...segments, row.name];
                resolved.set(row.id, segments);
            }
            paths[id] = resolved.get(id) ?? null;
        }
        return paths;
    }

    private ancestors(id: string, rootId: string, rows: Map<string, ItemRow>): Set<string> | null {
        const result = new Set<string>();
        let current: string | null = id === 'root' ? rootId : id;
        while (current) {
            if (result.has(current)) return null;
            result.add(current);
            if (current === rootId) return result;
            const row = rows.get(current);
            if (!row) return null;
            current = row.parent_id;
        }
        return result;
    }

    private copySubtree(id: string): IndexedCopyItem[] {
        const items: IndexedCopyItem[] = [];
        const folders = [id];
        for (const parentId of folders) {
            const rows = this.ctx.storage.sql.exec<{
                id: string; name: string; mime_type: string; copy_metadata: string | null;
            }>(`
                SELECT id, name, mime_type, copy_metadata FROM path_items
                WHERE parent_id = ? AND id <> ? AND trashed = 0 AND explicitly_trashed = 0 LIMIT ?
            `, parentId, id, MAX_FOLDER_COPY_ITEMS + 1 - items.length);
            for (const row of rows) {
                items.push({
                    ...(row.copy_metadata ? JSON.parse(row.copy_metadata) as CopyMetadata : {}),
                    id: row.id, parentId, name: row.name, mimeType: row.mime_type,
                });
                if (items.length > MAX_FOLDER_COPY_ITEMS) return items;
                if (row.mime_type === FOLDER_MIME) folders.push(row.id);
            }
        }
        return items;
    }

    private read(path: string, body: ReadBody): Response {
        const state = this.state();
        if (this.activate(state)) this.save(state);
        if (!this.fresh(state, Date.now())) {
            if (state.issue) return Response.json({ error: state.issue.message }, { status: state.issue.status });
            return Response.json({ snapshotAgeMs: state.cursor === null ? null : Date.now() - state.publishedAt }, { status: 202 });
        }
        const rootId = state.rootId!;
        const rootMetadata = state.rootMetadata!;
        const root: ItemRow = {
            id: rootId, parent_id: null, name: rootMetadata.name, mime_type: FOLDER_MIME,
            version: String(rootMetadata.version ?? ''), trashed: 0, explicitly_trashed: 0, etag_gen: state.rootGen,
        };
        const canonical = (id: string) => id === 'root' ? rootId : id;
        const get = (id: string) => canonical(id) === rootId ? root : this.visibleItem(id);
        const generations: Record<string, number> = Object.create(null);
        const snapshot = { epoch: state.epoch, rootId, rootGen: state.rootGen, rootEtag: folderEtag('root', state.epoch, state.rootGen) };
        if (path === '/poll') return Response.json({ ...snapshot, rootMetadata });
        if (path === '/search-paths') {
            const files = body.files ?? [];
            const ids = files.flatMap(file => file.parentId ? [canonical(file.parentId)] : []);
            const rows = this.pathRows([...ids, ...files.map(file => file.id)], rootId);
            const parents = this.parentPaths(ids, rootId, rows);
            const paths: Record<string, Omit<SearchPath, 'folderEtag'>> = Object.create(null);
            for (const file of files) {
                const parentId = file.parentId ? canonical(file.parentId) : null;
                const row = rows.get(file.id);
                const parent = parentId === rootId ? root : parentId ? rows.get(parentId) : undefined;
                const stale = !row || row.trashed || row.explicitly_trashed || row.name !== file.name
                    || row.parent_id !== parentId || (row.mime_type === FOLDER_MIME) !== file.folder;
                const parentVisible = !stale && parent?.mime_type === FOLDER_MIME && !parent.trashed && !parent.explicitly_trashed;
                const ambiguous = Boolean(row?.ambiguous);
                const segments = parentId ? parents[parentId] : null;
                paths[file.id] = { segments: !stale && segments && !ambiguous ? [...segments, file.name] : null,
                    parentId: parentId === rootId ? 'root' : parentId, parentVisible, ambiguous };
                if (file.folder && row?.mime_type === FOLDER_MIME && !row.trashed && !row.explicitly_trashed) generations[file.id] = row.etag_gen;
            }
            return Response.json({ ...snapshot, generations, paths });
        }
        if (path === '/transfer-overlap') {
            const sourceId = canonical(body.sourceId ?? '');
            const parentId = canonical(body.parentId ?? '');
            const rows = this.pathRows([sourceId, parentId], rootId, false);
            const parentAncestors = this.ancestors(parentId, rootId, rows);
            const sourceAncestors = body.targetFolderId ? this.ancestors(sourceId, rootId, rows) : new Set<string>();
            const source = sourceId === rootId ? root : rows.get(sourceId);
            return Response.json({ ...snapshot, overlap: !parentAncestors || !sourceAncestors
                || !source || Boolean(source.trashed || source.explicitly_trashed) || parentAncestors.has(sourceId)
                || Boolean(body.targetFolderId && sourceAncestors.has(canonical(body.targetFolderId))) });
        }
        if (path === '/copy-subtree') {
            const folder = get(body.id ?? '');
            if (!folder || folder.mime_type !== FOLDER_MIME) return Response.json({ error: 'Source collection not found' }, { status: 404 });
            const items = this.copySubtree(folder.id);
            if (items.length > MAX_FOLDER_COPY_ITEMS) return Response.json({ error: `Folder COPY exceeds item limit (${MAX_FOLDER_COPY_ITEMS})` }, { status: 413 });
            return Response.json({ ...snapshot, items });
        }
        if (path === '/generations') {
            for (const id of body.ids ?? []) {
                const row = get(id);
                if (row?.mime_type === FOLDER_MIME) generations[id] = row.etag_gen;
            }
            return Response.json({ ...snapshot, generations });
        }
        const anchor = get(body.anchorId ?? body.id ?? 'root');
        if (!anchor) return Response.json({ ...snapshot, item: null, missingAnchor: Boolean(body.anchorId) });
        let item = anchor;
        if (item.parent_id) {
            const parent = get(item.parent_id);
            if (parent) generations[parent.id] = parent.etag_gen;
        }
        for (const [segmentIndex, name] of (body.segments ?? []).entries()) {
            if (item.mime_type !== FOLDER_MIME) return Response.json({ ...snapshot, item: null });
            const rows = this.ctx.storage.sql.exec<ItemRow>(`
                SELECT ${PATH_COLUMNS} FROM path_items WHERE parent_id = ? AND name = ? AND trashed = 0 AND explicitly_trashed = 0
            `, item.id, name).toArray();
            const next = rows.length === 1 ? rows[0] : rows.find(row => row.id === body.selections?.[segmentIndex]);
            if (rows.length > 1 && !next) return Response.json({ ...snapshot, item: null,
                ambiguity: { parentId: item.id, name, ids: rows.map(row => row.id), segmentIndex } });
            if (!next) return Response.json({ ...snapshot, item: null,
                missingLeafParentId: segmentIndex === body.segments!.length - 1 ? item.id : undefined });
            generations[item.id] = item.etag_gen;
            item = next;
        }
        if (item.mime_type === FOLDER_MIME) generations[item.id] = item.etag_gen;
        let children: IndexedPathItem[] | undefined;
        if (body.includeChildren && item.mime_type === FOLDER_MIME) {
            const rows = this.ctx.storage.sql.exec<ItemRow>(`
                SELECT ${PATH_COLUMNS} FROM path_items WHERE parent_id = ? AND trashed = 0 AND explicitly_trashed = 0
            `, item.id).toArray();
            children = rows.map(pathItem);
            for (const child of rows) if (child.mime_type === FOLDER_MIME) generations[child.id] = child.etag_gen;
        }
        return Response.json({ ...snapshot, generations, item: pathItem(item), children, rootMetadata: item.id === rootId ? rootMetadata : undefined });
    }

    async fetch(request: Request): Promise<Response> {
        const path = new URL(request.url).pathname;
        if (request.method !== 'POST') return new Response(null, { status: 405 });
        const body = await request.json<ReadBody & { operationId?: string; mutation?: SyncMutation }>();
        if (path === '/mutate' && body.mutation) {
            this.ctx.storage.transactionSync(() => this.applyLocal(this.state(), body.mutation!, body.operationId));
            await this.schedule();
            return Response.json({ initialized: this.state().cursor !== null });
        }
        if (path === '/refresh') {
            const state = this.state();
            if (this.activate(state, true)) this.save(state);
            await this.schedule();
            return Response.json({});
        }
        if (!['/poll', '/resolve', '/generations', '/copy-subtree', '/transfer-overlap', '/search-paths'].includes(path)) return new Response(null, { status: 404 });
        const response = this.read(path, body);
        await this.schedule();
        return response;
    }
}

interface ReadBody {
    files?: SearchPathInput[];
    id?: string;
    ids?: string[];
    anchorId?: string;
    segments?: string[];
    selections?: Record<string, string>;
    includeChildren?: boolean;
    sourceId?: string;
    parentId?: string;
    targetFolderId?: string;
}
