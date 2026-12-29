import { DOMParser } from '@xmldom/xmldom';
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTH, FOLDER } from '../support/client';
import { type DriveFile } from '../support/mock-drive';
import { invokeWorker, useMockDrive } from '../support/worker';

const DAV = 'DAV:';
const OC = 'http://owncloud.org/ns';
const ROOT_ID = 'mount-root';
const bindings: Env = { ...env, ROOT_ID };
const report = (pattern = 'report', limit = '100') => `<oc:search-files xmlns:oc="${OC}" xmlns:D="${DAV}"><D:prop><D:displayname/><D:getcontentlength/><D:getetag/><oc:fileid/><oc:spaceid/></D:prop><oc:search><oc:pattern>${pattern}</oc:pattern><oc:limit>${limit}</oc:limit></oc:search></oc:search-files>`;

const fixture = useMockDrive(drive => {
    drive.addFiles([
        { id: ROOT_ID, name: 'Mounted', mimeType: FOLDER, parents: ['root'] },
        { id: 'level-one', name: 'One & two', mimeType: FOLDER, parents: [ROOT_ID] },
        { id: 'level-two', name: '中文', mimeType: FOLDER, parents: ['level-one'] },
        { id: 'level-three', name: '100%', mimeType: FOLDER, parents: ['level-two'] },
        { id: 'outside', name: 'Outside', mimeType: FOLDER, parents: ['root'] },
        { id: 'trash-folder', name: 'Deleted', mimeType: FOLDER, parents: [ROOT_ID], trashed: true },
        { id: 'result-folder', name: 'report folder', mimeType: FOLDER, parents: ['level-three'] },
    ]);
});

let now: number;

beforeEach(() => {
    // Advance index alarms explicitly while keeping native alarms in the future.
    now = Date.now() + 24 * 60 * 60 * 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
});

async function warmIndex(): Promise<void> {
    const namespace = bindings.SYNC_INDEX!;
    const stub = namespace.get(namespace.idFromName(`sync:${ROOT_ID}`));
    for (let attempt = 0; attempt < 100; attempt++) {
        const response = await stub.fetch('https://sync.internal/poll', {
            method: 'POST',
            body: JSON.stringify({ rootId: ROOT_ID }),
        });
        if (response.status !== 202) {
            expect(response.status).toBe(200);
            await response.body?.cancel();
            return;
        }
        await response.body?.cancel();
        const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
        expect(alarm).not.toBeNull();
        now = Math.max(now, alarm!);
        expect(await runDurableObjectAlarm(stub)).toBe(true);
    }
    throw new Error('Search fixture index did not become ready');
}

function search(body = report(), headers: HeadersInit = AUTH, searchBindings = bindings): Promise<Response> {
    return invokeWorker(searchBindings, '/dav/spaces', { method: 'REPORT', headers, body });
}

