import { DOMParser } from '@xmldom/xmldom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FOLDER, ORIGIN } from '../support/client';
import type { MockDrive } from '../support/mock-drive';
import { request, useMockDrive } from '../support/worker';

const DAV = 'DAV:';
const OC = 'http://owncloud.org/ns';
let drive: MockDrive;
const patch = (operations: string, path = '/webdav/a.txt') => request(path, { method: 'PROPPATCH', body: `<D:propertyupdate xmlns:D="DAV:" xmlns:X="urn:test" xmlns:G="urn:google:drive" xmlns:oc="http://owncloud.org/ns">${operations}</D:propertyupdate>` });
const set = (properties: string) => `<D:set><D:prop>${properties}</D:prop></D:set>`;
const remove = (properties: string) => `<D:remove><D:prop>${properties}</D:prop></D:remove>`;
const find = (properties?: string, path = '/webdav/a.txt') => request(path, { method: 'PROPFIND', headers: { Depth: '0' }, ...(properties !== undefined ? { body: `<D:propfind xmlns:D="DAV:" xmlns:X="urn:test" xmlns:G="urn:google:drive" xmlns:oc="http://owncloud.org/ns"><D:prop>${properties}</D:prop></D:propfind>` } : {}) });
const xml = (text: string) => new DOMParser().parseFromString(text, 'application/xml');
const value = (text: string, namespace: string, name: string) => xml(text).getElementsByTagNameNS(namespace, name)[0]?.textContent;
function propStatus(text: string, namespace: string, name: string): string | null | undefined {
    const node = xml(text).getElementsByTagNameNS(namespace, name)[0];
    return node?.parentNode?.parentNode?.childNodes && Array.from(node.parentNode.parentNode.childNodes).find(n => n.nodeType === 1 && n.localName === 'status')?.textContent;
}
const source = () => drive.findById('file-a')!;
const mutationCalls = (spy: ReturnType<typeof vi.spyOn>) => spy.mock.calls.filter(([input, init]: any[]) => (init?.method || (input instanceof Request ? input.method : 'GET')) === 'PATCH');

function encodeUtf16(text: string, littleEndian: boolean, bom = false): Uint8Array<ArrayBuffer> {
    const offset = bom ? 2 : 0;
    const bytes = new Uint8Array(offset + 2 * text.length);
    const view = new DataView(bytes.buffer);
    if (bom) view.setUint16(0, 0xfeff, littleEndian);
    for (let i = 0; i < text.length; i++) view.setUint16(offset + 2 * i, text.charCodeAt(i), littleEndian);
    return bytes;
}

const fixture = useMockDrive(drive => {
    drive.add({ id: 'file-a', name: 'a.txt', mimeType: 'text/plain', size: 3, content: new TextEncoder().encode('abc'), parents: ['root'] });
    drive.add({ id: 'folder-docs', name: 'docs', mimeType: FOLDER, parents: ['root'] });
});
beforeEach(() => {
    drive = fixture.drive;
});

