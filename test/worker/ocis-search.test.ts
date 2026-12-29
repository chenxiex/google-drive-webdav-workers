import { DOMParser } from '@xmldom/xmldom';
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTH, FOLDER } from '../support/client';
import { type DriveFile } from '../support/mock-drive';
import { invokeWorker, useMockDrive } from '../support/worker';

const DAV = 'DAV:';
const OC = 'http://owncloud.org/ns';
const bindings = env;
const report = (pattern = 'report', limit = '100') => `<oc:search-files xmlns:oc="${OC}" xmlns:D="${DAV}"><D:prop><D:displayname/><D:getcontentlength/><D:getetag/><oc:fileid/><oc:spaceid/></D:prop><oc:search><oc:pattern>${pattern}</oc:pattern><oc:limit>${limit}</oc:limit></oc:search></oc:search-files>`;

const fixture = useMockDrive(drive => {
    drive.addFiles([
        { id: 'level-one', name: 'One & two', mimeType: FOLDER, parents: ['root'] },
        { id: 'level-two', name: '中文', mimeType: FOLDER, parents: ['level-one'] },
        { id: 'level-three', name: '100%', mimeType: FOLDER, parents: ['level-two'] },
        { id: 'outside', name: 'Outside', mimeType: FOLDER, parents: ['root'] },
        { id: 'trash-folder', name: 'Deleted', mimeType: FOLDER, parents: ['root'], trashed: true },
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
    const stub = namespace.get(namespace.idFromName('sync'));
    for (let attempt = 0; attempt < 100; attempt++) {
        const response = await stub.fetch('https://sync.internal/poll', {
            method: 'POST',
            body: JSON.stringify({}),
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
    it('batches all candidates and returns canonical and virtual name-bearing URLs', async () => {
        const files: DriveFile[] = [
            { id: 'inside', name: 'report.txt', mimeType: 'text/plain', parents: ['level-three'], content: new TextEncoder().encode('inside') },
            { id: 'shared', name: 'Shared', mimeType: FOLDER, parents: [] },
            { id: 'outside-file', name: 'outside.txt', mimeType: 'text/plain', parents: ['shared'] },
            { id: 'loose', name: 'loose.txt', mimeType: 'text/plain', parents: [] },
            { id: 'duplicate-one', name: 'same.txt', mimeType: 'text/plain', parents: ['level-three'] },
            { id: 'duplicate-two', name: 'same.txt', mimeType: 'text/plain', parents: ['level-three'] },
            { id: 'slash', name: 'not/a/name', mimeType: 'text/plain', parents: ['level-three'] },
        ];
        fixture.drive.addFiles(files);
        await warmIndex();
        const hits = [...files, { id: 'not-indexed', name: 'report.txt', mimeType: 'text/plain', parents: ['level-three'] }];
        const handle = fixture.drive.handle.bind(fixture.drive);
        const queries: URL[] = [];
        vi.spyOn(fixture.drive, 'handle').mockImplementation((input, init) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
            if (url.pathname === '/drive/v3/files' && url.searchParams.get('q')?.includes('contains')) {
                queries.push(url);
                return Promise.resolve(Response.json(url.searchParams.has('pageToken')
                    ? { files: hits.slice(3) } : { files: hits.slice(0, 3), nextPageToken: 'next' }));
            }
            return handle(input, init);
        });
        const response = await search();
        expect(response.status).toBe(207);
        expect(response.headers.get('Content-Range')).toBe('rows 0-7/8');
        const document = new DOMParser().parseFromString(await response.text(), 'application/xml');
        const hrefs = Array.from(document.getElementsByTagNameNS(DAV, 'href')).map(node => node.textContent);
        expect(hrefs).toEqual([
            '/dav/spaces/gdrive$root/One%20%26%20two/%E4%B8%AD%E6%96%87/100%25/report.txt',
            '/dav/spaces/gdrive$root/~i-shared/Shared/',
            '/dav/spaces/gdrive$root/~p-shared/outside.txt',
            '/dav/spaces/gdrive$root/~i-loose/loose.txt',
            '/dav/spaces/gdrive$root/~i-duplicate-one/same.txt',
            '/dav/spaces/gdrive$root/~i-duplicate-two/same.txt',
            '/dav/spaces/gdrive$root/~i-slash/slash',
            '/dav/spaces/gdrive$root/~i-not-indexed/report.txt',
        ]);
        expect(queries.map(url => url.searchParams.get('pageSize'))).toEqual(['1000', '1000']);
        expect(queries[0].searchParams.get('q')).toContain("not mimeType contains 'application/vnd.google-apps.'");
        expect(queries[0].searchParams.get('fields')).toContain('capabilities(');
        expect(Array.from(document.getElementsByTagNameNS(OC, 'fileid')).map(node => node.textContent))
            .toEqual(hits.map(file => 'gdrive$root!' + file.id));
    });

    it('avoids the index for an empty Drive result', async () => {
        const handle = fixture.drive.handle.bind(fixture.drive);
        vi.spyOn(fixture.drive, 'handle').mockImplementation((input, init) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
            return url.pathname === '/drive/v3/files' ? Promise.resolve(Response.json({ files: [] })) : handle(input, init);
        });
        const namespace = { idFromName: (name: string) => env.SYNC_INDEX.idFromName(name), get: () => { throw new Error('Unexpected index access'); } } as unknown as NonNullable<Env['SYNC_INDEX']>;
        expect((await search(report(), AUTH, { ...env, SYNC_INDEX: namespace })).status).toBe(207);
    });

    it.each(['candidate budget', 'page budget', 'repeated cursor', 'incomplete response'])(
        'enforces the search %s', async mode => {
            const handle = fixture.drive.handle.bind(fixture.drive);
            let page = 0;
            vi.spyOn(fixture.drive, 'handle').mockImplementation((input, init) => {
                const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
                if (url.pathname !== '/drive/v3/files' || !url.searchParams.get('q')?.includes('contains')) return handle(input, init);
                page++;
                if (mode === 'incomplete response') return Promise.resolve(Response.json({ incompleteSearch: true }));
                if (mode === 'repeated cursor') return Promise.resolve(Response.json({ files: [], nextPageToken: 'same' }));
                if (mode === 'page budget') return Promise.resolve(Response.json({ files: [], nextPageToken: String(page) }));
                return Promise.resolve(Response.json({ files: Array.from({ length: page < 5 ? 1000 : 1 }, (_, index) => ({
                    id: 'result-' + page + '-' + index, name: 'report.txt', mimeType: 'text/plain',
                })), nextPageToken: String(page) }));
            });
            const response = await search();
            expect(response.status).toBe(mode === 'incomplete response' || mode === 'repeated cursor' ? 502 : 422);
            expect(page).toBe(mode === 'page budget' ? 40 : mode === 'candidate budget' ? 5 : mode === 'repeated cursor' ? 2 : 1);
        },
    );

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
        expect(href).toBe('/remote.php/dav/spaces/gdrive$root/One%20%26%20two/%E4%B8%AD%E6%96%87/100%25/report%20%23.txt');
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
