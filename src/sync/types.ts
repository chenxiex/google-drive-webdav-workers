export interface SyncFile {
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

export interface PathResolution {
    item: IndexedPathItem | null;
    ambiguity?: { parentId: string; name: string; ids: string[]; segmentIndex: number };
}

export function folderEtag(folderId: string, epoch: string, etagGen: number): string {
    return `"${folderId}-${epoch}-${etagGen}"`;
}
