import { DOMParser, type Document, type Element, type Node } from '@xmldom/xmldom';
import { env } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTH, FOLDER, ORIGIN, installDriveMock } from '../support/client';
import { type MockDrive } from '../support/mock-drive';
import { generateRsaPair } from '../support/rsa';
import { invokeWorker, useMockDrive } from '../support/worker';

const DAV = 'DAV:';
const OC = 'http://owncloud.org/ns';
const xml = (text: string) => new DOMParser().parseFromString(text, 'application/xml');
const propValue = (doc: Document | Element, ns: string, name: string) => doc.getElementsByTagNameNS(ns, name)[0]?.textContent;

let signingKey: string;
let drive: MockDrive;

beforeAll(async () => {
    signingKey = (await generateRsaPair()).pkcs8Pem;
});

const fixture = useMockDrive(d => {
    d.add({ id: 'folder-docs', name: 'docs', mimeType: FOLDER, parents: ['root'] });
    d.add({
        id: 'file-a',
        name: 'a.txt',
        mimeType: 'text/plain',
        size: 3,
        content: new TextEncoder().encode('abc'),
        parents: ['root'],
    });
    d.add({
        id: 'file-img',
        name: 'photo.png',
        mimeType: 'image/png',
        size: 4,
        content: new Uint8Array([137, 80, 78, 71]),
        parents: ['folder-docs'],
        thumbnailLink: 'https://thumb.example/photo',
    });
});

beforeEach(() => {
    drive = fixture.drive;
});

function oidcBindings(overrides: Partial<Env> = {}): Env {
    return {
        ...env,
        CF_ACCESS_AUD: 'cf-access-test-aud',
        CF_ACCESS_TEAM_DOMAIN: 'https://access-test.cloudflareaccess.com',
        OIDC_SIGNING_KEY: signingKey,
        OIDC_SIGNING_KID: 'worker-kid-1',
        ...overrides,
    };
}

async function issueBearerToken(bindings: Env, scope = 'openid email profile'): Promise<string> {
    const store = bindings.AUTH_DO!;
    const response = await store.get(store.idFromName('default')).fetch('https://auth.internal/tokens', {
        method: 'POST',
        body: JSON.stringify({
            clientId: 'OpenCloudAndroid',
            scope,
            sub: 'cf-sub-alice',
            email: 'alice@example.com',
            preferredUsername: 'alice@example.com',
            name: 'Alice Example',
        }),
    });
    expect(response.status).toBe(201);
    return (await response.json<{ accessToken: string }>()).accessToken;
}

function propStatus(doc: Document | Element, ns: string, name: string): string | null | undefined {
    const node = doc.getElementsByTagNameNS(ns, name)[0];
    const propstat = node?.parentNode?.parentNode;
    if (!propstat) return undefined;
    for (let child: Node | null = propstat.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 1 && (child as Element).localName === 'status') {
            return child.textContent;
        }
    }
    return undefined;
}

