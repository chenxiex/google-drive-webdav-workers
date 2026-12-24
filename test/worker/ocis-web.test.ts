import { env } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import { ORIGIN } from '../support/client';
import { invokeWorker } from '../support/worker';

function webBindings(overrides: Partial<Env> = {}) {
    const fetch = vi.fn(async (_url: string, _options: RequestInit) => new Response('asset'));
    const bindings: Env = {
        ...env,
        CF_ACCESS_AUD: 'test-aud',
        CF_ACCESS_TEAM_DOMAIN: 'https://team.cloudflareaccess.com',
        OIDC_SIGNING_KEY: 'private-test-key',
        ASSETS: { fetch } as unknown as Fetcher,
        ...overrides,
    };
    return { bindings, fetch };
}

it('serves only public same-origin settings from the Web configuration', async () => {
    const { bindings } = webBindings();
    const response = await invokeWorker(bindings, '/config.json');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({
        options: {},
        apps: ['files', 'preview', 'pdf-viewer'],
        server: ORIGIN,
        theme: ORIGIN + '/themes/owncloud/theme.json',
        openIdConnect: {
            authority: ORIGIN, client_id: 'web', response_type: 'code', scope: 'openid profile email offline_access',
        },
    });
});

it.each([
    ['/', '/index.html'],
    ['/oidc-callback.html?code=test&state=test', '/oidc-callback.html'],
    ['/oidc-silent-redirect.html?state=test', '/oidc-silent-redirect.html'],
])('serves %s without sending credentials or callback parameters to storage', async (path, asset) => {
    const { bindings, fetch } = webBindings();
    const result = await invokeWorker(bindings, path, { headers: { Cookie: 'session=test', Authorization: 'Bearer test' } });
    expect(await result.text()).toBe('asset');
    expect(result.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(result.headers.get('Cache-Control')).toBe('no-store');
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(ORIGIN + asset);
    expect([...new Headers(init.headers)]).toEqual([]);
});

it.each([
    ['no asset binding', '/', { ASSETS: undefined }, 404],
    ['disabled client', '/config.json', { OIDC_CLIENTS: '[]' }, 503],
    ['other issuer', '/', { PUBLIC_ORIGIN: 'https://other.example.org' }, 503],
    ['other Space', '/f/personal$other', {}, 404],
    ['unknown API', '/graph/v1.0/other', {}, 404],
    ['custom DAV path', '/js-private/file.mjs', { WEBDAV_PATH: '/js-private/' }, 401],
    ['missing static file', '/js/absent.mjs', {}, 404],
] as const)('keeps Web assets separate from %s', async (_name, path, overrides, status) => {
    const { bindings, fetch } = webBindings(overrides);
    const result = await invokeWorker(bindings, path);
    expect(result.status).toBe(status);
    expect(fetch).not.toHaveBeenCalled();
});
