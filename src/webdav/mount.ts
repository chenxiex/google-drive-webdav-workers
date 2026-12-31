import { type RuntimeConfig } from '../config';
import { StatusError, decodeRelativeSegments, decodeSegment, formatDavHref } from '../http';
import type { DriveAddress } from '../drive/types';
import { SPACE_ID, encodeResourceId, parseResourceId } from '../ocis/ids';
import type { AuthPrincipal } from '../ocis/profile';

export type DavMountKind = 'generic' | 'space' | 'remote-webdav' | 'remote-files';

export type DavPrefixClassification =
    | { kind: DavMountKind; preferBearer: boolean }
    | { redirect: string };

export interface DavMount extends DriveAddress {
    kind: DavMountKind;
    hrefBase: string;
    segments: string[];
    tusBase: string;
    hasTrailingSlash: boolean;
    isTusPath: boolean;
    tusSessionId: string | null;
}

export const SPACE_PREFIX = '/dav/spaces/';
const REMOTE_SPACE_PREFIX = '/remote.php/dav/spaces/';
const REMOTE_WEBDAV = '/remote.php/webdav';
const REMOTE_WEBDAV_PREFIX = '/remote.php/webdav/';
const REMOTE_FILES_PREFIX = '/remote.php/dav/files/';

export function spaceDavPrefix(pathname: string): string | null {
    if (pathname.startsWith(SPACE_PREFIX)) return SPACE_PREFIX;
    if (pathname.startsWith(REMOTE_SPACE_PREFIX)) return REMOTE_SPACE_PREFIX;
    return null;
}

function buildMount(kind: DavMountKind, hrefBase: string, rawTail: string, anchorId?: string, tusBase = hrefBase): DavMount {
    const { segments, hasTrailingSlash, fpath } = decodeRelativeSegments(rawTail);
    const isTusPath = !anchorId && segments[0] === 'tus_uploads' && (segments.length >= 2 || hasTrailingSlash);
    const tusSessionId = isTusPath && segments.length === 2 && !hasTrailingSlash ? segments[1] : null;
    return { kind, hrefBase, tusBase, anchorId, segments, fpath, hasTrailingSlash, isTusPath, tusSessionId };
}

export function classifyDavPrefix(
    pathname: string,
    config: Pick<RuntimeConfig, 'basePath'>,
): DavPrefixClassification | null {
    if (spaceDavPrefix(pathname)) {
        return { kind: 'space', preferBearer: true };
    }
    if (pathname === REMOTE_WEBDAV || pathname.startsWith(REMOTE_WEBDAV_PREFIX)) {
        return { kind: 'remote-webdav', preferBearer: true };
    }
    if (pathname.startsWith(REMOTE_FILES_PREFIX)) {
        return { kind: 'remote-files', preferBearer: true };
    }
    if (pathname + '/' === config.basePath) {
        return { redirect: config.basePath };
    }
    if (pathname.startsWith(config.basePath)) {
        return { kind: 'generic', preferBearer: false };
    }
    return null;
}

export function matchesDavUser(user: string, principal: AuthPrincipal): boolean {
    return user === principal.id || user === principal.email
        || (principal.owner.startsWith('oidc:') && user === principal.owner.slice(5));
}

