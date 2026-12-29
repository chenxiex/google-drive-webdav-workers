import { env } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import { AUTH, ORIGIN } from '../support/client';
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

it.each([
    ['with search', {}, ['files', 'preview', 'pdf-viewer', 'search']],
    ['without a sync index', { SYNC_INDEX: undefined }, ['files', 'preview', 'pdf-viewer']],
] as const)('serves public same-origin Web configuration %s', async (_label, overrides, apps) => {
    const { bindings } = webBindings(overrides);
    const response = await invokeWorker(bindings, '/config.json');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({
        options: { disabledExtensions: ['com.github.owncloud.web.files.sidebar-panel.activities'] },
        apps,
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
    ['other Space', '/f/gdrive$other', { ROOT_ID: 'mount-root' }, 404],
    ['legacy ID', '/f/personal$root!photo', {}, 404],
    ['bare ID', '/f/photo', {}, 404],
    ['unknown API', '/graph/v1.0/other', {}, 404],
    ['custom DAV path', '/js-private/file.mjs', { WEBDAV_PATH: '/js-private/' }, 401],
    ['missing static file', '/js/absent.mjs', {}, 404],
] as const)('keeps Web assets separate from %s', async (_name, path, overrides, status) => {
    const { bindings, fetch } = webBindings(overrides);
    const result = await invokeWorker(bindings, path);
    expect(result.status).toBe(status);
    expect(fetch).not.toHaveBeenCalled();
});

it.each([
    ['gdrive%24root', 'gdrive$root'],
    ['gdrive$root!photo?openWithDefaultApp=false&unrelated=test', 'gdrive$root%21photo?openWithDefaultApp=false'],
    ['gdrive$canonical!canonical', 'gdrive$canonical%21canonical'],
])('routes %s to Web without disclosing the path before sign-in', async (id, target) => {
    const { bindings } = webBindings();
    const response = await invokeWorker(bindings, '/f/' + id);
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe(ORIGIN + '/index.html#/f/' + target);
});

it.each([
    ['configured Web', {}, true],
    ['no assets', { ASSETS: undefined }, false],
    ['no index', { SYNC_INDEX: undefined }, false],
    ['no Web client', { OIDC_CLIENTS: '[]' }, false],
] as const)('advertises permanent links with %s', async (_label, overrides, enabled) => {
    const { bindings } = webBindings(overrides);
    const response = await invokeWorker(bindings, '/ocs/v2.php/cloud/capabilities?format=json', { headers: AUTH });
    const { ocs } = await response.json<{ ocs: { data: { capabilities: { files: { privateLinks: boolean } } } } }>();
    expect(ocs.data.capabilities.files.privateLinks).toBe(enabled);
});
