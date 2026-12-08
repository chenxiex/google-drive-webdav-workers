import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deterministicBytes, sha256Hex } from './fixtures/live-sandbox';
import { createLocalWorker } from './fixtures/local-worker';
import { createRclone, type Rclone } from './fixtures/rclone';

const profiles = ['other', 'infinitescale'] as const;
const writeMethods = new Set(['MKCOL', 'PUT', 'POST', 'PATCH', 'PROPPATCH', 'COPY', 'MOVE', 'DELETE']);
const originalMtime = new Date('2025-01-02T03:04:05Z');

interface Entry {
    Path: string;
    Size: number;
    IsDir: boolean;
    ModTime: string;
}

let worker: Awaited<ReturnType<typeof createLocalWorker>>;
let rclone: Rclone;

beforeAll(async () => {
    rclone = await createRclone();
    worker = await createLocalWorker();
    for (const vendor of profiles) {
        await rclone.configureRemote(vendor, { url: worker.url, vendor, user: 'test', password: 'pass' });
    }
    await rclone.configureRemote('bad-auth', { url: worker.url, vendor: 'other', user: 'test', password: 'wrong-test-password' });
});

afterAll(async () => {
    try {
        await worker?.dispose();
    } finally {
        await rclone?.dispose();
    }
});

async function runRecorded(...args: string[]) {
    const start = worker.requests.length;
    const output = await rclone.run(args);
    return { ...output, requests: worker.requests.slice(start) };
}

async function list(remote: string, ...flags: string[]): Promise<Entry[]> {
    const { stdout } = await rclone.run(['lsjson', remote, ...flags]);
    return JSON.parse(stdout) as Entry[];
}

async function writeSource(path: string, bytes: Uint8Array) {
    await writeFile(path, bytes);
    await utimes(path, originalMtime, originalMtime);
}

async function download(remote: string, filename: string) {
    const path = join(rclone.directory, filename);
    await rclone.run(['copyto', remote, path]);
    return readFile(path);
}

