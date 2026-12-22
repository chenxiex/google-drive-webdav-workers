import { StatusError } from '../http';
import { timingSafeEqual } from './basic';
import presets from './client-presets.json';

export interface OAuthClient {
    readonly clientId: string;
    readonly clientSecret: string | null;
    readonly redirectUris: readonly string[];
}

export const SUPPORTED_SCOPES = ['openid', 'offline_access', 'email', 'profile'] as const;

const SUPPORTED_SCOPE_SET = new Set<string>(SUPPORTED_SCOPES);
const SCOPE_TOKEN_RE = /^[\x21\x23-\x5B\x5D-\x7E]+$/;
const LOOPBACK_REDIRECT_RE = /^http:\/\/(127\.0\.0\.1|localhost):(\d{1,5})\/?$/;
const LOOPBACK_TEMPLATE_RE = /^http:\/\/(?:127\.0\.0\.1|localhost):\{port\}$/;

export type OAuthClients = ReadonlyMap<string, OAuthClient>;

function validRedirect(value: unknown): value is string {
    if (typeof value !== 'string' || /[\s\x00-\x1f\x7f#*\\]/u.test(value)) return false;
    if (LOOPBACK_TEMPLATE_RE.test(value)) return true;
    if (/[{}]/.test(value)) return false;
    // A single leading slash denotes a callback on the HTTPS issuer itself.
    if (value.startsWith('/')) return !value.startsWith('//');
    const url = URL.parse(value);
    if (!url || url.username || url.password) return false;
    if (url.protocol === 'https:') return /^https:\/\/[^/]/i.test(value);
    if (url.protocol === 'http:') {
        return /^http:\/\/(?:127\.0\.0\.1|localhost):\d{1,5}(?:[/?]|$)/.test(value) && url.port !== '0';
    }
    // Native callbacks use a private scheme with an authority or a reverse-domain scheme.
    if (['javascript:', 'data:', 'file:', 'blob:', 'vbscript:', 'ftp:', 'ws:', 'wss:'].includes(url.protocol)) return false;
    return !!url.hostname || /^[a-z][a-z0-9+.-]*\.[a-z0-9-]+:\/[^/]/i.test(value);
}

function invalidClients(): never {
    // Never surface JSON.parse errors or values from a binding containing credentials.
    throw new StatusError('Server not configured: invalid OIDC_CLIENTS', 500);
}

function buildRegistry(entries: unknown): OAuthClients {
    if (!Array.isArray(entries)) return invalidClients();
    const clients = new Map<string, OAuthClient>();
    for (const entry of entries) {
        const item = typeof entry === 'string' && Object.hasOwn(presets, entry)
            ? presets[entry as keyof typeof presets] : entry;
        if (!item || typeof item !== 'object' || Array.isArray(item)
            || Object.keys(item).some(key => !['client_id', 'client_secret', 'redirect_uris'].includes(key))) {
            return invalidClients();
        }
        const { client_id: clientId, client_secret: clientSecret, redirect_uris: redirectUris } = item;
        if (typeof clientId !== 'string' || !/^[\x21-\x7e]+$/.test(clientId) || clients.has(clientId)
            || (clientSecret !== undefined && (typeof clientSecret !== 'string' || !clientSecret.trim()))
            || !Array.isArray(redirectUris) || !redirectUris.length || !redirectUris.every(validRedirect)) {
            return invalidClients();
        }
        clients.set(clientId, { clientId, clientSecret: clientSecret ?? null, redirectUris });
    }
    return clients;
}

const defaultClients = buildRegistry(Object.values(presets));

export function resolveOAuthClients(raw?: string): OAuthClients {
    if (raw === undefined) return defaultClients;
    let entries: unknown;
    try {
        entries = JSON.parse(raw);
    } catch {
        return invalidClients();
    }
    return buildRegistry(entries);
}

export function isAllowedRedirectUri(client: OAuthClient, uri: string, origin: string): boolean {
    return client.redirectUris.some(registered => {
        if (LOOPBACK_TEMPLATE_RE.test(registered)) {
            const match = LOOPBACK_REDIRECT_RE.exec(uri);
            return !!match && Number(match[2]) >= 1 && Number(match[2]) <= 65535
                && registered === `http://${match[1]}:{port}`;
        }
        return uri === (registered.startsWith('/') ? origin + registered : registered);
    });
}

export function normalizeRequestedScopes(rawScope: string | null): string | null {
    if (rawScope === null || rawScope.trim() === '') {
        return 'openid';
    }
    const tokens = rawScope.trim().split(/\s+/);
    const seen = new Set<string>();
    for (const token of tokens) {
        if (!SCOPE_TOKEN_RE.test(token)) {
            return null;
        }
        if (SUPPORTED_SCOPE_SET.has(token)) {
            seen.add(token);
        }
    }
    if (!seen.has('openid')) {
        return null;
    }
    return Array.from(seen).join(' ');
}

export function isScopeSubset(requested: string, granted: string): string | null {
    const trimmed = requested.trim();
    if (!trimmed) return null;
    const grantedSet = new Set(granted.split(' '));
    const seen = new Set<string>();
    for (const token of trimmed.split(/\s+/)) {
        if (!SCOPE_TOKEN_RE.test(token) || !grantedSet.has(token)) {
            return null;
        }
        seen.add(token);
    }
    return seen.size > 0 ? Array.from(seen).join(' ') : null;
}

export type ClientAuthResult =
    | { ok: true; client: OAuthClient }
    | { ok: false; status: 400 | 401; error: 'invalid_request' | 'invalid_client'; description: string; basicAttempted: boolean };

function decodeFormComponent(value: string): string {
    return decodeURIComponent(value.replace(/\+/g, ' '));
}

function parseBasicClientHeader(header: string): { clientId: string; clientSecret: string } | null {
    const spaceIndex = header.indexOf(' ');
    if (spaceIndex === -1) return null;
    const scheme = header.slice(0, spaceIndex);
    const encoded = header.slice(spaceIndex + 1).trim();
    if (scheme.toLowerCase() !== 'basic' || !encoded) return null;
    let decoded: string;
    try {
        const binary = atob(encoded);
        const bytes = Uint8Array.from(binary, ch => ch.charCodeAt(0));
        decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
    } catch {
        return null;
    }
    const colonIndex = decoded.indexOf(':');
    if (colonIndex === -1 || /[\0-\x1F\x7F]/.test(decoded)) return null;
    try {
        return {
            clientId: decodeFormComponent(decoded.slice(0, colonIndex)),
            clientSecret: decodeFormComponent(decoded.slice(colonIndex + 1)),
        };
    } catch {
        return null;
    }
}

export function authenticateTokenClient(request: Request, params: URLSearchParams, clients: OAuthClients): ClientAuthResult {
    const authHeader = request.headers.get('Authorization');
    const clientIds = params.getAll('client_id');
    const clientSecrets = params.getAll('client_secret');
    if (clientIds.length > 1 || clientSecrets.length > 1) {
        return { ok: false, status: 400, error: 'invalid_request', description: 'Duplicate client credentials parameters', basicAttempted: false };
    }

    if (authHeader !== null) {
        const isBasicScheme = authHeader.trimStart().toLowerCase().startsWith('basic ');
        const parsed = parseBasicClientHeader(authHeader);
        if (!parsed) {
            return { ok: false, status: 401, error: 'invalid_client', description: 'Invalid client authorization header', basicAttempted: isBasicScheme };
        }
        if (params.has('client_secret')) {
            return { ok: false, status: 400, error: 'invalid_request', description: 'Multiple client authentication methods used', basicAttempted: true };
        }
        if (params.has('client_id') && params.get('client_id') !== parsed.clientId) {
            return { ok: false, status: 400, error: 'invalid_request', description: 'Mismatched client_id across auth methods', basicAttempted: true };
        }
        const client = clients.get(parsed.clientId);
        if (!client || client.clientSecret === null || !timingSafeEqual(client.clientSecret, parsed.clientSecret)) {
            return { ok: false, status: 401, error: 'invalid_client', description: 'Client authentication failed', basicAttempted: true };
        }
        return { ok: true, client };
    }

    const clientId = params.get('client_id');
    if (!clientId) {
        return { ok: false, status: 401, error: 'invalid_client', description: 'Missing client authentication', basicAttempted: false };
    }
    const client = clients.get(clientId);
    if (!client) {
        return { ok: false, status: 401, error: 'invalid_client', description: 'Unknown client', basicAttempted: false };
    }
    const clientSecret = params.get('client_secret');
    if (client.clientSecret === null) {
        if (clientSecret !== null && clientSecret !== '') {
            return { ok: false, status: 401, error: 'invalid_client', description: 'Public client must not send client_secret', basicAttempted: false };
        }
        return { ok: true, client };
    }
    if (!clientSecret || !timingSafeEqual(client.clientSecret, clientSecret)) {
        return { ok: false, status: 401, error: 'invalid_client', description: 'Client authentication failed', basicAttempted: false };
    }
    return { ok: true, client };
}
