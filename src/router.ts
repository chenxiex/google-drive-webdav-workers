import { basicAuthentication, isValidUser } from './auth/basic';
import {
    extractBearerToken,
    handleAuthorize,
    handleJwks,
    handleOidcDiscovery,
    handleRevoke,
    handleToken,
    handleUserInfo,
    handleWebFinger,
    introspectBearerToken,
} from './auth/oidc';
import { SETTINGS_LISTS, type RuntimeConfig, resolveConfig, resolvePublicOrigin } from './config';
import { CHUNK_PREFIX, handleChunkRequest } from './chunking/handler';
import { createDriveClient } from './drive/client';
import { isRootAddress } from './drive/types';
import { StatusError, errorStatus } from './http';
import { handleGraphMe, handleGraphMeDrives, handleGraphRoleDefinitions } from './ocis/graph';
import { handleMeta } from './ocis/meta';
import { handleOcsCapabilities, handleOcsUser } from './ocis/ocs';
import { type AuthPrincipal, handleOcisDavOptions, handleStatusPhp } from './ocis/profile';
import { handleSearchReport } from './ocis/search';
import { handleSettingsList } from './ocis/settings';
import { serveWeb, webOriginFor } from './ocis/web';
import { handleTusCreate, handleTusUpload } from './tus/handler';
import { handleDelete, handleGet, handleHead, handleLock, handleMkcol, handleOptions } from './webdav/handler';
import { evaluateIfHeader } from './webdav/if-header';
import { SPACE_PREFIX, classifyDavPrefix, mountConfig, resolveDavMount, spaceDavPrefix } from './webdav/mount';
import { handlePropfind, handleProppatch } from './webdav/properties';
import { handleCopy, handleMove } from './webdav/transfer';
import { handlePut } from './webdav/upload';

async function authenticateRequest(
    request: Request,
    env: Env,
    config: RuntimeConfig,
    options: { preferBearer: boolean },
): Promise<AuthPrincipal | Response> {
    const hasUsers = Object.keys(config.users).length > 0;
    if (!hasUsers && !config.oidc) {
        return new Response('Server not configured: set the USERS variable', { status: 500 });
    }

    const buildChallenges = (bearerError: boolean): Headers => {
        const headers = new Headers();
        const appendBasic = () => {
            if (hasUsers) {
                headers.append('WWW-Authenticate', `Basic realm="${config.name}", charset="UTF-8"`);
            }
        };
        const appendBearer = () => {
            if (config.oidc) {
                headers.append(
                    'WWW-Authenticate',
                    bearerError
                        ? `Bearer realm="${config.name}", error="invalid_token"`
                        : `Bearer realm="${config.name}", charset="UTF-8"`,
                );
            }
        };
        if (options.preferBearer) {
            appendBearer();
            appendBasic();
        } else {
            appendBasic();
            appendBearer();
        }
        return headers;
    };

    const authHeader = request.headers.get('Authorization');
    if (!authHeader) {
        return new Response('Authentication Required.', {
            status: 401,
            headers: buildChallenges(false),
        });
    }

    const spaceIndex = authHeader.indexOf(' ');
    const scheme = (spaceIndex === -1 ? '' : authHeader.slice(0, spaceIndex)).toLowerCase();

    if (scheme === 'bearer') {
        if (!config.oidc) {
            return new Response('Unauthorized', { status: 401, headers: buildChallenges(false) });
        }
        const bearer = extractBearerToken(request);
        const principal = bearer.token ? await introspectBearerToken(bearer.token, env, config.oidc.clients) : null;
        if (!principal) {
            return new Response('Unauthorized', { status: 401, headers: buildChallenges(true) });
        }
        const id = principal.preferredUsername || principal.email || principal.sub;
        const displayName = principal.name || id;
        return {
            owner: `oidc:${principal.sub}`,
            id,
            displayName,
            ...(principal.email ? { email: principal.email } : {}),
        };
    }

    if (scheme === 'basic') {
        if (!hasUsers) {
            return new Response('Unauthorized', { status: 401, headers: buildChallenges(false) });
        }
        const auth = basicAuthentication(request);
        if (!auth || !isValidUser(config.users, auth)) {
            return new Response('Unauthorized', { status: 401 });
        }
        return {
            owner: `basic:${auth.user}`,
            id: auth.user,
            displayName: auth.user,
        };
    }

    return new Response('Unauthorized', { status: 401, headers: buildChallenges(false) });
}

