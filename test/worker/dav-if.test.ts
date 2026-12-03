import { DOMParser } from '@xmldom/xmldom';
import { SELF, env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTH, ORIGIN, recordMutations, seedStandardDrive } from '../support/client';
import { type MockDrive } from '../support/mock-drive';
import { invokeWorker, request, useMockDrive } from '../support/worker';

const DAV = 'DAV:';
const fixture = useMockDrive(seedStandardDrive);
let drive: MockDrive;

beforeEach(() => {
    drive = fixture.drive;
});

function fileEtagFor(id: string): string {
    const file = drive.findById(id)!;
    return `"${file.id}-${file.headRevisionId}"`;
}

async function propfindEtag(path: string, bindings?: Env): Promise<string> {
    const res = bindings
        ? await invokeWorker(bindings, path, { method: 'PROPFIND', headers: { ...AUTH, Depth: '0' } })
        : await request(path, { method: 'PROPFIND', headers: { Depth: '0' } });
    expect(res.status).toBe(207);
    const doc = new DOMParser().parseFromString(await res.text(), 'application/xml');
    const etag = doc.getElementsByTagNameNS(DAV, 'getetag')[0]?.textContent;
    expect(etag).toBeTruthy();
    return etag!;
}

describe('WebDAV If header evaluation', () => {
    it('evaluates auth before If and maps malformed If syntax to 400 without Drive writes', async () => {
        const spy = vi.spyOn(drive, 'handle');
        const unauth = await SELF.fetch(ORIGIN + '/webdav/a.txt', { headers: { If: 'malformed' } });
        expect(unauth.status).toBe(401);
        expect(unauth.headers.get('WWW-Authenticate')).toMatch(/^Basic realm=/);
        expect(spy).not.toHaveBeenCalled();

        const mutations = recordMutations(drive);
        expect((await request('/webdav/a.txt', { method: 'PUT', headers: { If: '()' }, body: 'nope' })).status).toBe(400);
        expect(mutations).toEqual([]);
    });

    it.each([
        { method: 'GET', path: '/webdav/a.txt', init: {}, fileId: 'file-a', successStatus: 200 },
        { method: 'HEAD', path: '/webdav/a.txt', init: { method: 'HEAD' }, fileId: 'file-a', successStatus: 200 },
        { method: 'PROPFIND', path: '/webdav/a.txt', init: { method: 'PROPFIND', headers: { Depth: '0' } }, fileId: 'file-a', successStatus: 207 },
        {
            method: 'PROPPATCH',
            path: '/webdav/a.txt',
            init: {
                method: 'PROPPATCH',
                headers: { 'Content-Type': 'application/xml' },
                body: '<D:propertyupdate xmlns:D="DAV:"><D:set><D:prop><D:displayname>renamed</D:displayname></D:prop></D:set></D:propertyupdate>',
            },
            fileId: 'file-a',
            successStatus: 207,
        },
        { method: 'MKCOL', path: '/webdav/new-dir', init: { method: 'MKCOL' }, matchIf: '(Not ["missing"])', successStatus: 201 },
        { method: 'PUT', path: '/webdav/a.txt', init: { method: 'PUT', body: 'updated' }, fileId: 'file-a', successStatus: 204 },
        { method: 'DELETE', path: '/webdav/a.txt', init: { method: 'DELETE' }, fileId: 'file-a', successStatus: 204 },
        { method: 'MOVE', path: '/webdav/a.txt', init: { method: 'MOVE', headers: { Destination: ORIGIN + '/webdav/moved.txt' } }, fileId: 'file-a', successStatus: 201 },
        { method: 'COPY', path: '/webdav/a.txt', init: { method: 'COPY', headers: { Destination: ORIGIN + '/webdav/copied.txt' } }, fileId: 'file-a', successStatus: 201 },
    ] as Array<{ method: string; path: string; init: RequestInit; fileId?: string; matchIf?: string; successStatus: number }>)(
        '$method returns 412 without Drive mutations on mismatch and $successStatus on match',
        async ({ method, path, init, fileId, matchIf, successStatus }) => {
            if (method === 'GET') {
                drive.replaceContent(fileId!, new TextEncoder().encode('hello world'));
            }
            const mutations = recordMutations(drive);
            const failRes = await request(path, {
                ...init,
                headers: { ...(init.headers as Record<string, string> | undefined), If: '(["stale-etag"])' },
            });
            expect(failRes.status).toBe(412);
            if (method === 'HEAD') expect(await failRes.text()).toBe('');
            expect(mutations).toEqual([]);

            const okRes = await request(path, {
                ...init,
                headers: {
                    ...(init.headers as Record<string, string> | undefined),
                    If: matchIf ?? `([${fileEtagFor(fileId!)}])`,
                },
            });
            expect(okRes.status).toBe(successStatus);
        },
    );

    it('ignores If on OPTIONS, LOCK, UNLOCK, and non-TUS PATCH', async () => {
        const failingIf = { If: '(["nonexistent"])' };
        expect((await request('/webdav/', { method: 'OPTIONS', headers: failingIf })).status).toBe(200);
        expect((await request('/remote.php/webdav', { method: 'OPTIONS', headers: failingIf })).status).toBe(204);

        const spy = vi.spyOn(drive, 'handle');
        expect((await request('/webdav/a.txt', { method: 'LOCK', headers: failingIf })).status).toBe(501);
        expect((await request('/webdav/a.txt', { method: 'UNLOCK', headers: failingIf })).status).toBe(501);
        expect(spy).not.toHaveBeenCalled();

        expect((await request('/webdav/a.txt', { method: 'PATCH', headers: failingIf })).status).toBe(405);
    });

    it('evaluates SyncIndex folder ETags, root fallback without SyncIndex, tagged transfers, oCIS %24, and cross-origin tags', async () => {
        const docsEtag = await propfindEtag('/webdav/docs/');
        expect((await request('/webdav/docs/first.txt', {
            method: 'PUT',
            headers: { If: `</webdav/docs/> ([${docsEtag}])` },
            body: 'one',
        })).status).toBe(201);

        const driveCalls = vi.spyOn(drive, 'handle');
        try {
            expect((await request('/webdav/docs/second.txt', {
                method: 'MKCOL',
                headers: { If: `</webdav/docs/> ([${docsEtag}])` },
            })).status).toBe(412);
            expect(driveCalls).not.toHaveBeenCalled();
        } finally {
            driveCalls.mockRestore();
        }

        const refreshedDocsEtag = await propfindEtag('/webdav/docs/');
        expect(refreshedDocsEtag).not.toBe(docsEtag);
        expect((await request('/webdav/docs/second.txt', {
            method: 'MKCOL',
            headers: { If: `</webdav/docs/> ([${refreshedDocsEtag}])` },
        })).status).toBe(201);

        // Tagged destination ETag check on COPY and %24 absolute URI on oCIS space MOVE.
        expect((await request('/webdav/a.txt', {
            method: 'COPY',
            headers: { Destination: ORIGIN + '/webdav/dest.txt', If: `</webdav/dest.txt> ([${fileEtagFor('file-dest')}])` },
        })).status).toBe(204);

        const copiedDestEtag = await propfindEtag('/webdav/dest.txt');
        expect((await request('/dav/spaces/personal$root/dest.txt', {
            method: 'MOVE',
            headers: {
                Destination: ORIGIN + '/dav/spaces/personal$root/dest-renamed.txt',
                If: `<${ORIGIN}/dav/spaces/personal%24root/dest.txt> ([${copiedDestEtag}])`,
            },
        })).status).toBe(201);

        // Cross-origin Resource-Tag fails without outbound fetches.
        expect((await request('/webdav/a.txt', {
            headers: { If: `<https://evil.example/webdav/a.txt> ([${fileEtagFor('file-a')}])` },
        })).status).toBe(412);

        // Root folder ETag fallback when SYNC_INDEX is unbound.
        const noSyncBindings = { ...env, SYNC_INDEX: undefined } as unknown as Env;
        const noSyncRootEtag = await propfindEtag('/webdav/', noSyncBindings);
        expect((await invokeWorker(noSyncBindings, '/webdav/', {
            method: 'PROPFIND',
            headers: { ...AUTH, Depth: '0', If: `([${noSyncRootEtag}])` },
        })).status).toBe(207);
        expect((await invokeWorker(noSyncBindings, '/webdav/', {
            method: 'PROPFIND',
            headers: { ...AUTH, Depth: '0', If: '(["stale"])' },
        })).status).toBe(412);
    });

    it('treats hidden Workspace docs as absent and bypasses file leaf cache for live ETag checks', async () => {
        drive.add({
            id: 'doc-hidden',
            name: 'native.gdoc',
            mimeType: 'application/vnd.google-apps.document',
            parents: ['root'],
        });

        expect((await request('/webdav/native.gdoc', { headers: { If: '(["any"])' } })).status).toBe(412);
        expect((await request('/webdav/native.gdoc', {
            method: 'PUT',
            headers: { If: '(Not ["any"])' },
            body: 'real file',
        })).status).toBe(201);

        drive.replaceContent('file-a', new TextEncoder().encode('initial-content'));
        const initialEtag = fileEtagFor('file-a');
        expect((await request('/webdav/a.txt', { headers: { Range: 'bytes=0-1' } })).status).toBe(206);
        drive.replaceContent('file-a', new TextEncoder().encode('external-update'));

        expect((await request('/webdav/a.txt', { headers: { If: `([${initialEtag}])` } })).status).toBe(412);
        expect((await request('/webdav/a.txt', { headers: { If: `([${fileEtagFor('file-a')}])` } })).status).toBe(200);
    });

    it('evaluates If against Request-URI vs tagged URI on TUS creation and ignores If on TUS HEAD/PATCH', async () => {
        const rootEtag = await propfindEtag('/webdav/');
        const fileAEtag = fileEtagFor('file-a');
        const tusHeaders = { 'Tus-Resumable': '1.0.0', 'Upload-Length': '6' };

        const mutations = recordMutations(drive);
        const untaggedWrongTarget = await request('/webdav/', {
            method: 'POST',
            headers: { ...tusHeaders, 'Upload-Metadata': `filename ${btoa('a.txt')}`, If: `([${fileAEtag}])` },
        });
        expect(untaggedWrongTarget.status).toBe(412);
        expect(untaggedWrongTarget.headers.get('Tus-Resumable')).toBe('1.0.0');
        expect(mutations).toEqual([]);

        const badIfTus = await request('/webdav/', {
            method: 'POST',
            headers: { ...tusHeaders, 'Upload-Metadata': `filename ${btoa('a.txt')}`, If: '()' },
        });
        expect(badIfTus.status).toBe(400);
        expect(badIfTus.headers.get('Tus-Resumable')).toBe('1.0.0');

        const badTusVersion = await request('/webdav/', {
            method: 'POST',
            headers: { 'Tus-Resumable': '0.2.2', 'Upload-Length': '6', If: '()' },
        });
        expect(badTusVersion.status).toBe(412);
        expect(badTusVersion.headers.get('Tus-Version')).toBe('1.0.0');

        const untaggedRootOk = await request('/webdav/', {
            method: 'POST',
            headers: { ...tusHeaders, 'Upload-Metadata': `filename ${btoa('tus-by-root.bin')}`, If: `([${rootEtag}])` },
        });
        expect(untaggedRootOk.status).toBe(201);
        const sessionUrl = untaggedRootOk.headers.get('Location')!;

        expect((await request(sessionUrl, {
            method: 'HEAD',
            headers: { ...AUTH, 'Tus-Resumable': '1.0.0', If: '(["wrong"])' },
        })).status).toBe(200);
        expect((await request(sessionUrl, {
            method: 'PATCH',
            headers: {
                ...AUTH,
                'Tus-Resumable': '1.0.0',
                'Content-Type': 'application/offset+octet-stream',
                'Upload-Offset': '0',
                If: '(["wrong"])',
            },
            body: new TextEncoder().encode('123456'),
        })).status).toBe(204);

        const taggedMismatch = await request('/webdav/', {
            method: 'POST',
            headers: { ...tusHeaders, 'Upload-Metadata': `filename ${btoa('a.txt')}`, If: '</webdav/a.txt> (["wrong"])' },
        });
        expect(taggedMismatch.status).toBe(412);
        expect(taggedMismatch.headers.get('Tus-Resumable')).toBe('1.0.0');

        expect((await request('/webdav/', {
            method: 'POST',
            headers: {
                ...tusHeaders,
                'Upload-Metadata': `filename ${btoa('a.txt')}`,
                If: `</webdav/a.txt> ([${fileAEtag}])`,
                'Content-Type': 'application/offset+octet-stream',
            },
            body: new TextEncoder().encode('abcdef'),
        })).status).toBe(201);

        expect((await request('/webdav/a.txt', {
            method: 'POST',
            headers: {
                ...tusHeaders,
                If: `([${fileEtagFor('file-a')}])`,
                'Content-Type': 'application/offset+octet-stream',
            },
            body: new TextEncoder().encode('ghijkl'),
        })).status).toBe(201);
    });
});
