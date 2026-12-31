import { type IndexedDriveClient } from '../drive/client';
import { FOLDER_MIME, fileEtag } from '../drive/types';
import { evaluateHttpPreconditions, hasHttpPreconditions, lastModifiedTimestamp } from '../http-preconditions';

type DavMetadata = Parameters<typeof fileEtag>[0] & { mimeType?: string; modifiedTime?: string | null };

export async function davResourceEtag(drive: IndexedDriveClient, metadata: DavMetadata): Promise<string | undefined> {
    if (metadata.mimeType === FOLDER_MIME && metadata.id) {
        const folderEtags = await drive.sync.getFolderEtags([metadata.id]);
        return folderEtags.get(metadata.id);
    }
    return fileEtag(metadata);
}

export async function checkWritePreconditions(
    drive: IndexedDriveClient,
    request: Request,
    metadata: DavMetadata | null,
): Promise<Response | null> {
    if (!hasHttpPreconditions(request)) return null;
    const ifMatch = request.headers.get('If-Match');
    const ifNoneMatch = request.headers.get('If-None-Match');
    const needsEtag = (ifMatch !== null && ifMatch !== '*') || (ifNoneMatch !== null && ifNoneMatch !== '*');
    const validators = metadata ? {
        etag: needsEtag ? await davResourceEtag(drive, metadata) : undefined,
        lastModified: lastModifiedTimestamp(metadata.modifiedTime),
    } : null;
    const status = evaluateHttpPreconditions(request, validators);
    return status ? new Response('Precondition Failed', { status }) : null;
}