function assertDriveConfigured(config: RuntimeConfig): Response | null {
    const missing = [
        ['CLIENT_ID', config.client_id],
        ['CLIENT_SECRET', config.client_secret],
        ['REFRESH_TOKEN', config.refresh_token],
    ]
        .filter(([, value]) => !value)
        .map(([key]) => key);
    if (missing.length > 0) {
        return new Response('Server not configured: missing ' + missing.join(', '), { status: 500 });
    }
    return null;
}

export async function handleRequest(request: Request, env: Env, _ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method.toUpperCase();

    if (pathname === '/robots.txt') return new Response('User-agent: *\nDisallow: /', { status: 200 });
    if (pathname === '/favicon.ico') return new Response(null, { status: 204 });
    if (pathname.indexOf('/desktop.ini') !== -1) return new Response(null, { status: 404 });

    try {
        const config = resolveConfig(env);
        const webOrigin = env.ASSETS ? webOriginFor(url, config) : undefined;
        const linkOrigin = env.SYNC_INDEX ? webOrigin : undefined;

        if (pathname === '/.well-known/webfinger') {
            return handleWebFinger(request);
        }
        if (pathname === '/.well-known/openid-configuration') {
            return config.oidc ? handleOidcDiscovery(request, config) : new Response('404 Not Found', { status: 404 });
        }
        if (pathname.startsWith('/oauth/')) {
            if (!config.oidc) return new Response('404 Not Found', { status: 404 });
            switch (pathname) {
                case '/oauth/authorize':
                    return await handleAuthorize(request, env, config);
                case '/oauth/token':
                    return await handleToken(request, env, config);
                case '/oauth/userinfo':
                    return await handleUserInfo(request, env, config);
                case '/oauth/jwks':
                    return await handleJwks(request, config);
                case '/oauth/revoke':
                    return await handleRevoke(request, env, config);
                default:
                    return new Response('404 Not Found', { status: 404 });
            }
        }

        if (pathname === '/status.php') {
            return handleStatusPhp(request);
        }
        if (
            pathname === '/ocs/v1.php/cloud/user'
            || pathname === '/ocs/v2.php/cloud/user'
            || pathname === '/ocs/v1.php/cloud/capabilities'
            || pathname === '/ocs/v2.php/cloud/capabilities'
        ) {
            const auth = await authenticateRequest(request, env, config, { preferBearer: true });
            if (auth instanceof Response) return auth;
            const version = pathname.startsWith('/ocs/v1.php/') ? 1 : 2;
            return pathname.endsWith('/user')
                ? handleOcsUser(request, version, auth)
                : handleOcsCapabilities(request, version, {
                    search: !!env.SYNC_INDEX, chunks: !!env.CHUNK_UPLOADS, privateLinks: !!linkOrigin,
                });
        }
        const settingsList = SETTINGS_LISTS.get(pathname);
        if (settingsList) {
            const auth = await authenticateRequest(request, env, config, { preferBearer: true });
            if (auth instanceof Response) return auth;
            return await handleSettingsList(request, auth, settingsList);
        }
        const roleDefinitions = pathname === '/graph/v1beta1/roleManagement/permissions/roleDefinitions';
        const drives = pathname === '/graph/v1.0/me/drives' || pathname === '/graph/v1beta1/me/drives';
        const driveDetail = /^\/graph\/(?:v1\.0|v1beta1)\/drives\/([^/]+)$/.exec(pathname);
        if (roleDefinitions || drives || driveDetail || pathname === '/graph/v1.0/me') {
            const auth = await authenticateRequest(request, env, config, { preferBearer: true });
            if (auth instanceof Response) return auth;
            if (method !== 'GET' && method !== 'HEAD') {
                return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
            }
            const origin = resolvePublicOrigin(request, config, 'HTTPS is required for Graph endpoints');
            if (roleDefinitions) return handleGraphRoleDefinitions(request);
            if (pathname === '/graph/v1.0/me') return handleGraphMe(request, auth);
            const missingDrive = assertDriveConfigured(config);
            if (missingDrive) return missingDrive;
            return await handleGraphMeDrives(request, origin, createDriveClient(config, env), driveDetail?.[1]);
        }
        const meta = /^\/dav\/meta(?:\/([^/]+))?\/?$/.exec(pathname);
        if (meta) {
            const auth = await authenticateRequest(request, env, config, { preferBearer: true });
            if (auth instanceof Response) return auth;
            const missingDrive = assertDriveConfigured(config);
            if (missingDrive) return missingDrive;
            return await handleMeta(createDriveClient(config, env), request, meta[1] ?? '');
        }
        const reportPath = pathname.endsWith('/') ? pathname : pathname + '/';
        const reportSpacePrefix = method === 'REPORT' ? spaceDavPrefix(reportPath) : null;
        if (reportSpacePrefix === reportPath) {
            const auth = await authenticateRequest(request, env, config, { preferBearer: true });
            if (auth instanceof Response) return auth;
            const missingDrive = assertDriveConfigured(config);
            if (missingDrive) return missingDrive;
            return await handleSearchReport(createDriveClient(config, env), request, reportSpacePrefix, linkOrigin);
        }
        if (pathname.startsWith(CHUNK_PREFIX) && env.CHUNK_UPLOADS) {
            const auth = await authenticateRequest(request, env, config, { preferBearer: true });
            if (auth instanceof Response) return auth;
            const missingDrive = assertDriveConfigured(config);
            if (missingDrive) return missingDrive;
            return await handleChunkRequest(request, createDriveClient(config, env), auth, env.CHUNK_UPLOADS);
        }
        const davPrefix = classifyDavPrefix(pathname, config);
        if (!davPrefix) {
            if (method === 'GET' || method === 'HEAD') {
                return await serveWeb(request, env, config, webOrigin);
            }
            return new Response('404 Not Found', { status: 404 });
        }
        if ('redirect' in davPrefix) {
            const u = new URL(request.url);
            u.pathname += '/';
            return Response.redirect(u.toString(), 301);
        }

        const auth = await authenticateRequest(request, env, config, { preferBearer: davPrefix.preferBearer });
        if (auth instanceof Response) return auth;

        const missingDrive = assertDriveConfigured(config);
        const drive = createDriveClient(config, env);
        const mount = resolveDavMount(pathname, davPrefix.kind === 'space' && !missingDrive ? await mountConfig(drive) : config, auth);
        if (!mount) return new Response('404 Not Found', { status: 404 });
        if (method === 'OPTIONS' && mount.kind === 'remote-webdav' && isRootAddress(mount)) {
            return handleOcisDavOptions(Boolean(env.SYNC_INDEX));
        }
        if (missingDrive) return missingDrive;

        const owner = auth.owner;

        const evaluatesDavIf = method === 'PROPFIND'
            || method === 'PROPPATCH'
            || method === 'MKCOL'
            || method === 'GET'
            || (method === 'HEAD' && !mount.isTusPath)
            || method === 'PUT'
            || method === 'MOVE'
            || method === 'COPY'
            || method === 'DELETE';

        if (evaluatesDavIf && !(await evaluateIfHeader(drive, request, mount, auth))) {
            return new Response(method === 'HEAD' ? null : 'Precondition Failed', { status: 412 });
        }

        switch (method) {
            case 'OPTIONS':
                return handleOptions(mount.isTusPath, Boolean(drive.sync));
            case 'REPORT':
                if (!mount.isTusPath) return await handleSearchReport(drive, request, reportSpacePrefix ?? SPACE_PREFIX, linkOrigin);
                break;
            case 'PROPFIND':
                return await handlePropfind(drive, request, mount, linkOrigin);
            case 'PROPPATCH':
                return await handleProppatch(drive, request, mount);
            case 'MKCOL':
                return await handleMkcol(drive, request, mount);
            case 'GET':
                return await handleGet(drive, request, mount, auth);
            case 'HEAD':
                return await (mount.isTusPath
                    ? handleTusUpload(drive, env, owner, request, mount)
                    : handleHead(drive, request, mount));
            case 'PUT':
                return await handlePut(drive, request, mount);
            case 'POST':
                return await handleTusCreate(drive, env, auth, request, mount);
            case 'PATCH':
                if (mount.isTusPath) return await handleTusUpload(drive, env, owner, request, mount);
                break;
            case 'MOVE':
                return await handleMove(drive, request, mount, auth);
            case 'COPY':
                return await handleCopy(drive, request, mount, auth);
            case 'DELETE':
                return await handleDelete(drive, request, mount);
            case 'LOCK':
            case 'UNLOCK':
                return handleLock();
        }
        return new Response('Method Not Allowed', { status: 405 });
    } catch (e: unknown) {
        const status = errorStatus(e);
        const message = e instanceof Error
            ? e.message
            : typeof (e as any)?.message === 'string'
                ? (e as any).message
                : String(e);
        return new Response(status + ': ' + message, {
            status,
            headers: e instanceof StatusError ? e.headers : undefined,
        });
    }
}