describe('oCIS Drive search', () => {
    it('filters paginated Drive matches through indexed deep parent paths', async () => {
        await warmIndex();
        const candidate = (id: string, name: string, parent: string, mimeType = 'text/plain'): DriveFile => ({
            id, name, parents: [parent], mimeType, size: '123', version: '7',
            modifiedTime: '2026-12-01T12:00:00Z', createdTime: '2026-11-01T10:00:00Z',
        });
        const pages = [
            {
                files: [
                    candidate('result-one', 'report & one.txt', 'level-three'),
                    candidate('outside-file', 'report outside.txt', 'outside'),
                    candidate('native-doc', 'report document', 'level-three', 'application/vnd.google-apps.document'),
                ],
                nextPageToken: 'search-page-two',
            },
            {
                files: [
                    candidate('result-two', 'report two.txt', 'level-three'),
                    candidate('result-folder', 'report folder', 'level-three', FOLDER),
                    candidate('trashed-descendant', 'report deleted.txt', 'trash-folder'),
                    candidate('unknown-parent', 'report unknown.txt', 'missing-folder'),
                ],
            },
        ];
        const queries: URL[] = [];
        const handle = fixture.drive.handle.bind(fixture.drive);
        const outbound = vi.spyOn(fixture.drive, 'handle').mockImplementation((input, init) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
            if (url.pathname === '/drive/v3/files' && url.searchParams.get('q')?.includes('contains')) {
                queries.push(url);
                return Promise.resolve(Response.json(pages[url.searchParams.has('pageToken') ? 1 : 0]));
            }
            return handle(input, init);
        });

        const indexCalls: { path: string; ids: string[] }[] = [];
        const namespace = bindings.SYNC_INDEX!;
        const observedNamespace = {
            idFromName: (name: string) => namespace.idFromName(name),
            get: (id: DurableObjectId) => ({
                fetch: (url: string, init: RequestInit) => {
                    indexCalls.push({ path: new URL(url).pathname, ids: JSON.parse(String(init.body)).ids });
                    return namespace.get(id).fetch(url, init);
                },
            }),
        } as typeof namespace;
        const response = await search(report(), AUTH, { ...bindings, SYNC_INDEX: observedNamespace });
        expect(response.status).toBe(207);
        expect(response.headers.get('Content-Type')).toBe('application/xml; charset=utf-8');
        expect(response.headers.get('Content-Range')).toBe('rows 0-2/3');
        const document = new DOMParser().parseFromString(await response.text(), 'application/xml');
        const results = Array.from(document.getElementsByTagNameNS(DAV, 'response'));
        const prefix = '/dav/spaces/gdrive$mount-root/One%20%26%20two/%E4%B8%AD%E6%96%87/100%25/';
        expect(results.map(result => result.getElementsByTagNameNS(DAV, 'href')[0]?.textContent)).toEqual([
            `${prefix}report%20%26%20one.txt`,
            `${prefix}report%20two.txt`,
            `${prefix}report%20folder/`,
        ]);
        expect(results.map(result => result.getElementsByTagNameNS(OC, 'fileid')[0]?.textContent)).toEqual([
            'gdrive$mount-root!result-one', 'gdrive$mount-root!result-two', 'gdrive$mount-root!result-folder',
        ]);
        expect(results.every(result => result.getElementsByTagNameNS(OC, 'spaceid')[0]?.textContent === 'gdrive$mount-root')).toBe(true);
        expect(document.getElementsByTagNameNS(DAV, 'creationdate')).toHaveLength(0);
        expect(results[0].getElementsByTagNameNS('urn:google:drive', 'createdTime')[0]?.textContent).toBe('2026-11-01T10:00:00Z');
        expect(results[0].getElementsByTagNameNS(DAV, 'getlastmodified')[0]?.textContent).toBe('Tue, 01 Dec 2026 12:00:00 GMT');
        expect(results[0].getElementsByTagNameNS(DAV, 'getcontentlength')[0]?.textContent).toBe('123');
        expect(results[0].getElementsByTagNameNS(DAV, 'getetag')[0]?.textContent).toBe('"result-one-7"');
        expect(results[2].getElementsByTagNameNS(DAV, 'getetag')[0]?.textContent).toMatch(/^"result-folder-[0-9a-f]{8}-\d+"$/);
        expect(queries).toHaveLength(2);
        expect(queries[0].searchParams.get('q')).toContain("name contains 'report'");
        expect(queries[0].searchParams.get('q')).toContain("fullText contains 'report'");
        expect(queries[0].searchParams.get('q')).toContain('trashed = false');
        expect(queries[0].searchParams.get('fields')).toContain('parents');
        expect(queries[1].searchParams.get('pageToken')).toBe('search-page-two');
        expect(indexCalls).toEqual([{
            path: '/parent-paths',
            ids: ['level-three', 'outside', 'trash-folder', 'missing-folder', 'result-folder'],
        }]);
        expect(outbound.mock.calls.some(([input]) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
            return url.pathname.startsWith('/drive/v3/files/');
        })).toBe(false);
    });

    it('returns a usable Space href for iOS search', async () => {
        const content = 'iOS search result';
        const file: DriveFile = {
            id: 'ios-result',
            name: 'report #.txt',
            mimeType: 'text/plain',
            parents: ['level-three'],
            size: String(content.length),
            version: '1',
            createdTime: '2026-11-01T10:00:00Z',
        };
        fixture.drive.add({ ...file, content: new TextEncoder().encode(content) });
        await warmIndex();

        const handle = fixture.drive.handle.bind(fixture.drive);
        vi.spyOn(fixture.drive, 'handle').mockImplementation((input, init) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
            if (url.pathname === '/drive/v3/files' && url.searchParams.get('q')?.includes('contains')) {
                return Promise.resolve(Response.json({ files: [file] }));
            }
            return handle(input, init);
        });

        const response = await invokeWorker(bindings, '/remote.php/dav/spaces', {
            method: 'REPORT',
            headers: AUTH,
            body: report(),
        });
        expect(response.status).toBe(207);
        const document = new DOMParser().parseFromString(await response.text(), 'application/xml');
        const result = document.getElementsByTagName('d:response')[0];
        const href = result?.getElementsByTagName('d:href')[0]?.textContent;
        expect(href).toBe('/remote.php/dav/spaces/gdrive$mount-root/One%20%26%20two/%E4%B8%AD%E6%96%87/100%25/report%20%23.txt');
        expect(document.getElementsByTagNameNS(DAV, 'creationdate')).toHaveLength(0);
        expect(result?.getElementsByTagNameNS('urn:google:drive', 'createdTime')[0]?.textContent).toBe('2026-11-01T10:00:00Z');
        expect(result?.getElementsByTagName('d:getcontentlength')[0]?.textContent).toBe(String(content.length));
        expect(result?.getElementsByTagName('d:status')[0]?.textContent).toBe('HTTP/1.1 200 OK');

        const download = await invokeWorker(bindings, href!, { headers: AUTH });
        expect(download.status).toBe(200);
        expect(await download.text()).toBe(content);
    });

    it.each([
        { label: 'missing credentials', body: report(), headers: {}, status: 401 },
        { label: 'malformed report', body: '<oc:search-files', headers: AUTH, status: 400 },
    ])('validates $label before contacting Drive', async ({ body, headers, status }) => {
        const outbound = vi.spyOn(fixture.drive, 'handle');
        expect((await search(body, headers)).status).toBe(status);
        expect(outbound).not.toHaveBeenCalled();
    });
});