describe('OC-07 unified mount routing matrix', () => {
    it('continues a chunk upload on cached email paths after the token scope narrows', async () => {
        const bindings = oidcBindings();
        const upload = '/remote.php/dav/uploads/alice%40example.com/' + crypto.randomUUID();
        const destination = '/remote.php/dav/files/alice%40example.com/upload.txt';
        const created = await invokeWorker(bindings, upload, {
            method: 'MKCOL', headers: { Authorization: `Bearer ${await issueBearerToken(bindings)}` },
        });
        expect(created.status).toBe(201);

        const headers = { Authorization: `Bearer ${await issueBearerToken(bindings, 'openid')}` };
        const part = await invokeWorker(bindings, upload + '/0', { method: 'PUT', headers, body: 'abc' });
        expect(part.status).toBe(201);
        const moved = await invokeWorker(bindings, upload + '/.file', {
            method: 'MOVE', headers: { ...headers, Destination: ORIGIN + destination, 'OC-Total-Length': '3' },
        });
        expect(moved.status).toBe(201);
        const downloaded = await invokeWorker(bindings, destination, { headers });
        expect(await downloaded.text()).toBe('abc');
    });

    it.each([
        { label: 'generic /webdav/', base: '/webdav/', rootProbe: '/webdav/', authMode: 'basic', expectedHrefBase: '/webdav/' },
        { label: 'space literal $', base: '/dav/spaces/gdrive$root/', rootProbe: '/dav/spaces/gdrive$root', authMode: 'basic', expectedHrefBase: '/dav/spaces/gdrive$root/' },
        { label: 'space encoded %24', base: '/dav/spaces/gdrive%24root/', rootProbe: '/dav/spaces/gdrive%24root', authMode: 'bearer', expectedHrefBase: '/dav/spaces/gdrive$root/' },
        { label: 'remote.php webdav', base: '/remote.php/webdav/', rootProbe: '/remote.php/webdav', authMode: 'basic', expectedHrefBase: '/remote.php/webdav/' },
        { label: 'remote.php files Basic', base: '/remote.php/dav/files/test/', rootProbe: '/remote.php/dav/files/test', authMode: 'basic', expectedHrefBase: '/remote.php/dav/files/test/' },
        { label: 'remote.php files Bearer', base: '/remote.php/dav/files/alice%40example.com/', rootProbe: '/remote.php/dav/files/alice@example.com', authMode: 'bearer', expectedHrefBase: '/remote.php/dav/files/alice%40example.com/' },
    ] as const)('keeps DAV hrefs, TUS sessions and MOVE destinations on $label', async ({ base, rootProbe, authMode, expectedHrefBase }) => {
        const bindings = authMode === 'bearer' ? oidcBindings() : env;
        const authHeader = authMode === 'bearer'
            ? { Authorization: `Bearer ${await issueBearerToken(bindings)}` }
            : AUTH;
        const call = (path: string, init: RequestInit = {}) => invokeWorker(bindings, path, {
            ...init,
            headers: { ...authHeader, ...(init.headers as Record<string, string> | undefined) },
        });

        // Root PROPFIND (without trailing slash on oCIS mounts, no 301 redirect)
        const rootProp = await call(rootProbe, { method: 'PROPFIND', headers: { Depth: '1' } });
        expect(rootProp.status).toBe(207);
        expect(rootProp.headers.get('Content-Type')).toBe('application/xml; charset=utf-8');
        const rootXml = await rootProp.text();
        expect(rootXml).toContain(`<D:href>${expectedHrefBase}</D:href>`);
        expect(rootXml).toContain(`<D:href>${expectedHrefBase}a.txt</D:href>`);

        // Follow the advertised upload URL and move the result using the canonical href.
        const tusPayload = new TextEncoder().encode('tus-mount-bytes');
        const tusCreate = await call(`${base}docs`, {
            method: 'POST',
            headers: {
                'Tus-Resumable': '1.0.0',
                'Upload-Length': String(tusPayload.length),
                'Upload-Metadata': `filename ${btoa('tus.bin')}`,
            },
        });
        expect(tusCreate.status).toBe(201);
        const location = tusCreate.headers.get('Location')!;
        expect(location).toBe(`${ORIGIN}${expectedHrefBase}tus_uploads/${location.split('/').pop()}`);
        const tusPath = new URL(location).pathname;
        expect((await call(tusPath, { method: 'HEAD' })).headers.get('Upload-Offset')).toBe('0');
        const tusPatch = await call(tusPath, {
            method: 'PATCH',
            headers: {
                'Tus-Resumable': '1.0.0',
                'Content-Type': 'application/offset+octet-stream',
                'Upload-Offset': '0',
            },
            body: tusPayload,
        });
        expect(tusPatch.status).toBe(204);
        const destination = `${ORIGIN}${expectedHrefBase}moved.bin`;
        const moved = await call(`${base}docs/tus.bin`, {
            method: 'MOVE',
            headers: { Destination: destination, 'If-Match': tusPatch.headers.get('ETag')! },
        });
        expect(moved.status).toBe(201);
        expect(moved.headers.get('Location')).toBe(destination);
        const downloaded = await call(`${base}moved.bin`);
        expect(downloaded.status).toBe(200);
        expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(tusPayload);
    });
});

