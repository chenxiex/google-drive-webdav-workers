import { DOMParser } from '@xmldom/xmldom';
import { abortAllDurableObjects, env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SYNC_POLL_INTERVAL_MS } from '../../src/sync/index-do';
import { SyncIndexClient } from '../../src/sync/client';
import { FOLDER, ORIGIN } from '../support/client';
import { type MockDrive } from '../support/mock-drive';
import { basicHeaders, invokeWorker, request, useMockDrive } from '../support/worker';

const DAV = 'DAV:';
let drive: MockDrive;
let now: number;

function syncStub() {
    const namespace = (env as Env).SYNC_INDEX!;
    return namespace.get(namespace.idFromName('sync'));
}

function syncCall(path: string, body: Record<string, unknown> = {}): Promise<Response> {
    return syncStub().fetch(`https://sync.internal${path}`, {
        method: 'POST',
        body: JSON.stringify(body),
    });
}

async function nextAlarm(): Promise<number | null> {
    return runInDurableObject(syncStub(), (_instance, state) => state.storage.getAlarm());
}

async function runAlarm(): Promise<void> {
    const scheduled = await nextAlarm();
    expect(scheduled).not.toBeNull();
    now = Math.max(now, scheduled!);
    expect(await runDurableObjectAlarm(syncStub())).toBe(true);
}

async function readyIndex(): Promise<Response> {
    for (let attempt = 0; attempt < 100; attempt++) {
        const response = await syncCall('/poll');
        if (response.status !== 202) return response;
        await response.body?.cancel();
        await runAlarm();
    }
    throw new Error('Index did not become ready after 100 alarms');
}

async function refreshIndex(): Promise<void> {
    now += SYNC_POLL_INTERVAL_MS;
    await runAlarm();
}

async function cursor(): Promise<string | undefined> {
    return runInDurableObject(syncStub(), (_instance, state) =>
        JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM sync_meta WHERE key = 'path_index_v2'").toArray()[0]?.value ?? '{}').cursor as string | undefined,
    );
}

async function callWorker(path: string, init: RequestInit = {}, bindings: Env = env as Env): Promise<Response> {
    expect((await readyIndex()).status).toBe(200);
    return bindings === env
        ? request(path, init)
        : invokeWorker(bindings, path, { ...init, headers: basicHeaders(init.headers) });
}

async function propfindTree(path: string, depth = '1', bindings: Env = env as Env): Promise<{ status: number; etags: Map<string, string>; names: string[] }> {
    const res = await callWorker(path, { method: 'PROPFIND', headers: { Depth: depth } }, bindings);
    const etags = new Map<string, string>();
    const names: string[] = [];
    if (res.status !== 207) return { status: res.status, etags, names };
    const doc = new DOMParser().parseFromString(await res.text(), 'application/xml');
    for (const node of Array.from(doc.getElementsByTagNameNS(DAV, 'response'))) {
        const href = node.getElementsByTagNameNS(DAV, 'href')[0]?.textContent ?? '';
        const etag = node.getElementsByTagNameNS(DAV, 'getetag')[0]?.textContent ?? '';
        const displayName = node.getElementsByTagNameNS(DAV, 'displayname')[0]?.textContent ?? '';
        if (href) etags.set(href, etag);
        if (displayName) names.push(displayName);
    }
    return { status: res.status, etags, names };
}

async function getFolderEtag(path: string, bindings: Env = env as Env): Promise<string> {
    const { status, etags } = await propfindTree(path, '0', bindings);
    expect(status).toBe(207);
    expect(etags.get(path)).toBeTruthy();
    return etags.get(path)!;
}

async function snapshotFolderEtags(bindings: Env = env as Env): Promise<Map<string, string>> {
    const rootTree = await propfindTree('/webdav/', '1', bindings);
    const aTree = await propfindTree('/webdav/a/', '1', bindings);
    expect([rootTree.status, aTree.status]).toEqual([207, 207]);
    return new Map([...rootTree.etags, ...aTree.etags]);
}

async function getGraphRootEtag(bindings: Env = env as Env): Promise<string> {
    const res = await callWorker('/graph/v1.0/me/drives', {}, bindings);
    expect(res.status).toBe(200);
    const data = await res.json<{ value: Array<{ eTag: string; root: { eTag: string } }> }>();
    expect(data.value[0].eTag).toBe(data.value[0].root.eTag);
    return data.value[0].eTag;
}

async function getFolderGenerations(ids: string[]): Promise<Record<string, number>> {
    expect((await readyIndex()).status).toBe(200);
    const response = await syncCall('/generations', { ids });
    expect(response.status).toBe(200);
    return (await response.json<{ generations: Record<string, number> }>()).generations;
}

function seedTree(targetDrive: MockDrive, rootParent = 'root'): void {
    targetDrive.add({ id: 'folder-a', name: 'a', mimeType: FOLDER, parents: [rootParent] });
    targetDrive.add({ id: 'folder-a-sub', name: 'sub', mimeType: FOLDER, parents: ['folder-a'] });
    targetDrive.add({ id: 'file-a1', name: 'f1.txt', mimeType: 'text/plain', size: 2, content: new Uint8Array([1, 2]), parents: ['folder-a-sub'] });
    targetDrive.add({ id: 'folder-b', name: 'b', mimeType: FOLDER, parents: [rootParent] });
    targetDrive.add({ id: 'file-b2', name: 'f2.txt', mimeType: 'text/plain', size: 2, content: new Uint8Array([3, 4]), parents: ['folder-b'] });
    targetDrive.add({ id: 'folder-c', name: 'c', mimeType: FOLDER, parents: [rootParent] });
    targetDrive.add({ id: 'file-c3', name: 'f3.txt', mimeType: 'text/plain', size: 2, content: new Uint8Array([5, 6]), parents: ['folder-c'] });
}

