import { readFile } from 'node:fs/promises';
import { chromium, type Browser, type Page, type Route } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLiveSandbox, type LiveSandbox } from './fixtures/live-sandbox';
import { exerciseWebDiscovery, previewFiles } from './fixtures/web-discovery';
import { exerciseWebFiles } from './fixtures/web-files';
import { startWebIssuer, watchWebLogin } from './fixtures/web-oidc';
import { exerciseWebResume } from './fixtures/web-resume';

const enabled = process.env.LIVE_OWNCLOUD_WEB === '1' && process.env.LIVE_WEBDAV_URL;
const storageState = process.env.LIVE_WEB_STORAGE_STATE;
type Issuer = Awaited<ReturnType<typeof startWebIssuer>>;

// Without a saved Access session only the OAuth exchange runs in Miniflare.
// The browser still uses the deployed Web release and live file APIs. Staging
// accepts its own Basic credentials, never a token minted by the test issuer.
async function routeStaging(route: Route, sandbox: LiveSandbox, issuer?: Issuer) {
    const request = route.request();
    const url = new URL(request.url());
    const { origin, gateHeaders, authHeader } = sandbox.config;
    if (url.origin !== origin) return route.abort();
    const headers = request.headers();
    if (issuer && (url.pathname.startsWith('/oauth/') || url.pathname === '/.well-known/openid-configuration')) {
        if (url.pathname === '/oauth/authorize') headers['cf-access-jwt-assertion'] = issuer.assertion;
        const response = await issuer.runtime.dispatchFetch(url.href, {
            method: request.method(), headers, body: request.postDataBuffer() ?? undefined, redirect: 'manual',
        });
        return route.fulfill({
            status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()),
        });
    }
    if (issuer && headers.authorization?.startsWith('Bearer ')) {
        if (!/^\/(dav|remote\.php|graph|ocs|api)\//.test(url.pathname)) return route.abort();
        headers.authorization = authHeader;
    }
    // Keep the staging gate and credentials on this origin even on redirects.
    const response = await route.fetch({ headers: { ...headers, ...gateHeaders }, maxRedirects: 0 });
    try { await route.fulfill({ response }); } finally { await response.dispose(); }
}

describe.skipIf(!enabled)('ownCloud Web on staging', () => {
    let browser: Browser;
    let sandbox: LiveSandbox;
    let issuer: Issuer | undefined;
    beforeAll(async () => {
        try {
            sandbox = await createLiveSandbox();
            if (!storageState) issuer = await startWebIssuer();
            browser = await chromium.launch();
        } catch {
            throw new Error('Failed to initialize the Web staging sandbox');
        }
    }, 120000);

    afterAll(async () => {
        try {
            await browser?.close();
            await issuer?.runtime.dispose();
        } finally {
            await sandbox?.cleanup().catch(() => { throw new Error('Web sandbox cleanup failed'); });
        }
    }, 120000);

    it.each([
        ['create, upload, overwrite, rename, copy, cut and delete', exerciseWebFiles],
        ['authenticated previews and opening search results', exerciseWebDiscovery],
        ['resumable upload', exerciseWebResume],
    ] as const)('%s', async (label, exercise) => {
        const { origin } = sandbox.config;
        let page: Page | undefined;
        const events: string[] = [];
        try {
            if (exercise === exerciseWebDiscovery) {
                for (const file of previewFiles(sandbox.sandboxName).files) {
                    const upload = await sandbox.request({
                        url: sandbox.fileUrl(file.name), method: 'PUT', bodyBuffer: file.buffer,
                        headers: { 'Content-Type': file.mimeType },
                    });
                    expect(upload.status).toBe(201);
                }
            }
            const saved = storageState ? JSON.parse(await readFile(storageState, 'utf8')) : undefined;
            page = await browser.newPage({
                locale: 'en-US', serviceWorkers: 'block',
                storageState: saved ? { cookies: saved.cookies, origins: [] } : undefined,
            });
            page.setDefaultTimeout(30000);
            const verifyRenewal = storageState && exercise === exerciseWebFiles;
            // Start a fresh Web login with the existing Access cookie, without altering the saved profile.
            const renewSession = verifyRenewal ? await watchWebLogin(page) : undefined;
            await page.context().route('**/*', route => routeStaging(route, sandbox, issuer).catch(() => {
                events.push('transport failure');
                return route.abort().catch(() => undefined);
            }));
            page.on('response', response => {
                const path = new URL(response.url()).pathname;
                if (/^\/(graph|dav|oauth|ocs|api)\//.test(path)) {
                    events.push([response.request().method(), path.split('/')[1], response.status()].join(' '));
                }
            });
            page.on('pageerror', error => events.push(error.name));
            await page.goto(origin + '/index.html#/files/spaces/personal/files/' + sandbox.sandboxName);
            await page.locator('#new-folder-btn').waitFor();
            expect(new URL(page.url()).hash.split('?')[0].endsWith('/' + sandbox.sandboxName)).toBe(true);
            await exercise(page, sandbox.sandboxName);
            if (renewSession) await renewSession();
        } catch {
            // Playwright diagnostics can include the staging host, callback URL and credentials.
            throw new Error(`${label} failed. API activity: ${events.slice(-20).join(', ')}`);
        } finally {
            await page?.close();
        }
    }, 240000);
});
