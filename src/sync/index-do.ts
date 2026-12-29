import { DurableObject } from 'cloudflare:workers';
import { resolveConfig } from '../config';
import { DriveOAuthError, getAccessToken, invalidateAccessToken } from '../drive/oauth';
import { FOLDER_MIME, SYNC_FILE_FIELDS, isVisibleDriveItem } from '../drive/types';
import { errorStatus } from '../http';
import { type CopyMetadata, type IndexedCopyItem, type IndexedPathItem, MAX_FOLDER_COPY_ITEMS, type SyncFile, type SyncMutation, folderEtag } from './types';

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
    mountId: string;
    rootId: string | null;
    epoch: string;
    generation: number;
    localSeq: number;
    cursor: string | null;
    publishedAt: number;
    activeUntil: number;
    dueAt: number | null;
    copyMetadataReady?: boolean;
    job: RefreshJob | null;
    issue: { status: number; message: string } | null;
}

interface RefreshJob {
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

type ItemTable = 'path_items' | 'path_seed' | 'path_delta';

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

function indexItem(file: SyncFile, rootAlias: string, rootId: string | null): ItemWriteRow | null {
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
        parent_id: parent === rootAlias && rootId ? rootId : parent,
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

/** Durable Drive refresh checkpoints and the published, mount-scoped SQLite view. */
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
        const columns = this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(path_items)').toArray();
        if (!columns.some(column => column.name === 'copy_metadata')) {
            this.ctx.storage.transactionSync(() => {
                this.ctx.storage.sql.exec(`
                    ALTER TABLE path_items ADD COLUMN copy_metadata TEXT;
                    ALTER TABLE path_seed ADD COLUMN copy_metadata TEXT;
                    ALTER TABLE path_delta ADD COLUMN copy_metadata TEXT;
                `);
                const state = this.state();
                if (state.job) {
                    // A pre-upgrade job may already contain pages without copy metadata.
                    state.job = null;
                    this.save(state);
                }
            });
        }
    }

    private state(): SnapshotState {
        const row = this.ctx.storage.sql.exec<{ value: string }>(
            'SELECT value FROM sync_meta WHERE key = ?', STATE_KEY,
        ).toArray()[0];
        if (row) return JSON.parse(row.value) as SnapshotState;
        return {
            mountId: this.config.rootId, rootId: null, epoch: '', generation: 1, localSeq: 0, cursor: null,
            publishedAt: 0, activeUntil: 0, dueAt: null, job: null, issue: null,
        };
    }

    private save(state: SnapshotState): void {
        this.ctx.storage.sql.exec('INSERT OR REPLACE INTO sync_meta(key, value) VALUES (?, ?)', STATE_KEY, JSON.stringify(state));
    }

