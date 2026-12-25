import { isAllowedRedirectUri } from '../auth/clients';
import { type RuntimeConfig, WEB_PAGES } from '../config';
import { parseResourceId, personalSpaceId, privateLinkPath } from './profile';

const WEB_CLIENT_ID = 'web';
const pages = new Set<string>(WEB_PAGES);

export function webOriginFor(url: URL, config: RuntimeConfig): string | undefined {
    const client = config.oidc?.clients.get(WEB_CLIENT_ID);
    if (url.protocol !== 'https:' || (config.publicOrigin && config.publicOrigin !== url.origin)
        || !client || client.clientSecret || !isAllowedRedirectUri(client, url.origin + '/oidc-callback.html', url.origin)) {
        return undefined;
    }
    return url.origin;
}

export async function serveWeb(request: Request, env: Env, config: RuntimeConfig, origin?: string): Promise<Response> {
    if (!env.ASSETS) return new Response(null, { status: 404 });
    const url = new URL(request.url);
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    const link = path.startsWith('/f/');
    if (!pages.has(path) && !link && path !== '/config.json') {
        return new Response(null, { status: 404 });
    }

    if (!origin) {
        return new Response('ownCloud Web requires a same-origin public web OIDC client.', { status: 503 });
    }
    if (link) {
        if (!env.SYNC_INDEX) return new Response('Permanent links require SyncIndex.', { status: 503 });
        const resource = parseResourceId(path.slice(3), config.rootId);
        if (!resource) return new Response(null, { status: 404 });
        // Resolve the path only after Web has signed in and issued its own PROPFIND.
        const space = personalSpaceId(config.rootId);
        const target = privateLinkPath(space, resource.driveId === config.rootId ? undefined : resource.driveId);
        const query = new URLSearchParams();
        for (const key of ['openWithDefaultApp', 'details']) {
            const value = url.searchParams.get(key);
            if (value !== null) query.set(key, value);
        }
        return Response.redirect(origin + '/index.html#' + target + (query.size ? '?' + query : ''), 302);
    }
    if (path === '/config.json') {
        const body = {
            server: origin,
            theme: origin + '/themes/owncloud/theme.json',
            openIdConnect: {
                authority: origin,
                client_id: WEB_CLIENT_ID,
                response_type: 'code',
                scope: 'openid profile email offline_access',
            },
            options: { disabledExtensions: ['com.github.owncloud.web.files.sidebar-panel.activities'] },
            apps: ['files', 'preview', 'pdf-viewer', ...(env.SYNC_INDEX ? ['search'] : [])],
        };
        return new Response(request.method === 'HEAD' ? null : JSON.stringify(body), {
            headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        });
    }

    // Keep callback queries, cookies and credentials out of the asset binding.
    const asset = await env.ASSETS.fetch(origin + path, { method: request.method });
    const response = new Response(asset.body, asset);
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('Referrer-Policy', 'no-referrer');
    response.headers.set('Content-Security-Policy', "frame-ancestors 'self'");
    return response;
}
