import { type DriveClient } from '../drive/client';
import { FOLDER_MIME, type StorageQuota, fileEtag } from '../drive/types';
import { decodeSegment, StatusError } from '../http';
import { type AuthPrincipal, PERSONAL_DRIVE_ALIAS, PERSONAL_SPACE_NAME } from './profile';
import { encodeResourceId, spaceId, privateLinkPath } from './ids';

export interface GraphQuota {
    total: bigint;
    used: bigint;
    remaining: bigint;
    state: 'normal' | 'nearing' | 'critical' | 'exceeded';
}

export interface GraphDriveInput {
    id: string;
    name: string;
    eTag: string;
    webDavUrl: string;
    webUrl: string;
    lastModifiedDateTime?: string;
    quota?: GraphQuota;
}

export function buildGraphQuota(quota: StorageQuota | undefined): GraphQuota | undefined {
    if (!quota || quota.limit === undefined || quota.available === undefined) {
        return undefined;
    }
    const total = BigInt(quota.limit);
    const used = BigInt(quota.used);
    const remaining = BigInt(quota.available);
    if (total <= 0n) {
        return undefined;
    }
    const state = used >= total
        ? 'exceeded'
        : used * 100n >= total * 90n
            ? 'critical'
            : used * 100n >= total * 75n
                ? 'nearing'
                : 'normal';
    return { total, used, remaining, state };
}

export function computeSpaceRootEtag(
    rootMeta: { id?: string; headRevisionId?: string | null; version?: string | number; modifiedTime?: string | null },
    fallbackId: string,
): string {
    return fileEtag(rootMeta) ?? `"${rootMeta.id || fallbackId}-${rootMeta.modifiedTime || '0'}"`;
}

function serializeGraphDriveJson(drive: GraphDriveInput): string {
    const entry: Record<string, unknown> = {
        id: drive.id,
        driveType: 'personal',
        driveAlias: PERSONAL_DRIVE_ALIAS,
        webUrl: drive.webUrl,
        name: drive.name,
        eTag: drive.eTag,
        ...(drive.lastModifiedDateTime ? { lastModifiedDateTime: drive.lastModifiedDateTime } : {}),
        root: {
            id: drive.id,
            eTag: drive.eTag,
            webDavUrl: drive.webDavUrl,
        },
    };
    const baseJson = JSON.stringify(entry);
    if (!drive.quota) {
        return baseJson;
    }
    // Emit integer strings verbatim so int64 quotas above MAX_SAFE_INTEGER never lose precision.
    const quotaJson = `{"remaining":${drive.quota.remaining.toString()},"state":${JSON.stringify(drive.quota.state)},"total":${drive.quota.total.toString()},"used":${drive.quota.used.toString()}}`;
    return `${baseJson.slice(0, -1)},"quota":${quotaJson}}`;
}

export function serializeGraphDrivesJson(drive: GraphDriveInput): string {
    return '{"value":[' + serializeGraphDriveJson(drive) + ']}';
}

function graphResponse(body: string | null): Response {
    return new Response(body, {
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
        },
    });
}

export function handleGraphRoleDefinitions(request: Request): Response {
    // The role definitions endpoint returns a bare array.
    return graphResponse(request.method === 'HEAD' ? null : '[]');
}

export function handleGraphMe(request: Request, principal: AuthPrincipal): Response {
    if (request.method === 'HEAD') return graphResponse(null);
    const expandGroups = new URL(request.url).searchParams.getAll('$expand')
        .some(value => value.split(',').some(field => field.trim() === 'memberOf'));
    return graphResponse(JSON.stringify({
        // The DAV login may be an email address. Graph IDs must survive email changes.
        id: principal.owner,
        onPremisesSamAccountName: principal.id,
        displayName: principal.displayName,
        userType: 'Member',
        mail: principal.email,
        ...(expandGroups ? { memberOf: [] } : {}),
    }));
}

// oCIS matches the field and value case-sensitively, but not the operator.
// The personal Space profile supports a single equality comparison.
function matchesDrive(filter: string | null, spaceId: string): boolean {
    if (!filter) return true;
    const expression = filter.trim().replace(/^\((.*)\)$/, '$1').trim();
    const match = /^([a-z_]\w*)\s+(eq|ne|gt|ge|lt|le)\s+(.+)$/i.exec(expression);
    if (!match) throw new StatusError('Invalid drive filter', 400);
    const [, field, operator, operand] = match;
    const literal = operand.replace(/^\((.*)\)$/, '$1').trim();
    const parsed = /^('(?:[^']|'')*'|[\w/]+)(?:\s+(and|or)\s+.+)?$/i.exec(literal);
    if (!parsed) throw new StatusError('Invalid drive filter value', 400);
    const [, token, conjunction] = parsed;
    if (conjunction || operator.toLowerCase() !== 'eq') throw new StatusError('Unsupported drive filter', 501);
    const value = token.startsWith("'") ? token.slice(1, -1).replaceAll("''", "'") : token;
    if (field === 'driveType') return value === 'personal';
    if (field === 'id') return value === spaceId;
    // Other equality fields are ignored by the reference server.
    return true;
}

export async function handleGraphMeDrives(request: Request, origin: string, drive: DriveClient, rawSpaceId?: string): Promise<Response> {
    const { config } = drive;
    const requestedId = rawSpaceId === undefined ? undefined : decodeSegment(rawSpaceId);
    const snapshot = drive.sync ? await drive.sync.poll().catch(error => {
        if (error instanceof StatusError && error.status === 422) {
            throw new StatusError('Configured ROOT_ID is not a folder', 500);
        }
        throw error;
    }) : undefined;
    // Without an index this single metadata read also resolves Drive's root alias.
    const rootMeta = snapshot ? undefined : await drive.getPropertyMetadata(config.rootId);
    if (rootMeta && rootMeta.mimeType !== FOLDER_MIME) throw new StatusError('Configured ROOT_ID is not a folder', 500);
    const rootId = snapshot ? snapshot.rootId : rootMeta!.id;
    const currentSpaceId = spaceId(rootId);
    if (requestedId !== undefined && requestedId !== currentSpaceId) return new Response(null, { status: 404 });
    if (requestedId === undefined && !matchesDrive(new URL(request.url).searchParams.get('$filter'), currentSpaceId)) {
        return graphResponse(request.method === 'HEAD' ? null : '{"value":[]}');
    }
    const [metadata, rawQuota] = await Promise.all([
        rootMeta ?? drive.getPropertyMetadata(rootId),
        drive.getQuota().catch(() => undefined),
    ]);
    if (metadata?.mimeType !== FOLDER_MIME) throw new StatusError('Configured ROOT_ID is not a folder', 500);
    const input: GraphDriveInput = {
        id: currentSpaceId,
        name: PERSONAL_SPACE_NAME,
        webUrl: origin + privateLinkPath(currentSpaceId),
        eTag: snapshot?.rootEtag ?? computeSpaceRootEtag(metadata, rootId),
        webDavUrl: `${origin}/dav/spaces/${encodeResourceId(currentSpaceId)}`,
        ...(typeof metadata.modifiedTime === 'string' && metadata.modifiedTime
            ? { lastModifiedDateTime: metadata.modifiedTime }
            : {}),
        quota: buildGraphQuota(rawQuota),
    };
    return graphResponse(request.method === 'HEAD' ? null
        : requestedId === undefined ? serializeGraphDrivesJson(input) : serializeGraphDriveJson(input));
}
