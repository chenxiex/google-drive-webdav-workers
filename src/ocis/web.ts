import { isAllowedRedirectUri } from '../auth/clients';
import { resolvePublicOrigin, type RuntimeConfig, WEB_PAGES } from '../config';
import { PERSONAL_DRIVE_ALIAS, personalSpaceId } from './profile';

const pages = new Set<string>(WEB_PAGES);

export async function serveWeb(request: Request, assets: Fetcher, config: RuntimeConfig): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    const link = path.startsWith('/f/');
    if (!pages.has(path) && !link && path !== '/config.json') {
        return new Response(null, { status: 404 });
    }

    const origin = resolvePublicOrigin(request, config);
    const client = config.oidc?.clients.get('web');
    if (url.origin !== origin || !client || client.clientSecret
        || !isAllowedRedirectUri(client, origin + '/oidc-callback.html', origin)) {
        return new Response('ownCloud Web requires a same-origin public web OIDC client.', { status: 503 });
    }
    if (link) {
        // Only the single configured Space root has a known Files route.
        if (path.replace(/%24/i, '$') !== '/f/' + personalSpaceId(config.rootId)) {
            return new Response(null, { status: 404 });
        }
        return Response.redirect(origin + '/index.html#/files/spaces/' + PERSONAL_DRIVE_ALIAS, 302);
    }
    if (path === '/config.json') {
        const body = {
            server: origin,
            theme: origin + '/themes/owncloud/theme.json',
            openIdConnect: {
                authority: origin,
                client_id: client.clientId,
                response_type: 'code',
                scope: 'openid profile email offline_access',
            },
            options: {},
            apps: ['files', 'preview', 'pdf-viewer'],
        };
        return new Response(request.method === 'HEAD' ? null : JSON.stringify(body), {
            headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        });
    }

    // Keep callback queries, cookies and credentials out of the asset binding.
    const asset = await assets.fetch(origin + path, { method: request.method });
    const response = new Response(asset.body, asset);
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('Referrer-Policy', 'no-referrer');
    response.headers.set('Content-Security-Policy', "frame-ancestors 'self'");
    return response;
}
