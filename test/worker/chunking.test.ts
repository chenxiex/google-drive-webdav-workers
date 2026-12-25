import { Buffer } from 'node:buffer';
import { abortAllDurableObjects, env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { basic, ORIGIN, recordMutations, seedStandardDrive } from '../support/client';
import { setFetchMock } from '../support/network';
import { invokeWorker, request, useMockDrive } from '../support/worker';

const ALIGN = 256 * 1024;
const LIFETIME = 24 * 60 * 60 * 1000;
const fixture = useMockDrive(seedStandardDrive);
const encoder = new TextEncoder();

// Consume DO responses before eviction and per-test storage reset.
async function send(path: string, init: RequestInit): Promise<Response> {
    const response = await request(path, init);
    await response.text();
    return response;
}

async function create(): Promise<string> {
    const path = '/remote.php/dav/uploads/test/' + crypto.randomUUID();
    expect((await send(path, { method: 'MKCOL' })).status).toBe(201);
    return path;
}

function put(path: string, index: number, body: Uint8Array): Promise<Response> {
    return send(`${path}/${index}`, {
        method: 'PUT', body, headers: { 'Content-Type': 'application/octet-stream' },
    });
}

function move(path: string, size: number, name = 'new.bin', headers: Record<string, string> = {}): Promise<Response> {
    return send(path + '/.file', {
        method: 'MOVE',
        headers: {
            Destination: `${ORIGIN}/remote.php/dav/files/test/${name}`,
            'OC-Total-Length': String(size),
            'X-OC-Mtime': '1700000000',
            ...headers,
        },
    });
}

function bytes(size: number): Uint8Array {
    return Uint8Array.from({ length: size }, (_, index) => index % 251);
}

function sessionStub(path: string) {
    const namespace = env.CHUNK_UPLOADS!;
    const id = namespace.idFromName(JSON.stringify(['root', 'basic:test', path.split('/').pop()]));
    return namespace.get(id);
}

async function alarmTime(path: string): Promise<number | null> {
    return runInDurableObject(sessionStub(path), async (_instance, state) => state.storage.getAlarm());
}

async function runAlarm(path: string): Promise<void> {
    expect(await runDurableObjectAlarm(sessionStub(path))).toBe(true);
}

async function expectCleared(path: string) {
    expect(await alarmTime(path)).toBeNull();
    expect((await send(path, { method: 'PROPFIND' })).status).toBe(404);
}

async function stagedUpload() {
    const path = await create();
    expect((await put(path, 0, encoder.encode('new'))).status).toBe(201);
    recordMutations(fixture.drive, async call => {
        if (call.body.name === 'new.bin') return new Response(null, { status: 503 });
    });
    expect((await move(path, 3)).status).toBe(503);
    const file = fixture.drive.files.find(item => item.name.startsWith('.webdav-upload/'))!;
    expect(file).toBeDefined();
    return { path, file };
}

describe('sequential Chunking NG uploads', () => {
    it.each([
        { name: 'new.bin', size: ALIGN + 17, status: 201 },
        { name: 'a.txt', size: ALIGN * 2, status: 204 },
    ])('publishes $name with $size bytes after durable sequential chunks', async ({ name, size, status }) => {
        const data = bytes(size);
        const path = await create();
        expect((await put(path, 0, data.subarray(0, 13))).status).toBe(201);
        expect((await put(path, 1, data.subarray(13))).status).toBe(201);
        // Android sends an extra empty numbered part before MOVE.
        expect((await put(path, 2, new Uint8Array())).status).toBe(201);
        await evictDurableObject(sessionStub(path));

        const listing = await request(path, { method: 'PROPFIND', headers: { Depth: '1' } });
        expect(listing.status).toBe(207);
        const xml = await listing.text();
        for (const index of [0, 1, 2]) expect(xml).toContain(`${path}/${index}`);
        expect((await request('/webdav/' + name, { method: 'HEAD' })).status).toBe(name === 'a.txt' ? 200 : 404);

        const completed = await move(path, data.length, name);
        expect(completed.status).toBe(status);
        const stored = fixture.drive.files.find(file => file.name === name && !file.trashed)!;
        expect(completed.headers.get('OC-FileID')).toBe('gdrive$root!' + stored.id);
        expect(stored.modifiedTime).toBe('2023-11-14T22:13:20.000Z');
        if (status === 204) {
            expect(stored.id).not.toBe('file-a');
            expect(fixture.drive.findById('file-a')?.trashed).toBe(true);
        }
        const downloaded = await request('/webdav/' + name);
        expect(downloaded.status).toBe(200);
        expect(Buffer.compare(Buffer.from(await downloaded.arrayBuffer()), data)).toBe(0);
    });

    it('accepts identical retries across eviction and rejects changed or out-of-order parts without corrupting the upload', async () => {
        const path = await create();
        const first = bytes(ALIGN + 3);
        expect((await put(path, 0, first)).status).toBe(201);
        await evictDurableObject(sessionStub(path));
        expect((await put(path, 0, first)).status).toBe(204);
        const changed = first.slice();
        changed[0] ^= 1;
        expect((await put(path, 0, changed)).status).toBe(409);
        expect((await put(path, 2, encoder.encode('future'))).status).toBe(409);
        expect((await put(path, 1, encoder.encode('end'))).status).toBe(201);
        expect((await move(path, first.length + 3)).status).toBe(201);
        const downloaded = await request('/webdav/new.bin');
        const expected = new Uint8Array(first.length + 3);
        expected.set(first);
        expected.set(encoder.encode('end'), first.length);
        expect(Buffer.compare(Buffer.from(await downloaded.arrayBuffer()), expected)).toBe(0);
    });

    it.each<{ headers: Record<string, string>; size: number; status: number }>([
        { headers: {}, size: 4, status: 400 },
        { headers: { Overwrite: 'F' }, size: 3, status: 412 },
        { headers: { Destination: 'https://other.example/remote.php/dav/files/test/a.txt' }, size: 3, status: 502 },
        { headers: { Destination: `${ORIGIN}/remote.php/dav/files/another/a.txt` }, size: 3, status: 403 },
        { headers: { Destination: `${ORIGIN}/remote.php/dav/files/test/missing/a.txt` }, size: 3, status: 409 },
    ])('rejects invalid publication $headers with $status and keeps the original', async ({ headers, size, status }) => {
        const path = await create();
        expect((await put(path, 0, encoder.encode('new'))).status).toBe(201);
        expect((await move(path, size, 'a.txt', headers)).status).toBe(status);
        expect(fixture.drive.findById('file-a')?.trashed).toBe(false);
        expect(fixture.drive.findById('file-a')?.size).toBe(123);
        // A rejected commit remains available for a corrected destination.
        expect((await move(path, 3)).status).toBe(201);
    });

    it('reconciles a lost Drive acknowledgement only with the original part bytes', async () => {
        const path = await create();
        const chunk = bytes(ALIGN + 7);
        let interrupted = false;
        setFetchMock(async (input, init) => {
            const response = await fixture.drive.handle(input, init);
            if (!interrupted && response.status === 308) {
                interrupted = true;
                throw new Error('lost Drive acknowledgement');
            }
            return response;
        });
        expect((await put(path, 0, chunk)).status).toBe(502);
        await evictDurableObject(sessionStub(path));
        expect((await put(path, 0, bytes(17))).status).toBe(409);
        expect((await move(path, 0)).status).toBe(409);
        expect((await put(path, 0, chunk)).status).toBe(201);
        expect((await move(path, chunk.length)).status).toBe(201);
        const downloaded = await request('/webdav/new.bin');
        expect(Buffer.compare(Buffer.from(await downloaded.arrayBuffer()), chunk)).toBe(0);
    });

    it.each([
        { action: 'MOVE', edited: false },
        { action: 'DELETE', edited: false },
        { action: 'MOVE', edited: true },
        { action: 'DELETE', edited: true },
    ])('handles an interrupted final response followed by $action (edited=$edited)', async ({ action, edited }) => {
        const path = await create();
        expect((await put(path, 0, encoder.encode('new'))).status).toBe(201);
        let interrupted = false;
        setFetchMock(async (input, init) => {
            const response = await fixture.drive.handle(input, init);
            if (!interrupted && init?.method === 'PUT' && response.ok) {
                interrupted = true;
                await response.body?.cancel();
                throw new Error('lost final acknowledgement');
            }
            return response;
        });
        expect((await move(path, 3)).status).toBe(502);
        await evictDurableObject(sessionStub(path));
        const stage = fixture.drive.files.find(file => file.name.startsWith('.webdav-upload/'))!;
        if (edited) stage.headRevisionId = 'changed-after-commit';
        if (action === 'MOVE') {
            expect((await move(path, 3)).status).toBe(edited ? 409 : 201);
            expect(fixture.drive.children('root').filter(file => file.name === 'new.bin')).toHaveLength(edited ? 0 : 1);
        } else {
            expect((await send(path, { method: 'DELETE' })).status).toBe(204);
            expect(stage.trashed).toBe(!edited);
        }
        await expectCleared(path);
    });

    it.each([403, 503])('handles a %i on final rename without destroying either version', async status => {
        const path = await create();
        expect((await put(path, 0, encoder.encode('new'))).status).toBe(201);
        recordMutations(fixture.drive, async (call, commit) => {
            if (call.body.name !== 'a.txt') return;
            if (status === 503) await (await commit()).body?.cancel();
            return new Response(null, { status });
        });
        const result = await move(path, 3, 'a.txt');
        expect(result.status).toBe(status);
        expect(fixture.drive.findById('file-a')?.trashed).toBe(status === 503);
        const listing = await request('/webdav/', { method: 'PROPFIND', headers: { Depth: '1' } });
        expect(await listing.text()).not.toContain('.webdav-upload');
        if (status === 503) expect((await move(path, 3, 'a.txt')).status).toBe(409);
        expect((await send(path, { method: 'DELETE' })).status).toBe(204);
        const visible = fixture.drive.children('root').filter(file => !file.trashed && (file.name === 'a.txt' || file.name.startsWith('.webdav-upload/')));
        expect(visible.map(file => file.size)).toEqual([status === 503 ? 3 : 123]);
    });

    it('isolates sessions by authenticated principal and cancels unfinished uploads', async () => {
        const path = await create();
        expect((await put(path, 0, bytes(ALIGN + 19))).status).toBe(201);
        const bindings = { ...env, USERS: JSON.stringify({ test: 'pass', other: 'pass' }) } as Env;
        const attempts = [path, path.replace('/test/', '/other/')];
        for (const target of attempts) {
            const response = await invokeWorker(bindings, target, {
                method: 'PROPFIND', headers: { Authorization: basic('other', 'pass'), Depth: '1' },
            });
            expect(response.status).toBe(404);
            await response.text();
        }
        expect((await send(path, { method: 'DELETE' })).status).toBe(204);
        expect((await put(path, 1, encoder.encode('more'))).status).toBe(404);
        expect((await move(path, ALIGN + 19)).status).toBe(404);
        expect(fixture.drive.children('root').some(file => file.name === 'new.bin')).toBe(false);
    });
});

describe('Chunking NG lifetime and temporary file cleanup', () => {
    it('renews the inactivity deadline only after accepting a new part', async () => {
        let now = Date.now();
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        const path = await create();
        expect(await alarmTime(path)).toBe(now + LIFETIME);
        now += 60_000;
        expect((await put(path, 0, encoder.encode('first'))).status).toBe(201);
        const renewed = now + LIFETIME;
        expect(await alarmTime(path)).toBe(renewed);
        now += 60_000;
        expect((await put(path, 0, encoder.encode('first'))).status).toBe(204);
        expect((await send(path, { method: 'PROPFIND' })).status).toBe(207);
        expect((await put(path, 2, encoder.encode('gap'))).status).toBe(409);
        expect(await alarmTime(path)).toBe(renewed);
        now = renewed + 1;
        await runAlarm(path);
        await expectCleared(path);
        expect(fixture.drive.files.some(file => file.name.startsWith('.webdav-upload/'))).toBe(false);
    });

    it.each(['unchanged', 'renamed', 'moved', 'edited', 'changed root'] as const)(
        'expires an uncertain publication when its stage is %s', async change => {
            const { path, file } = await stagedUpload();
            if (change === 'renamed') file.name = 'rescued.bin';
            if (change === 'moved') file.parents = ['folder-docs'];
            if (change === 'edited') file.headRevisionId = 'external-revision';
            if (change === 'changed root') {
                setFetchMock((input, init) => {
                    const req = new Request(input, init);
                    if (new URL(req.url).pathname === '/drive/v3/files/root') return Response.json({ id: 'other-root' });
                    return fixture.drive.handle(input, init);
                });
            }
            vi.spyOn(Date, 'now').mockReturnValue((await alarmTime(path))! + 1);
            if (change === 'unchanged') await evictDurableObject(sessionStub(path));
            await runAlarm(path);
            expect(file.trashed).toBe(change === 'unchanged');
            await expectCleared(path);
        },
    );

    it('retains a confirmed stage for a corrected MOVE without resending its final Drive bytes', async () => {
        const path = await create();
        expect((await put(path, 0, encoder.encode('new'))).status).toBe(201);
        let reject = true;
        recordMutations(fixture.drive, async call => {
            if (call.body.name === 'new.bin' && reject) return new Response(null, { status: 403 });
        });
        let finalWrites = 0;
        setFetchMock((input, init) => {
            if (init?.method === 'PUT') finalWrites++;
            return fixture.drive.handle(input, init);
        });
        expect((await move(path, 3)).status).toBe(403);
        reject = false;
        await evictDurableObject(sessionStub(path));
        expect((await move(path, 3)).status).toBe(201);
        expect(finalWrites).toBe(1);
        await expectCleared(path);
    });

    it('expires a lost publication claim and ignores its late acknowledgement after transfer ID reuse', async () => {
        let now = Date.now();
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        const path = await create();
        expect((await put(path, 0, encoder.encode('new'))).status).toBe(201);
        now += 60_000;
        // Stop at the Worker/DO boundary, before the publisher can send a result.
        const stub = sessionStub(path);
        const prepare = async () => {
            const ready = await stub.fetch(ORIGIN + path + '/.file', { method: 'MOVE', headers: { 'OC-Total-Length': '3' } });
            return ready.json<{ claim: string; file: { id: string } }>();
        };
        const { claim, file } = await prepare();
        expect(await alarmTime(path)).toBe(now + LIFETIME);
        now += LIFETIME;
        await runAlarm(path);
        expect(fixture.drive.findById(file.id)?.trashed).toBe(true);
        expect((await send(path, { method: 'MKCOL' })).status).toBe(201);
        expect((await put(path, 0, encoder.encode('two'))).status).toBe(201);
        const replacement = await prepare();
        await stub.finish(claim, 'published');
        expect((await send(path, { method: 'DELETE' })).status).toBe(409);
        await stub.finish(replacement.claim, 'rejected');
        expect((await send(path, { method: 'DELETE' })).status).toBe(204);
    });

    it('rejects another MOVE and DELETE while the original publisher holds the stage', async () => {
        const path = await create();
        expect((await put(path, 0, encoder.encode('new'))).status).toBe(201);
        let entered!: () => void;
        let resume!: () => void;
        const publishing = new Promise<void>(resolve => { entered = resolve; });
        const release = new Promise<void>(resolve => { resume = resolve; });
        recordMutations(fixture.drive, async call => {
            if (call.body.name === 'new.bin') {
                entered();
                await release;
            }
        });
        const first = invokeWorker(env, path + '/.file', {
            method: 'MOVE',
            headers: {
                Authorization: basic('test', 'pass'),
                Destination: ORIGIN + '/remote.php/dav/files/test/new.bin',
                'OC-Total-Length': '3',
            },
        });
        await publishing;
        try {
            expect((await move(path, 3)).status).toBe(409);
            expect((await send(path, { method: 'DELETE' })).status).toBe(409);
        } finally {
            resume();
        }
        expect((await first).status).toBe(201);
        await expectCleared(path);
    });

    it.each(['network', '503', '403-rate-limit'] as const)('bounds cleanup retries after %s and rechecks before deleting', async failure => {
        const { path, file } = await stagedUpload();
        let now = (await alarmTime(path))! + 1;
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        let attempts = 0;
        setFetchMock((input, init) => {
            const req = new Request(input, init);
            if (req.method === 'GET' && new URL(req.url).pathname.endsWith('/' + file.id)) {
                attempts++;
                if (failure === 'network') throw new TypeError('connection reset');
                if (failure === '503') return new Response(null, { status: 503 });
                return Response.json({ error: { errors: [{ reason: 'rateLimitExceeded' }] } }, { status: 403 });
            }
            return fixture.drive.handle(input, init);
        });
        for (const delay of [30_000, 120_000]) {
            await runAlarm(path);
            expect(await alarmTime(path)).toBe(now + delay);
            expect((await send(path, { method: 'MKCOL' })).status).toBe(409);
            expect((await send(path, { method: 'PROPFIND' })).status).toBe(404);
            now += delay;
        }
        await runAlarm(path);
        expect(attempts).toBe(3);
        expect(file.trashed).toBe(false);
        await expectCleared(path);
    });

    it.each<{ status: number; headers: Record<string, string> }>([
        { status: 404, headers: {} },
        { status: 403, headers: {} },
        { status: 401, headers: {} },
        { status: 429, headers: { 'Retry-After': '3600' } },
    ])('abandons cleanup for HTTP $status when it cannot complete within the retry budget', async ({ status, headers }) => {
        const { path, file } = await stagedUpload();
        vi.spyOn(Date, 'now').mockReturnValue((await alarmTime(path))! + 1);
        let reads = 0;
        setFetchMock((input, init) => {
            const req = new Request(input, init);
            if (req.method === 'GET' && new URL(req.url).pathname.endsWith('/' + file.id)) {
                reads++;
                return new Response(null, { status, headers });
            }
            return fixture.drive.handle(input, init);
        });
        await runAlarm(path);
        expect(reads).toBe(status === 401 ? 2 : 1);
        await expectCleared(path);
        expect(file.trashed).toBe(false);
    });

    it('honors Retry-After on cancellation and preserves a stage edited during the delay', async () => {
        const { path, file } = await stagedUpload();
        let now = Date.now();
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        let throttled = false;
        setFetchMock((input, init) => {
            const req = new Request(input, init);
            if (!throttled && req.method === 'PATCH' && new URL(req.url).pathname.endsWith('/' + file.id)) {
                throttled = true;
                return new Response(null, { status: 429, headers: { 'Retry-After': '45' } });
            }
            return fixture.drive.handle(input, init);
        });
        expect((await send(path, { method: 'DELETE' })).status).toBe(204);
        expect(await alarmTime(path)).toBe(now + 45_000);
        file.headRevisionId = 'edited-during-backoff';
        now += 45_000;
        await runAlarm(path);
        expect(file.trashed).toBe(false);
        await expectCleared(path);
    });

    it('rechecks the stage after a lost trash response and clears the retry once it is already trashed', async () => {
        const { path, file } = await stagedUpload();
        let now = (await alarmTime(path))! + 1;
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        let interrupted = false;
        let trashWrites = 0;
        const handle = fixture.drive.handle.bind(fixture.drive);
        setFetchMock(async (input, init) => {
            const req = new Request(input, init);
            if (req.method === 'PATCH' && new URL(req.url).pathname.endsWith('/' + file.id)) {
                trashWrites++;
                const response = await handle(input, init);
                if (!interrupted) {
                    interrupted = true;
                    await response.body?.cancel();
                    throw new TypeError('lost trash response');
                }
                return response;
            }
            return handle(input, init);
        });
        await runAlarm(path);
        expect(file.trashed).toBe(true);
        now = (await alarmTime(path))!;
        await abortAllDurableObjects();
        await runAlarm(path);
        expect(trashWrites).toBe(1);
        await expectCleared(path);
    });
});
