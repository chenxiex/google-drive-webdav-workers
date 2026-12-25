import { execFileSync } from 'node:child_process';
import { sign } from 'node:crypto';
import { createServer } from 'node:https';
import { statSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { buffer } from 'node:stream/consumers';
import { join } from 'node:path';
import { DOMParser } from '@xmldom/xmldom';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { workerBindings } from '../support/drive-bindings';
import { buildLocalRuntime, serveMockDrive } from '../support/local-runtime';
import { FOLDER, MockDrive } from '../support/mock-drive';
import { generateRsaPair } from '../support/rsa';

const team = 'https://web-test.cloudflareaccess.com';
const assets = process.env.OWNCLOUD_WEB_DIST;

it.skipIf(!assets)('opens permanent links and recovers a renamed folder in ownCloud Web', async () => {
    if (!assets || !statSync(join(assets, 'oidc-callback.html')).isFile()) throw new Error('Missing Web release assets');
    const drive = new MockDrive();
    const [user, password] = Object.entries(JSON.parse(workerBindings.USERS) as Record<string, string>)[0];
    const auth = { Authorization: 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64') };
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    drive.add({ id: 'folder', name: 'ProbeFolder', parents: ['root'], mimeType: FOLDER });
    drive.add({
        id: 'child', name: 'probe.png', parents: ['folder'], mimeType: 'image/png',
        content: png, size: png.length, thumbnailContent: png, thumbnailContentType: 'image/png',
    });
    const [access, worker] = await Promise.all([generateRsaPair(), generateRsaPair()]);
    const now = Math.floor(Date.now() / 1000);
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const header = { alg: 'RS256', kid: 'access' };
    const claims = { iss: team, aud: 'web-probe', sub: 'alice', email: 'alice@example.com', iat: now, exp: now + 600 };
    const input = `${encode(header)}.${encode(claims)}`;
    const assertion = `${input}.${sign('sha256', Buffer.from(input), access.pkcs8Pem).toString('base64url')}`;
    const start = await buildLocalRuntime(async request => {
        if (request.url === team + '/cdn-cgi/access/certs') {
            return Response.json({ keys: [{ ...access.publicJwk, ...header, use: 'sig' }] });
        }
        return serveMockDrive(drive, request);
    }, {
        CF_ACCESS_TEAM_DOMAIN: team, CF_ACCESS_AUD: claims.aud,
        OIDC_SIGNING_KEY: worker.pkcs8Pem, OIDC_SIGNING_KID: 'worker',
        OIDC_CLIENTS: '["owncloud-web"]',
    }, assets);
    const pem = execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=127.0.0.1', '-keyout', '-', '-out', '-',
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    const browser = await chromium.launch();
    const runtime = start();
    const server = createServer({ key: pem, cert: pem });
    try {
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        const origin = 'https://127.0.0.1:' + (server.address() as AddressInfo).port;
        const failures: string[] = [];
        let recoveringOldPath = false;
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
                if (path === '/oauth/authorize') headers.set('cf-access-jwt-assertion', assertion);
                const data = await buffer(req);
                const response = await runtime.dispatchFetch(url.href, {
                    method: req.method, headers, body: data.length ? data : undefined, redirect: 'manual',
                });
                // Only record API paths, never callback queries, request bodies or credentials.
                const event = `${req.method} ${path} ${response.status}`;
                if (/^\/(?:graph|oauth|dav|api|ocs|\.well-known)\//.test(path)) console.log(event);
                const oldPath = recoveringOldPath && req.method === 'PROPFIND'
                    && path === '/dav/spaces/personal%24root/ProbeFolder' && response.status === 404;
                if (response.status >= 400 && !oldPath) failures.push(event);
                res.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()));
            })().catch(() => {
                failures.push('Loopback server error');
                res.writeHead(500).end();
            });
        });
        const page = await browser.newPage({ locale: 'en-US', serviceWorkers: 'block', ignoreHTTPSErrors: true });
        await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
        page.on('pageerror', error => failures.push(error.name));
        const waitForImage = () => page.waitForFunction(
            () => {
                const { images } = (globalThis as unknown as {
                    document: { images: ArrayLike<{ naturalWidth: number; naturalHeight: number }> };
                }).document;
                return Array.from(images).some(image => image.naturalWidth === 1 && image.naturalHeight === 1);
            },
            undefined, { timeout: 10000 },
        );
        try {
            await page.goto(origin + '/f/personal$root');
            await page.getByText('ProbeFolder', { exact: true }).first().click({ timeout: 15000 });
            await page.getByText('probe.png', { exact: true }).first().waitFor({ state: 'visible', timeout: 10000 });
            await waitForImage();
            const properties = await runtime.dispatchFetch(origin + '/dav/spaces/personal$root/ProbeFolder', {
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
            const moved = await runtime.dispatchFetch(origin + '/dav/spaces/personal$root/ProbeFolder', {
                method: 'MOVE', headers: { ...auth, Destination: origin + '/dav/spaces/personal$root/RenamedFolder' },
            });
            expect(moved.status).toBe(201);
            await moved.body?.cancel();
            recoveringOldPath = true;
            const oldPathResponse = page.waitForResponse(response => response.request().method() === 'PROPFIND'
                && new URL(response.url()).pathname === '/dav/spaces/personal%24root/ProbeFolder' && response.status() === 404);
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
            await page.locator('#_userMenuButton').click();
            await page.locator('#oc-topbar-account-logout').click({ timeout: 10000 });
            await page.waitForURL(url => url.hash.startsWith('#/logout'), { timeout: 10000 });
        } catch {
            // Playwright navigation diagnostics can contain the entire OIDC callback URL.
            throw new Error(`Web sign-in, permanent links, path recovery or logout failed. Errors: ${failures.join(', ') || 'none recorded'}`);
        }
        expect(failures).toEqual([]);
    } finally {
        server.closeAllConnections();
        server.close();
        await browser.close();
        await runtime.dispose();
    }
});
