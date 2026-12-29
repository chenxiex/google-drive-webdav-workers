import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import { statSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { buffer } from 'node:stream/consumers';
import { join } from 'node:path';
import { DOMParser } from '@xmldom/xmldom';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workerBindings } from '../support/drive-bindings';
import { serveMockDrive } from '../support/local-runtime';
import { exerciseWebDiscovery, previewFiles, png } from './fixtures/web-discovery';
import { downloadFile, exerciseWebFiles } from './fixtures/web-files';
import { exerciseWebResume } from './fixtures/web-resume';
import { startWebIssuer, watchWebLogin } from './fixtures/web-oidc';
import { FOLDER, MockDrive } from '../support/mock-drive';

const assets = process.env.OWNCLOUD_WEB_DIST;

describe.skipIf(!assets)('ownCloud Web with MockDrive', () => {
    let browser: Browser;
    let origin: string;
    let runtime: Awaited<ReturnType<typeof startWebIssuer>>['runtime'];
    let server: ReturnType<typeof createServer>;
    let recoveringOldPath = false;
    const failures: string[] = [];
    const drive = new MockDrive();
    const virtualPdf = previewFiles('Virtual').files[1];
    const [user, password] = Object.entries(JSON.parse(workerBindings.USERS) as Record<string, string>)[0];
    const auth = { Authorization: 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64') };
    beforeAll(async () => {
        if (!assets || !statSync(join(assets, 'oidc-callback.html')).isFile()) throw new Error('Missing Web release assets');
        drive.add({ id: 'folder', name: 'ProbeFolder', parents: ['root'], mimeType: FOLDER });
        drive.add({
            id: 'child', name: 'probe.png', parents: ['folder'], mimeType: 'image/png',
            content: png, size: png.length, thumbnailContent: png, thumbnailContentType: 'image/png',
        });
        for (const name of ['Files', 'Search', 'Resume', 'MoveTarget']) {
            drive.add({ id: name, name, mimeType: FOLDER, parents: ['root'] });
        }
        const { term, files } = previewFiles('Search');
        const results = files.map(({ name, mimeType, buffer }, index) => {
            const id = 'preview-' + index;
            drive.add({ id, name, mimeType, parents: ['Search'], content: buffer, size: buffer.length,
                ...(mimeType === 'image/png' ? { thumbnailContent: png, thumbnailContentType: mimeType } : {}) });
            return { id, name, mimeType, parents: ['Search'], size: String(buffer.length) };
        });
        drive.add({ id: 'external-parent', name: 'External', mimeType: FOLDER, parents: [] });
        const virtualFiles = ['Detached', 'External'].map((kind, index) => {
            const id = 'virtual-' + index;
            const name = 'webvirtual' + kind + '.pdf';
            const parents = index ? ['external-parent'] : [];
            drive.add({ id, name, mimeType: virtualPdf.mimeType, parents, content: virtualPdf.buffer, size: virtualPdf.buffer.length });
            return { id, name, mimeType: virtualPdf.mimeType, ...(index ? { parents } : {}), size: String(virtualPdf.buffer.length) };
        });
        const issuer = await startWebIssuer(request => {
            // Search responses are injected at the outbound Drive boundary.
            const url = new URL(request.url);
            const query = url.searchParams.get('q');
            if (url.pathname === '/drive/v3/files' && query?.includes('contains')) {
                return Promise.resolve(Response.json({ files: query.includes(term) ? results : query.includes('webvirtual') ? virtualFiles : [] }));
            }
            return serveMockDrive(drive, request);
        }, assets);
        runtime = issuer.runtime;
        const pem = execFileSync('openssl', [
            'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=127.0.0.1', '-keyout', '-', '-out', '-',
        ], { stdio: ['ignore', 'pipe', 'ignore'] });
        browser = await chromium.launch();
        server = createServer({ key: pem, cert: pem });
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        origin = 'https://127.0.0.1:' + (server.address() as AddressInfo).port;
        server.on('request', (req, res) => {
            void (async () => {
                const url = new URL(origin + req.url);
                const path = url.pathname;
                if (req.headers.host !== url.host) {
                    res.writeHead(400).end();
                    return;
                }
                const headers = new Headers();
                for (const [key, value] of Object.entries(req.headers)) {
                    if (value) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
                }
                if (path === '/oauth/authorize') headers.set('cf-access-jwt-assertion', issuer.assertion);
                const data = await buffer(req);
                const response = await runtime.dispatchFetch(url.href, {
                    method: req.method, headers, body: data.length ? data : undefined, redirect: 'manual',
                });
                // Only record API paths, never callback queries, request bodies or credentials.
                const event = `${req.method} ${path.replace(/\/tus_uploads\/.+$/, '/tus_uploads/<session>')} ${response.status}`;
                if (/^\/(?:graph|oauth|dav|api|ocs|\.well-known)\//.test(path)) console.log(event);
                const oldPath = recoveringOldPath && req.method === 'PROPFIND'
                    && path === '/dav/spaces/gdrive%24root/ProbeFolder' && response.status === 404;
                const missingThumbnail = response.status === 404 && url.searchParams.get('preview') === '1'
                    && /\.(txt|bin)$/.test(path);
                if (response.status >= 400 && !oldPath && !missingThumbnail) failures.push(event);
                res.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()));
            })().catch(() => {
                failures.push('Loopback server error');
                res.writeHead(500).end();
            });
        });
    });

    afterAll(async () => {
        server?.closeAllConnections();
        server?.close();
        await browser?.close();
        await runtime?.dispose();
    });

    async function runBrowser(action: (page: Page) => Promise<void>) {
        failures.length = 0;
        const page = await browser.newPage({ locale: 'en-US', serviceWorkers: 'block', ignoreHTTPSErrors: true });
        await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
        page.on('pageerror', error => failures.push(error.name));
        try {
            await action(page);
        } catch {
            // Playwright navigation diagnostics can contain the entire OIDC callback URL.
            throw new Error(`Web probe failed. API errors: ${failures.join(', ') || 'none recorded'}`);
        } finally {
            await page.close();
        }
        expect(failures).toEqual([]);
    }

    it('opens permanent links, recovers a renamed folder and renews its session', () => runBrowser(async page => {
        const renewSession = await watchWebLogin(page);
        const waitForImage = () => page.waitForFunction(
            () => {
                const { images } = (globalThis as unknown as {
                    document: { images: ArrayLike<{ naturalWidth: number; naturalHeight: number }> };
                }).document;
                return Array.from(images).some(image => image.naturalWidth === 1 && image.naturalHeight === 1);
            },
            undefined, { timeout: 10000 },
        );
        await page.goto(origin + '/f/gdrive$root');
        await page.getByText('ProbeFolder', { exact: true }).first().click({ timeout: 15000 });
        await page.getByText('probe.png', { exact: true }).first().waitFor({ state: 'visible', timeout: 10000 });
        await waitForImage();
        const properties = await runtime.dispatchFetch(origin + '/dav/spaces/gdrive$root/ProbeFolder', {
            method: 'PROPFIND', headers: { ...auth, Depth: '1', 'Content-Type': 'application/xml' },
            body: '<d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><oc:name/><oc:privatelink/></d:prop></d:propfind>',
        });
        expect(properties.status).toBe(207);
        const xml = new DOMParser().parseFromString(await properties.text(), 'application/xml');
        const permanentLinks = new Map(Array.from(xml.getElementsByTagNameNS('DAV:', 'response')).map(response => [
            response.getElementsByTagNameNS('http://owncloud.org/ns', 'name')[0]?.textContent,
            response.getElementsByTagNameNS('http://owncloud.org/ns', 'privatelink')[0]?.textContent,
        ] as const));
        const folderLink = new URL(permanentLinks.get('ProbeFolder') ?? '').href;
        const fileLink = new URL(permanentLinks.get('probe.png') ?? '').href;
        const moved = await runtime.dispatchFetch(origin + '/dav/spaces/gdrive$root/ProbeFolder', {
            method: 'MOVE', headers: { ...auth, Destination: origin + '/dav/spaces/gdrive$root/RenamedFolder' },
        });
        expect(moved.status).toBe(201);
        await moved.body?.cancel();
        recoveringOldPath = true;
        const oldPathResponse = page.waitForResponse(response => response.request().method() === 'PROPFIND'
            && new URL(response.url()).pathname === '/dav/spaces/gdrive%24root/ProbeFolder' && response.status() === 404);
        await page.reload();
        await oldPathResponse;
        await page.waitForURL(url => url.hash.startsWith('#/files/spaces/personal/files/RenamedFolder?'), { timeout: 10000 });
        await page.getByText('probe.png', { exact: true }).first().waitFor({ state: 'visible', timeout: 10000 });
        recoveringOldPath = false;
        await page.goto(fileLink);
        await page.waitForURL(url => url.hash.startsWith('#/preview/personal/files/RenamedFolder/probe.png?'), { timeout: 10000 });
        await waitForImage();
        await page.reload();
        await waitForImage();
        await page.goto(folderLink);
        await page.waitForURL(url => url.hash.startsWith('#/files/spaces/personal/files/RenamedFolder?'), { timeout: 10000 });
        await page.getByText('probe.png', { exact: true }).first().waitFor({ state: 'visible', timeout: 10000 });
        await renewSession();
        await page.locator('#_userMenuButton').click();
        await page.locator('#oc-topbar-account-logout').click({ timeout: 10000 });
        await page.waitForURL(url => url.hash.startsWith('#/logout'), { timeout: 10000 });
    }));

    it('opens, locates, copies and follows permanent links for virtual search results', () => runBrowser(async page => {
        await page.goto(origin + '/f/gdrive$root');
        await page.locator('#new-folder-btn').waitFor();
        const search = page.getByRole('combobox', { name: 'Enter search term' });
        await search.fill('webvirtual');
        await page.locator('#files-global-search-options .preview').first().waitFor({ state: 'visible' });
        await search.press('Enter');
        await page.waitForURL(url => url.hash.startsWith('#/files/search/list'));
        const resultsUrl = page.url();
        for (const [id, name, virtual] of [
            ['virtual-0', 'webvirtualDetached.pdf', '~i-virtual-0'],
            ['virtual-1', 'webvirtualExternal.pdf', '~p-external-parent'],
        ]) {
            await page.goto(resultsUrl);
            const result = page.getByRole('link', { name, exact: true });
            await result.waitFor();
            expect(decodeURIComponent(await result.getAttribute('href') ?? '')).toContain('/' + virtual + '/' + name);
            const downloaded = page.waitForResponse(response => response.request().method() === 'GET'
                && new URL(response.url()).pathname.endsWith('/' + name));
            await result.click();
            expect((await downloaded).status()).toBe(200);
            await page.locator('object[aria-label="PDF document"]').waitFor();
            await page.goto(origin + '/f/gdrive$root%21' + id);
            await page.locator('object[aria-label="PDF document"]').waitFor();
            await page.goto(resultsUrl);
            await page.getByRole('link', { name: virtual, exact: true }).click();
            await page.waitForURL(url => url.hash.startsWith('#/files/spaces/personal/files/' + virtual + '?'));
            const entry = page.getByRole('link', { name, exact: true });
            await entry.waitFor();
            expect((await downloadFile(page, name)).equals(virtualPdf.buffer)).toBe(true);
            await page.getByText(name, { exact: true }).first().click({ button: 'right' });
            await page.getByText('Copy', { exact: true }).last().click();
            await page.goto(origin + '/index.html#/files/spaces/personal/files/Files');
            await page.getByRole('button', { name: 'Paste here', exact: true }).click();
            await page.getByRole('link', { name, exact: true }).waitFor();
            expect((await downloadFile(page, name)).equals(virtualPdf.buffer)).toBe(true);
        }

        // Renaming in a one-item directory must not manufacture a real parent.
        await page.goto(origin + '/index.html#/files/spaces/personal/files/~i-virtual-0');
        await page.getByRole('link', { name: 'webvirtualDetached.pdf', exact: true }).click({ button: 'right' });
        await page.getByText('Rename', { exact: true }).last().click();
        await page.locator('.oc-modal input').fill('renamed-share');
        await page.locator('.oc-modal-body-actions-confirm').click();
        await page.getByRole('link', { name: 'renamed-share.pdf', exact: true }).waitFor();
        expect(drive.findById('virtual-0')?.parents).toEqual([]);
        await page.goto(origin + '/f/gdrive$root%21virtual-0');
        await page.locator('object[aria-label="PDF document"]').waitFor();

        const externalName = 'webvirtualExternal.pdf';
        await page.goto(origin + '/index.html#/files/spaces/personal/files/~p-external-parent');
        await page.getByRole('link', { name: externalName, exact: true }).click({ button: 'right' });
        await page.getByText('Cut', { exact: true }).last().click();
        await page.goto(origin + '/index.html#/files/spaces/personal/files/MoveTarget');
        await page.getByRole('button', { name: 'Paste here', exact: true }).click();
        await page.getByRole('link', { name: externalName, exact: true }).waitFor();
        expect(drive.findById('virtual-1')?.parents).toEqual(['MoveTarget']);
    }));

    it.each([
        ['create, upload, overwrite, rename, copy, cut and delete', 'Files', exerciseWebFiles],
        ['authenticated previews and opening search results', 'Search', exerciseWebDiscovery],
        ['interrupted upload and byte-for-byte download', 'Resume', exerciseWebResume],
    ] as const)('%s', (_label, folder, exercise) => runBrowser(async page => {
        await page.goto(origin + '/index.html#/files/spaces/personal/files/' + folder);
        await page.locator('#new-folder-btn').waitFor();
        await exercise(page, folder);
    }));
});
