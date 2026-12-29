import { DOMParser } from '@xmldom/xmldom';
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { AUTH, FOLDER, ORIGIN } from '../support/client';
import { invokeWorker, useMockDrive } from '../support/worker';

const bindings = { ...env, ROOT_ID: 'mount' };
const base = '/dav/spaces/gdrive$mount';
const file = base + '!second';
const folder = base + '!right';
const fixture = useMockDrive(drive => {
    drive.addFiles([
        { id: 'mount', name: 'Space', mimeType: FOLDER, parents: ['root'] },
        { id: 'outside', name: 'Other', mimeType: FOLDER, parents: ['root'] },
        { id: 'left', name: 'Same', mimeType: FOLDER, parents: ['mount'] },
        { id: 'right', name: 'Same', mimeType: FOLDER, parents: ['mount'] },
        { id: 'child', name: 'Child', mimeType: FOLDER, parents: ['right'] },
        ...['first', 'second'].map(id => ({
            id, name: 'same.txt', mimeType: 'text/plain', parents: ['right'],
            size: id.length, content: new TextEncoder().encode(id),
        })),
    ]);
});

function call(path: string, method = 'GET', headers: Record<string, string> = {}, body?: string) {
    return invokeWorker(bindings, path, { method, headers: { ...AUTH, ...headers }, body });
}

describe('oCIS resource addressing', () => {
    it('selects the requested sibling across reads, conditional writes and deletion', async () => {
        const original = await call(file);
        expect(original.headers.get('OC-FileID')).toBe('gdrive$mount!second');
        expect(await original.text()).toBe('second');
        const other = await call(base + '!first', 'HEAD');
        expect(other.headers.get('OC-FileID')).toBe('gdrive$mount!first');
        const tagged = `<${base}%21first> ([${other.headers.get('ETag')}])`;
        const write = await call(file, 'PUT', { If: tagged, 'If-Match': original.headers.get('ETag')! }, 'changed');
        expect(write.status).toBe(204);
        expect(write.headers.get('OC-FileID')).toBe('gdrive$mount!second');
        expect(await (await call(file)).text()).toBe('changed');
        expect((await call(file, 'DELETE')).status).toBe(204);
        expect((await call(file)).status).toBe(404);
        expect(await (await call(base + '!first')).text()).toBe('first');
    });

    it('reads and patches metadata without resolving ambiguous names', async () => {
        const patch = await call(file, 'PROPPATCH', {}, '<d:propertyupdate xmlns:d="DAV:" xmlns:g="urn:google:drive"><d:set><d:prop><g:description>selected</g:description></d:prop></d:set></d:propertyupdate>');
        expect(patch.status).toBe(207);
        const result = await call('/remote.php/dav/spaces/gdrive%24mount%21second', 'PROPFIND', { Depth: '0' });
        expect(result.status).toBe(207);
        const doc = new DOMParser().parseFromString(await result.text(), 'application/xml');
        const value = (ns: string, name: string) => doc.getElementsByTagNameNS(ns, name)[0]?.textContent;
        expect(value('DAV:', 'href')).toBe('/remote.php/dav/spaces/gdrive$mount%21second');
        expect(value('urn:google:drive', 'description')).toBe('selected');
        expect(value('http://owncloud.org/ns', 'file-parent')).toBe('gdrive$mount!right');
    });

    it('creates and addresses children relative to the selected directory', async () => {
        expect((await call(folder + '/Project', 'MKCOL')).status).toBe(201);
        const put = await call(folder + '/Project/a%20b.txt', 'PUT', {}, 'data');
        expect(put.status).toBe(201);
        const id = put.headers.get('OC-FileID')!;
        const url = '/dav/spaces/' + encodeURIComponent(id);
        expect(await (await call(url)).text()).toBe('data');
        const list = await call(folder + '/Project', 'PROPFIND', { Depth: '1' });
        expect(await list.text()).toContain('/dav/spaces/gdrive$mount%21right/Project/a%20b.txt');
        expect(fixture.drive.children('right').map(item => item.name)).toContain('Project');
    });

    it('keeps TUS sessions at the Space root and publishes to the selected parent', async () => {
        const tus = { 'Tus-Resumable': '1.0.0' };
        const create = await call(folder, 'POST', {
            ...tus, 'Upload-Length': '3', 'Upload-Metadata': 'filename ' + btoa('new.bin'),
        });
        expect(create.status).toBe(201);
        const path = new URL(create.headers.get('Location')!).pathname;
        expect(path.startsWith(base + '/tus_uploads/')).toBe(true);
        const finish = await call(path, 'PATCH', {
            ...tus, 'Upload-Offset': '0', 'Content-Type': 'application/offset+octet-stream',
        }, 'abc');
        expect(finish.status).toBe(204);
        const created = fixture.drive.children('right').find(item => item.name === 'new.bin')!;
        expect(finish.headers.get('OC-FileID')).toBe('gdrive$mount!' + created.id);
        expect(await (await call(folder + '/new.bin')).bytes()).toEqual(new TextEncoder().encode('abc'));
    });

    it('honors ID destinations and preserves the source ID on a subsequent MOVE', async () => {
        const copy = await call(file, 'COPY', { Destination: ORIGIN + base + '!first' });
        expect(copy.status).toBe(204);
        expect(fixture.drive.findById('first')?.trashed).toBe(true);
        const replacement = fixture.drive.children('right').find(item => !item.trashed && item.id !== 'second' && item.name === 'same.txt')!;
        expect(copy.headers.get('OC-FileID')).toBe('gdrive$mount!' + replacement.id);
        const move = await call(file, 'MOVE', { Destination: ORIGIN + base + '!left/moved.txt' });
        expect(move.status).toBe(201);
        expect(move.headers.get('OC-FileID')).toBe('gdrive$mount!second');
        expect(fixture.drive.findById('second')).toMatchObject({ name: 'moved.txt', parents: ['left'] });
    });

    it.each([
        ['DELETE', '!mount', undefined, 403],
        ['DELETE', '!outside', undefined, 404],
        ['PUT', '!missing', undefined, 404],
        ['MOVE', '!right', '!child/inside', 403],
        ['COPY', '!child', '!right', 403],
        ['MOVE', '!second', '!outside', 404],
    ] as const)('rejects %s %s to %s with %i', async (method, source, destination, status) => {
        const response = await call(base + source, method, destination ? { Destination: ORIGIN + base + destination } : {});
        expect(response.status).toBe(status);
    });
});