describe('OC-07 auth gates, mount isolation, and single-pass decoding', () => {
    beforeEach(async () => {
        // Resolve the 'root' alias before measuring request-specific Drive calls.
        expect((await invokeWorker(env, '/webdav/', { method: 'HEAD', headers: AUTH })).status).toBe(200);
    });

    it('enforces Bearer-preferred 401 on oCIS mounts and isolates unknown spaces/users and cross-mount transfers', async () => {
        const bindings = oidcBindings();
        const token = await issueBearerToken(bindings);

        const unauthSpace = await invokeWorker(bindings, '/dav/spaces/gdrive$root/', { method: 'PROPFIND' });
        expect(unauthSpace.status).toBe(401);
        expect(unauthSpace.headers.get('WWW-Authenticate')).toContain('Bearer ');

        const spy = vi.spyOn(drive, 'handle');
        for (const badPath of [
            '/dav/spaces/gdrive$other/',
            '/dav/spaces/gdrive%2524root/',
            '/dav/spaces/',
            '/remote.php/dav/files/other/',
        ]) {
            expect((await invokeWorker(bindings, badPath, {
                method: 'PROPFIND',
                headers: { Authorization: `Bearer ${token}` },
            })).status, badPath).toBe(404);
        }
        for (const [src, dest] of [
            ['/dav/spaces/gdrive$root/a.txt', `${ORIGIN}/webdav/cross.txt`],
            ['/remote.php/webdav/a.txt', `${ORIGIN}/remote.php/dav/files/test/cross.txt`],
            ['/dav/spaces/gdrive$root/a.txt', `${ORIGIN}/dav/spaces/gdrive$other/cross.txt`],
        ]) {
            expect((await invokeWorker(env, src, {
                method: 'MOVE',
                headers: { ...AUTH, Destination: dest },
            })).status).toBe(403);
        }
        expect((await invokeWorker(env, '/dav/spaces/gdrive$root/a.txt', {
            method: 'COPY',
            headers: { ...AUTH, Destination: 'https://evil.example/dav/spaces/gdrive$root/evil.txt' },
        })).status).toBe(502);
        expect(spy).not.toHaveBeenCalled();
    });

    it('decodes segments once (preserving literal % names) and blocks traversal/malformed paths', async () => {
        const spy = vi.spyOn(drive, 'handle');
        expect((await invokeWorker(env, '/dav/spaces/gdrive$root/%2e%2e/secret', { headers: AUTH })).status).toBe(404);
        for (const badPath of [
            '/dav/spaces/gdrive$root/dir%2ffile.txt',
            '/dav/spaces/gdrive$root/dir%5cfile.txt',
            '/dav/spaces/gdrive$root/null%00.txt',
            '/dav/spaces/gdrive$root/%zz',
        ]) {
            expect((await invokeWorker(env, badPath, { headers: AUTH })).status, badPath).toBe(400);
        }
        expect(spy).not.toHaveBeenCalled();

        // Single-pass decoding: "a%20b.txt" encoded once as "a%2520b.txt", "100% done.txt" as "100%25%20done.txt"
        for (const [rawSeg, literalName] of [
            ['a%2520b.txt', 'a%20b.txt'],
            ['100%25%20done.txt', '100% done.txt'],
        ]) {
            const path = `/dav/spaces/gdrive$root/${rawSeg}`;
            expect((await invokeWorker(env, path, {
                method: 'PUT',
                headers: { ...AUTH, 'Content-Type': 'text/plain' },
                body: literalName,
            })).status).toBe(201);
            expect(drive.children('root').some(f => f.name === literalName)).toBe(true);

            const propRes = await invokeWorker(env, path, {
                method: 'PROPFIND',
                headers: { ...AUTH, Depth: '0' },
            });
            expect(propRes.status).toBe(207);
            const propDoc = xml(await propRes.text());
            expect(propValue(propDoc, DAV, 'href')).toBe(path);
            expect(propValue(propDoc, DAV, 'displayname')).toBe(literalName);
            expect(await (await invokeWorker(env, path, { headers: AUTH })).text()).toBe(literalName);
        }
    });
});

