import type { SettingsList } from '../config';
import { readBoundedBody } from '../tus/protocol';
import { type AuthPrincipal } from './profile';

const MAX_REQUEST_BYTES = 8 * 1024;

export async function handleSettingsList(request: Request, principal: AuthPrincipal, list: SettingsList): Promise<Response> {
    const headers = { 'Cache-Control': 'no-store' };
    if (request.method !== 'POST') {
        return new Response(null, { status: 405, headers: { ...headers, Allow: 'POST' } });
    }

    const bytes = await readBoundedBody(request.body, { maxBytes: MAX_REQUEST_BYTES, declaredLength: null });
    let body: { account_uuid?: unknown } | null;
    try {
        body = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
    } catch {
        return new Response(null, { status: 400, headers });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return new Response(null, { status: 400, headers });
    if (list === 'bundles') return Response.json({ bundles: [] }, { status: 201, headers });
    if (typeof body.account_uuid !== 'string' || !body.account_uuid) {
        return new Response(null, { status: 400, headers });
    }
    // oCIS accepts the current-user alias for values and assignments only.
    const self = body.account_uuid === 'me' && (list === 'values' || list === 'assignments');
    if (!self && body.account_uuid !== principal.owner) return new Response(null, { status: 404, headers });
    return Response.json({ [list]: [] }, { status: 201, headers });
}