function parseGen(etag: string): { id: string; epoch: string; gen: number } {
    const match = /^"(.+)-([0-9a-f]{8})-(\d+)"$/.exec(etag);
    if (!match) throw new Error(`Unexpected folder ETag format: ${etag}`);
    return { id: match[1], epoch: match[2], gen: Number(match[3]) };
}

function requestUrl(input: string | Request | URL): URL {
    return new URL(typeof input === 'string' ? input : input instanceof Request ? input.url : input.href);
}

const fixture = useMockDrive(seedTree);
beforeEach(() => {
    drive = fixture.drive;
    // Keep native alarms in the future so tests advance them explicitly.
    now = Date.now() + 24 * 60 * 60 * 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
});

interface LocalMutationCase {
    label: string;
    changed: string[];
    unchanged: string[];
    mutate: () => Promise<void>;
}

const LOCAL_MUTATION_CASES: LocalMutationCase[] = [
    {
        label: 'MKCOL',
        changed: ['/webdav/', '/webdav/a/', '/webdav/a/sub/'],
        unchanged: ['/webdav/b/', '/webdav/c/'],
        mutate: async () => {
            expect((await callWorker('/webdav/a/sub/created-dir', { method: 'MKCOL' })).status).toBe(201);
        },
    },
    {
        label: 'PUT create',
        changed: ['/webdav/', '/webdav/a/', '/webdav/a/sub/'],
        unchanged: ['/webdav/b/', '/webdav/c/'],
        mutate: async () => {
            expect((await callWorker('/webdav/a/sub/new.txt', { method: 'PUT', body: 'hi' })).status).toBe(201);
        },
    },
    {
        label: 'PUT overwrite',
        changed: ['/webdav/', '/webdav/a/', '/webdav/a/sub/'],
        unchanged: ['/webdav/b/', '/webdav/c/'],
        mutate: async () => {
            expect((await callWorker('/webdav/a/sub/f1.txt', { method: 'PUT', body: 'updated' })).status).toBe(204);
        },
    },
    {
        label: 'PROPPATCH',
        changed: ['/webdav/', '/webdav/a/', '/webdav/a/sub/'],
        unchanged: ['/webdav/b/', '/webdav/c/'],
        mutate: async () => {
            const res = await callWorker('/webdav/a/sub/f1.txt', {
                method: 'PROPPATCH',
                body: '<D:propertyupdate xmlns:D="DAV:" xmlns:X="urn:test"><D:set><D:prop><X:tag>1</X:tag></D:prop></D:set></D:propertyupdate>',
            });
            expect(res.status).toBe(207);
        },
    },
    {
        label: 'DELETE',
        changed: ['/webdav/', '/webdav/a/', '/webdav/a/sub/'],
        unchanged: ['/webdav/b/', '/webdav/c/'],
        mutate: async () => {
            expect((await callWorker('/webdav/a/sub/f1.txt', { method: 'DELETE' })).status).toBe(204);
        },
    },
    {
        label: 'MOVE rename',
        changed: ['/webdav/', '/webdav/a/', '/webdav/a/sub/'],
        unchanged: ['/webdav/b/', '/webdav/c/'],
        mutate: async () => {
            expect((await callWorker('/webdav/a/sub/f1.txt', {
                method: 'MOVE',
                headers: { Destination: ORIGIN + '/webdav/a/sub/f1-renamed.txt' },
            })).status).toBe(201);
        },
    },
    {
        label: 'MOVE cross-parent',
        changed: ['/webdav/', '/webdav/a/', '/webdav/a/sub/', '/webdav/b/'],
        unchanged: ['/webdav/c/'],
        mutate: async () => {
            expect((await callWorker('/webdav/a/sub/f1.txt', {
                method: 'MOVE',
                headers: { Destination: ORIGIN + '/webdav/b/f1-moved.txt' },
            })).status).toBe(201);
        },
    },
    {
        label: 'COPY file',
        changed: ['/webdav/', '/webdav/a/', '/webdav/a/sub/'],
        unchanged: ['/webdav/b/', '/webdav/c/'],
        mutate: async () => {
            expect((await callWorker('/webdav/b/f2.txt', {
                method: 'COPY',
                headers: { Destination: ORIGIN + '/webdav/a/sub/f2-copy.txt' },
            })).status).toBe(201);
        },
    },
    {
        label: 'COPY folder Depth: 0',
        changed: ['/webdav/', '/webdav/a/'],
        unchanged: ['/webdav/a/sub/', '/webdav/b/', '/webdav/c/'],
        mutate: async () => {
            expect((await callWorker('/webdav/a/sub/', {
                method: 'COPY',
                headers: { Destination: ORIGIN + '/webdav/a/sub-shallow/', Depth: '0' },
            })).status).toBe(201);
        },
    },
    {
        label: 'COPY folder Depth: infinity',
        changed: ['/webdav/', '/webdav/a/'],
        unchanged: ['/webdav/a/sub/', '/webdav/b/', '/webdav/c/'],
        mutate: async () => {
            expect((await callWorker('/webdav/a/sub/', {
                method: 'COPY',
                headers: { Destination: ORIGIN + '/webdav/a/sub-deep/', Depth: 'infinity' },
            })).status).toBe(201);
        },
    },
    {
        label: 'TUS zero-byte',
        changed: ['/webdav/', '/webdav/a/', '/webdav/a/sub/'],
        unchanged: ['/webdav/b/', '/webdav/c/'],
        mutate: async () => {
            const res = await callWorker('/webdav/a/sub/', {
                method: 'POST',
                headers: {
                    'Tus-Resumable': '1.0.0',
                    'Upload-Length': '0',
                    'Upload-Metadata': 'filename ' + btoa('tus-empty.txt'),
                },
            });
            expect(res.status).toBe(201);
        },
    },
    {
        label: 'TUS multi-request',
        changed: ['/webdav/', '/webdav/a/', '/webdav/a/sub/'],
        unchanged: ['/webdav/b/', '/webdav/c/'],
        mutate: async () => {
            const createRes = await callWorker('/webdav/a/sub/', {
                method: 'POST',
                headers: {
                    'Tus-Resumable': '1.0.0',
                    'Upload-Length': '5',
                    'Upload-Metadata': 'filename ' + btoa('tus-data.txt'),
                },
            });
            expect(createRes.status).toBe(201);
            const loc = new URL(createRes.headers.get('Location')!).pathname;
            const patchRes = await callWorker(loc, {
                method: 'PATCH',
                headers: {
                    'Tus-Resumable': '1.0.0',
                    'Content-Type': 'application/offset+octet-stream',
                    'Upload-Offset': '0',
                },
                body: 'hello',
            });
            expect(patchRes.status).toBe(204);
        },
    },
];

