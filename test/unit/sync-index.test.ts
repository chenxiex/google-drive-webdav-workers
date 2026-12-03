import { describe, expect, it, vi } from 'vitest';
import { MemoryCache, scopedCacheKey } from '../../src/drive/cache';
import { folderEtag } from '../../src/sync/types';
import { FOLDER, MockDrive } from '../support/mock-drive';
import { clearFetchMock, drainUnmockedFetches, setFetchMock } from '../support/network';

describe('folderEtag and scoped MemoryCache', () => {
    it('formats folder ETags with ID, epoch, and generation', () => {
        expect(folderEtag('folder-docs', 'deadbeef', 7)).toBe('"folder-docs-deadbeef-7"');
        expect(scopedCacheKey('/docs/', { epoch: 'deadbeef', gen: 7 })).toBe('deadbeef:7:/docs/');
        expect(scopedCacheKey('/docs/', null)).toBe('/docs/');
    });

    it('isolates cache entries by (epoch, gen) while supporting logical invalidation', async () => {
        const cache = new MemoryCache();
        const scope1 = { epoch: 'aaaa1111', gen: 1 };
        const scope2 = { epoch: 'aaaa1111', gen: 2 };
        const scopeEpoch2 = { epoch: 'bbbb2222', gen: 1 };

        await cache.put(scopedCacheKey('/a/file.txt/', scope1), { id: 'old' }, 'meta', 60_000);
        await cache.put(scopedCacheKey('/a/file.txt/', scope2), { id: 'new' }, 'meta', 60_000);
        await cache.put(scopedCacheKey('/a/file.txt/', scopeEpoch2), { id: 'reseeded' }, 'meta', 60_000);
        await cache.put(scopedCacheKey('/a/', scope1), { id: 'folder-a' }, 'meta', 60_000);
        await cache.put(scopedCacheKey('folder-a', scope1), [{ id: 'f1' }], 'objects', 60_000);
        await cache.put(scopedCacheKey('/a/sub/child.txt/', scope1), { id: 'child' }, 'meta', 60_000);
        await cache.put(scopedCacheKey('/b/keep.txt/', scope1), { id: 'keep' }, 'meta', 60_000);

        expect(await cache.get(scopedCacheKey('/a/file.txt/', scope1), 'meta')).toEqual({ id: 'old' });
        expect(await cache.get(scopedCacheKey('/a/file.txt/', scope2), 'meta')).toEqual({ id: 'new' });
        expect(await cache.get(scopedCacheKey('/a/file.txt/', scopeEpoch2), 'meta')).toEqual({ id: 'reseeded' });

        await cache.invalidateFileAndParent('/a/file.txt/', 'folder-a');
        expect(await cache.get(scopedCacheKey('/a/file.txt/', scope1), 'meta')).toBeNull();
        expect(await cache.get(scopedCacheKey('/a/file.txt/', scope2), 'meta')).toBeNull();
        expect(await cache.get(scopedCacheKey('/a/file.txt/', scopeEpoch2), 'meta')).toBeNull();
        expect(await cache.get(scopedCacheKey('/a/', scope1), 'meta')).toBeNull();
        expect(await cache.get(scopedCacheKey('folder-a', scope1), 'objects')).toBeNull();
        expect(await cache.get(scopedCacheKey('/b/keep.txt/', scope1), 'meta')).toEqual({ id: 'keep' });

        await cache.invalidateTransferPath('/a/', undefined, true);
        expect(await cache.get(scopedCacheKey('/a/sub/child.txt/', scope1), 'meta')).toBeNull();
        expect(await cache.get(scopedCacheKey('/b/keep.txt/', scope1), 'meta')).toEqual({ id: 'keep' });

        await cache.put(scopedCacheKey('/', scope1), { id: 'root' }, 'meta', 60_000);
        await cache.delete('/', 'meta');
        expect(await cache.get(scopedCacheKey('/', scope1), 'meta')).toEqual({ id: 'root' });
    });
});

const authHeaders = { Authorization: 'Bearer test-access-token' };

