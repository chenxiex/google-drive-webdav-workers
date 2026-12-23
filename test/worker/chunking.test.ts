import { Buffer } from 'node:buffer';
import { abortAllDurableObjects, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { basic, ORIGIN, recordMutations, seedStandardDrive } from '../support/client';
import { setFetchMock } from '../support/network';
import { invokeWorker, request, useMockDrive } from '../support/worker';

const ALIGN = 256 * 1024;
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
        await abortAllDurableObjects();

        const listing = await request(path, { method: 'PROPFIND', headers: { Depth: '1' } });
        expect(listing.status).toBe(207);
        const xml = await listing.text();
        for (const index of [0, 1, 2]) expect(xml).toContain(`${path}/${index}`);
        expect((await request('/webdav/' + name, { method: 'HEAD' })).status).toBe(name === 'a.txt' ? 200 : 404);

        const completed = await move(path, data.length, name);
        expect(completed.status).toBe(status);
        const stored = fixture.drive.files.find(file => file.name === name && !file.trashed)!;
        expect(completed.headers.get('OC-FileID')).toBe(stored.id);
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
        await abortAllDurableObjects();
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
        await abortAllDurableObjects();
        expect((await put(path, 0, bytes(17))).status).toBe(409);
        expect((await move(path, 0)).status).toBe(409);
        expect((await put(path, 0, chunk)).status).toBe(201);
        expect((await move(path, chunk.length)).status).toBe(201);
        const downloaded = await request('/webdav/new.bin');
        expect(Buffer.compare(Buffer.from(await downloaded.arrayBuffer()), chunk)).toBe(0);
    });

    it('recovers an interrupted final response without creating another file', async () => {
        const path = await create();
        expect((await put(path, 0, encoder.encode('new'))).status).toBe(201);
        let interrupted = false;
        setFetchMock(async (input, init) => {
            const response = await fixture.drive.handle(input, init);
            if (!interrupted && init?.method === 'PUT' && response.ok) {
                interrupted = true;
                throw new Error('lost final acknowledgement');
            }
            return response;
        });
        expect((await move(path, 3)).status).toBe(502);
        await abortAllDurableObjects();
        expect((await move(path, 3)).status).toBe(201);
        expect(fixture.drive.children('root').filter(file => file.name === 'new.bin')).toHaveLength(1);
    });

    it.each([403, 503])('handles a %i on final rename without destroying either version', async status => {
        const path = await create();
        expect((await put(path, 0, encoder.encode('new'))).status).toBe(201);
        recordMutations(fixture.drive, async (call, commit) => {
            if (call.body.name !== 'a.txt') return;
            if (status === 503) await commit();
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