describe('SyncIndex anchored resolution', () => {
    it('selects exact IDs through duplicate names and resolves relative children from the selected directory', async () => {
        drive.addFiles([
            { id: 'duplicate-file', name: 'f1.txt', mimeType: 'text/plain', parents: ['folder-a-sub'] },
            { id: 'same-dir-one', name: 'Same', mimeType: FOLDER, parents: ['root'] },
            { id: 'same-dir-two', name: 'Same', mimeType: FOLDER, parents: ['root'] },
            { id: 'selected-child', name: 'child.txt', mimeType: 'text/plain', parents: ['same-dir-two'] },
        ]);
        expect((await readyIndex()).status).toBe(200);
        const outbound = vi.spyOn(drive, 'handle');
        const index = new SyncIndexClient(env.SYNC_INDEX!);
        for (const [segments, anchor, expectedId] of [
            [[], 'duplicate-file', 'duplicate-file'],
            [[], 'file-a1', 'file-a1'],
            [[], 'same-dir-two', 'same-dir-two'],
            [['child.txt'], 'same-dir-two', 'selected-child'],
        ] as const) {
            const result = await index.resolve([...segments], {}, anchor);
            expect(result.item?.id).toBe(expectedId);
        }
        expect((await index.resolve(['child.txt'], {}, 'same-dir-one')).item).toBeNull();
        expect((await index.resolve(['anything'], {}, 'duplicate-file')).item).toBeNull();
        expect((await index.resolve([], {}, 'same-dir-two')).folderEtag).toMatch(/^"same-dir-two-/);
        // Direct file resolution carries the current parent generation for metadata cache scope.
        const direct = await syncCall('/resolve', { anchorId: 'duplicate-file', segments: [] });
        const data = await direct.json<{ generations: Record<string, number> }>();
        expect(data.generations['folder-a-sub']).toBeGreaterThan(0);
        expect(outbound).not.toHaveBeenCalled();
    });

    it('uses object visibility and checks both transfer overlap directions', async () => {
        drive.addFiles([
            { id: 'trashed-anchor', name: 'Deleted', mimeType: FOLDER, parents: ['folder-a'], trashed: true },
            { id: 'detached', name: 'Detached', mimeType: FOLDER, parents: [] },
        ]);
        await readyIndex();
        const index = new SyncIndexClient(env.SYNC_INDEX!);
        for (const anchor of ['missing', 'trashed-anchor']) expect((await index.resolve([], {}, anchor)).item).toBeNull();
        expect((await index.resolve([], {}, 'detached')).item?.id).toBe('detached');
        for (const [source, parent, target, overlap] of [
            ['folder-a', 'folder-a-sub', undefined, true],
            ['file-a1', 'folder-b', 'folder-a', true],
            ['file-a1', 'folder-b', undefined, false],
            ['detached', 'folder-b', undefined, false],
            ['missing', 'folder-b', undefined, true],
            ['file-a1', 'missing-parent', 'folder-a', true],
        ] as const) expect(await index.transferOverlap(source, parent, target)).toBe(overlap);
    });
});

describe('SyncIndex batch search paths', () => {
    it('distinguishes canonical paths, duplicates, detached folders, and missing parents in one batch', async () => {
        drive.addFiles([
            { id: 'duplicate', name: 'f1.txt', mimeType: 'text/plain', parents: ['folder-a-sub'] },
            { id: 'detached', name: 'Shared', mimeType: FOLDER, parents: [] },
            { id: 'shared-leaf', name: 'leaf.txt', mimeType: 'text/plain', parents: ['detached'] },
        ]);
        await readyIndex();
        const index = new SyncIndexClient(env.SYNC_INDEX!);
        const paths = await index.resolveSearchPaths([
            { id: 'file-a1', name: 'f1.txt', parentId: 'folder-a-sub', folder: false },
            { id: 'folder-a', name: 'a', parentId: 'root', folder: true },
            { id: 'shared-leaf', name: 'leaf.txt', parentId: 'detached', folder: false },
            { id: 'unknown-leaf', name: 'unknown.txt', parentId: 'missing', folder: false },
        ]);
        expect(paths.get('file-a1')).toMatchObject({ segments: null, parentVisible: true, ambiguous: true });
        expect(paths.get('folder-a')).toMatchObject({ segments: ['a'], parentId: 'root', parentVisible: true, ambiguous: false, folderEtag: expect.any(String) });
        expect(paths.get('shared-leaf')).toMatchObject({ segments: null, parentVisible: true, ambiguous: false });
        expect(paths.get('unknown-leaf')).toMatchObject({ segments: null, parentVisible: false, ambiguous: false });
    });

    it.each([1, 5, 20, 50])('resolves depth %i paths in one batch query using indexed joins', async depth => {
        const folders = Array.from({ length: depth }, (_, index) => ({
            id: `depth-${index}`, name: `level-${index}`, mimeType: FOLDER, parents: [index ? `depth-${index - 1}` : 'root'],
        }));
        drive.addFiles([...folders, { id: 'deep-file', name: 'leaf.txt', mimeType: 'text/plain', parents: [`depth-${depth - 1}`] }]);
        await readyIndex();
        const result = await runInDurableObject(syncStub(), async (instance, state) => {
            const spy = vi.spyOn(state.storage.sql, 'exec');
            const response = await instance.fetch(new Request('https://sync.internal/search-paths', {
                method: 'POST', body: JSON.stringify({ files: [{ id: 'deep-file', name: 'leaf.txt', parentId: `depth-${depth - 1}`, folder: false }] }),
            }));
            const queries = spy.mock.calls.map(([query]) => query);
            spy.mockRestore();
            const query = queries.find(query => query.includes('WITH RECURSIVE ancestors'))!;
            const plan = state.storage.sql.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, JSON.stringify(['deep-file', `depth-${depth - 1}`]), 'root').toArray().map(row => row.detail);
            return { data: await response.json<{ paths: Record<string, { segments: string[] }> }>(), queries, plan };
        });
        expect(result.data.paths['deep-file'].segments).toEqual([...folders.map(folder => folder.name), 'leaf.txt']);
        expect(result.queries.filter(query => query.includes('WITH RECURSIVE ancestors'))).toHaveLength(1);
        expect(result.queries).toHaveLength(3);
        expect(result.plan.some(detail => detail.includes('path_items_children'))).toBe(true);
        expect(result.plan.some(detail => detail.includes('sqlite_autoindex_path_items'))).toBe(true);
    });

    it.each(['mutation', 'feed'] as const)('publishes %s root metadata once without creating a root item row', async mode => {
        await readyIndex();
        const index = new SyncIndexClient(env.SYNC_INDEX!);
        const before = await index.poll();
        const rootMetadata = { ...before.rootMetadata, version: String(Number(before.rootMetadata.version) + 1), description: 'updated' };
        if (mode === 'mutation') await index.mutate({ items: [rootMetadata], invalidate: ['root'] });
        else {
            const original = drive.handle.bind(drive);
            vi.spyOn(drive, 'handle').mockImplementation(async (input, init) => {
                const response = await original(input, init);
                if (requestUrl(input).pathname !== '/drive/v3/changes') return response;
                return Response.json({ ...await response.json<Record<string, unknown>>(), changes: [{ fileId: before.rootId, file: rootMetadata }] });
            });
            await refreshIndex();
        }
        const after = await index.poll();
        expect(after.rootGen).toBe(before.rootGen + 1);
        expect(after.rootMetadata.description).toBe('updated');
        if (mode === 'mutation') await index.mutate({ items: [rootMetadata] });
        else await refreshIndex();
        expect((await index.poll()).rootGen).toBe(after.rootGen);
        const rows = await runInDurableObject(syncStub(), (_instance, state) => state.storage.sql.exec('SELECT id FROM path_items WHERE id = ?', before.rootId).toArray());
        expect(rows).toEqual([]);
    });

    it('publishes the actual root metadata while keeping its virtual validator stable', async () => {
        const original = drive.handle.bind(drive);
        vi.spyOn(drive, 'handle').mockImplementation(async (input, init) => {
            const response = await original(input, init);
            if (requestUrl(input).pathname !== '/drive/v3/files/root') return response;
            return Response.json({ ...await response.json<Record<string, unknown>>(), id: 'canonical-root' });
        });
        await readyIndex();
        const index = new SyncIndexClient(env.SYNC_INDEX!);
        const snapshot = await index.poll();
        expect(snapshot.rootMetadata.id).toBe('canonical-root');
        expect(snapshot.rootEtag).toMatch(/^"root-/);
        expect(index.driveRootId).toBe('canonical-root');
        const resolved = await index.resolve([], {}, undefined, true);
        expect(resolved.rootMetadata?.id).toBe('canonical-root');
        expect(resolved.children?.map(item => item.id)).toContain('folder-a');
        expect((await index.resolve(['a'])).rootMetadata).toBeUndefined();
    });
});

describe('SyncIndex local mutations and selective bubbling', () => {
    it('uses the collection DAV:getetag for conditional MOVE after a descendant changes', async () => {
        const path = '/webdav/a/';
        const stale = await getFolderEtag(path);
        expect((await callWorker('/webdav/a/sub/new.txt', { method: 'PUT', body: 'new' })).status).toBe(201);
        const headers = { Destination: ORIGIN + '/webdav/renamed/' };

        const rejected = await callWorker(path, { method: 'MOVE', headers: { ...headers, 'If-Match': stale } });
        expect(rejected.status).toBe(412);
        expect(drive.findById('folder-a')?.name).toBe('a');
        const current = await getFolderEtag(path);
        const moved = await callWorker(path, { method: 'MOVE', headers: { ...headers, 'If-Match': current } });
        expect(moved.status).toBe(201);
        expect(drive.findById('folder-a')?.name).toBe('renamed');
    });

    it.each(LOCAL_MUTATION_CASES)('bubbles affected ancestors for $label without touching siblings', async ({ changed, unchanged, mutate }) => {
        const before = await snapshotFolderEtags();
        await mutate();
        const after = await snapshotFolderEtags();
        for (const path of changed) {
            expect(parseGen(after.get(path)!).gen).toBeGreaterThan(parseGen(before.get(path)!).gen);
        }
        for (const path of unchanged) {
            expect(after.get(path)).toBe(before.get(path));
        }
    });
});

describe('SyncIndex background lifecycle', () => {
    it('coalesces activity writes within thirty seconds without shortening the idle window', async () => {
        now = Math.ceil(now / 30_000) * 30_000 + 1;
        await readyIndex();
        const changes = () => runInDurableObject(syncStub(), (_instance, state) =>
            state.storage.sql.exec<{ writes: number }>('SELECT total_changes() AS writes').toArray()[0].writes,
        );
        const before = await changes();
        now += 1000;
        expect((await syncCall('/poll')).status).toBe(200);
        expect(await changes()).toBe(before);
        now += 30_000;
        expect((await syncCall('/poll')).status).toBe(200);
        expect(await changes()).toBe(before + 1);
        const activeUntil = await runInDurableObject(syncStub(), (_instance, state) =>
            JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM sync_meta WHERE key = 'path_index_v2'").toArray()[0].value).activeUntil as number,
        );
        expect(activeUntil).toBeGreaterThanOrEqual(now + 600_000);
        expect(activeUntil).toBeLessThan(now + 630_000);
    });

    it('coalesces cold requests and publishes one flat account scan including Trash', async () => {
        drive.add({ id: 'space-folder', name: 'Space', mimeType: FOLDER, parents: ['root'] });
        drive.add({ id: 'space-child', name: 'Inside', mimeType: FOLDER, parents: ['space-folder'] });
        drive.add({ id: 'trash-folder', name: 'Trashed', mimeType: FOLDER, parents: ['space-folder'], trashed: true, explicitlyTrashed: true });
        drive.add({ id: 'trash-child', name: 'old.txt', mimeType: 'text/plain', parents: ['trash-folder'] });
        const rootId = 'space-folder';
        const bindings = env as Env;
        const original = drive.handle.bind(drive);
        const queries: URL[] = [];
        vi.spyOn(drive, 'handle').mockImplementation(async (input, init) => {
            const url = requestUrl(input);
            if (url.pathname !== '/drive/v3/files') return original(input, init);
            queries.push(url);
            url.searchParams.set('pageSize', '2');
            return original(url, init);
        });
        const cold = await Promise.all(Array.from({ length: 10 }, () => syncCall('/poll')));
        expect(cold.map(response => response.status)).toEqual(Array(10).fill(202));
        expect(queries).toHaveLength(0);
        expect((await readyIndex()).status).toBe(200);
        expect(queries.length).toBeGreaterThan(1);
        expect(queries.every(url => url.searchParams.get('corpora') === 'user' && !url.searchParams.has('q'))).toBe(true);
        const rows = await runInDurableObject(syncStub(), (_instance, state) =>
            state.storage.sql.exec<{ id: string; parent_id: string | null }>("SELECT id, parent_id FROM path_items WHERE id IN ('trash-folder', 'trash-child') ORDER BY id").toArray(),
        );
        expect(rows).toEqual([{ id: 'trash-child', parent_id: 'trash-folder' }, { id: 'trash-folder', parent_id: rootId }]);
        const tree = await propfindTree('/webdav/Space/', '1', bindings);
        expect(tree.names).toContain('Inside');
        expect(tree.names).not.toContain('Trashed');
        expect((await callWorker('/webdav/Space/Trashed/old.txt', {}, bindings)).status).toBe(404);
        expect(await getFolderGenerations([rootId, 'space-child', 'folder-a'])).toEqual({ [rootId]: expect.any(Number), 'space-child': expect.any(Number), 'folder-a': expect.any(Number) });
    });

    it('indexes detached folders and resolves their children without root membership', async () => {
        drive.add({ id: 'shared-folder', name: 'Shared', mimeType: FOLDER, parents: [] });
        drive.add({ id: 'shared-leaf', name: 'leaf.txt', mimeType: 'text/plain', parents: ['shared-folder'] });
        await readyIndex();
        const index = new SyncIndexClient(env.SYNC_INDEX!);
        expect((await index.resolve(['leaf.txt'], {}, 'shared-folder')).item?.id).toBe('shared-leaf');
        expect(await index.getFolderEtags(['shared-folder'])).toHaveProperty('size', 1);
    });

    it('restores a baseline Trash subtree by reusing stored parent relations', async () => {
        await drive.handle('https://www.googleapis.com/drive/v3/files/folder-a', {
            method: 'PATCH', headers: { Authorization: 'Bearer test-access-token', 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }),
        });
        await readyIndex();
        expect((await callWorker('/webdav/a/sub/f1.txt')).status).toBe(404);
        const spy = vi.spyOn(drive, 'handle');
        await drive.handle('https://www.googleapis.com/drive/v3/files/folder-a', {
            method: 'PATCH', headers: { Authorization: 'Bearer test-access-token', 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: false }),
        });
        await refreshIndex();
        const readable = await callWorker('/webdav/a/sub/f1.txt');
        expect(readable.status).toBe(200);
        await readable.body?.cancel();
        expect(spy.mock.calls.map(([input]) => requestUrl(input)).filter(url => url.pathname === '/drive/v3/files')).toEqual([]);
    });

    it('serves a fresh snapshot while an alarm refreshes external changes and shares Graph and DAV ETags', async () => {
        const root1 = await getGraphRootEtag();
        expect(await getFolderEtag('/webdav/')).toBe(root1);
        const original = drive.handle.bind(drive);
        let changesCalls = 0;
        vi.spyOn(drive, 'handle').mockImplementation(async (input, init) => {
            if (requestUrl(input).pathname === '/drive/v3/changes') changesCalls++;
            return original(input, init);
        });
        drive.add({ id: 'ext', name: 'ext.txt', mimeType: 'text/plain', parents: ['folder-a'], appProperties: { tag: 'external' } });
        now += SYNC_POLL_INTERVAL_MS;
        expect(await getGraphRootEtag()).toBe(root1);
        expect(changesCalls).toBe(0);
        await runAlarm();
        const root2 = await getGraphRootEtag();
        expect(root2).toBe(await getFolderEtag('/webdav/'));
        expect(parseGen(root2).gen).toBeGreaterThan(parseGen(root1).gen);
        expect(changesCalls).toBe(1);
        expect((await propfindTree('/webdav/a/')).names).toContain('ext.txt');
        expect(await (await syncCall('/copy-subtree', { id: 'folder-a' })).json()).toMatchObject({ items: expect.arrayContaining([
            { id: 'ext', name: 'ext.txt', mimeType: 'text/plain', parentId: 'folder-a', appProperties: { tag: 'external' } },
        ]) });
    });

    it('requires refresh after five minutes and stops polling after ten idle minutes', async () => {
        await getGraphRootEtag();
        now += 300_001;
        expect((await syncCall('/poll')).status).toBe(202);
        await runAlarm();
        expect((await syncCall('/poll')).status).toBe(200);
        now += 630_001;
        await runAlarm();
        expect(await nextAlarm()).toBeNull();
    });

    it('resolves deep file paths without ancestor Drive listings', async () => {
        await readyIndex();
        const spy = vi.spyOn(drive, 'handle');
        const response = await callWorker('/webdav/a/sub/f1.txt');
        expect(response.status).toBe(200);
        await response.body?.cancel();
        expect(spy.mock.calls.map(([input]) => requestUrl(input)).filter(url => url.pathname === '/drive/v3/files')).toEqual([]);
    });

    it.each([
        { status: 429, body: JSON.stringify({ error: { message: 'Rate limit reached' } }) },
        { status: 503, body: 'Service unavailable' },
    ])('returns foreground files.list status $status after one attempt', async ({ status, body }) => {
        expect((await readyIndex()).status).toBe(200);
        const original = drive.handle.bind(drive);
        const spy = vi.spyOn(drive, 'handle').mockImplementation((input, init) => {
            if (requestUrl(input).pathname === '/drive/v3/files') {
                return Promise.resolve(new Response(body, { status }));
            }
            return original(input, init);
        });

        const response = await request('/webdav/a/', { method: 'PROPFIND', headers: { Depth: '1' } });
        expect(response.status).toBe(status);
        await response.body?.cancel();
        expect(spy.mock.calls.map(([input]) => requestUrl(input)).filter(url => url.pathname === '/drive/v3/files')).toHaveLength(1);
    });
});