    private item(id: string | null, table: ItemTable = 'path_items'): ItemRow | undefined {
        if (id === null) return undefined;
        return this.ctx.storage.sql.exec<ItemRow>(`SELECT ${PATH_COLUMNS} FROM ${table} WHERE id = ?`, id).toArray()[0];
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

    private activate(state: SnapshotState, force = false): void {
        const now = Date.now();
        state.activeUntil = now + SYNC_IDLE_MS;
        if (!state.job && (force || !state.copyMetadataReady || !this.fresh(state, now))) {
            if (state.issue === null) state.dueAt = Math.min(state.dueAt ?? now, now);
        } else if (state.dueAt === null) {
            state.dueAt = state.publishedAt + SYNC_POLL_INTERVAL_MS;
        }
        this.save(state);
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
        const kind = !reseed && state.cursor && state.copyMetadataReady ? 'changes' : 'seed';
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
        const mountId = this.state().mountId;
        if (job.phase === 'start') {
            const result = await this.drive<DrivePayload>('changes/startPageToken', { fields: 'startPageToken' }, budget);
            if (!result.startPageToken) throw new DriveFailure(502, 'missing-start-token', true);
            job.cursor = result.startPageToken;
            job.phase = 'root';
            this.checkpoint(job);
        } else if (job.phase === 'root') {
            const file = await this.drive<SyncFile>('files/' + encodeURIComponent(mountId), { fields: SYNC_FILE_FIELDS }, budget);
            const row = indexItem(file, mountId, file.id);
            if (!row) throw new DriveFailure(502, 'invalid-root', true);
            if (row.mime_type !== FOLDER_MIME) throw new DriveFailure(422, 'root-not-folder', false);
            job.rootId = row.id;
            job.phase = 'list';
            this.checkpoint(job, () => this.put('path_seed', row));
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
                    if (!isVisibleDriveItem(file)) continue;
                    const row = indexItem(file, mountId, job.rootId);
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
        job.cursor = page.nextPageToken ?? page.newStartPageToken!;
        job.pages++;
        if (!page.nextPageToken) job.phase = 'verify';
        const mountId = this.state().mountId;
        this.checkpoint(job, () => {
            for (const change of page.changes ?? []) {
                if ((change.changeType && change.changeType !== 'file') || !change.fileId) continue;
                const file = change.file;
                if (change.removed || (file && !isVisibleDriveItem(file))) {
                    this.stage(change.fileId, null);
                    continue;
                }
                const row = file && indexItem({ ...file, id: change.fileId }, mountId, job.rootId);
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
                row = indexItem(file, this.state().mountId, job.rootId);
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
        membership: Map<string, boolean>,
    ): void {
        if (!item || item.trashed || item.explicitly_trashed) return;
        let id = item.mime_type === FOLDER_MIME ? item.id : item.parent_id;
        const visited = new Set<string>();
        let reachable = false;
        while (id && !visited.has(id)) {
            const known = membership.get(id);
            if (known !== undefined) {
                reachable = known;
                break;
            }
            const row = this.item(id);
            if (!row || row.mime_type !== FOLDER_MIME || row.trashed || row.explicitly_trashed) break;
            visited.add(id);
            if (id === rootId) {
                reachable = true;
                break;
            }
            id = row.parent_id;
        }
        for (const folder of visited) {
            membership.set(folder, reachable);
            if (reachable) affected.add(folder);
        }
    }

    private bump(state: SnapshotState, affected: Set<string>): void {
        if (!affected.size) return;
        state.generation++;
        for (const id of affected) {
            this.ctx.storage.sql.exec('UPDATE path_items SET etag_gen = ? WHERE id = ?', state.generation, id);
        }
    }

    private applyStaged(table: 'path_items' | 'path_seed', rootId: string, state: SnapshotState): void {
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
            const membership = new Map<string, boolean>();
            for (const row of sql.exec<ItemRow>(`SELECT ${PATH_COLUMNS} FROM path_items WHERE id IN (SELECT id FROM path_changed_ids)`)) {
                this.collectAncestors(row, rootId, affected, membership);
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
            const membership = new Map<string, boolean>();
            for (const row of sql.exec<ItemRow>(`SELECT ${PATH_COLUMNS} FROM path_items WHERE id IN (SELECT id FROM path_changed_ids)`)) {
                this.collectAncestors(row, rootId, affected, membership);
            }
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
                    DROP TABLE IF EXISTS pending_folders;
                    DROP TABLE IF EXISTS seed_items;
                    DROP TABLE IF EXISTS items;
                `);
                state.epoch = Array.from(crypto.getRandomValues(new Uint8Array(4)), byte => byte.toString(16).padStart(2, '0')).join('');
                state.generation = 1;
                state.copyMetadataReady = true;
            } else {
                this.applyStaged('path_items', rootId, state);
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
            Object.assign(state, {
                rootId, cursor: job.cursor, publishedAt: now, dueAt: now + SYNC_POLL_INTERVAL_MS, job: null, issue: null,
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
        const rootId = state.rootId ?? state.job?.rootId ?? state.mountId;
        const affected = new Set<string>();
        const membership = new Map<string, boolean>();
        const accepted: ItemWriteRow[] = [];
        let needsRefresh = Boolean(mutation.invalidate?.length);
        for (const file of mutation.items) {
            const row = indexItem(file, state.mountId, rootId);
            if (!row) {
                needsRefresh = true;
                continue;
            }
            if (!isVisibleDriveItem(file)) continue;
            const previous = this.item(row.id);
            if (previous && previous.version >= row.version) continue;
            this.collectAncestors(previous, rootId, affected, membership);
            accepted.push(row);
        }
        for (const row of accepted) {
            this.put('path_items', row);
            this.ctx.storage.sql.exec('INSERT OR REPLACE INTO path_local(id, seq) VALUES (?, ?)', row.id, ++state.localSeq);
        }
        const updatedMembership = new Map<string, boolean>();
        for (const row of accepted) this.collectAncestors(row, rootId, affected, updatedMembership);
        for (const id of mutation.invalidate ?? []) {
            this.collectAncestors(this.item((id === state.mountId ? rootId : id)), rootId, affected, updatedMembership);
        }
        this.bump(state, affected);
        if (operationId) {
            this.ctx.storage.sql.exec('INSERT INTO path_mutations(id, committed_at) VALUES (?, ?)', operationId, Date.now());
        }
        this.activate(state, needsRefresh);
        return true;
    }

    private visibleBelowRoot(id: string, rootId: string, reversePath?: string[]): ItemRow | undefined {
        const target = this.item(id);
        let row = target;
        const seen = new Set<string>();
        while (row && !seen.has(row.id) && !row.trashed && !row.explicitly_trashed) {
            if (row.id === rootId) return target;
            if (reversePath) {
                // A name-based follow-up request could open a different sibling.
                const duplicate = this.ctx.storage.sql.exec(`
                    SELECT 1 FROM path_items WHERE parent_id = ? AND name = ? AND id <> ?
                    AND trashed = 0 AND explicitly_trashed = 0 LIMIT 1
                `, row.parent_id, row.name, row.id).next();
                if (!duplicate.done) return undefined;
                reversePath.push(row.name);
            }
            seen.add(row.id);
            row = this.item(row.parent_id);
            if (row?.mime_type !== FOLDER_MIME) return undefined;
        }
        return undefined;
    }

    private parentPaths(ids: string[], root: ItemRow, rootAlias: string): { paths: Record<string, string[] | null>; generations: Record<string, number> } {
        const paths: Record<string, string[] | null> = Object.create(null);
        const generations: Record<string, number> = Object.create(null);
        const resolved = new Map<string, string[] | null>([[root.id, []]]);
        const rows = new Map<string, ItemRow | undefined>([[root.id, root]]);
        for (const requestedId of new Set(ids)) {
            const id = requestedId === rootAlias ? root.id : requestedId;
            let currentId: string | null = id;
            const chain: ItemRow[] = [];
            const seen = new Set<string>();
            while (currentId !== null && !resolved.has(currentId)) {
                if (seen.has(currentId)) break;
                seen.add(currentId);
                if (!rows.has(currentId)) rows.set(currentId, this.item(currentId));
                const row = rows.get(currentId);
                if (!row || row.mime_type !== FOLDER_MIME || row.trashed || row.explicitly_trashed) {
                    resolved.set(currentId, null);
                    break;
                }
                chain.push(row);
                currentId = row.parent_id;
            }
            let segments = currentId === null ? null : resolved.get(currentId) ?? null;
            for (const row of chain.reverse()) {
                segments = segments === null ? null : [...segments, row.name];
                resolved.set(row.id, segments);
            }
            paths[requestedId] = resolved.get(id) ?? null;
            if (paths[requestedId] !== null) generations[requestedId] = rows.get(id)!.etag_gen;
        }
        return { paths, generations };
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

    private read(path: string, body: { rootId: string; ids?: string[]; id?: string; ancestorId?: string; anchorId?: string; segments?: string[]; selections?: Record<string, string> }): Response {
        const state = this.state();
        state.mountId = body.rootId;
        this.activate(state);
        if (!this.fresh(state, Date.now())) {
            if (state.issue) return Response.json({ error: state.issue.message }, { status: state.issue.status });
            return Response.json({ snapshotAgeMs: state.cursor === null ? null : Date.now() - state.publishedAt }, { status: 202 });
        }
        const rootId = state.rootId!;
        const root = this.visibleBelowRoot(rootId, rootId);
        if (!root) return Response.json({ error: 'Drive mount not found' }, { status: 404 });
        const snapshot = { epoch: state.epoch, rootId, rootGen: root.etag_gen, rootEtag: folderEtag(rootId, state.epoch, root.etag_gen) };
        const generations: Record<string, number> = Object.create(null);
        if (path === '/poll') return Response.json(snapshot);
        if (path === '/parent-paths') return Response.json({ ...snapshot, ...this.parentPaths(body.ids ?? [], root, state.mountId) });
        if (path === '/path-by-id') {
            const id = body.id === state.mountId ? rootId : body.id;
            const segments: string[] = [];
            const item = this.visibleBelowRoot(id ?? '', rootId, segments);
            const resource = item ? { segments: segments.reverse(), folder: item.mime_type === FOLDER_MIME } : null;
            return Response.json({ ...snapshot, resource });
        }
        if (path === '/is-within') {
            const id = body.id === state.mountId ? rootId : body.id;
            const ancestorId = body.ancestorId === state.mountId ? rootId : body.ancestorId;
            let item = this.visibleBelowRoot(id ?? '', rootId);
            if (!item || !this.visibleBelowRoot(ancestorId ?? '', rootId)) {
                return Response.json({ error: 'Resource not found' }, { status: 404 });
            }
            while (item && item.id !== ancestorId && item.id !== rootId) item = this.item(item.parent_id);
            return Response.json({ ...snapshot, within: item?.id === ancestorId });
        }
        if (path === '/copy-subtree') {
            const folder = this.visibleBelowRoot(body.id ?? '', rootId);
            if (!folder || folder.mime_type !== FOLDER_MIME) {
                return Response.json({ error: 'Source collection not found' }, { status: 404 });
            }
            if (!state.copyMetadataReady) return Response.json({ ...snapshot, items: null });
            const items = this.copySubtree(folder.id);
            if (items.length > MAX_FOLDER_COPY_ITEMS) {
                return Response.json({ error: `Folder COPY exceeds item limit (${MAX_FOLDER_COPY_ITEMS})` }, { status: 413 });
            }
            return Response.json({ ...snapshot, items });
        }
        if (path === '/generations') {
            for (const id of body.ids ?? []) {
                const row = this.visibleBelowRoot((id === state.mountId ? rootId : id), rootId);
                if (row?.mime_type === FOLDER_MIME) generations[id] = row.etag_gen;
            }
            return Response.json({ ...snapshot, generations });
        }
        if (path === '/directory') {
            const id = body.id ?? '';
            const folder = this.visibleBelowRoot((id === state.mountId ? rootId : id), rootId);
            if (!folder || folder.mime_type !== FOLDER_MIME) return Response.json({ error: 'Directory not found' }, { status: 404 });
            const children = this.ctx.storage.sql.exec<ItemRow>(`
                SELECT ${PATH_COLUMNS} FROM path_items WHERE parent_id = ? AND trashed = 0 AND explicitly_trashed = 0
            `, folder.id).toArray();
            generations[id] = folder.etag_gen;
            for (const child of children) {
                if (child.mime_type === FOLDER_MIME) generations[child.id] = child.etag_gen;
            }
            return Response.json({ ...snapshot, generations, children: children.map(pathItem) });
        }

        const anchorId = body.anchorId === state.mountId ? rootId : body.anchorId;
        const anchor = anchorId === undefined ? root : this.visibleBelowRoot(anchorId, rootId);
        if (!anchor) return Response.json({ ...snapshot, item: null });
        let item = anchor;
        if (item.parent_id && item.id !== rootId) {
            const parent = this.item(item.parent_id);
            if (parent) generations[parent.id] = parent.etag_gen;
        }
        const segments = body.segments ?? [];
        for (const [segmentIndex, name] of segments.entries()) {
            if (item.mime_type !== FOLDER_MIME) return Response.json({ ...snapshot, item: null });
            const rows = this.ctx.storage.sql.exec<ItemRow>(`
                SELECT ${PATH_COLUMNS} FROM path_items WHERE parent_id = ? AND name = ? AND trashed = 0 AND explicitly_trashed = 0
            `, item.id, name).toArray();
            const selection = body.selections?.[segmentIndex];
            const next = rows.length === 1 ? rows[0] : rows.find(row => row.id === selection);
            if (rows.length > 1 && !next) {
                return Response.json({ ...snapshot, item: null, ambiguity: { parentId: item.id, name, ids: rows.map(row => row.id), segmentIndex } });
            }
            if (!next) {
                const missingLeafParentId = segmentIndex === segments.length - 1 ? item.id : undefined;
                return Response.json({ ...snapshot, item: null, missingLeafParentId });
            }
            generations[item.id] = item.etag_gen;
            item = next;
        }
        if (item.mime_type === FOLDER_MIME) generations[item.id] = item.etag_gen;
        return Response.json({ ...snapshot, generations, item: pathItem(item) });
    }

    async fetch(request: Request): Promise<Response> {
        const path = new URL(request.url).pathname;
        if (request.method !== 'POST') return new Response(null, { status: 405 });
        const body = await request.json<{
            rootId: string; id?: string; ids?: string[]; ancestorId?: string; anchorId?: string; segments?: string[];
            selections?: Record<string, string>; operationId?: string; mutation?: SyncMutation;
        }>();
        if (!body.rootId) return Response.json({ error: 'Missing mount ID' }, { status: 400 });
        if (path === '/mutate' && body.mutation) {
            this.ctx.storage.transactionSync(() => {
                const state = this.state();
                state.mountId = body.rootId;
                this.applyLocal(state, body.mutation!, body.operationId);
            });
            await this.schedule();
            return Response.json({ initialized: this.state().cursor !== null });
        }
        if (path === '/refresh') {
            const state = this.state();
            state.mountId = body.rootId;
            this.activate(state, true);
            await this.schedule();
            return Response.json({});
        }
        if (!['/poll', '/resolve', '/generations', '/directory', '/copy-subtree', '/parent-paths', '/path-by-id', '/is-within'].includes(path)) return new Response(null, { status: 404 });
        const response = this.read(path, body);
        await this.schedule();
        return response;
    }
}