describe('OC-07 PROPFIND oCIS properties, Prefer: return=minimal, and Depth checks', () => {
    const android = 'Mozilla/5.0 (Android) ownCloud-android/5.0.0';
    it.each([
        { path: '/webdav/', generic: true, userAgent: android },
        { path: '/custom-dav/', generic: true, basePath: '/custom-dav/' },
        { path: '/dav/spaces/gdrive$root/', generic: false },
        { path: '/remote.php/dav/spaces/gdrive$root/', generic: false, userAgent: android },
        { path: '/remote.php/webdav/', generic: false },
        { path: '/remote.php/dav/files/test/', generic: false },
    ])('serves creation times by mount on $path', async ({ path, generic, basePath, userAgent }) => {
        const bindings = basePath ? { ...env, WEBDAV_PATH: basePath } : env;
        const response = await invokeWorker(bindings, path, {
            method: 'PROPFIND',
            headers: { ...AUTH, Depth: '1', ...(userAgent ? { 'User-Agent': userAgent } : {}) },
            body: '<D:propfind xmlns:D="DAV:" xmlns:G="urn:google:drive"><D:prop><D:creationdate/><D:getlastmodified/><G:createdTime/></D:prop></D:propfind>',
        });
        expect(response.status).toBe(207);
        const doc = xml(await response.text());
        const responses = Array.from(doc.getElementsByTagNameNS(DAV, 'response'));
        expect(responses).toHaveLength(3);
        for (const resource of responses) {
            expect(propStatus(resource, DAV, 'creationdate')).toBe(generic ? 'HTTP/1.1 200 OK' : 'HTTP/1.1 404 Not Found');
            if (generic) expect(propValue(resource, DAV, 'creationdate')).toBe('2024-01-01T00:00:00.000Z');
            expect(propStatus(resource, DAV, 'getlastmodified')).toBe('HTTP/1.1 200 OK');
            expect(propValue(resource, DAV, 'getlastmodified')).toBe('Mon, 01 Jan 2024 00:00:00 GMT');
            expect(propStatus(resource, 'urn:google:drive', 'createdTime')).toBe('HTTP/1.1 200 OK');
            expect(propValue(resource, 'urn:google:drive', 'createdTime')).toBe('2024-01-01T00:00:00.000Z');
        }
    });

    it.each([
        { mode: 'allprop', body: '<D:allprop/>', prefer: '' },
        { mode: 'propname', body: '<D:propname/>', prefer: '' },
        { mode: 'minimal', body: '<D:prop><D:creationdate/><D:getlastmodified/><G:createdTime/></D:prop>', prefer: 'return=minimal' },
    ])('omits unavailable creationdate from oCIS $mode responses', async ({ body, prefer }) => {
        const response = await invokeWorker(env, '/dav/spaces/gdrive$root/', {
            method: 'PROPFIND',
            headers: { ...AUTH, Depth: '0', ...(prefer ? { Prefer: prefer } : {}) },
            body: `<D:propfind xmlns:D="DAV:" xmlns:G="urn:google:drive">${body}</D:propfind>`,
        });
        expect(response.status).toBe(207);
        const doc = xml(await response.text());
        expect(doc.getElementsByTagNameNS(DAV, 'creationdate')).toHaveLength(0);
        expect(doc.getElementsByTagNameNS(DAV, 'getlastmodified')).toHaveLength(1);
        expect(doc.getElementsByTagNameNS('urn:google:drive', 'createdTime')).toHaveLength(1);
        if (prefer) expect(response.headers.get('Preference-Applied')).toBe(prefer);
    });

    it('emits Desktop and Android oc:* properties, stabilizes oc:id across MOVE, and enforces root/read-only rules', async () => {
        drive.add({ id: 'child-dir', name: 'sub', mimeType: FOLDER, parents: ['root'] });
        drive.add({ id: 'child-file', name: 'item.txt', mimeType: 'text/plain', size: 5, content: new Uint8Array([1, 2, 3, 4, 5]), parents: ['child-dir'] });
        drive.add({
            id: 'child-img',
            name: 'pic.png',
            mimeType: 'image/png',
            size: 4,
            content: new Uint8Array([1, 2, 3, 4]),
            parents: ['root'],
            thumbnailLink: 'https://thumb.example/pic',
        });
        installDriveMock(drive);

        const customEnv = oidcBindings({ ASSETS: {} as Fetcher });
        const propXml = await (await invokeWorker(customEnv, '/dav/spaces/gdrive$root/', {
            method: 'PROPFIND',
            headers: { ...AUTH, Depth: '1' },
        })).text();
        const doc = xml(propXml);
        const responses = Array.from(doc.getElementsByTagNameNS(DAV, 'response'));
        expect(responses).toHaveLength(5);

        const byHref = new Map(responses.map(node => [node.getElementsByTagNameNS(DAV, 'href')[0]?.textContent, node]));
        const rootNode = byHref.get('/dav/spaces/gdrive$root/')!;
        expect(rootNode.getElementsByTagNameNS(OC, 'id')[0]?.textContent).toBe('gdrive$root!root');
        expect(rootNode.getElementsByTagNameNS(OC, 'fileid')[0]?.textContent).toBe('gdrive$root!root');
        expect(rootNode.getElementsByTagNameNS(OC, 'spaceid')[0]?.textContent).toBe('gdrive$root');
        expect(propValue(rootNode, OC, 'file-parent')).toBe('gdrive$root');
        expect(propValue(rootNode, OC, 'privatelink')).toBe(ORIGIN + '/f/gdrive$root%21root');
        expect(rootNode.getElementsByTagNameNS(OC, 'name')[0]?.textContent).toBe('My Drive');
        expect(rootNode.getElementsByTagNameNS(OC, 'permissions')[0]?.textContent).toBe('RDNVCK');
        expect(rootNode.getElementsByTagNameNS(OC, 'size')[0]?.textContent).toBe('0');
        expect(rootNode.getElementsByTagNameNS(OC, 'has-preview')[0]?.textContent).toBe('0');
        expect(rootNode.getElementsByTagNameNS(DAV, 'getcontentlength').length).toBe(0);

        const dirNode = byHref.get('/dav/spaces/gdrive$root/sub/')!;
        expect(dirNode.getElementsByTagNameNS(OC, 'file-parent')[0]?.textContent).toBe('gdrive$root!root');
        expect(dirNode.getElementsByTagNameNS(OC, 'permissions')[0]?.textContent).toBe('RDNVCK');
        expect(dirNode.getElementsByTagNameNS(OC, 'size')[0]?.textContent).toBe('0');
        expect(dirNode.getElementsByTagNameNS(OC, 'has-preview')[0]?.textContent).toBe('0');
        expect(dirNode.getElementsByTagNameNS(DAV, 'getcontentlength').length).toBe(0);

        const imgNode = byHref.get('/dav/spaces/gdrive$root/pic.png')!;
        expect(propValue(imgNode, OC, 'privatelink')).toBe(ORIGIN + '/f/gdrive$root%21child-img');
        expect(imgNode.getElementsByTagNameNS(OC, 'id')[0]?.textContent).toBe('gdrive$root!child-img');
        expect(imgNode.getElementsByTagNameNS(OC, 'file-parent')[0]?.textContent).toBe('gdrive$root!root');
        expect(imgNode.getElementsByTagNameNS(OC, 'permissions')[0]?.textContent).toBe('RDNVW');
        expect(imgNode.getElementsByTagNameNS(OC, 'size')[0]?.textContent).toBe('4');
        expect(imgNode.getElementsByTagNameNS(OC, 'has-preview')[0]?.textContent).toBe('1');
        expect(imgNode.getElementsByTagNameNS(OC, 'checksum')[0]?.textContent).toContain('SHA1:');

        // MOVE preserves oc:id and updates oc:file-parent
        expect((await invokeWorker(customEnv, '/dav/spaces/gdrive$root/sub/item.txt', {
            method: 'MOVE',
            headers: { ...AUTH, Destination: ORIGIN + '/dav/spaces/gdrive$root/moved-item.txt' },
        })).status).toBe(201);
        const movedDoc = xml(await (await invokeWorker(customEnv, '/dav/spaces/gdrive$root/moved-item.txt', {
            method: 'PROPFIND',
            headers: { ...AUTH, Depth: '0' },
        })).text());
        expect(propValue(movedDoc, OC, 'id')).toBe('gdrive$root!child-file');
        expect(propValue(movedDoc, OC, 'file-parent')).toBe('gdrive$root!root');
        expect(propValue(movedDoc, OC, 'has-preview')).toBe('0');

        // Live oc:* properties are protected on PROPPATCH (403) while oc:checksums remains a 200 no-op
        const patchRes = await invokeWorker(customEnv, '/dav/spaces/gdrive$root/moved-item.txt', {
            method: 'PROPPATCH',
            headers: AUTH,
            body: `<D:propertyupdate xmlns:D="DAV:" xmlns:oc="${OC}"><D:set><D:prop><oc:id>fake</oc:id><oc:privatelink>fake</oc:privatelink><oc:permissions>R</oc:permissions><oc:checksums><oc:checksum>SHA1:0000</oc:checksum></oc:checksums></D:prop></D:set></D:propertyupdate>`,
        });
        expect(patchRes.status).toBe(207);
        const patchDoc = xml(await patchRes.text());
        expect(propStatus(patchDoc, OC, 'id')).toBe('HTTP/1.1 403 Forbidden');
        expect(propStatus(patchDoc, OC, 'privatelink')).toBe('HTTP/1.1 403 Forbidden');
        expect(propStatus(patchDoc, OC, 'permissions')).toBe('HTTP/1.1 403 Forbidden');
        expect(propStatus(patchDoc, OC, 'checksums')).toBe('HTTP/1.1 424 Failed Dependency');
    });

    it('supports Prefer: return=minimal and enforces Depth 0/1 vs infinity (403) and invalid Depth (400)', async () => {
        const body = `<D:propfind xmlns:D="DAV:" xmlns:oc="${OC}"><D:prop><oc:id/><oc:share-types/><oc:privatelink/><oc:downloadURL/><oc:dDC/><oc:data-fingerprint/></D:prop></D:propfind>`;

        const normal = await invokeWorker(env, '/dav/spaces/gdrive$root/a.txt', {
            method: 'PROPFIND',
            headers: { ...AUTH, Depth: '0' },
            body,
        });
        expect(normal.status).toBe(207);
        expect(normal.headers.get('Preference-Applied')).toBeNull();
        const normalDoc = xml(await normal.text());
        expect(propStatus(normalDoc, OC, 'id')).toBe('HTTP/1.1 200 OK');
        expect(propStatus(normalDoc, OC, 'privatelink')).toBe('HTTP/1.1 404 Not Found');
        expect(propStatus(normalDoc, OC, 'share-types')).toBe('HTTP/1.1 404 Not Found');

        const minimal = await invokeWorker(env, '/dav/spaces/gdrive$root/a.txt', {
            method: 'PROPFIND',
            headers: { ...AUTH, Depth: '0', Prefer: 'handling=lenient, return=minimal' },
            body,
        });
        expect(minimal.status).toBe(207);
        expect(minimal.headers.get('Preference-Applied')).toBe('return=minimal');
        const minimalText = await minimal.text();
        expect(minimalText).not.toContain('404 Not Found');
        expect(minimalText).not.toContain('share-types');
        expect(propValue(xml(minimalText), OC, 'id')).toBe('gdrive$root!file-a');

        const allMissingMinimal = await invokeWorker(env, '/dav/spaces/gdrive$root/a.txt', {
            method: 'PROPFIND',
            headers: { ...AUTH, Depth: '0', Prefer: 'return="minimal"' },
            body: `<D:propfind xmlns:D="DAV:" xmlns:oc="${OC}"><D:prop><oc:share-types/></D:prop></D:propfind>`,
        });
        expect(allMissingMinimal.status).toBe(207);
        expect(allMissingMinimal.headers.get('Preference-Applied')).toBe('return=minimal');
        const allMissingText = await allMissingMinimal.text();
        expect(allMissingText).toContain('HTTP/1.1 200 OK');
        expect(allMissingText).not.toContain('404 Not Found');

        const spy = vi.spyOn(drive, 'handle');
        const infinityRes = await invokeWorker(env, '/dav/spaces/gdrive$root/', {
            method: 'PROPFIND',
            headers: { ...AUTH, Depth: 'infinity' },
        });
        expect(infinityRes.status).toBe(403);
        expect(infinityRes.headers.get('Content-Type')).toBe('application/xml; charset=utf-8');
        expect(await infinityRes.text()).toContain('<D:propfind-finite-depth/>');
        expect((await invokeWorker(env, '/dav/spaces/gdrive$root/', {
            method: 'PROPFIND',
            headers: { ...AUTH, Depth: '2' },
        })).status).toBe(400);
        expect(spy).not.toHaveBeenCalled();
    });

    it('enforces 7A native doc exclusion and 8B folder COPY (Depth 0 & infinity) on /dav/spaces/', async () => {
        drive.add({ id: 'ws-doc', name: 'Secret Doc', mimeType: 'application/vnd.google-apps.document', parents: ['folder-docs'] });

        const listText = await (await invokeWorker(env, '/dav/spaces/gdrive$root/docs/', {
            method: 'PROPFIND',
            headers: { ...AUTH, Depth: '1' },
        })).text();
        expect(listText).not.toContain('Secret Doc');
        expect((await invokeWorker(env, '/dav/spaces/gdrive$root/docs/Secret%20Doc', { headers: AUTH })).status).toBe(404);

        const shallow = await invokeWorker(env, '/dav/spaces/gdrive$root/docs/', {
            method: 'COPY',
            headers: { ...AUTH, Destination: ORIGIN + '/dav/spaces/gdrive$root/docs-shallow/', Depth: '0' },
        });
        expect(shallow.status).toBe(201);
        expect((await invokeWorker(env, '/dav/spaces/gdrive$root/docs-shallow/photo.png', {
            method: 'HEAD',
            headers: AUTH,
        })).status).toBe(404);

        const recursive = await invokeWorker(env, '/dav/spaces/gdrive$root/docs/', {
            method: 'COPY',
            headers: { ...AUTH, Destination: ORIGIN + '/dav/spaces/gdrive$root/docs-full/', Depth: 'infinity' },
        });
        expect(recursive.status).toBe(201);
        expect((await invokeWorker(env, '/dav/spaces/gdrive$root/docs-full/photo.png', {
            method: 'HEAD',
            headers: AUTH,
        })).status).toBe(200);
        expect((await invokeWorker(env, '/dav/spaces/gdrive$root/docs-full/Secret%20Doc', {
            method: 'HEAD',
            headers: AUTH,
        })).status).toBe(404);
    });
});