describe('SyncIndex incremental publication', () => {
    it.each(['edit', 'create', 'move', 'trash', 'remove'] as const)('bubbles affected ancestors for external %s', async scenario => {
        const before = await snapshotFolderEtags();
        if (scenario === 'edit') drive.replaceContent('file-a1', new Uint8Array([9, 9, 9]));
        if (scenario === 'create') drive.add({ id: 'external', name: 'external.txt', mimeType: 'text/plain', parents: ['folder-a-sub'] });
        if (scenario === 'move' || scenario === 'trash') {
            const suffix = scenario === 'move' ? '?addParents=folder-b&removeParents=folder-a-sub' : '';
            await drive.handle('https://www.googleapis.com/drive/v3/files/file-a1' + suffix, {
                method: 'PATCH', headers: { Authorization: 'Bearer test-access-token', 'Content-Type': 'application/json' },
                body: JSON.stringify(scenario === 'trash' ? { trashed: true } : {}),
            });
        }
        if (scenario === 'remove') drive.remove('file-a1');
        await refreshIndex();
        const after = await snapshotFolderEtags();
        for (const path of ['/webdav/', '/webdav/a/', '/webdav/a/sub/']) {
            expect(parseGen(after.get(path)!).gen).toBeGreaterThan(parseGen(before.get(path)!).gen);
        }
        expect(after.get('/webdav/c/')).toBe(before.get('/webdav/c/'));
        if (scenario === 'move') expect(parseGen(after.get('/webdav/b/')!).gen).toBeGreaterThan(parseGen(before.get('/webdav/b/')!).gen);
        else expect(after.get('/webdav/b/')).toBe(before.get('/webdav/b/'));
    });

    it('updates detached generations and reuses subtrees when moved into My Drive', async () => {
        drive.add({ id: 'outside', name: 'Outside', mimeType: FOLDER, parents: [] });
        const root1 = await getGraphRootEtag();
        const before = await getFolderGenerations(['outside']);
        drive.add({ id: 'new-folder', name: 'New', mimeType: FOLDER, parents: ['outside'] });
        drive.add({ id: 'new-file', name: 'new.txt', mimeType: 'text/plain', parents: ['new-folder'] });
        const spy = vi.spyOn(drive, 'handle');
        await refreshIndex();
        expect(await getGraphRootEtag()).toBe(root1);
        expect((await getFolderGenerations(['outside'])).outside).toBeGreaterThan(before.outside);
        await drive.handle('https://www.googleapis.com/drive/v3/files/outside?addParents=root', {
            method: 'PATCH', headers: { Authorization: 'Bearer test-access-token', 'Content-Type': 'application/json' }, body: '{}',
        });
        await refreshIndex();
        expect(parseGen(await getGraphRootEtag()).gen).toBeGreaterThan(parseGen(root1).gen);
        expect(spy.mock.calls.map(([input]) => requestUrl(input)).filter(url => url.pathname === '/drive/v3/files')).toEqual([]);
        expect((await propfindTree('/webdav/Outside/New/', '1')).names).toContain('new.txt');
    });

    it('resumes more than fifty change pages across alarms and a DO restart before publishing', async () => {
        const root1 = await getGraphRootEtag();
        const startCursor = await cursor();
        const original = drive.handle.bind(drive);
        let calls = 0;
        const listSpy = vi.spyOn(drive, 'handle').mockImplementation(async (input, init) => {
            const url = requestUrl(input);
            if (url.pathname !== '/drive/v3/changes') return original(input, init);
            const index = url.searchParams.get('pageToken') === startCursor ? 0 : Number(url.searchParams.get('pageToken')?.replace('pending-', ''));
            calls++;
            return Response.json({
                changes: [{ changeType: 'file', fileId: `backlog-${index}`, removed: false, file: {
                    id: `backlog-${index}`, name: `backlog-${index}.txt`, mimeType: 'text/plain', parents: ['folder-a'], version: '1', trashed: false, explicitlyTrashed: false,
                } }],
                ...(index === 54 ? { newStartPageToken: 'finished' } : { nextPageToken: `pending-${index + 1}` }),
            });
        });
        now += SYNC_POLL_INTERVAL_MS;
        await runAlarm();
        expect(calls).toBeGreaterThan(0);
        expect(calls).toBeLessThanOrEqual(8);
        expect(await cursor()).toBe(startCursor);
        expect(await getGraphRootEtag()).toBe(root1);
        await abortAllDurableObjects();
        while (calls < 55) {
            const before = calls;
            await runAlarm();
            expect(calls - before).toBeLessThanOrEqual(8);
        }
        expect(calls).toBe(55);
        expect(await cursor()).toBe('finished');
        expect(parseGen(await getGraphRootEtag()).gen).toBeGreaterThan(parseGen(root1).gen);
        expect(listSpy.mock.calls.map(([input]) => requestUrl(input)).filter(url => url.pathname === '/drive/v3/files')).toEqual([]);
    });

    it('backs off at the failed page while keeping the usable snapshot', async () => {
        const root1 = await getGraphRootEtag();
        const token1 = await cursor();
        drive.add({ id: 'queued', name: 'queued.txt', mimeType: 'text/plain', parents: ['folder-a'] });
        const original = drive.handle.bind(drive);
        let fail = true;
        const tokens: Array<string | null> = [];
        vi.spyOn(drive, 'handle').mockImplementation(async (input, init) => {
            const url = requestUrl(input);
            if (url.pathname === '/drive/v3/changes') {
                tokens.push(url.searchParams.get('pageToken'));
                if (fail) return Response.json({ error: { message: 'Temporary failure' } }, { status: 503, headers: { 'Retry-After': '120' } });
            }
            return original(input, init);
        });
        now += SYNC_POLL_INTERVAL_MS;
        const failedAt = now;
        await runAlarm();
        expect(await cursor()).toBe(token1);
        expect(await getGraphRootEtag()).toBe(root1);
        expect(await nextAlarm()).toBeGreaterThanOrEqual(failedAt + 120_000);
        expect(tokens).toEqual([token1]);
        fail = false;
        await runAlarm();
        expect(tokens).toEqual([token1, token1]);
        expect(parseGen(await getGraphRootEtag()).gen).toBeGreaterThan(parseGen(root1).gen);
    });

    it.each(['older-version', 'removed'] as const)('keeps a local rename when a previously fetched change is %s', async changeKind => {
        await readyIndex();
        const startCursor = await cursor();
        const original = drive.handle.bind(drive);
        let injected = 0;
        vi.spyOn(drive, 'handle').mockImplementation(async (input, init) => {
            const url = requestUrl(input);
            if (url.pathname !== '/drive/v3/changes' || injected >= 9) return original(input, init);
            const index = injected++;
            if (index === 8) {
                url.searchParams.set('pageToken', startCursor!);
                const actual = await original(url, init);
                const page = await actual.json<object>();
                return Response.json({ ...page, changes: [] });
            }
            const change = changeKind === 'removed'
                ? { changeType: 'file', fileId: 'file-a1', removed: true }
                : { changeType: 'file', fileId: 'file-a1', removed: false, file: {
                    id: 'file-a1', name: 'f1.txt', mimeType: 'text/plain', parents: ['folder-a-sub'], version: '1', trashed: false, explicitlyTrashed: false,
                } };
            return Response.json({ changes: index === 0 ? [change] : [], nextPageToken: `race-${index + 1}` });
        });
        await refreshIndex();
        expect(injected).toBe(8);
        const moved = await callWorker('/webdav/a/sub/f1.txt', { method: 'MOVE', headers: { Destination: ORIGIN + '/webdav/a/sub/renamed.txt' } });
        expect(moved.status).toBe(201);
        await runAlarm();
        expect(injected).toBe(9);
        expect((await callWorker('/webdav/a/sub/f1.txt')).status).toBe(404);
        const renamed = await callWorker('/webdav/a/sub/renamed.txt');
        expect(renamed.status).toBe(200);
        await renamed.body?.cancel();
        await drive.handle('https://www.googleapis.com/drive/v3/files/file-a1', {
            method: 'PATCH', headers: { Authorization: 'Bearer test-access-token', 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'external.txt' }),
        });
        await refreshIndex();
        const external = await callWorker('/webdav/a/sub/external.txt');
        expect(external.status).toBe(200);
        await external.body?.cancel();
    });
});