describe.each(profiles)('vendor=%s', vendor => {
    it('creates collections and round-trips regular and empty files with escaped names', async () => {
        const path = `${vendor}-lifecycle/nested`;
        const remote = `${vendor}:${path}`;
        const source = join(rclone.directory, `${vendor}-lifecycle`);
        const filename = '资料 #100%.bin';
        const bytes = deterministicBytes(0, 64 * 1024);
        await mkdir(source);
        await writeSource(join(source, filename), bytes);
        await writeSource(join(source, 'empty.bin'), Buffer.alloc(0));

        const created = await runRecorded('mkdir', remote);
        expect(created.requests).toContainEqual(expect.objectContaining({
            method: 'MKCOL', path: `/webdav/${path}/`, status: 201,
        }));
        const upload = await runRecorded('copy', source, remote);
        if (vendor === 'other') {
            const puts = upload.requests.filter(({ method }) => method === 'PUT');
            expect(puts.map(({ path, size, status }) => [decodeURIComponent(path), size, status])).toEqual(
                expect.arrayContaining([
                    [`/webdav/${path}/${filename}`, bytes.length, 201],
                    [`/webdav/${path}/empty.bin`, 0, 201],
                ]),
            );
            expect(puts).toHaveLength(2);
        } else {
            expect(upload.requests.filter(({ method }) => method === 'POST')).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({ uploadLength: bytes.length, status: 201 }),
                    expect.objectContaining({ uploadLength: 0, status: 201 }),
                ]),
            );
            expect(upload.requests).toContainEqual(expect.objectContaining({ method: 'PATCH', size: bytes.length, status: 204 }));
        }

        const entries = await list(`${vendor}:${vendor}-lifecycle`, '--recursive');
        expect(entries).toHaveLength(3);
        expect(entries).toEqual(expect.arrayContaining([
            expect.objectContaining({ Path: 'nested', IsDir: true }),
            expect.objectContaining({ Path: `nested/${filename}`, IsDir: false, Size: bytes.length }),
            expect.objectContaining({ Path: 'nested/empty.bin', IsDir: false, Size: 0 }),
        ]));
        expect(await download(`${remote}/${filename}`, `${vendor}-regular.bin`)).toEqual(bytes);
        expect(await download(`${remote}/empty.bin`, `${vendor}-empty.bin`)).toHaveLength(0);
    });

    it('uses server-side COPY, MOVE and DELETE for files and collections', async () => {
        const path = `${vendor}-transfers`;
        const remote = `${vendor}:${path}`;
        const origin = `/webdav/${path}`;
        const bytes = deterministicBytes(0, 257);
        const source = join(rclone.directory, path);
        await mkdir(source);
        await writeSource(join(source, 'original.bin'), bytes);
        await rclone.run(['copy', source, `${remote}/old-folder`]);

        const copy = await runRecorded('copyto', `${remote}/old-folder/original.bin`, `${remote}/old-folder/copy.bin`);
        expect(copy.requests).toContainEqual(expect.objectContaining({
            method: 'COPY',
            path: `${origin}/old-folder/original.bin`,
            destination: `${origin}/old-folder/copy.bin`,
            status: 201,
        }));
        expect((await list(`${remote}/old-folder`)).map(({ Path }) => Path).sort()).toEqual(['copy.bin', 'original.bin']);

        const fileMove = await runRecorded('moveto', `${remote}/old-folder/copy.bin`, `${remote}/old-folder/renamed.bin`);
        expect(fileMove.requests).toContainEqual(expect.objectContaining({
            method: 'MOVE',
            path: `${origin}/old-folder/copy.bin`,
            destination: `${origin}/old-folder/renamed.bin`,
            status: 201,
        }));
        const dirMove = await runRecorded('moveto', `${remote}/old-folder`, `${remote}/new-folder`);
        expect(dirMove.requests).toContainEqual(expect.objectContaining({
            method: 'MOVE',
            path: `${origin}/old-folder/`,
            destination: `${origin}/new-folder/`,
            status: 201,
        }));
        expect((await list(remote, '--recursive')).map(({ Path }) => Path).sort()).toEqual([
            'new-folder', 'new-folder/original.bin', 'new-folder/renamed.bin',
        ]);
        expect(await download(`${remote}/new-folder/renamed.bin`, `${vendor}-moved.bin`)).toEqual(bytes);

        const deletion = await runRecorded('deletefile', `${remote}/new-folder/renamed.bin`);
        expect(deletion.requests).toContainEqual(expect.objectContaining({
            method: 'DELETE', path: `${origin}/new-folder/renamed.bin`, status: 204,
        }));
        expect((await list(`${remote}/new-folder`)).map(({ Path }) => Path)).toEqual(['original.bin']);
        await rclone.run(['deletefile', `${remote}/new-folder/original.bin`]);
        const rmdir = await runRecorded('rmdir', `${remote}/new-folder`);
        expect(rmdir.requests).toContainEqual(expect.objectContaining({
            method: 'DELETE', path: `${origin}/new-folder/`, status: 204,
        }));
        expect(await list(remote)).toEqual([]);
    });

    it('syncs changes and deletions and avoids writes when rerun unchanged', async () => {
        const source = join(rclone.directory, `${vendor}-sync`);
        const remote = `${vendor}:${vendor}-sync`;
        const sync = ['sync', source, remote, ...(vendor === 'infinitescale' ? ['--checksum'] : [])];
        const original = deterministicBytes(0, 2048);
        const updated = deterministicBytes(64 * 1024, vendor === 'infinitescale' ? original.length : original.length + 1);
        const changed = join(source, 'changed.bin');
        const removed = join(source, 'removed.bin');
        await mkdir(source);
        await writeSource(changed, original);
        await writeSource(removed, Buffer.of(1));
        await rclone.run(sync);
        expect((await list(remote)).map(({ Path }) => Path).sort()).toEqual(['changed.bin', 'removed.bin']);

        await writeSource(changed, updated);
        await rm(removed);
        const overwrite = await runRecorded(...sync);
        if (vendor === 'infinitescale') {
            const previousSha1 = createHash('sha1').update(original).digest('hex');
            const creation = overwrite.requests.find(({ method }) => method === 'POST');
            expect(creation).toMatchObject({
                path: '/webdav/infinitescale-sync/',
                ocChecksum: `SHA1:${previousSha1}`,
                status: 201,
                location: expect.any(String),
            });
            expect(overwrite.requests).toContainEqual(expect.objectContaining({
                method: 'PATCH', path: new URL(creation!.location!).pathname, size: updated.length, status: 204,
            }));
        }
        const unchanged = await runRecorded(...sync);
        expect(unchanged.requests.filter(({ method }) => writeMethods.has(method))).toEqual([]);
        expect((await list(remote)).map(({ Path }) => Path)).toEqual(['changed.bin']);
        expect(await download(`${remote}/changed.bin`, `${vendor}-updated.bin`)).toEqual(updated);
    });
});