export function resolveDavMount(
    pathname: string,
    config: Pick<RuntimeConfig, 'basePath'>,
    principal: AuthPrincipal,
): DavMount | null {
    const spacePrefix = spaceDavPrefix(pathname);
    if (spacePrefix) {
        const rest = pathname.slice(spacePrefix.length);
        const slashIndex = rest.indexOf('/');
        const rawSpaceSeg = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
        if (!rawSpaceSeg) return null;
        const resource = parseResourceId(rawSpaceSeg);
        if (!resource) return null;
        const rawTail = slashIndex === -1 ? '' : rest.slice(slashIndex + 1);
        const singleId = resource.driveId.startsWith('~i-') ? resource.driveId.slice(3) : undefined;
        const anchorId = singleId || resource.driveId === 'root' ? undefined : resource.driveId;
        const mount = buildMount('space', spacePrefix + encodeResourceId(resource.id) + '/', rawTail, anchorId,
            spacePrefix + SPACE_ID + '/');
        if (singleId) {
            mount.singleId = singleId;
            mount.isTusPath = false;
            mount.tusSessionId = null;
        }
        if (!anchorId && !singleId && mount.segments[0]?.startsWith('~')) {
            const first = mount.segments[0];
            if (first.startsWith('~~')) mount.segments[0] = first.slice(1);
            else {
                const virtual = /^~([pi])-([A-Za-z0-9_-]+)$/.exec(first);
                if (!virtual || (virtual[1] === 'i' && virtual[2] === 'root')) return null;
                if (virtual[1] === 'i') mount.singleId = virtual[2];
                else mount.anchorId = virtual[2];
                mount.hrefBase += first + '/';
                mount.segments.shift();
                mount.isTusPath = false;
                mount.tusSessionId = null;
            }
            mount.fpath = '/' + mount.segments.join('/') + (mount.hasTrailingSlash && mount.segments.length ? '/' : '');
        }
        return mount;
    }

    if (pathname === REMOTE_WEBDAV || pathname.startsWith(REMOTE_WEBDAV_PREFIX)) {
        const rawTail = pathname === REMOTE_WEBDAV ? '' : pathname.slice(REMOTE_WEBDAV_PREFIX.length);
        return buildMount('remote-webdav', REMOTE_WEBDAV_PREFIX, rawTail);
    }

    if (pathname.startsWith(REMOTE_FILES_PREFIX)) {
        const rest = pathname.slice(REMOTE_FILES_PREFIX.length);
        const slashIndex = rest.indexOf('/');
        const rawUserSeg = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
        if (!rawUserSeg) return null;
        const decodedUser = decodeSegment(rawUserSeg);
        if (!matchesDavUser(decodedUser, principal)) {
            return null;
        }
        const rawTail = slashIndex === -1 ? '' : rest.slice(slashIndex + 1);
        return buildMount('remote-files', `${REMOTE_FILES_PREFIX}${encodeURIComponent(decodedUser)}/`, rawTail);
    }

    if (pathname.startsWith(config.basePath)) {
        const rawTail = pathname.slice(config.basePath.length);
        return buildMount('generic', config.basePath, rawTail);
    }

    return null;
}

export function resolveDestinationMount(
    destinationHeader: string,
    requestUrl: string,
    sourceMount: Pick<DavMount, 'kind'>,
    config: Pick<RuntimeConfig, 'basePath' | 'publicOrigin'>,
    principal: AuthPrincipal,
): DavMount {
    let destUrl: URL;
    try {
        destUrl = new URL(destinationHeader, requestUrl);
    } catch {
        throw new StatusError('Invalid Destination header', 400);
    }
    const requestOrigin = new URL(requestUrl).origin;
    if (destUrl.origin !== requestOrigin && (config.publicOrigin === undefined || destUrl.origin !== config.publicOrigin)) {
        throw new StatusError('Cross-origin Destination is not supported', 502);
    }
    const destMount = resolveDavMount(destUrl.pathname, config, principal);
    if (!destMount || destMount.kind !== sourceMount.kind) {
        throw new StatusError('Destination is outside the current WebDAV mount', 403);
    }
    return destMount;
}

/** Format names without confusing real root entries with virtual Space paths. */
export function formatMountHref(mount: DavMount, folder: boolean, child?: string): string {
    const segments = child === undefined ? [...mount.segments] : [...mount.segments, child];
    if (mount.kind === 'space' && !mount.anchorId && !mount.singleId && segments[0]?.startsWith('~')) {
        segments[0] = '~' + segments[0];
    }
    return formatDavHref(mount.hrefBase, segments, folder);
}
