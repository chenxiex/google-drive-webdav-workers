import { DOMParser } from '@xmldom/xmldom';
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { AUTH, FOLDER } from '../support/client';
import { generateRsaPair } from '../support/rsa';
import { invokeWorker, useMockDrive } from '../support/worker';

const DAV = 'DAV:';
const OC = 'http://owncloud.org/ns';
const ROOT_ID = 'mount-root';
const SPACE_ID = 'gdrive$mount-root';
const bindings: Env = { ...env, ROOT_ID };
const propfind = (properties = '<oc:meta-path-for-user/>') =>
    `<d:propfind xmlns:d="${DAV}" xmlns:oc="${OC}"><d:prop>${properties}</d:prop></d:propfind>`;

useMockDrive(drive => {
    drive.addFiles([
        { id: ROOT_ID, name: 'Mounted', mimeType: FOLDER, parents: ['root'] },
        { id: 'folder', name: '文档 & 100%', mimeType: FOLDER, parents: [ROOT_ID] },
        { id: 'file', name: '测 试 #1.txt', mimeType: 'text/plain', parents: ['folder'] },
        { id: 'bad-name', name: 'Not/a/segment', mimeType: 'text/plain', parents: [ROOT_ID] },
        { id: 'reserved', name: 'tus_uploads', mimeType: FOLDER, parents: [ROOT_ID] },
    ]);
});

function lookup(id: string, init: RequestInit = {}, metaBindings = bindings): Promise<Response> {
    return invokeWorker(metaBindings, '/dav/meta/' + id, {
        method: 'PROPFIND', headers: { ...AUTH, Depth: '1', 'Content-Type': 'application/xml' }, body: propfind(), ...init,
    });
}

async function properties(response: Response, href?: string): Promise<Record<string, string>> {
    expect(response.status).toBe(207);
    const document = new DOMParser().parseFromString(await response.text(), 'application/xml');
    if (href) expect(document.getElementsByTagNameNS(DAV, 'href')[0]?.textContent).toBe(href);
    expect(document.getElementsByTagNameNS(DAV, 'response')).toHaveLength(1);
    expect(document.getElementsByTagNameNS(DAV, 'status')[0]?.textContent).toBe('HTTP/1.1 200 OK');
    return Object.fromEntries(['meta-path-for-user', 'id', 'fileid', 'spaceid'].map(name =>
        [name, document.getElementsByTagNameNS(OC, name)[0]?.textContent ?? '']));
}

describe('oCIS meta path lookup', () => {
    it('resolves root, folder and file IDs into decoded paths through the published index', async () => {
        for (const [rawId, id, path, depth, href] of [
            [SPACE_ID, SPACE_ID, '/', '1', '/dav/meta/gdrive$mount-root/'],
            [SPACE_ID + '!mount-root', SPACE_ID + '!mount-root', '/', '0', '/dav/meta/gdrive$mount-root%21mount-root/'],
            [SPACE_ID + '%21folder/', SPACE_ID + '!folder', '/文档 & 100%', '0', '/dav/meta/gdrive$mount-root%21folder/'],
            ['gdrive%24mount-root%21file', SPACE_ID + '!file', '/文档 & 100%/测 试 #1.txt', '1', '/dav/meta/gdrive$mount-root%21file/'],
        ]) {
            const response = await lookup(rawId, { headers: { ...AUTH, Depth: depth } });
            expect(response.headers.get('Content-Type')).toBe('application/xml; charset=utf-8');
            expect(response.headers.get('Cache-Control')).toBe('no-store');
            expect(await properties(response, href)).toEqual({
                'meta-path-for-user': path, id, fileid: id, spaceid: SPACE_ID,
            });
        }
    });

    it('returns an empty path without exposing names for unavailable or unrepresentable resources', async () => {
        for (const id of ['missing', 'bad-name', 'reserved']) {
            expect((await properties(await lookup(SPACE_ID + '%21' + id)))['meta-path-for-user']).toBe('');
        }
    });

    it('accepts a Bearer principal for the same mounted view', async () => {
        const oidcBindings: Env = {
            ...bindings, CF_ACCESS_AUD: 'meta-test', CF_ACCESS_TEAM_DOMAIN: 'https://meta-test.cloudflareaccess.com',
            OIDC_SIGNING_KEY: (await generateRsaPair()).pkcs8Pem, OIDC_SIGNING_KID: 'meta-test',
        };
        const store = oidcBindings.AUTH_DO!;
        const issued = await store.get(store.idFromName('default')).fetch('https://auth.internal/tokens', {
            method: 'POST', body: JSON.stringify({
                clientId: 'OpenCloudAndroid', scope: 'openid email profile', sub: 'alice',
                email: 'alice@example.com', preferredUsername: 'alice', name: 'Alice',
            }),
        });
        expect(issued.status).toBe(201);
        const { accessToken } = await issued.json<{ accessToken: string }>();
        expect((await properties(await lookup(SPACE_ID + '!file', {
            headers: { Authorization: 'Bearer ' + accessToken },
        }, oidcBindings)))['meta-path-for-user']).toBe('/文档 & 100%/测 试 #1.txt');
    });

    it.each([
        [{}, 401],
        [{ Authorization: 'Basic invalid' }, 401],
    ] as const)('requires valid authentication with headers %j', async (headers, status) => {
        expect((await lookup(SPACE_ID + '!file', { headers })).status).toBe(status);
    });

    it.each([
        ['GET', undefined],
        ['PROPFIND', undefined],
        ['PROPFIND', '<d:propfind xmlns:d="DAV:"><d:allprop/></d:propfind>'],
        ['PROPFIND', propfind('<oc:fileid/>')],
    ])('requires a property lookup for %s with body %s', async (method, body) => {
        expect((await lookup(SPACE_ID + '!file', { method, body })).status).toBe(400);
    });

    it('returns the reference empty-ID propstat and leaves version routes unimplemented', async () => {
        const response = await lookup('');
        expect(response.status).toBe(207);
        const document = new DOMParser().parseFromString(await response.text(), 'application/xml');
        expect(document.getElementsByTagNameNS(DAV, 'href')[0]?.textContent).toBe('/dav/meta/');
        expect(document.getElementsByTagNameNS(DAV, 'status')[0]?.textContent).toBe('HTTP/1.1 404 Not Found');
        expect((await lookup('file/v/')).status).toBe(404);
    });

    it.each([
        ['gdrive$other%21file', 404],
        ['file', 404],
        ['personal$mount-root!file', 404],
        ['gdrive$mount-root!root', 404],
        ['file%2foutside', 404],
        ['file%zz', 400],
    ])('rejects invalid resource ID %s with %i', async (id, status) => {
        expect((await lookup(id)).status).toBe(status);
    });

    it('requires the index instead of performing a separate Drive ancestry lookup', async () => {
        expect((await lookup(SPACE_ID + '!file', {}, { ...bindings, SYNC_INDEX: undefined })).status).toBe(503);
    });
});