it('uses HTTP Range to read only the selected file bytes', async () => {
    const source = join(rclone.directory, 'range.bin');
    const bytes = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ\n'.repeat(64));
    const offset = 73;
    const count = 41;
    await writeSource(source, bytes);
    await rclone.run(['copy', source, 'other:partial']);

    const result = await runRecorded('cat', 'other:partial/range.bin', '--offset', String(offset), '--count', String(count));
    expect(result.requests).toContainEqual(expect.objectContaining({
        method: 'GET', path: '/webdav/partial/range.bin', range: `bytes=${offset}-${offset + count - 1}`, status: 206,
    }));
    expect(result.stdout).toBe(bytes.subarray(offset, offset + count).toString('utf8'));
});

it('reads quota through rclone about', async () => {
    const { stdout } = await rclone.run(['about', 'other:', '--json']);
    expect(JSON.parse(stdout)).toMatchObject({ used: 4096, free: 1073737728, total: 1073741824 });
});

it('reports invalid Basic credentials as a nonzero rclone exit and a DAV 401', async () => {
    const start = worker.requests.length;
    await expect(rclone.run(['lsjson', 'bad-auth:'])).rejects.toHaveProperty('code', expect.any(Number));
    expect(worker.requests.slice(start)).toContainEqual(expect.objectContaining({
        method: 'PROPFIND', path: '/webdav/', status: 401,
    }));
});

it('preserves the source mtime and SHA-1 and updates mtime through PROPPATCH', async () => {
    const source = join(rclone.directory, 'mtime.bin');
    const bytes = deterministicBytes(0, 1024);
    const expectedSha1 = createHash('sha1').update(bytes).digest('hex');
    const remote = 'infinitescale:metadata/mtime.bin';
    async function metadata() {
        const { stdout } = await rclone.run(['lsjson', remote, '--stat', '--hash', '--hash-type', 'SHA-1']);
        const entry = JSON.parse(stdout) as Entry & { Hashes: Record<string, string> };
        return { mtime: Date.parse(entry.ModTime), sha1: entry.Hashes.sha1 };
    }
    await writeSource(source, bytes);
    await rclone.run(['copy', source, 'infinitescale:metadata']);
    expect(await metadata()).toEqual({ mtime: originalMtime.getTime(), sha1: expectedSha1 });

    const touched = new Date('2025-02-03T04:05:06Z');
    const touch = await runRecorded('touch', remote, '--timestamp', touched.toISOString());
    expect(touch.requests).toContainEqual(expect.objectContaining({
        method: 'PROPPATCH', path: '/webdav/metadata/mtime.bin', status: 207,
    }));
    expect(await metadata()).toEqual({ mtime: touched.getTime(), sha1: expectedSha1 });
});

it('uploads three TUS chunks with consecutive offsets and downloads the committed bytes', async () => {
    const chunkSize = 10 * 1024 * 1024;
    const bytes = deterministicBytes(0, 25 * 1024 * 1024 + 123);
    const source = join(rclone.directory, 'payload.bin');
    await writeSource(source, bytes);
    const upload = await runRecorded('copy', source, 'infinitescale:chunks');
    const creations = upload.requests.filter(({ method }) => method === 'POST');
    expect(creations).toEqual([expect.objectContaining({
        uploadLength: bytes.length, size: 0, status: 201, location: expect.any(String),
    })]);
    const session = new URL(creations[0].location!);
    const mount = new URL(worker.url);
    expect(session.origin).toBe(mount.origin);
    expect(session.pathname).toMatch(/^\/webdav\/tus_uploads\/[^/]+$/);
    expect(upload.requests.filter(({ method }) => method === 'PATCH')).toEqual([
        expect.objectContaining({ path: session.pathname, size: chunkSize, status: 204, uploadOffset: 0, responseOffset: chunkSize }),
        expect.objectContaining({ path: session.pathname, size: chunkSize, status: 204, uploadOffset: chunkSize, responseOffset: 2 * chunkSize }),
        expect.objectContaining({
            path: session.pathname, size: bytes.length - 2 * chunkSize, status: 204, uploadOffset: 2 * chunkSize, responseOffset: bytes.length,
        }),
    ]);
    const downloaded = await download('infinitescale:chunks/payload.bin', 'chunks-downloaded.bin');
    expect(downloaded).toHaveLength(bytes.length);
    expect(sha256Hex(downloaded)).toBe(sha256Hex(bytes));
});
