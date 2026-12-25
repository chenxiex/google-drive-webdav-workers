import type { Page } from 'playwright';
import { expect } from 'vitest';
import { sign } from 'node:crypto';
import { buildLocalRuntime } from '../../support/local-runtime';
import { generateRsaPair } from '../../support/rsa';

const team = 'https://web-test.cloudflareaccess.com';

/** Issue credentials only inside Miniflare, using ephemeral Access and OIDC keys. */
export async function startWebIssuer(outbound?: (request: Request) => Promise<Response>, assets?: string) {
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
        if (outbound) return outbound(request);
        throw new Error('Unexpected outbound request from the local OIDC issuer');
    }, {
        CF_ACCESS_TEAM_DOMAIN: team, CF_ACCESS_AUD: claims.aud,
        OIDC_SIGNING_KEY: worker.pkcs8Pem, OIDC_SIGNING_KID: 'worker',
        OIDC_CLIENTS: '["owncloud-web"]',
    }, assets);
    return { runtime: start(), assertion };
}

/** Keep tokens in memory and compare them without exposing them in assertion errors. */
export async function watchWebLogin(page: Page) {
    await page.clock.install();
    const issued = page.waitForResponse(response => new URL(response.url()).pathname === '/oauth/token'
        && new URLSearchParams(response.request().postData() ?? '').get('grant_type') === 'authorization_code')
        .then(response => response.json()).catch(() => null);
    return async () => {
        // Advance Chromium's clock to the expiry of the token it actually received.
        const first = await issued;
        if (!first?.access_token || !first.expires_in) throw new Error('Web did not complete the authorization code exchange');
        const renewed = page.waitForResponse(response => new URL(response.url()).pathname === '/oauth/token'
            && new URLSearchParams(response.request().postData() ?? '').get('grant_type') === 'refresh_token', { timeout: 10000 });
        await page.clock.fastForward((first.expires_in + 1) * 1000);
        const refresh = await renewed;
        expect(refresh.status()).toBe(200);
        const next = await refresh.json();
        expect(Boolean(next.access_token && next.access_token !== first.access_token)).toBe(true);
        const authenticated = page.waitForResponse(response => response.request().method() === 'PROPFIND'
            && response.request().headers().authorization === 'Bearer ' + next.access_token, { timeout: 10000 });
        await page.reload();
        expect((await authenticated).status()).toBe(207);
    };
}
