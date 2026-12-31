import { DOMParser } from '@xmldom/xmldom';
import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import graphReference from '../../docs/probes/2026-12-24/graph/observations.json';
import pkg from '../../package.json';
import { AUTH, ORIGIN, installDriveMock } from '../support/client';
import { MockDrive } from '../support/mock-drive';
import { setFetchMock } from '../support/network';
import { generateRsaPair } from '../support/rsa';
import { invokeWorker as callWorker } from '../support/worker';

let signingKey: string;

beforeAll(async () => {
    signingKey = (await generateRsaPair()).pkcs8Pem;
});

function oidcBindings(overrides: Partial<Env> = {}): Env {
    return {
        ...env,
        CF_ACCESS_AUD: 'cf-access-test-aud',
        CF_ACCESS_TEAM_DOMAIN: 'https://access-test.cloudflareaccess.com',
        OIDC_SIGNING_KEY: signingKey,
        OIDC_SIGNING_KID: 'worker-kid-1',
        ...overrides,
    };
}

async function issueBearerToken(bindings: Env, scope = 'openid email profile'): Promise<string> {
    // Seed a real token through AuthStore so discovery only exercises token consumption.
    const store = bindings.AUTH_DO!;
    const response = await store.get(store.idFromName('default')).fetch('https://auth.internal/tokens', {
        method: 'POST',
        body: JSON.stringify({
            clientId: 'OpenCloudAndroid',
            scope,
            sub: 'cf-sub-alice',
            email: 'alice@example.com',
            preferredUsername: 'alice@example.com',
            name: 'Alice Example',
        }),
    });
    expect(response.status).toBe(201);
    return (await response.json<{ accessToken: string }>()).accessToken;
}