describe('MockDrive list API contract', () => {
    it('omits driveId and parents from the My Drive root projection', async () => {
        const drive = new MockDrive();
        const response = await drive.handle('https://www.googleapis.com/drive/v3/files/root?fields=id,mimeType,parents,driveId&supportsAllDrives=true', { headers: authHeaders });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ id: 'root', mimeType: FOLDER });
    });

    it.each([
        { parent: 'empty-folder', status: 200, expected: { files: [] } },
        { parent: 'missing-parent', status: 404, expected: { error: { errors: [{ reason: 'notFound', location: 'fileId' }] } } },
    ])('returns $status when listing children of $parent', async ({ parent, status, expected }) => {
        const drive = new MockDrive();
        drive.add({ id: 'empty-folder', name: 'Empty', mimeType: FOLDER, parents: ['root'] });
        const query = new URLSearchParams({ q: `'${parent}' in parents and trashed = false`, fields: 'files(id)' });
        const response = await drive.handle(`https://www.googleapis.com/drive/v3/files?${query}`, { headers: authHeaders });
        expect(response.status).toBe(status);
        expect(await response.json()).toMatchObject(expected);
    });

    it('rejects a files.list token after changing the query or sort order', async () => {
        const drive = new MockDrive();
        drive.addFiles([
            { id: 'file-1', name: 'first', mimeType: 'text/plain', parents: ['root'] },
            { id: 'file-2', name: 'second', mimeType: 'text/plain', parents: ['root'] },
        ]);
        const base = 'https://www.googleapis.com/drive/v3/files';
        const page = new URLSearchParams({ q: 'trashed = false', pageSize: '1', fields: 'nextPageToken,files(id)' });
        const first = await drive.handle(`${base}?${page}`, { headers: authHeaders });
        const { nextPageToken } = await first.json<{ nextPageToken: string }>();
        expect(nextPageToken).toBeTruthy();

        for (const [key, value] of [['q', 'trashed = true'], ['orderBy', 'name']]) {
            const changed = new URLSearchParams(page);
            changed.set('pageToken', nextPageToken);
            changed.set(key, value);
            const response = await drive.handle(`${base}?${changed}`, { headers: authHeaders });
            expect(response.status).toBe(400);
            expect(await response.json()).toMatchObject({ error: { errors: [{ reason: 'invalid', location: 'pageToken' }] } });
        }
    });

    it.each([
        ['0', { reason: 'invalidParameter', location: 'page_size' }],
        ['1001', { reason: 'invalidParameter', location: 'page_size' }],
        ['1.5', { reason: 'invalid' }],
    ])('rejects pageSize %s on both paginated endpoints', async (pageSize, expected) => {
        const drive = new MockDrive();
        const base = 'https://www.googleapis.com/drive/v3';
        const checkpoint = await drive.handle(`${base}/changes/startPageToken`, { headers: authHeaders });
        const { startPageToken } = await checkpoint.json<{ startPageToken: string }>();
        for (const path of [`files?pageSize=${pageSize}`, `changes?pageToken=${startPageToken}&pageSize=${pageSize}`]) {
            const response = await drive.handle(`${base}/${path}`, { headers: authHeaders });
            expect(response.status).toBe(400);
            const body = await response.json<{ error: { errors: Array<{ reason: string; location?: string }> } }>();
            const { reason, location } = body.error.errors[0];
            expect({ reason, ...(location ? { location } : {}) }).toEqual(expected);
        }
    });
});

