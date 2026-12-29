import { type SyncFile } from '../sync/types';

export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const GOOGLE_APPS_MIME_PREFIX = 'application/vnd.google-apps.';
export const PROPERTY_FIELDS = 'id,version,headRevisionId,name,mimeType,size,modifiedTime,createdTime,description,starred,folderColorRgb,appProperties,parents,md5Checksum,sha1Checksum,sha256Checksum';
export const COPY_METADATA_FIELDS = 'modifiedTime,description,starred,folderColorRgb,appProperties';
export const SYNC_FILE_FIELDS = `id,name,mimeType,parents,version,trashed,explicitlyTrashed,${COPY_METADATA_FIELDS}`;
export const UPLOAD_RESULT_FIELDS = `${SYNC_FILE_FIELDS},headRevisionId,md5Checksum,sha1Checksum,sha256Checksum`;

// A missing anchor starts at the mount root. "/" denotes the anchor itself.
export interface DriveAddress {
    anchorId?: string;
    fpath: string;
}

export function isRootAddress(address: DriveAddress): boolean {
    return !address.anchorId && address.fpath === '/';
}

// DAV paths always start with '/', so ID-relative addresses cannot collide with them.
export function addressKey({ anchorId, fpath }: DriveAddress): string {
    return anchorId ? '@' + anchorId + fpath : fpath;
}

export interface UploadedDriveFile extends Omit<SyncFile, 'id'> {
    id?: string;
    headRevisionId?: string | null;
    md5Checksum?: string;
    sha1Checksum?: string;
    sha256Checksum?: string;
}

export interface DriveResource extends UploadedDriveFile {
    id: string;
    name: string;
    mimeType: string;
    size?: number | string;
    thumbnailLink?: string;
}

export interface DriveTarget {
    name: string;
    parentId: string;
    existing: DriveResource | null;
}

export function fileEtag(file: {
    id?: string;
    headRevisionId?: string | null;
    version?: string | number;
}): string | undefined {
    if (!file.id) return undefined;
    const validator = typeof file.headRevisionId === 'string' && file.headRevisionId
        ? file.headRevisionId
        : (typeof file.version === 'string' && file.version
            ? file.version
            : (typeof file.version === 'number' ? String(file.version) : undefined));
    return validator ? `"${file.id}-${validator}"` : undefined;
}

export interface StorageQuota {
    limit?: string;
    available?: string;
    used: string;
}

/**
 * Excludes Google Workspace native documents and Drive Shortcuts while keeping
 * folders and ordinary files visible to WebDAV clients.
 */
export function isVisibleDriveItem(file: { mimeType?: string; name?: string }): boolean {
    // A literal slash is legal in a Drive name, but never in a DAV path segment.
    if (file.name && /^\.webdav-upload\/[0-9a-f-]{36}$/.test(file.name)) return false;
    return !file.mimeType?.startsWith(GOOGLE_APPS_MIME_PREFIX) || file.mimeType === FOLDER_MIME;
}

const GOOGLE_THUMBNAIL_HOST_SUFFIXES = [
    'googleusercontent.com',
    'googleapis.com',
    'google.com',
    'gstatic.com',
    'ggpht.com',
] as const;

export function isGoogleThumbnailHost(hostname: string): boolean {
    const normalized = hostname.trim().toLowerCase().replace(/\.+$/, '');
    if (!normalized) return false;
    return GOOGLE_THUMBNAIL_HOST_SUFFIXES.some(
        suffix => normalized === suffix || normalized.endsWith('.' + suffix),
    );
}

export function parseThumbnailUrl(raw: unknown): URL | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    let url: URL;
    try {
        url = new URL(trimmed);
    } catch {
        return null;
    }
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
        return null;
    }
    const bareHost = url.hostname.toLowerCase().replace(/\.+$/, '');
    if (
        !bareHost
        || bareHost === 'localhost'
        || bareHost.endsWith('.localhost')
        || bareHost.startsWith('[')
        || bareHost.includes(':')
        || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(bareHost)
        || !bareHost.includes('.')
    ) {
        return null;
    }
    return url;
}

export function hasUsableThumbnail(file: { mimeType?: string; thumbnailLink?: unknown }): boolean {
    return file.mimeType !== FOLDER_MIME && isVisibleDriveItem(file) && parseThumbnailUrl(file.thumbnailLink) !== null;
}