describe('SyncIndex write notification recovery', () => {
    it.each(['unavailable', 'lost-reply'] as const)('preserves Drive success and retries the index idempotently when %s', async mode => {
        const before = await getGraphRootEtag();
        const namespace = (env as Env).SYNC_INDEX!;
        const operationIds: string[] = [];
        const wrapped = {
            idFromName: (name: string) => namespace.idFromName(name),
            get: (id: DurableObjectId) => ({
                fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
                    const forwarded = new Request(input, init);
                    if (new URL(forwarded.url).pathname === '/mutate') {
                        operationIds.push((await forwarded.clone().json<{ operationId: string }>()).operationId);
                        if (mode === 'unavailable') return new Response(null, { status: 503 });
                        const committed = await namespace.get(id).fetch(forwarded);
                        if (operationIds.length === 1) {
                            await committed.body?.cancel();
                            return new Response(null, { status: 503 });
                        }
                        return committed;
                    }
                    return namespace.get(id).fetch(forwarded);
                },
            }),
        } as unknown as DurableObjectNamespace;
        const bindings = { ...env, SYNC_INDEX: wrapped } as Env;
        const response = await callWorker('/webdav/a/sub/confirmed.txt', { method: 'PUT', body: 'confirmed' }, bindings);
        expect(response.status).toBe(201);
        expect(operationIds).toHaveLength(2);
        expect(operationIds[0]).toBe(operationIds[1]);
        expect(drive.children('folder-a-sub').filter(file => file.name === 'confirmed.txt')).toHaveLength(1);
        if (mode === 'unavailable') await runAlarm();
        expect(parseGen(await getGraphRootEtag()).gen).toBe(parseGen(before).gen + 1);
        const readable = await callWorker('/webdav/a/sub/confirmed.txt');
        expect(readable.status).toBe(200);
        await readable.body?.cancel();
    });
});

