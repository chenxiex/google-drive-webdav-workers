import { decodeSegment } from '../http';

export function spaceId(rootId: string): string {
    return 'gdrive$' + rootId;
}

export function resourceId(space: string, driveId: string): string {
    return space + '!' + driveId;
}

/** Only the public Web redirect may defer the root check until authenticated DAV resolution. */
export function parseResourceId(rawId: string, rootId?: string): { id: string; driveId: string } | null {
    const id = decodeSegment(rawId);
    const match = /^gdrive\$([A-Za-z0-9_-]+)(?:!([A-Za-z0-9_-]+))?$/.exec(id);
    if (!match || (rootId !== undefined && match[1] !== rootId) || (match[2] === 'root' && match[1] !== 'root')) return null;
    return { id, driveId: match[2] ?? match[1] };
}

export function encodeResourceId(id: string): string {
    return encodeURIComponent(id).replace(/%24/g, '$').replace(/!/g, '%21');
}

export function privateLinkPath(id: string): string {
    return '/f/' + encodeResourceId(id);
}