describe('persisted WebDAV properties', () => {
    it('persists a dead property and distinguishes empty from absent', async () => {
        const response = await patch(set('<X:label>hello</X:label><X:empty/>'));
        expect(response.status).toBe(207);
        expect(propStatus(await response.text(), 'urn:test', 'label')).toBe('HTTP/1.1 200 OK');
        let body = await (await find('<X:label/><X:empty/><X:missing/>')).text();
        expect(value(body, 'urn:test', 'label')).toBe('hello');
        expect(propStatus(body, 'urn:test', 'empty')).toBe('HTTP/1.1 200 OK');
        expect(propStatus(body, 'urn:test', 'missing')).toBe('HTTP/1.1 404 Not Found');
        expect((await patch(remove('<X:label/><X:missing/>'))).status).toBe(207);
        body = await (await find('<X:label/><X:empty/>')).text();
        expect(propStatus(body, 'urn:test', 'label')).toBe('HTTP/1.1 404 Not Found');
        expect(propStatus(body, 'urn:test', 'empty')).toBe('HTTP/1.1 200 OK');
    });

    it.each([
        { encoding: 'UTF-16LE with BOM', contentType: 'application/xml', encode: (text: string) => encodeUtf16(text, true, true) },
        { encoding: 'UTF-16BE with BOM', contentType: 'application/xml; charset=utf-8', encode: (text: string) => encodeUtf16(text, false, true) },
        { encoding: 'UTF-16LE by charset', contentType: 'application/xml; charset=utf-16le', encode: (text: string) => encodeUtf16(text, true) },
        { encoding: 'UTF-16BE by charset', contentType: 'text/xml; note="value; charset=utf-8"; Charset = "UTF-16BE"', encode: (text: string) => encodeUtf16(text, false) },
        { encoding: 'UTF-8 with BOM', contentType: 'application/xml; charset=utf-16', encode: (text: string) => new TextEncoder().encode('\ufeff' + text) },
    ])('roundtrips a property using $encoding', async ({ contentType, encode }) => {
        const patchResponse = await request('/webdav/a.txt', {
            method: 'PROPPATCH',
            headers: { 'Content-Type': contentType },
            body: encode(`<D:propertyupdate xmlns:D="DAV:" xmlns:X="urn:test">${set('<X:label>中文🙂</X:label>')}</D:propertyupdate>`),
        });
        expect(patchResponse.status).toBe(207);
        expect(propStatus(await patchResponse.text(), 'urn:test', 'label')).toBe('HTTP/1.1 200 OK');

        const findResponse = await request('/webdav/a.txt', {
            method: 'PROPFIND',
            headers: { 'Content-Type': contentType, Depth: '0' },
            body: encode('<D:propfind xmlns:D="DAV:" xmlns:X="urn:test"><D:prop><X:label/></D:prop></D:propfind>'),
        });
        expect(findResponse.status).toBe(207);
        expect(findResponse.headers.get('Content-Type')).toBe('application/xml; charset=utf-8');
        const prop = xml(await findResponse.text()).getElementsByTagNameNS(DAV, 'prop')[0];
        expect(prop.childNodes.length).toBe(1);
        expect(prop.getElementsByTagNameNS('urn:test', 'label')[0]?.textContent).toBe('中文🙂');
    });

    it('returns dead properties in allprop, propname, allprop/include and deduplicates by expanded name', async () => {
        await patch(set('<X:label>secret-value</X:label>'));
        expect(value(await (await find()).text(), 'urn:test', 'label')).toBe('secret-value');
        const names = await request('/webdav/a.txt', { method: 'PROPFIND', headers: { Depth: '0' }, body: '<propfind xmlns="DAV:"><propname/></propfind>' });
        const namesBody = await names.text();
        expect(value(namesBody, 'urn:test', 'label')).toBe('');
        expect(namesBody).not.toContain('secret-value');

        const explicit = xml(await (await find('<X:label/><Y:label xmlns:Y="urn:test"/><X:missing/><X:missing/>')).text());
        expect(explicit.getElementsByTagNameNS('urn:test', 'label').length).toBe(1);
        expect(explicit.getElementsByTagNameNS('urn:test', 'missing').length).toBe(1);

        const included = await request('/webdav/a.txt', { method: 'PROPFIND', headers: { Depth: '0' }, body: '<D:propfind xmlns:D="DAV:" xmlns:X="urn:test" xmlns:Y="urn:test"><D:allprop/><D:include><X:label/><Y:label/><X:missing/><Y:missing/></D:include></D:propfind>' });
        const includeDocument = xml(await included.text());
        expect(includeDocument.getElementsByTagNameNS('urn:test', 'label').length).toBe(1);
        expect(includeDocument.getElementsByTagNameNS('urn:test', 'missing').length).toBe(1);
        expect(value(await (await request('/webdav/a.txt', { method: 'PROPFIND', headers: { Depth: '0' }, body: '<D:propfind xmlns:D="DAV:" xmlns:X="urn:test"><D:allprop/><D:include><X:missing/></D:include></D:propfind>' })).text(), 'urn:test', 'label')).toBe('secret-value');
    });

    it('manages displayname without renaming and preserves absence tombstone across COPY', async () => {
        await patch(set('<D:displayname>Friendly title</D:displayname>'));
        expect(source().name).toBe('a.txt');
        expect(value(await (await find()).text(), DAV, 'displayname')).toBe('Friendly title');
        expect((await find(undefined, '/webdav/Friendly%20title')).status).toBe(404);

        await patch(remove('<D:displayname/>'));
        expect(propStatus(await (await find('<D:displayname/>')).text(), DAV, 'displayname')).toBe('HTTP/1.1 404 Not Found');
        expect(xml(await (await find()).text()).getElementsByTagNameNS(DAV, 'displayname').length).toBe(0);
        const names = await request('/webdav/a.txt', { method: 'PROPFIND', headers: { Depth: '0' }, body: '<propfind xmlns="DAV:"><propname/></propfind>' });
        expect(xml(await names.text()).getElementsByTagNameNS(DAV, 'displayname').length).toBe(0);

        const destination = '/webdav/displayname-absent-copy.txt';
        expect((await request('/webdav/a.txt', { method: 'COPY', headers: { Destination: ORIGIN + destination } })).status).toBe(201);
        expect(propStatus(await (await find('<D:displayname/>', destination)).text(), DAV, 'displayname')).toBe('HTTP/1.1 404 Not Found');
        expect(xml(await (await find(undefined, destination)).text()).getElementsByTagNameNS(DAV, 'displayname').length).toBe(0);

        await patch(set('<D:displayname>Restored title</D:displayname>'));
        expect(value(await (await find()).text(), DAV, 'displayname')).toBe('Restored title');
    });

    it('submits native and dead changes in a single metadata PATCH and clears optional fields', async () => {
        const spy = vi.spyOn(drive, 'handle');
        const response = await patch(set('<G:description>new description</G:description><G:starred>true</G:starred><D:getlastmodified>Wed, 01 Jan 2020 00:00:00 GMT</D:getlastmodified><X:label>new</X:label>'));
        expect(response.status).toBe(207);
        expect(await response.text()).not.toContain('424');
        expect(mutationCalls(spy)).toHaveLength(1);
        expect(source().description).toBe('new description');
        expect(source().starred).toBe(true);
        expect(source().modifiedTime).toBe('2020-01-01T00:00:00.000Z');
        expect(value(await (await find()).text(), 'urn:test', 'label')).toBe('new');

        await patch(set('<G:description/><G:starred>false</G:starred><G:modifiedTime>2021-02-03T04:05:06Z</G:modifiedTime>'));
        expect(source().description).toBe('');
        expect(source().starred).toBe(false);
        expect(source().modifiedTime).toBe('2021-02-03T04:05:06.000Z');
        const cleared = await (await find('<G:description/><G:starred/>')).text();
        expect(propStatus(cleared, 'urn:google:drive', 'description')).toBe('HTTP/1.1 200 OK');
        expect(value(cleared, 'urn:google:drive', 'description')).toBe('');
        expect(value(cleared, 'urn:google:drive', 'starred')).toBe('false');
    });

    it('updates folder color, rclone DAV:lastmodified, ETag, and absent optional removals', async () => {
        const spy = vi.spyOn(drive, 'handle');
        const absentBody = await (await patch(remove('<G:description/><G:folderColorRgb/>'))).text();
        expect(propStatus(absentBody, 'urn:google:drive', 'description')).toBe('HTTP/1.1 200 OK');
        expect(propStatus(absentBody, 'urn:google:drive', 'folderColorRgb')).toBe('HTTP/1.1 200 OK');
        for (const [input, init] of mutationCalls(spy)) expect(await new Request(input, init).json()).toEqual({});

        await patch(set('<G:folderColorRgb>#ff0000</G:folderColorRgb>'), '/webdav/docs/');
        expect(drive.findById('folder-docs')!.folderColorRgb).toBe('#f83a22');

        const initialRev = source().headRevisionId;
        const initialTag = value(await (await find('<D:getetag/>')).text(), DAV, 'getetag');
        await patch(set('<X:note>meta-only</X:note>'));
        expect(source().version).toBe('2');
        expect(source().headRevisionId).toBe(initialRev);
        expect(value(await (await find('<D:getetag/>')).text(), DAV, 'getetag')).toBe(initialTag);

        const tags: (string | null | undefined)[] = [];
        for (const content of ['abcd', 'efgh']) {
            expect((await request('/webdav/a.txt', { method: 'PUT', body: content })).status).toBe(204);
            const revAfterPut = source().headRevisionId;
            const patchBody = await (await patch(set('<D:lastmodified>1577836800</D:lastmodified>'))).text();
            expect(propStatus(patchBody, DAV, 'lastmodified')).toBe('HTTP/1.1 200 OK');
            expect(source().size).toBe(4);
            expect(source().modifiedTime).toBe('2020-01-01T00:00:00.000Z');
            expect(source().headRevisionId).toBe(revAfterPut);
            expect(JSON.stringify(source().appProperties ?? {})).not.toContain('lastmodified');
            tags.push(value(await (await find('<D:getetag/>')).text(), DAV, 'getetag'));
        }
        expect(tags[0]).toBeTruthy();
        expect(tags[1]).not.toBe(tags[0]);
        expect(tags[0]).not.toBe(initialTag);
    });

    it.each([
        { label: 'present-native-remove', seedDescription: 'keep', namespace: 'urn:google:drive', prop: 'description', operations: remove('<G:description/>') + set('<X:label>not saved</X:label><G:starred>true</G:starred>') },
        { label: 'set-then-remove-native', namespace: 'urn:google:drive', prop: 'description', operations: set('<G:description>temporary</G:description><X:label>not saved</X:label>') + remove('<G:description/>') },
        { label: 'remove-starred', namespace: 'urn:google:drive', prop: 'starred', operations: remove('<G:starred/>') + set('<X:label>not saved</X:label>') },
        { label: 'remove-getlastmodified', namespace: DAV, prop: 'getlastmodified', operations: remove('<D:getlastmodified/>') + set('<X:label>not saved</X:label>') },
        { label: 'invalid-starred', namespace: 'urn:google:drive', prop: 'starred', operations: set('<G:starred>yes</G:starred><X:label>not saved</X:label>') },
        { label: 'invalid-getlastmodified', namespace: DAV, prop: 'getlastmodified', operations: set('<D:getlastmodified>yesterday</D:getlastmodified><X:label>not saved</X:label>') },
        { label: 'invalid-modifiedTime', namespace: 'urn:google:drive', prop: 'modifiedTime', operations: set('<G:modifiedTime>invalid</G:modifiedTime><X:label>not saved</X:label>') },
        { label: 'structured-description', namespace: 'urn:google:drive', prop: 'description', operations: set('<G:description><X:nested/></G:description><X:label>not saved</X:label>') },
        { label: 'structured-displayname', namespace: DAV, prop: 'displayname', operations: set('<D:displayname><X:child>invalid</X:child></D:displayname><X:label>not saved</X:label>') },
    ])('rejects invalid or unremovable property atomically ($label)', async ({ seedDescription, namespace, prop, operations }) => {
        if (seedDescription !== undefined) source().description = seedDescription;
        const spy = vi.spyOn(drive, 'handle');
        const body = await (await patch(operations)).text();
        expect(propStatus(body, namespace, prop)).toBe('HTTP/1.1 409 Conflict');
        expect(propStatus(body, 'urn:test', 'label')).toBe('HTTP/1.1 424 Failed Dependency');
        expect(mutationCalls(spy)).toHaveLength(0);
        expect(source().description).toBe(seedDescription);
        expect(source().appProperties).toBeUndefined();
    });

    it('rejects every protected property and applies none of the batch', async () => {
        const names = ['creationdate', 'getetag', 'getcontentlength', 'getcontenttype', 'resourcetype', 'supportedlock', 'lockdiscovery', 'quota-used-bytes', 'quota-available-bytes'];
        const spy = vi.spyOn(drive, 'handle');
        const body = await (await patch(set(names.map(name => `<D:${name}/>`).join('')
            + '<G:createdTime/><X:label>not saved</X:label><G:description>not saved</G:description>'))).text();
        for (const name of names) expect(propStatus(body, DAV, name)).toBe('HTTP/1.1 403 Forbidden');
        expect(propStatus(body, 'urn:google:drive', 'createdTime')).toBe('HTTP/1.1 403 Forbidden');
        expect(xml(body).getElementsByTagNameNS(DAV, 'cannot-modify-protected-property').length).toBe(names.length + 1);
        expect(propStatus(body, 'urn:test', 'label')).toBe('HTTP/1.1 424 Failed Dependency');
        expect(propStatus(body, 'urn:google:drive', 'description')).toBe('HTTP/1.1 424 Failed Dependency');
        expect(mutationCalls(spy)).toHaveLength(0);
        expect(source().description).toBeUndefined();
        expect(source().appProperties).toBeUndefined();
    });

    it.each(['COPY', 'MOVE'])('preserves dead XML properties across %s', async method => {
        await patch(set('<X:label>carried</X:label>'));
        const destination = '/webdav/destination-' + method.toLowerCase() + '.txt';
        expect((await request('/webdav/a.txt', { method, headers: { Destination: ORIGIN + destination } })).status).toBe(201);
        expect(value(await (await find(undefined, destination)).text(), 'urn:test', 'label')).toBe('carried');
    });

    it('invalidates cached property values and parent listings', async () => {
        await find();
        await request('/webdav/', { method: 'PROPFIND', headers: { Depth: '1' } });
        await patch(set('<X:label>fresh</X:label>'));
        expect(value(await (await find()).text(), 'urn:test', 'label')).toBe('fresh');
        const listing = await request('/webdav/', { method: 'PROPFIND', headers: { Depth: '1' } });
        expect(value(await listing.text(), 'urn:test', 'label')).toBe('fresh');
    });

    it('writes collection properties and reads actual My Drive root metadata', async () => {
        await patch(set('<X:label>folder</X:label>'), '/webdav/docs/');
        expect(value(await (await find(undefined, '/webdav/docs/')).text(), 'urn:test', 'label')).toBe('folder');
        const spy = vi.spyOn(drive, 'handle');
        const root = await find('<D:resourcetype/><D:displayname/>', '/webdav/');
        expect(spy.mock.calls.some(([input]) => new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).pathname === '/drive/v3/files/root')).toBe(true);
        expect(root.status).toBe(207);
        const document = xml(await root.text());
        expect(document.getElementsByTagNameNS(DAV, 'collection').length).toBe(1);
        expect(document.getElementsByTagNameNS(DAV, 'displayname')[0].textContent).toBe('My Drive');
    });

    it.each([
        { label: 'invalid XML', body: 'not XML', status: 400 },
        { label: 'malformed UTF-8', body: new Uint8Array([0xc3, 0x28]), status: 400 },
        { label: 'truncated UTF-16', body: new Uint8Array([0xff, 0xfe, 0x3c]), status: 400 },
        { label: 'UTF-16 without required BOM', body: encodeUtf16('<propertyupdate xmlns="DAV:"><set><prop><displayname>test</displayname></prop></set></propertyupdate>', false), charset: 'utf-16', status: 400 },
        { label: 'unsupported charset', body: '<propertyupdate xmlns="DAV:"><set><prop><displayname>test</displayname></prop></set></propertyupdate>', charset: 'iso-8859-1', status: 415 },
    ])('returns HTTP $status for $label without writing to Drive', async ({ body, charset, status }) => {
        const spy = vi.spyOn(drive, 'handle');
        const headers = charset ? { 'Content-Type': `application/xml; charset=${charset}` } : undefined;
        expect((await request('/webdav/a.txt', { method: 'PROPPATCH', headers, body })).status).toBe(status);
        expect(mutationCalls(spy)).toHaveLength(0);
    });

    it('returns 404 for a missing target without creating it', async () => {
        const spy = vi.spyOn(drive, 'handle');
        expect((await patch(set('<X:label>new</X:label>'), '/webdav/missing.txt')).status).toBe(404);
        expect(mutationCalls(spy)).toHaveLength(0);
    });

    it.each([
        ['PROPPATCH', encodeUtf16('x'.repeat(32 * 1024), true, true)],
        ['PROPFIND', 'x'.repeat(64 * 1024 + 1)],
    ] as const)('rejects oversized %s bodies without Drive writes', async (method, body) => {
        const spy = vi.spyOn(drive, 'handle');
        const response = await request('/webdav/a.txt', { method, body });
        expect(response.status).toBe(413);
        expect(mutationCalls(spy)).toHaveLength(0);
    });

    it.each(['propertyLengthLimitExceeded', 'propertyCountLimitExceeded'])('maps upstream quota rejection %s to 507 without applying the batch', async reason => {
        const handle = drive.handle.bind(drive);
        const spy = vi.spyOn(drive, 'handle').mockImplementation(async (input, init) => {
            if (init?.method === 'PATCH') return new Response(JSON.stringify({ error: { errors: [{ reason }] } }), { status: 403 });
            return handle(input, init);
        });
        const body = await (await patch(set('<X:label>small</X:label><G:description>not saved</G:description>'))).text();
        expect(propStatus(body, 'urn:test', 'label')).toBe('HTTP/1.1 507 Insufficient Storage');
        expect(propStatus(body, 'urn:google:drive', 'description')).toBe('HTTP/1.1 507 Insufficient Storage');
        expect(mutationCalls(spy)).toHaveLength(1);
        expect(source().appProperties).toBeUndefined();
        expect(source().description).toBeUndefined();
    });

    it('reports an upstream rejection without claiming success', async () => {
        const handle = drive.handle.bind(drive);
        vi.spyOn(drive, 'handle').mockImplementation(async (input, init) => {
            if (init?.method === 'PATCH') return new Response(JSON.stringify({ error: { errors: [{ reason: 'insufficientFilePermissions' }] } }), { status: 403 });
            return handle(input, init);
        });
        const body = await (await patch(set('<X:label>not saved</X:label>'))).text();
        expect(propStatus(body, 'urn:test', 'label')).toBe('HTTP/1.1 403 Forbidden');
        expect(source().appProperties).toBeUndefined();
    });

    it('reports an uncertain write outcome and never retries or rolls back', async () => {
        const handle = drive.handle.bind(drive);
        const spy = vi.spyOn(drive, 'handle').mockImplementation(async (input, init) => {
            const response = await handle(input, init);
            if (init?.method === 'PATCH') throw new Error('Injected lost response after commit');
            return response;
        });
        const response = await patch(set('<X:label>committed</X:label>'));
        expect(response.status).toBe(502);
        expect(await response.text()).toContain('outcome uncertain');
        expect(mutationCalls(spy)).toHaveLength(1);
        expect(value(await (await find()).text(), 'urn:test', 'label')).toBe('committed');
    });

    it('computes oc:checksums dynamically from Drive digests across uploads and folders', async () => {
        drive.add({ id: 'no-digest', name: 'no-digest.bin', mimeType: 'application/octet-stream', size: 12, parents: ['root'] });
        const abcExpected = 'SHA1:a9993e364706816aba3e25717850c26c9cd0d89d MD5:900150983cd24fb0d6963f7d28e17f72 SHA256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
        const abcdExpected = 'SHA1:81fe8bfe87576c3ecb22426f8e57847382917acf MD5:e2fc714c4727ee9395f324cd2e7f331f SHA256:88d4266fd4e6338d13b845fcf289579d209c897823b9217da3e161936f031589';
        const emptyExpected = 'SHA1:da39a3ee5e6b4b0d3255bfef95601890afd80709 MD5:d41d8cd98f00b204e9800998ecf8427e SHA256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

        const explicit = await (await find('<oc:checksums/>')).text();
        expect(propStatus(explicit, OC, 'checksums')).toBe('HTTP/1.1 200 OK');
        expect(value(explicit, OC, 'checksum')).toBe(abcExpected);
        expect(value(await (await find()).text(), OC, 'checksum')).toBe(abcExpected);

        const propnameBody = await (await request('/webdav/a.txt', { method: 'PROPFIND', headers: { Depth: '0' }, body: '<D:propfind xmlns:D="DAV:"><D:propname/></D:propfind>' })).text();
        expect(xml(propnameBody).getElementsByTagNameNS(OC, 'checksums').length).toBe(1);
        expect(propnameBody).not.toContain(abcExpected);

        expect(propStatus(await (await find('<oc:checksums/>', '/webdav/docs/')).text(), OC, 'checksums')).toBe('HTTP/1.1 404 Not Found');
        expect(xml(await (await find(undefined, '/webdav/docs/')).text()).getElementsByTagNameNS(OC, 'checksums').length).toBe(0);
        expect(propStatus(await (await find('<oc:checksums/>', '/webdav/no-digest.bin')).text(), OC, 'checksums')).toBe('HTTP/1.1 404 Not Found');

        expect((await request('/webdav/empty.txt', { method: 'PUT', body: '' })).status).toBe(201);
        expect(value(await (await find('<oc:checksums/>', '/webdav/empty.txt')).text(), OC, 'checksum')).toBe('MD5:d41d8cd98f00b204e9800998ecf8427e');
        expect((await request('/webdav/empty.txt', { method: 'PUT', body: 'abcd' })).status).toBe(204);
        expect(value(await (await find('<oc:checksums/>', '/webdav/empty.txt')).text(), OC, 'checksum')).toBe(abcdExpected);
        expect((await request('/webdav/empty.txt', { method: 'PUT', body: '' })).status).toBe(204);
        expect(value(await (await find('<oc:checksums/>', '/webdav/empty.txt')).text(), OC, 'checksum')).toBe(emptyExpected);
    });

    it.each([
        { label: 'set-prefixed', path: '/webdav/a.txt', body: `<D:propertyupdate xmlns:D="DAV:" xmlns:oc="${OC}"><D:set><D:prop><oc:checksums><oc:checksum>SHA1:0000</oc:checksum></oc:checksums></D:prop></D:set></D:propertyupdate>` },
        { label: 'set-default-ns', path: '/webdav/a.txt', body: `<D:propertyupdate xmlns:D="DAV:"><D:set><D:prop><checksums xmlns="${OC}">MD5:0000</checksums></D:prop></D:set></D:propertyupdate>` },
        { label: 'remove', path: '/webdav/a.txt', body: `<D:propertyupdate xmlns:D="DAV:" xmlns:oc="${OC}"><D:remove><D:prop><oc:checksums/></D:prop></D:remove></D:propertyupdate>` },
        { label: 'root-set', path: '/webdav/', body: `<D:propertyupdate xmlns:D="DAV:" xmlns:oc="${OC}"><D:set><D:prop><oc:checksums><oc:checksum>SHA1:0000</oc:checksum></oc:checksums></D:prop></D:set></D:propertyupdate>` },
    ])('ignores standalone oc:checksums PROPPATCH ($label) as a 200 no-op without mutating Drive', async ({ path, body }) => {
        const spy = vi.spyOn(drive, 'handle');
        const response = await request(path, { method: 'PROPPATCH', body });
        expect(response.status).toBe(207);
        expect(propStatus(await response.text(), OC, 'checksums')).toBe('HTTP/1.1 200 OK');
        expect(mutationCalls(spy)).toHaveLength(0);
        expect(source().version).toBe('1');
        expect(source().appProperties).toBeUndefined();
    });

    it('ignores oc:checksums alongside rclone DAV:lastmodified and dead properties without polluting appProperties', async () => {
        const spy = vi.spyOn(drive, 'handle');
        const rcloneBody = '<?xml version="1.0" encoding="utf-8" ?>'
            + `<D:propertyupdate xmlns:D="DAV:" xmlns:oc="${OC}"><D:set><D:prop>`
            + '<lastmodified xmlns="DAV:">1794960000</lastmodified>'
            + '<oc:checksums><oc:checksum>SHA1:81fe8bfe87576c3ecb22426f8e57847382917acf</oc:checksum></oc:checksums>'
            + '</D:prop></D:set></D:propertyupdate>';
        const response = await request('/webdav/a.txt', { method: 'PROPPATCH', body: rcloneBody });
        expect(response.status).toBe(207);
        const xmlBody = await response.text();
        expect(propStatus(xmlBody, DAV, 'lastmodified')).toBe('HTTP/1.1 200 OK');
        expect(propStatus(xmlBody, OC, 'checksums')).toBe('HTTP/1.1 200 OK');
        expect(mutationCalls(spy)).toHaveLength(1);
        expect(await new Request(mutationCalls(spy)[0][0], mutationCalls(spy)[0][1]).json()).toEqual({ modifiedTime: '2026-11-18T00:00:00.000Z' });
        expect(source().modifiedTime).toBe('2026-11-18T00:00:00.000Z');
        expect(source().appProperties ?? {}).toEqual({});
        expect(value(await (await find('<oc:checksums/>')).text(), OC, 'checksum')).toBe(
            'SHA1:a9993e364706816aba3e25717850c26c9cd0d89d MD5:900150983cd24fb0d6963f7d28e17f72 SHA256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
        );

        const mixed = await patch(set('<X:label>kept</X:label><oc:checksums><oc:checksum>SHA1:0000</oc:checksum></oc:checksums>'));
        const mixedXml = await mixed.text();
        expect(propStatus(mixedXml, 'urn:test', 'label')).toBe('HTTP/1.1 200 OK');
        expect(propStatus(mixedXml, OC, 'checksums')).toBe('HTTP/1.1 200 OK');
        expect(JSON.stringify(source().appProperties)).not.toContain('checksums');
        expect(value(await (await find()).text(), 'urn:test', 'label')).toBe('kept');
    });

    it.each([
        { label: 'protected-prop', operations: set('<D:getetag>"fake"</D:getetag><oc:checksums><oc:checksum>SHA1:0000</oc:checksum></oc:checksums>'), failedNs: DAV, failedName: 'getetag', failedStatus: 'HTTP/1.1 403 Forbidden' },
        { label: 'invalid-native', operations: set('<D:lastmodified>bad</D:lastmodified><oc:checksums><oc:checksum>SHA1:0000</oc:checksum></oc:checksums>'), failedNs: DAV, failedName: 'lastmodified', failedStatus: 'HTTP/1.1 409 Conflict' },
        { label: 'quota-exceeded', operations: set(`<X:huge>${'x'.repeat(4000)}</X:huge><oc:checksums><oc:checksum>SHA1:0000</oc:checksum></oc:checksums>`), failedNs: 'urn:test', failedName: 'huge', failedStatus: 'HTTP/1.1 507 Insufficient Storage' },
    ])('reports 424 Failed Dependency on oc:checksums when sibling property fails ($label)', async ({ operations, failedNs, failedName, failedStatus }) => {
        const spy = vi.spyOn(drive, 'handle');
        const body = await (await patch(operations)).text();
        expect(propStatus(body, failedNs, failedName)).toBe(failedStatus);
        expect(propStatus(body, OC, 'checksums')).toBe('HTTP/1.1 424 Failed Dependency');
        expect(mutationCalls(spy)).toHaveLength(0);
    });
});