describe('SyncIndex snapshot recovery', () => {

    it.each([400, 410, 'removed root'] as const)('rebuilds when changes invalidate the snapshot (%s)', async status => {
        const before = await getGraphRootEtag();
        const original = drive.handle.bind(drive);
        let rejected = false;
        vi.spyOn(drive, 'handle').mockImplementation(async (input, init) => {
            if (!rejected && requestUrl(input).pathname === '/drive/v3/changes') {
                rejected = true;
                if (status === 'removed root') {
                    return Response.json({ changes: [{ fileId: 'root', removed: true }], newStartPageToken: 'not-published' });
                }
                return Response.json({ error: { message: 'Injected invalid change cursor', errors: [{ reason: 'invalid', location: 'pageToken' }] } }, { status });
            }
            return original(input, init);
        });
        await refreshIndex();
        expect(parseGen(await getGraphRootEtag()).epoch).not.toBe(parseGen(before).epoch);
    });

    it('rebuilds after storage loss and eviction', async () => {
        const root1 = await getGraphRootEtag();
        await runInDurableObject(syncStub(), (_instance, state) => state.storage.deleteAll());
        await abortAllDurableObjects();
        expect(parseGen(await getGraphRootEtag()).epoch).not.toBe(parseGen(root1).epoch);
    });

    it('pins the starting directory ETag while a concurrent PUT completes', async () => {
        await getGraphRootEtag();
        const before = await getFolderEtag('/webdav/a/');
        let started!: () => void;
        const startedPromise = new Promise<void>(resolve => { started = resolve; });
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const original = drive.handle.bind(drive);
        let intercepted = false;
        vi.spyOn(drive, 'handle').mockImplementation(async (input, init) => {
            const url = requestUrl(input);
            if (!intercepted && url.pathname === '/drive/v3/files' && url.searchParams.get('q')?.includes("'folder-a'")) {
                intercepted = true;
                const snapshot = await original(input, init);
                const text = await snapshot.text();
                started();
                await gate;
                return new Response(text, { status: snapshot.status, headers: snapshot.headers });
            }
            return original(input, init);
        });
        const bindings = { ...env } as Env;
        const inflight = propfindTree('/webdav/a/', '1', bindings);
        await startedPromise;
        try {
            expect((await callWorker('/webdav/a/concurrent.txt', { method: 'PUT', body: 'new-bytes' }, bindings)).status).toBe(201);
        } finally {
            release();
        }
        const older = await inflight;
        expect(older.status).toBe(207);
        expect(older.etags.get('/webdav/a/')).toBe(before);
        expect(older.names).not.toContain('concurrent.txt');
        const after = await propfindTree('/webdav/a/', '1');
        expect(parseGen(after.etags.get('/webdav/a/')!).gen).toBeGreaterThan(parseGen(before).gen);
        expect(after.names).toContain('concurrent.txt');
    });
});
