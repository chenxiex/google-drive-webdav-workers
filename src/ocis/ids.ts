import { decodeSegment } from '../http';

export const SPACE_ID = 'gdrive$root';
export const ROOT_RESOURCE_ID = SPACE_ID + '!root';

export function resourceId(fileId: string): string {
    return SPACE_ID + '!' + fileId;
}

export function virtualParentId(id: string): string {
    return '~i-' + id;
}

export function virtualParentPath(id: string): string {
    return '/' + virtualParentId(id);
}

export function safeResourceName(name: string, id: string): string {
    return name && name !== '.' && name !== '..' && !/[\\/\x00-\x1f\x7f]/.test(name) ? name : id;
}

export function parseResourceId(rawId: string): { id: string; driveId: string } | null {
    const id = decodeSegment(rawId);
    if (id === SPACE_ID) return { id, driveId: 'root' };
    const match = /^gdrive\$root!((?:~i-)?[A-Za-z0-9_-]+)$/.exec(id);
    return match && match[1] !== '~i-root' ? { id, driveId: match[1] } : null;
}

export function encodeResourceId(id: string): string {
    return encodeURIComponent(id).replace(/%24/g, '$').replace(/!/g, '%21');
}

export function privateLinkPath(id: string): string {
    return '/f/' + encodeResourceId(id);
}