describe('MockDrive changes API contract', () => {
    it('issues monotonic startPageToken and paginates deduplicated changes in token order', async () => {
        const drive = new MockDrive();
        const startRes1 = await drive.handle('https://www.googleapis.com/drive/v3/changes/startPageToken?supportsAllDrives=true&fields=startPageToken', { headers: authHeaders });
        expect(startRes1.status).toBe(200);
        const start1 = (await startRes1.json<{ startPageToken: string }>()).startPageToken;
        expect(start1).toBe('1');

        drive.add({ id: 'dir-1', name: 'dir1', mimeType: FOLDER, parents: ['root'] });
        drive.add({ id: 'file-1', name: 'f1.txt', mimeType: 'text/plain', size: 1, content: new Uint8Array([1]), parents: ['dir-1'] });
        drive.add({ id: 'file-2', name: 'f2.txt', mimeType: 'text/plain', size: 1, content: new Uint8Array([2]), parents: ['dir-1'] });
        // Updating file-1 moves its latest change token after file-2.
        drive.replaceContent('file-1', new Uint8Array([9, 8]));

        const page1Res = await drive.handle(`https://www.googleapis.com/drive/v3/changes?pageToken=${start1}&pageSize=2&includeItemsFromAllDrives=true&supportsAllDrives=true`, { headers: authHeaders });
        expect(page1Res.status).toBe(200);
        const page1 = await page1Res.json<any>();
        expect(page1.nextPageToken).toBeTruthy();
        expect(page1.newStartPageToken).toBeUndefined();
        expect(page1.changes.map((c: any) => c.fileId)).toEqual(['dir-1', 'file-2']);

        const page2Res = await drive.handle(`https://www.googleapis.com/drive/v3/changes?pageToken=${page1.nextPageToken}&pageSize=2&includeItemsFromAllDrives=true&supportsAllDrives=true`, { headers: authHeaders });
        expect(page2Res.status).toBe(200);
        const page2 = await page2Res.json<any>();
        expect(page2.nextPageToken).toBeUndefined();
        expect(page2.newStartPageToken).toBe('5');
        expect(page2.changes.map((c: any) => c.fileId)).toEqual(['file-1']);
        expect(page2.changes[0].file).toMatchObject({ id: 'file-1', name: 'f1.txt' });

        const emptyRes = await drive.handle(`https://www.googleapis.com/drive/v3/changes?pageToken=${page2.newStartPageToken}&supportsAllDrives=true`, { headers: authHeaders });
        const empty = await emptyRes.json<any>();
        expect(empty.changes).toEqual([]);
        expect(empty.newStartPageToken).toBe('5');
    });

    it('rejects missing, invalid, and out-of-range pageTokens with 400 while preserving issued tokens', async () => {
        const drive = new MockDrive();
        const startRes = await drive.handle('https://www.googleapis.com/drive/v3/changes/startPageToken', { headers: authHeaders });
        const { startPageToken } = await startRes.json<{ startPageToken: string }>();

        for (const url of [
            'https://www.googleapis.com/drive/v3/changes',
            'https://www.googleapis.com/drive/v3/changes?pageToken=0',
            'https://www.googleapis.com/drive/v3/changes?pageToken=abc',
            'https://www.googleapis.com/drive/v3/changes?pageToken=999',
        ]) {
            const res = await drive.handle(url, { headers: authHeaders });
            expect(res.status).toBe(400);
        }

        const okRes = await drive.handle(`https://www.googleapis.com/drive/v3/changes?pageToken=${startPageToken}`, { headers: authHeaders });
        expect(okRes.status).toBe(200);
    });

    it('models trash, permanent remove, includeRemoved, and nested fields projection', async () => {
        const drive = new MockDrive();
        drive.add({ id: 'f-trash', name: 't.txt', mimeType: 'text/plain', size: 1, content: new Uint8Array([1]), parents: ['root'] });
        drive.add({ id: 'f-perm', name: 'p.txt', mimeType: 'text/plain', size: 1, content: new Uint8Array([2]), parents: ['root'] });
        const { startPageToken } = await (await drive.handle('https://www.googleapis.com/drive/v3/changes/startPageToken', { headers: authHeaders })).json<{ startPageToken: string }>();

        await drive.handle('https://www.googleapis.com/drive/v3/files/f-trash', {
            method: 'PATCH',
            headers: { ...authHeaders, 'Content-Type': 'application/json' },
            body: JSON.stringify({ trashed: true }),
        });
        drive.remove('f-perm');

        const fields = 'newStartPageToken,changes(changeType,fileId,removed,file(id,name,mimeType,parents,trashed))';
        const res = await drive.handle(`https://www.googleapis.com/drive/v3/changes?pageToken=${startPageToken}&fields=${encodeURIComponent(fields)}`, { headers: authHeaders });
        expect(res.status).toBe(200);
        const body = await res.json<any>();
        expect(body.changes).toEqual([
            {
                changeType: 'file',
                fileId: 'f-trash',
                removed: false,
                file: { id: 'f-trash', name: 't.txt', mimeType: 'text/plain', parents: ['root'], trashed: true },
            },
            { changeType: 'file', fileId: 'f-perm', removed: true },
        ]);

        const noRemovedRes = await drive.handle(`https://www.googleapis.com/drive/v3/changes?pageToken=${startPageToken}&includeRemoved=false&fields=${encodeURIComponent(fields)}`, { headers: authHeaders });
        expect((await noRemovedRes.json<any>()).changes.map((c: any) => c.fileId)).toEqual(['f-trash']);

        const badFields = await drive.handle(`https://www.googleapis.com/drive/v3/changes?pageToken=${startPageToken}&fields=${encodeURIComponent('changes(file(nonExistent))')}`, { headers: authHeaders });
        expect(badFields.status).toBe(400);
    });
});

describe('offline network isolation guard', () => {
    it('blocks and records unmocked outbound fetch across setFetchMock and vi.unstubAllGlobals', async () => {
        await expect(fetch('https://example.invalid/unit-unmocked')).rejects.toThrow(/Blocked unmocked outbound fetch/);

        setFetchMock(async () => new Response('mocked-ok', { status: 200 }));
        expect(await (await fetch('https://example.invalid/unit-mocked')).text()).toBe('mocked-ok');
        clearFetchMock();

        vi.stubGlobal('fetch', async () => new Response('ok'));
        vi.unstubAllGlobals();

        await expect(fetch('https://example.invalid/unit-after-unstub')).rejects.toThrow(/Blocked unmocked outbound fetch/);
        expect(drainUnmockedFetches()).toEqual([
            'GET https://example.invalid/unit-unmocked',
            'GET https://example.invalid/unit-after-unstub',
        ]);
    });
});
