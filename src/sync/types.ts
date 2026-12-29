export const MAX_FOLDER_COPY_ITEMS = 1000;

export interface CopyMetadata {
    modifiedTime?: string;
    description?: string;
    starred?: boolean;
    folderColorRgb?: string;
    appProperties?: Record<string, string>;
}

export interface SyncFile extends CopyMetadata {
    id: string;
    name?: string;
    mimeType?: string;
    parents?: string[];
    version?: string | number;
    trashed?: boolean;
    explicitlyTrashed?: boolean;
}

export interface SyncMutation {
    items: SyncFile[];
    invalidate?: string[];
}

export interface IndexedPathItem {
    id: string;
    name: string;
    mimeType: string;
    parentId: string | null;
}

export interface IndexedCopyItem extends IndexedPathItem, CopyMetadata {
    parentId: string;
}

export interface PathResolution {
    item: IndexedPathItem | null;
    missingAnchor?: boolean;
    // Only a missing last segment can be created in this parent.
    missingLeafParentId?: string;
    ambiguity?: { parentId: string; name: string; ids: string[]; segmentIndex: number };
}

export function folderEtag(folderId: string, epoch: string, etagGen: number): string {
    return `"${folderId}-${epoch}-${etagGen}"`;
}

export interface SearchPathInput {
    id: string;
    name: string;
    parentId?: string;
    folder: boolean;
}

export interface SearchPath {
    segments: string[] | null;
    parentId: string | null;
    parentVisible: boolean;
    ambiguous: boolean;
    folderEtag?: string;
}