describe('status.php bootstrap discovery', () => {
    it('serves tested oCIS status profile unauthenticated on GET/HEAD without redirects', async () => {
        const fetch = vi.fn(() => { throw new Error('Unexpected external request'); });
        setFetchMock(fetch);

        const getRes = await callWorker({} as Env, '/status.php');
        expect(getRes.status).toBe(200);
        expect(getRes.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
        expect(getRes.headers.get('Cache-Control')).toBe('no-store');
        const body = await getRes.json<Record<string, unknown>>();
        expect(body).toEqual({
            installed: true,
            maintenance: false,
            needsDbUpgrade: false,
            version: '10.11.0.0',
            versionstring: '10.11.0',
            edition: 'Community',
            productname: 'Infinite Scale',
            product: 'Infinite Scale',
            productversion: '8.2.3',
        });
        expect(body.version).not.toBe(pkg.version);
        expect(body.productversion).not.toBe(pkg.version);

        const headRes = await callWorker(env, '/status.php', { method: 'HEAD' });
        expect(headRes.status).toBe(200);
        expect(await headRes.text()).toBe('');

        const postRes = await callWorker(env, '/status.php', { method: 'POST' });
        expect(postRes.status).toBe(405);
        expect(postRes.headers.get('Allow')).toBe('GET, HEAD');

        const badConfigRes = await callWorker({ ...env, WEBDAV_PATH: '/status.php' } as Env, '/status.php');
        expect(badConfigRes.status).toBe(500);
        expect(fetch).not.toHaveBeenCalled();
    });
});

describe('OCS v1/v2 cloud user and capabilities', () => {
    it.each([
        { version: 1, query: '?format=json', format: 'json', statusCode: 100, principal: 'basic' },
        { version: 2, query: '', format: 'xml', statusCode: 200, principal: 'bearer' },
    ])('serves OCS v$version user and capabilities as $format for a $principal principal', async ({
        version, query, format, statusCode, principal,
    }) => {
        const bindings = oidcBindings();
        const base = `/ocs/v${version}.php/cloud`;
        if (principal === 'bearer') {
            const unauthenticated = await callWorker(bindings, `${base}/user`);
            expect(unauthenticated.status).toBe(401);
            expect(unauthenticated.headers.get('WWW-Authenticate')).toContain('Bearer ');
        }

        const headers = principal === 'basic'
            ? { ...AUTH, 'OCS-APIRequest': 'true' }
            : { Authorization: `Bearer ${await issueBearerToken(bindings)}` };
        const userRes = await callWorker(bindings, `${base}/user${query}`, { headers });
        expect(userRes.status).toBe(200);
        expect(userRes.headers.get('Ocs-Api-Version')).toBe(String(version));
        expect(userRes.headers.get('Content-Type')).toBe(`application/${format}; charset=utf-8`);
        if (format === 'json') {
            const { ocs } = await userRes.json<any>();
            expect(ocs.meta).toEqual({ status: 'ok', statuscode: statusCode, message: 'OK' });
            expect(ocs.data).toEqual({ id: 'test', 'display-name': 'test' });
        } else {
            const doc = new DOMParser().parseFromString(await userRes.text(), 'application/xml');
            expect(doc.getElementsByTagName('statuscode')[0]?.textContent).toBe(String(statusCode));
            expect(doc.getElementsByTagName('id')[0]?.textContent).toBe('alice@example.com');
            expect(doc.getElementsByTagName('display-name')[0]?.textContent).toBe('Alice Example');
        }

        const capRes = await callWorker(bindings, `${base}/capabilities${query}`, { headers });
        expect(capRes.status).toBe(200);
        expect(capRes.headers.get('Ocs-Api-Version')).toBe(String(version));
        const capText = await capRes.text();
        if (format === 'json') {
            const { ocs } = JSON.parse(capText);
            expect(ocs.meta.statuscode).toBe(statusCode);
            const caps = ocs.data.capabilities;
            expect(caps.core.pollinterval).toBe(30000);
            expect(caps.core['webdav-root']).toBe('webdav');
            expect(caps.core.status.productversion).toBe('8.2.3');
            expect(caps.checksums).toEqual({
                supportedTypes: ['sha1', 'md5', 'sha256'],
                preferredUploadType: 'sha1',
            });
            expect(caps.files.bigfilechunking).toBe(true);
            expect(caps.dav.chunking).toBe('1.0');
            expect(caps.files.tus_support).toEqual({
                version: '1.0.0',
                resumable: '1.0.0',
                extension: 'creation,creation-with-upload',
                max_chunk_size: 10485760,
                http_method_override: '',
            });
            expect(caps.dav.reports).toEqual(['search-files']);
            expect(caps.search.property).toMatchObject({
                name: { enabled: true },
                mtime: { enabled: true },
                mediatype: { enabled: true },
            });
            expect(caps.files_sharing).toEqual({
                api_enabled: false,
                search_min_length: 3,
                resharing: false,
                public: { enabled: false },
                user: { profile_picture: false },
            });
            expect(caps.spaces).toEqual({
                version: '1.0.0',
                enabled: true,
                projects: false,
                share_jail: false,
                has_multiple_personal_spaces: false,
            });
            expect(caps.notifications).toBeUndefined();
            expect(caps.files.archivers).toEqual([]);
            expect(caps.files.app_providers).toBeUndefined();
            expect(ocs.data.version.productversion).toBe('8.2.3');
        } else {
            const doc = new DOMParser().parseFromString(capText, 'application/xml');
            expect(doc.getElementsByTagName('pollinterval')[0]?.textContent).toBe('30000');
            expect(doc.getElementsByTagName('webdav-root')[0]?.textContent).toBe('webdav');
            expect(doc.getElementsByTagName('bigfilechunking')[0]?.textContent).toBe('true');
            expect(doc.getElementsByTagName('chunking')[0]?.textContent).toBe('1.0');
            expect(doc.getElementsByTagName('max_chunk_size')[0]?.textContent).toBe('10485760');
            expect(doc.getElementsByTagName('files_sharing')[0]?.getElementsByTagName('search_min_length')[0]?.textContent).toBe('3');
            expect(doc.getElementsByTagName('projects')[0]?.textContent).toBe('false');
            expect(doc.getElementsByTagName('reports')[0]?.getElementsByTagName('element')[0]?.textContent).toBe('search-files');
            expect(Array.from(doc.getElementsByTagName('supportedTypes')[0]!.getElementsByTagName('element')).map(n => n.textContent))
                .toEqual(['sha1', 'md5', 'sha256']);
        }
    });

    it.each([
        ['openid email profile', { id: 'alice@example.com', 'display-name': 'Alice Example', email: 'alice@example.com' }],
        ['openid profile', { id: 'alice@example.com', 'display-name': 'Alice Example' }],
    ] as const)('honors Accept and the Bearer scope %s on the OCS user endpoint', async (scope, expected) => {
        const bindings = oidcBindings();
        const response = await callWorker(bindings, '/ocs/v2.php/cloud/user', {
            headers: { Authorization: `Bearer ${await issueBearerToken(bindings, scope)}`, Accept: 'application/json' },
        });
        expect(response.status).toBe(200);
        const { ocs } = await response.json<{ ocs: { data: unknown } }>();
        expect(ocs.data).toEqual(expected);
    });

    it('enforces methods and valid format query parameters on OCS endpoints', async () => {
        const postRes = await callWorker(env, '/ocs/v2.php/cloud/capabilities', { method: 'POST', headers: AUTH });
        expect(postRes.status).toBe(405);
        expect(postRes.headers.get('Allow')).toBe('GET, HEAD');

        const badFormat = await callWorker(env, '/ocs/v2.php/cloud/user?format=yaml', { headers: AUTH });
        expect(badFormat.status).toBe(400);
    });
});

describe('remote.php discovery and auth probes', () => {
    it('returns 401 Bearer challenge on unauthenticated /remote.php/webdav/ and 204 on authenticated OPTIONS', async () => {
        installDriveMock(new MockDrive());
        const dual = oidcBindings();
        const token = await issueBearerToken(dual);

        // Dual mode (OIDC + USERS): Bearer advertised first
        const dualUnauth = await callWorker(dual, '/remote.php/webdav/', { method: 'PROPFIND' });
        expect(dualUnauth.status).toBe(401);
        const dualChallenge = dualUnauth.headers.get('WWW-Authenticate') ?? '';
        expect(dualChallenge).toContain('Bearer ');
        expect(dualChallenge).toContain('Basic ');
        expect(dualChallenge.indexOf('Bearer ')).toBeLessThan(dualChallenge.indexOf('Basic '));

        // OIDC-only mode
        const oidcOnlyUnauth = await callWorker(oidcBindings({ USERS: '' }), '/remote.php/webdav/', { method: 'PROPFIND' });
        expect(oidcOnlyUnauth.status).toBe(401);
        expect(oidcOnlyUnauth.headers.get('WWW-Authenticate')).toContain('Bearer ');
        expect(oidcOnlyUnauth.headers.get('WWW-Authenticate')).not.toContain('Basic ');

        // Basic-only mode (no OIDC)
        const basicOnlyUnauth = await callWorker(env, '/remote.php/webdav/', { method: 'PROPFIND' });
        expect(basicOnlyUnauth.status).toBe(401);
        expect(basicOnlyUnauth.headers.get('WWW-Authenticate')).toContain('Basic ');

        // Authenticated OPTIONS works with or without trailing slash and returns 204
        for (const [path, authHeader] of [
            ['/remote.php/webdav', AUTH.Authorization],
            ['/remote.php/webdav/', `Bearer ${token}`],
        ]) {
            const optRes = await callWorker(dual, path, { method: 'OPTIONS', headers: { Authorization: authHeader } });
            expect(optRes.status).toBe(204);
            expect(optRes.headers.get('DAV')).toBe('1');
            expect(optRes.headers.get('Tus-Version')).toBe('1.0.0');
            expect(optRes.headers.get('Tus-Resumable')).toBe('1.0.0');
            expect(optRes.headers.get('Tus-Extension')).toBe('creation,creation-with-upload,checksum');
            expect(optRes.headers.get('Tus-Checksum-Algorithm')).toBe('sha1,md5,sha256');
            const allow = optRes.headers.get('Allow')!.split(',').map(m => m.trim());
            expect(allow).not.toContain('LOCK');
            expect(allow).not.toContain('UNLOCK');
            expect(allow).not.toContain('PATCH');
        }

        // Cyberduck Personal probe preserves auth gate + 404 fallback
        expect((await callWorker(dual, '/remote.php/dav/files/test/Personal/', { method: 'HEAD' })).status).toBe(401);
        expect((await callWorker(dual, '/remote.php/dav/files/test/Personal/', { method: 'HEAD', headers: AUTH })).status).toBe(404);
        expect((await callWorker(dual, '/remote.php/dav/files/test/%zz', { method: 'HEAD', headers: AUTH })).status).toBe(400);
    });
});

describe('Settings lists for the personal Space', () => {
    const path = '/api/v0/settings/permissions-list';
    const json = { 'Content-Type': 'application/json; charset=utf-8' };

    it.each([
        ['basic', 'permissions'],
        ['bearer', 'permissions'],
        ['bearer', 'assignments'],
        ['bearer', 'values'],
    ])('accepts the %s Graph ID for %s without Drive credentials', async (auth, list) => {
        const bindings = oidcBindings({ CLIENT_ID: '', CLIENT_SECRET: '', REFRESH_TOKEN: '' });
        const headers = auth === 'basic' ? AUTH : { Authorization: `Bearer ${await issueBearerToken(bindings)}` };
        const profile = await callWorker(bindings, '/graph/v1.0/me', { headers });
        const { id } = await profile.json<{ id: string }>();
        const result = await callWorker(bindings, `/api/v0/settings/${list}-list`, {
            method: 'POST', headers: { ...headers, ...json }, body: JSON.stringify({ account_uuid: id }),
        });
        expect(result.status).toBe(201);
        expect(result.headers.get('Content-Type')).toContain('application/json');
        expect(result.headers.get('Cache-Control')).toBe('no-store');
        expect(await result.json()).toEqual({ [list]: [] });
    });

    it.each([
        ['values', 201],
        ['assignments', 201],
        ['permissions', 404],
    ] as const)('resolves the current-user alias according to the %s contract', async (list, status) => {
        const result = await callWorker(env, `/api/v0/settings/${list}-list`, {
            method: 'POST', headers: { ...AUTH, ...json }, body: JSON.stringify({ account_uuid: 'me' }),
        });
        expect(result.status).toBe(status);
        if (status === 201) expect(await result.json()).toEqual({ [list]: [] });
    });

    it.each(['roles', 'bundles'])('lists available %s without an account ID', async list => {
        const result = await callWorker(env, `/api/v0/settings/${list}-list`, { method: 'POST', headers: AUTH, body: '{}' });
        expect(result.status).toBe(201);
        expect(await result.json()).toEqual({ bundles: [] });
    });

    it.each(['permissions', 'roles', 'assignments', 'bundles', 'values'])('authenticates before parsing and only allows POST for %s', async list => {
        const path = `/api/v0/settings/${list}-list`;
        const bindings = oidcBindings();
        const challenge = await callWorker(bindings, path, { method: 'POST' });
        expect(challenge.status).toBe(401);
        expect(challenge.headers.get('WWW-Authenticate')).toContain('Bearer ');
        const get = await callWorker(bindings, path, { headers: AUTH });
        expect(get.status).toBe(405);
        expect(get.headers.get('Allow')).toBe('POST');
    });

    it.each([
        ['malformed JSON', '{', 400],
        ['missing ID', '{}', 400],
        ['non-string ID', '{"account_uuid":42}', 400],
        ['another identity', '{"account_uuid":"oidc:test"}', 404],
        ['oversized request', ' '.repeat(8193), 413],
    ] as const)('rejects %s', async (_case, body, status) => {
        const res = await callWorker(env, path, { method: 'POST', headers: { ...AUTH, ...json }, body });
        expect(res.status).toBe(status);
    });
});

describe('Graph discovery', () => {
    it.each([
        '/graph/v1.0/me', '/graph/v1.0/me/drives', '/graph/v1beta1/me/drives',
        '/graph/v1beta1/roleManagement/permissions/roleDefinitions',
    ])('requires authentication and read-only access for %s', async path => {
        const bindings = oidcBindings();
        const challenge = await callWorker(bindings, path);
        expect(challenge.status).toBe(401);
        expect(challenge.headers.get('WWW-Authenticate')).toContain('Bearer ');
        const post = await callWorker(bindings, path, { method: 'POST', headers: AUTH });
        expect(post.status).toBe(405);
        expect(post.headers.get('Allow')).toBe('GET, HEAD');
    });

    it('serves the Basic user without Drive credentials or invented email and group data', async () => {
        const bindings = { ...env, CLIENT_ID: '', CLIENT_SECRET: '', REFRESH_TOKEN: '' };
        const path = '/graph/v1.0/me';
        const response = await callWorker(bindings, path, { headers: AUTH });
        expect(response.status).toBe(200);
        expect(response.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
        expect(response.headers.get('Cache-Control')).toBe('no-store');
        expect(await response.json()).toEqual({ id: 'basic:test', onPremisesSamAccountName: 'test', displayName: 'test', userType: 'Member' });

        const head = await callWorker(bindings, path, { method: 'HEAD', headers: AUTH });
        expect(head.status).toBe(200);
        expect(head.headers.get('Cache-Control')).toBe('no-store');
        expect(await head.text()).toBe('');
    });

    it('returns a stable Bearer identity and expands group membership for Android Space refresh', async () => {
        const bindings = oidcBindings();
        const headers = { Authorization: `Bearer ${await issueBearerToken(bindings)}` };
        const user = { id: 'oidc:cf-sub-alice', onPremisesSamAccountName: 'alice@example.com', displayName: 'Alice Example', userType: 'Member', mail: 'alice@example.com' };
        const profile = await callWorker(bindings, '/graph/v1.0/me', { headers });
        expect(await profile.json()).toEqual(user);
        const expanded = await callWorker(bindings, '/graph/v1.0/me?%24expand=memberOf', { headers });
        expect(expanded.status).toBe(200);
        expect(await expanded.json()).toEqual({ ...user, memberOf: [] });
    });

    it('keeps the DAV login in Graph without separate mail or profile claims for openid', async () => {
        const bindings = oidcBindings();
        const headers = { Authorization: `Bearer ${await issueBearerToken(bindings, 'openid')}` };
        const profile = await callWorker(bindings, '/graph/v1.0/me', { headers });
        expect(await profile.json()).toEqual({
            id: 'oidc:cf-sub-alice', onPremisesSamAccountName: 'alice@example.com', displayName: 'alice@example.com', userType: 'Member',
        });
    });

    it('returns a bare list of Graph permission roles', async () => {
        const result = await callWorker(env, '/graph/v1beta1/roleManagement/permissions/roleDefinitions', { headers: AUTH });
        expect(await result.json()).toEqual([]);
    });

    // Both versions returned the same results. Replay the filter corpus once,
    // projecting the reference account onto the Worker's single personal Space.
    const filters = graphReference.observations.flatMap(({ filter, status, driveTypes }) =>
        filter ? [[filter.replace('<spaceId>', 'gdrive$root'), status, driveTypes?.filter(type => type === 'personal')] as const] : []);
    it.each(filters)('matches the oCIS drive filter %s', async (filter, status, expected) => {
        installDriveMock(new MockDrive());
        const query = new URLSearchParams({ $filter: filter });
        const result = await callWorker(env, `/graph/v1.0/me/drives?${query}`, { headers: AUTH });
        expect(result.status).toBe(status);
        if (expected) {
            const body = await result.json<{ value: { driveType: string }[] }>();
            expect(body.value.map(drive => drive.driveType)).toEqual(expected);
        }
    });

    it('returns one personal Space for Basic and Bearer principals on the same Drive account', async () => {
        const drive = new MockDrive();
        installDriveMock(drive);
        const bindings = oidcBindings();
        const token = await issueBearerToken(bindings);

        for (const [version, authHeader] of [['v1.0', AUTH.Authorization], ['v1beta1', `Bearer ${token}`]]) {
            const res = await callWorker(bindings, `/graph/${version}/me/drives`, { headers: { Authorization: authHeader } });
            expect(res.status).toBe(200);
            expect(res.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
            const body = await res.json<{ value: Array<Record<string, any>> }>();
            expect(body.value).toHaveLength(1);
            const [space] = body.value;
            expect(space.id).toBe('gdrive$root');
            expect(space.driveType).toBe('personal');
            expect(space.name).toBe('Personal');
            expect(space.driveAlias).toBe('personal/files');
            expect(space.webUrl).toBe(`${ORIGIN}/f/${space.id}`);
            expect(space.eTag).toMatch(/^".+"$/);
            expect(space.root.id).toBe(space.id);
            expect(space.root.eTag).toBe(space.eTag);
            expect(space.root.webDavUrl).toBe(`${ORIGIN}/dav/spaces/gdrive$root`);
            expect(space.owner).toBeUndefined();
            expect(space.special).toBeUndefined();
            expect(space.quota).toEqual({
                remaining: 1073737728,
                state: 'normal',
                total: 1073741824,
                used: 4096,
            });
        }

        const headRes = await callWorker(bindings, '/graph/v1.0/me/drives', { method: 'HEAD', headers: AUTH });
        expect(headRes.status).toBe(200);
        expect(await headRes.text()).toBe('');
    });

    it.each(['v1.0', 'v1beta1'])('returns one drive object and HEAD metadata on %s', async version => {
        installDriveMock(new MockDrive());
        const collection = await callWorker(env, `/graph/${version}/me/drives`, { headers: AUTH });
        const { value: [expected] } = await collection.json<{ value: Record<string, unknown>[] }>();
        const path = `/graph/${version}/drives/gdrive%24root`;
        const detail = await callWorker(env, path, { headers: AUTH });
        expect(detail.status).toBe(200);
        expect(detail.headers.get('Cache-Control')).toBe('no-store');
        expect(await detail.json()).toEqual(expected);
        const head = await callWorker(env, path, { method: 'HEAD', headers: AUTH });
        expect(head.status).toBe(200);
        expect(head.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
        expect(await head.text()).toBe('');
    });

    it('rejects foreign drive identities and filters without additional Drive reads on a warm snapshot', async () => {
        const drive = new MockDrive();
        installDriveMock(drive);
        expect((await callWorker(env, '/graph/v1.0/me/drives', { headers: AUTH })).status).toBe(200);
        const outbound = vi.spyOn(drive, 'handle');
        for (const id of ['gdrive$outside', 'gdrive$root!file', 'personal$root', 'root']) {
            expect((await callWorker(env, '/graph/v1beta1/drives/' + encodeURIComponent(id), { headers: AUTH })).status).toBe(404);
        }
        const filtered = await callWorker(env, '/graph/v1.0/me/drives?%24filter=driveType%20eq%20project', { headers: AUTH });
        expect(await filtered.json()).toEqual({ value: [] });
        expect(outbound).not.toHaveBeenCalled();
    });

    it('reads the root only during indexing and preserves exact quota numbers in a single drive', async () => {
        const drive = new MockDrive();
        const handle = drive.handle.bind(drive);
        const outbound = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
            if (url.pathname === '/drive/v3/about') {
                return Response.json({ storageQuota: { limit: '9223372036854775807', usage: '9007199254740993' } });
            }
            return handle(input, init);
        });
        setFetchMock(outbound);
        const response = await callWorker(env, '/graph/v1.0/drives/gdrive%24root', { headers: AUTH });
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(body).toContain('"id":"gdrive$root"');
        expect(body).toContain('"total":9223372036854775807');
        expect(body).toContain('"used":9007199254740993');
        expect(body).toContain('"remaining":9214364837600034814');
        const rootReads = outbound.mock.calls.filter(([input]) => String(input).includes('/drive/v3/files/root?'));
        expect(rootReads).toHaveLength(1);
    });

    it('keeps the public Space stable when the Drive root has a different ID', async () => {
        const drive = new MockDrive();
        drive.add({ id: 'entry', name: 'file.txt', parents: ['root'], mimeType: 'text/plain', content: new Uint8Array([1]) });
        const handle = drive.handle.bind(drive);
        vi.spyOn(drive, 'handle').mockImplementation(async (input, init) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
            if (url.pathname === '/drive/v3/files/canonical-root') {
                url.pathname = '/drive/v3/files/root';
                const response = await handle(url, init);
                return Response.json({ ...await response.json<Record<string, unknown>>(), id: 'canonical-root' });
            }
            if (url.pathname === '/drive/v3/files') {
                const q = url.searchParams.get('q');
                if (q) url.searchParams.set('q', q.replace("'canonical-root'", "'root'"));
                const response = await handle(url, init);
                const data = await response.json<{ files: Array<{ parents?: string[] }> }>();
                for (const file of data.files) if (file.parents?.[0] === 'root') file.parents = ['canonical-root'];
                return Response.json(data);
            }
            const response = await handle(input, init);
            if (url.pathname !== '/drive/v3/files/root' || !response.ok) return response;
            return Response.json({ ...await response.json<Record<string, unknown>>(), id: 'canonical-root' });
        });
        installDriveMock(drive);
        const response = await callWorker(env, '/graph/v1.0/me/drives', { headers: AUTH });
        expect(response.status).toBe(200);
        const { value: [space] } = await response.json<{ value: { id: string; webUrl: string; root: { id: string; webDavUrl: string } }[] }>();
        expect(space.id).toBe('gdrive$root');
        expect(space.root.id).toBe(space.id);
        expect(space.webUrl).toBe(ORIGIN + '/f/gdrive$root');
        expect(space.root.webDavUrl).toBe(ORIGIN + '/dav/spaces/gdrive$root');
        const list = await callWorker(env, '/dav/spaces/gdrive$root/', { method: 'PROPFIND', headers: { ...AUTH, Depth: '1' } });
        const xml = await list.text();
        expect(xml).toContain('<oc:file-parent>gdrive$root!root</oc:file-parent>');
        expect(xml).toContain('<oc:fileid>gdrive$root!entry</oc:fileid>');
        expect(xml).not.toContain('canonical-root');
        const rejected = await callWorker(env, '/dav/spaces/gdrive$root!canonical-root', { method: 'DELETE', headers: AUTH });
        expect(rejected.status).toBe(403);
    });

    it('uses PUBLIC_ORIGIN over untrusted Host/http headers and rejects plain http without PUBLIC_ORIGIN', async () => {
        const drive = new MockDrive();
        installDriveMock(drive);

        expect((await callWorker(env, 'http://example.com/graph/v1.0/me/drives', { headers: AUTH })).status).toBe(400);

        const withPublic = { ...env, PUBLIC_ORIGIN: 'https://files.example.org' } as Env;
        const res = await callWorker(withPublic, 'http://internal.local/graph/v1.0/me/drives', {
            headers: { ...AUTH, Host: 'evil.example', 'X-Forwarded-Host': 'evil.example' },
        });
        expect(res.status).toBe(200);
        const body = await res.json<{ value: Array<{ root: { webDavUrl: string } }> }>();
        expect(body.value[0].root.webDavUrl).toBe('https://files.example.org/dav/spaces/gdrive$root');
    });

    it('reports missing Drive credentials or index binding', async () => {
        const missingIndex = await callWorker({ ...env, SYNC_INDEX: undefined } as unknown as Env, '/webdav/', { headers: AUTH });
        expect(missingIndex.status).toBe(500);
        expect(await missingIndex.text()).toContain('SYNC_INDEX');
        const missingCreds = await callWorker({ ...env, CLIENT_ID: '' } as Env, '/graph/v1.0/me/drives', { headers: AUTH });
        expect(missingCreds.status).toBe(500);
    });

    it.each<[
        { status: number; body: Record<string, unknown> },
        string[] | 'omitted',
    ]>([
        [
            { status: 200, body: { storageQuota: { limit: '9223372036854775807', usage: '9007199254740993' } } },
            ['"total":9223372036854775807', '"used":9007199254740993', '"remaining":9214364837600034814', '"state":"normal"'],
        ],
        [
            { status: 200, body: { storageQuota: { limit: '1024', usage: '4096' } } },
            ['"total":1024', '"used":4096', '"remaining":0', '"state":"exceeded"'],
        ],
        [{ status: 200, body: { storageQuota: { usage: '4096' } } }, 'omitted'],
        [{ status: 200, body: { storageQuota: { limit: '1024' } } }, 'omitted'],
        [{ status: 500, body: { error: { message: 'about unavailable' } } }, 'omitted'],
    ])('handles Drive storageQuota shape %j accurately', async (aboutMock, expectedFragments) => {
        const drive = new MockDrive();
        const original = drive.handle.bind(drive);
        setFetchMock(async (input, init) => {
            if (String(input).includes('/drive/v3/about?')) {
                return new Response(JSON.stringify(aboutMock.body), {
                    status: aboutMock.status,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            return original(input, init);
        });

        const res = await callWorker(env, '/graph/v1.0/me/drives', { headers: AUTH });
        expect(res.status).toBe(200);
        const text = await res.text();
        if (expectedFragments === 'omitted') {
            expect(JSON.parse(text).value[0].quota).toBeUndefined();
        } else {
            for (const fragment of expectedFragments) {
                expect(text).toContain(fragment);
            }
        }
    });
});
