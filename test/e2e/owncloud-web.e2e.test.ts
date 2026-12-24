import { execFileSync } from 'node:child_process';
import { sign } from 'node:crypto';
import { createServer } from 'node:https';
import { readFileSync, statSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { buffer } from 'node:stream/consumers';
import { join, extname } from 'node:path';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { buildLocalRuntime, serveMockDrive } from '../support/local-runtime';
import { FOLDER, MockDrive } from '../support/mock-drive';
import { generateRsaPair } from '../support/rsa';

const types: Record<string, string> = {
    '.html': 'text/html', '.mjs': 'text/javascript', '.js': 'text/javascript', '.css': 'text/css',
    '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2',
};
const team = 'https://web-test.cloudflareaccess.com';
const assets = process.env.OWNCLOUD_WEB_DIST;

it.skipIf(!assets)('opens a personal folder in ownCloud Web', async () => {
    if (!assets || !statSync(join(assets, 'oidc-callback.html')).isFile()) throw new Error('Missing Web release assets');
    const drive = new MockDrive();
    drive.add({ id: 'folder', name: 'ProbeFolder', parents: ['root'], mimeType: FOLDER });
    drive.add({ id: 'child', name: 'probe.txt', parents: ['folder'], mimeType: 'text/plain', content: Buffer.from('test'), size: 4 });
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
    });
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
        server.on('request', (req, res) => {
            void (async () => {
                const url = new URL(origin + req.url);
                const path = url.pathname;
                if (req.headers.host !== url.host) {
                    res.writeHead(400).end();
                    return;
                }
                if (path === '/config.json') {
                    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
                        options: {}, server: origin, theme: origin + '/themes/owncloud/theme.json',
                        openIdConnect: { authority: origin, client_id: 'web', response_type: 'code', scope: 'openid profile email offline_access' },
                        apps: ['files', 'preview', 'pdf-viewer'],
                    }));
                    return;
                }
                const file = join(assets, path === '/' ? 'index.html' : path);
                if (statSync(file, { throwIfNoEntry: false })?.isFile()) {
                    res.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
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
                console.log(event);
                if (response.status >= 400) failures.push(event);
                res.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()));
            })().catch(() => {
                failures.push('Loopback server error');
                res.writeHead(500).end();
            });
        });
        const page = await browser.newPage({ locale: 'en-US', serviceWorkers: 'block', ignoreHTTPSErrors: true });
        await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
        page.on('pageerror', error => failures.push(error.name));
        try {
            await page.goto(origin);
            await page.getByText('ProbeFolder', { exact: true }).first().click({ timeout: 15000 });
            await page.getByText('probe.txt', { exact: true }).first().waitFor({ state: 'visible', timeout: 10000 });
        } catch {
            // Playwright navigation diagnostics can contain the entire OIDC callback URL.
            throw new Error(`Web folder navigation failed. Errors: ${failures.join(', ') || 'none recorded'}`);
        }
        expect(failures).toEqual([]);
    } finally {
        server.closeAllConnections();
        server.close();
        await browser.close();
        await runtime.dispose();
    }
});
