import { DOMParser } from '@xmldom/xmldom';
import { chromium, type Browser, type Page, type Route } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loginToAccess } from './fixtures/cloudflare-access';
import { createLiveSandbox, loadLiveConfig, type LiveSandbox } from './fixtures/live-sandbox';
import { exerciseWebDiscovery, previewFiles } from './fixtures/web-discovery';
import { exerciseWebFiles } from './fixtures/web-files';
import { watchWebLogin } from './fixtures/web-oidc';
import { exerciseWebResume } from './fixtures/web-resume';

const enabled = process.env.LIVE_OWNCLOUD_WEB === '1' && process.env.LIVE_WEBDAV_URL;

async function routeStaging(route: Route, sandbox: LiveSandbox, accessToken: string) {
    const request = route.request();
    const url = new URL(request.url());
    const { origin, gateHeaders } = sandbox.config;
    if (url.origin !== origin) return route.abort();
    const headers = request.headers();
    if (url.pathname === '/oauth/authorize' && request.method() === 'GET') {
        headers['cf-access-token'] = accessToken;
    }
    // Keep the staging gate and credentials on this origin even on redirects.
    const response = await route.fetch({ headers: { ...headers, ...gateHeaders }, maxRedirects: 0 });
    try { await route.fulfill({ response }); } finally { await response.dispose(); }
}

describe.skipIf(!enabled)('ownCloud Web on staging', () => {
    let browser: Browser;
    let sandbox: LiveSandbox;
    let folderLink: string;
    let accessToken: string;
    beforeAll(async () => {
        accessToken = await loginToAccess(loadLiveConfig().origin);
        try {
            sandbox = await createLiveSandbox();
            const properties = await sandbox.request({
                url: sandbox.sandboxUrl, method: 'PROPFIND', headers: { Depth: '0', 'Content-Type': 'application/xml' },
                bodyBuffer: Buffer.from('<d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><oc:privatelink/></d:prop></d:propfind>'),
            });
            expect(properties.status).toBe(207);
            const xml = new DOMParser().parseFromString(properties.bodyText, 'application/xml');
            const link = new URL(xml.getElementsByTagNameNS('http://owncloud.org/ns', 'privatelink')[0].textContent!);
            expect(link.origin === sandbox.config.origin && link.pathname.startsWith('/f/')).toBe(true);
            folderLink = link.href;
            browser = await chromium.launch();
        } catch {
            throw new Error('Failed to initialize the Web staging sandbox');
        }
    }, 780000);

    afterAll(async () => {
        try {
            await browser?.close();
        } finally {
            await sandbox?.cleanup().catch(() => { throw new Error('Web sandbox cleanup failed'); });
        }
    }, 120000);

    it.each([
        ['create, upload, overwrite, rename, copy, cut and delete', exerciseWebFiles],
        ['authenticated previews and opening search results', exerciseWebDiscovery],
        ['resumable upload', exerciseWebResume],
    ] as const)('%s', async (label, exercise) => {
        let page: Page | undefined;
        const events: string[] = [];
        const failures: string[] = [];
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
            page = await browser.newPage({ locale: 'en-US', serviceWorkers: 'block' });
            const renewSession = exercise === exerciseWebFiles ? await watchWebLogin(page) : undefined;
            await page.context().route('**/*', route => routeStaging(route, sandbox, accessToken).catch(() => {
                failures.push('transport failure');
                return route.abort().catch(() => undefined);
            }));
            page.on('response', response => {
                const { pathname, searchParams } = new URL(response.url());
                if (!/^\/(graph|dav|oauth|ocs|api)\//.test(pathname)) return;
                const method = response.request().method();
                const event = [method, pathname.split('/')[1], response.status()].join(' ');
                events.push(event);
                const optionalThumbnail = method === 'GET' && response.status() === 404
                    && searchParams.get('preview') === '1' && /\.(txt|bin)$/.test(pathname);
                if (response.status() >= 400 && !optionalThumbnail) failures.push(event);
            });
            page.on('pageerror', error => failures.push(error.name));
            await page.goto(folderLink);
            await page.locator('#new-folder-btn').waitFor();
            expect(new URL(page.url()).hash.split('?')[0].endsWith('/' + sandbox.sandboxName)).toBe(true);
            await exercise(page, sandbox.sandboxName);
            if (renewSession) await renewSession();
            expect(failures).toEqual([]);
        } catch {
            // Playwright diagnostics can include the staging host, callback URL and credentials.
            throw new Error(`${label} failed. Errors: ${failures.join(', ') || 'none recorded'}. API activity: ${events.slice(-20).join(', ')}`);
        } finally {
            await page?.close();
        }
    }, 240000);
});
