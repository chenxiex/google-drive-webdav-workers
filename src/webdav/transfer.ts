import { type BatchBudget, type DriveBatchRequest, MAX_BATCH_SIZE, executeBatch } from '../drive/batch';
import { type DriveClient } from '../drive/client';
import { addressKey, isRootAddress, COPY_METADATA_FIELDS, FOLDER_MIME, SYNC_FILE_FIELDS, type UploadedDriveFile, isVisibleDriveItem } from '../drive/types';
import { StatusError, TransferError, encodeQueryString, errorStatus, escapeQuery, splitPath } from '../http';
import { hasHttpPreconditions } from '../http-preconditions';
import { type CopyMetadata, type IndexedCopyItem, MAX_FOLDER_COPY_ITEMS, type SyncFile } from '../sync/types';
import { resourceId, spaceId } from '../ocis/ids';
import { type AuthPrincipal } from '../ocis/profile';
import { applyCompletionHeaders } from '../tus/protocol';
import { type DavMount, mountConfig, resolveDestinationMount } from './mount';
import { checkWritePreconditions } from './preconditions';

export const FOLDER_COPY_LIMITS = {
    maxBatchSize: MAX_BATCH_SIZE,
    maxItems: MAX_FOLDER_COPY_ITEMS,
    maxBatches: 40,
} as const;

const BATCH_LIST_FIELDS = `nextPageToken,files(id,name,mimeType,${COPY_METADATA_FIELDS})`;

function parseCopyDepth(request: Request): '0' | 'infinity' {
    const raw = request.headers.get('Depth');
    if (raw === null) return 'infinity';
    const normalized = raw.trim().toLowerCase();
    if (normalized === '0' || normalized === 'infinity') return normalized;
    throw new StatusError('Invalid Depth header for COPY; expected 0 or infinity', 400);
}

function folderCopyBody(source: CopyMetadata, name: string, parentId: string): Record<string, unknown> {
    const body: Record<string, unknown> = { name, mimeType: FOLDER_MIME, parents: [parentId] };
    if (source.description !== undefined) body.description = source.description;
    if (source.starred !== undefined) body.starred = source.starred;
    if (source.modifiedTime) body.modifiedTime = source.modifiedTime;
    if (source.folderColorRgb) body.folderColorRgb = source.folderColorRgb;
    if (source.appProperties && Object.keys(source.appProperties).length > 0) {
        body.appProperties = source.appProperties;
    }
    return body;
}

function fileCopyBody(source: CopyMetadata, name: string, parentId: string): Record<string, unknown> {
    return {
        name,
        parents: [parentId],
        ...(source.appProperties && Object.keys(source.appProperties).length > 0
            ? { appProperties: source.appProperties }
            : {}),
    };
}

async function listCopySubtree(drive: DriveClient, sourceId: string, budget: BatchBudget): Promise<IndexedCopyItem[]> {
    const items: IndexedCopyItem[] = [];
    const visited = new Set([sourceId]);
    let pages: Array<{ parentId: string; pageToken?: string }> = [{ parentId: sourceId }];

    while (pages.length > 0) {
        const requests: DriveBatchRequest[] = pages.map(({ parentId, pageToken }, i) => ({
            id: 'r' + i,
            method: 'GET',
            path: '/drive/v3/files?' + encodeQueryString({
                pageSize: '1000',
                q: `'${escapeQuery(parentId)}' in parents and trashed = false`,
                fields: BATCH_LIST_FIELDS,
                ...(pageToken ? { pageToken } : {}),
            }),
        }));
        const responses = await executeBatch(requests, () => drive.getAccessToken(), budget);
        const nextPages: typeof pages = [];
        for (const [i, { parentId }] of pages.entries()) {
            const res = responses[i];
            if (!Array.isArray(res.json?.files)) {
                throw new TransferError('Drive batch list returned invalid payload', 502, false);
            }
            for (const child of res.json.files) {
                if (!isVisibleDriveItem(child) || visited.has(child.id)) continue;
                visited.add(child.id);
                items.push({ ...child, parentId });
                if (items.length > FOLDER_COPY_LIMITS.maxItems) {
                    throw new StatusError(`Folder COPY exceeds item limit (${FOLDER_COPY_LIMITS.maxItems})`, 413);
                }
                if (child.mimeType === FOLDER_MIME) nextPages.push({ parentId: child.id });
            }
            if (typeof res.json.nextPageToken === 'string' && res.json.nextPageToken) {
                nextPages.push({ parentId, pageToken: res.json.nextPageToken });
            }
        }
        pages = nextPages;
    }
    return items;
}

async function populateFolderCopy(
    drive: DriveClient,
    sourceId: string,
    stageId: string,
    descendants: IndexedCopyItem[],
    budget: BatchBudget,
): Promise<SyncFile[]> {
    const children = new Map<string, IndexedCopyItem[]>();
    for (const child of descendants) {
        const siblings = children.get(child.parentId);
        if (siblings) siblings.push(child);
        else children.set(child.parentId, [child]);
    }

    const copiedItems: SyncFile[] = [];
    let frontier = [{ srcId: sourceId, dstId: stageId }];
    while (frontier.length > 0) {
        const discovered = frontier.flatMap(({ srcId, dstId }) =>
            (children.get(srcId) ?? []).map(child => ({ child, dstParentId: dstId })));
        if (discovered.length === 0) break;

        const writeReqs: DriveBatchRequest[] = discovered.map(({ child, dstParentId }, i) =>
            child.mimeType === FOLDER_MIME
                ? {
                    id: 'r' + i,
                    method: 'POST',
                    path: '/drive/v3/files?fields=' + encodeURIComponent(SYNC_FILE_FIELDS),
                    body: folderCopyBody(child, child.name, dstParentId),
                }
                : {
                    id: 'r' + i,
                    method: 'POST',
                    path: `/drive/v3/files/${encodeURIComponent(child.id)}/copy?fields=${encodeURIComponent(SYNC_FILE_FIELDS)}`,
                    body: fileCopyBody(child, child.name, dstParentId),
                },
        );

        const writeRes = await executeBatch(writeReqs, () => drive.getAccessToken(), budget);
        const nextFrontier: typeof frontier = [];
        for (const [i, { child }] of discovered.entries()) {
            const res = writeRes[i];
            const createdId = res.json?.id;
            if (typeof createdId !== 'string' || !createdId || createdId === child.id) {
                throw new TransferError('Drive batch write returned no valid ID', 502, false);
            }
            copiedItems.push({ ...res.json, id: createdId });
            if (child.mimeType === FOLDER_MIME) nextFrontier.push({ srcId: child.id, dstId: createdId });
        }
        frontier = nextFrontier;
    }
    return copiedItems;
}

// Drive has no atomic replace-by-name operation. Keep the old destination
// recoverable in Trash, and never compensate an ambiguous write: it may
// already have succeeded even when its response was lost.
async function handleTransfer(
    drive: DriveClient,
    request: Request,
    mount: DavMount,
    principal: AuthPrincipal,
    copy: boolean,
): Promise<Response> {
    const canonical = (path: string) => path.replace(/\/+$/, '') || '/';
    const destination = request.headers.get('Destination');
    if (!destination) return new Response(null, { status: 403 });
    const config = mount.kind === 'space' ? await mountConfig(drive) : drive.config;
    const dest = resolveDestinationMount(destination, request.url, mount, config, principal);
    if (isRootAddress(mount) || isRootAddress(dest) || dest.isTusPath) return new Response(null, { status: 403 });
    const fpath = canonical(addressKey(mount));
    const destPath = canonical(addressKey(dest));

    let depth: '0' | 'infinity' = 'infinity';
    if (copy) {
        try {
            depth = parseCopyDepth(request);
        } catch (error) {
            return new Response(error instanceof Error ? error.message : String(error), { status: errorStatus(error) });
        }
    }

    const conditional = hasHttpPreconditions(request);
    const source = await drive.resolveResource(mount, { bypassLeafCache: conditional });
    if (!source) return new Response(null, { status: 404 });
    if (fpath.startsWith(destPath + '/') || destPath.startsWith(fpath + '/')) {
        return new Response('Source and destination paths overlap', { status: 403 });
    }
    const overwrite = (request.headers.get('Overwrite') || 'T').toUpperCase() !== 'F';
    const slot = fpath === destPath ? null : await drive.resolveTarget(dest, conditional || !overwrite);
    if (!slot || slot.existing?.id === source.id) {
        if (copy) return new Response(null, { status: 403 });
        return (await checkWritePreconditions(drive, request, source)) ?? new Response(null, { status: 204 });
    }
    const { name, parentId, existing: target } = slot;
    // Different anchors can refer to overlapping trees even when their URL paths are disjoint.
    if (drive.sync && mount.anchorId !== dest.anchorId) {
        if ((source.mimeType === FOLDER_MIME && await drive.sync.isWithin(parentId, source.id))
            || (target?.mimeType === FOLDER_MIME && await drive.sync.isWithin(source.id, target.id))) {
            return new Response('Source and destination trees overlap', { status: 403 });
        }
    }
    if (target && !overwrite) return new Response(null, { status: 412 });
    if (parentId === source.id || parentId === target?.id) {
        return new Response('Source and destination overlap', { status: 403 });
    }

    const precondition = await checkWritePreconditions(drive, request, source);
    if (precondition) return precondition;

    const budget = { usedBatches: 0, maxBatches: FOLDER_COPY_LIMITS.maxBatches };
    const descendants = copy && source.mimeType === FOLDER_MIME && depth === 'infinity'
        ? (await drive.sync?.getCopySubtree(source.id)) ?? await listCopySubtree(drive, source.id, budget)
        : null;
    const { response } = await publishTransfer(drive, {
        source, target, fpath, destPath, destination, parentId, name,
        copy, descendants, budget,
    });
    return response;
}

interface PublishTransferOptions {
    source: UploadedDriveFile & { id: string };
    target?: Pick<SyncFile, 'id' | 'mimeType'> | null;
    fpath: string;
    destPath: string;
    name: string;
    destination?: string;
    parentId: string;
    copy: boolean;
    descendants: IndexedCopyItem[] | null;
    budget: BatchBudget;
    chunk?: { modifiedTime?: string; expires: number };
}

interface TransferResult {
    response: Response;
    uncertain?: boolean;
}

async function publishTransfer(drive: DriveClient, options: PublishTransferOptions): Promise<TransferResult> {
    const { source, target, fpath, destPath, destination, parentId, copy, descendants, budget, chunk } = options;
    const { name } = options;
    const sourceParentId = source.parents?.[0] ?? (chunk ? drive.config.rootId : undefined);
    const isFolder = source.mimeType === FOLDER_MIME;
    const needsStage = copy && (Boolean(target) || descendants !== null);
    let headers: Record<string, string> = {};
    let targetTrashed = false;
    let publishAttempted = false;
    let stageId: string | undefined;
    let published: SyncFile | undefined;
    let replaced: SyncFile | undefined;
    let copiedItems: SyncFile[] = [];
    let completed = false;
    const stageName = needsStage ? '.webdav-copy-' + crypto.randomUUID() : undefined;
    try {
        headers = await drive.jsonHeaders();
        if (copy && isFolder) {
            const created = await drive.transferCreate(folderCopyBody(source, stageName || name, parentId), headers);
            published = created;
            if (needsStage) stageId = created.id;
            if (descendants) {
                copiedItems = await populateFolderCopy(drive, source.id, created.id, descendants, budget);
            }
        } else if (copy) {
            const staged = await drive.transferWrite(source.id, fileCopyBody(source, stageName || name, parentId), headers, true);
            published = staged;
            if (needsStage) stageId = staged.id;
        }
        // A stalled publisher must not start or continue modifying Drive after
        // the upload's cleanup alarm takes ownership of the stage.
        const signal = chunk ? AbortSignal.timeout(Math.max(0, chunk.expires - Date.now())) : undefined;
        if (chunk && chunk.expires <= Date.now()) throw new StatusError('Upload session expired', 410);
        if (target) {
            if (chunk) publishAttempted = true;
            replaced = await drive.transferWrite(target.id, { trashed: true }, headers, false, '', signal);
            targetTrashed = true;
        }
        if (copy) {
            if (needsStage) {
                publishAttempted = true;
                published = await drive.transferWrite(stageId!, {
                    name,
                    ...(isFolder && source.modifiedTime ? { modifiedTime: source.modifiedTime } : {}),
                }, headers);
            }
        } else {
            const parents = sourceParentId !== parentId
                ? '&addParents=' + encodeURIComponent(parentId) + (sourceParentId ? '&removeParents=' + encodeURIComponent(sourceParentId) : '')
                : '';
            if (chunk) publishAttempted = true;
            published = await drive.transferWrite(source.id, {
                name,
                ...(chunk?.modifiedTime !== undefined ? { modifiedTime: chunk.modifiedTime } : {}),
            }, headers, false, parents, signal);
        }
        completed = true;
        const notification = drive.notifySync({
            items: [...(replaced ? [replaced] : []), ...(published ? [published] : []), ...copiedItems],
            ...(!published ? { invalidate: [parentId] } : {}),
        });
        if (chunk) {
            await notification.catch(error => console.error('Chunk upload sync update failed:', error));
        } else {
            await notification;
        }
        const responseHeaders = new Headers();
        if (!copy && !target && destination) responseHeaders.set('Location', destination);
        const rootId = await drive.canonicalRootId();
        if (chunk) applyCompletionHeaders(responseHeaders, rootId, { ...source, ...published });
        else if (published?.id) responseHeaders.set('OC-FileID', resourceId(spaceId(rootId), published.id));
        return { response: new Response(null, { status: target ? 204 : 201, headers: responseHeaders }) };
    } catch (error) {
        let message = error instanceof Error ? error.message : String(error);
        const definitive = error instanceof TransferError && error.definitive;
        if (targetTrashed && definitive) {
            try {
                await drive.transferWrite(target!.id, { trashed: false }, headers);
                message += '; previous destination restored';
            } catch (restoreError) {
                message += '; destination restore failed: ' + (restoreError instanceof Error ? restoreError.message : String(restoreError));
            }
        } else if (targetTrashed) {
            message += '; previous destination retained in Trash; write outcome uncertain, inspect before retrying';
        }
        // Clean up unpublished staged copies unless the final publish rename failed
        // ambiguously, where trashing could destroy a copy that already succeeded.
        if (stageId && (!publishAttempted || definitive)) {
            try {
                const cleanup = await drive.trashFile(stageId);
                if (cleanup.ok) {
                    await cleanup.body?.cancel();
                } else {
                    message += '; stage cleanup failed: ' + await cleanup.text();
                }
            } catch (cleanupError) {
                message += '; stage cleanup failed: ' + (cleanupError instanceof Error ? cleanupError.message : String(cleanupError));
            }
        } else if (stageName) {
            message += '; recovery copy: ' + stageName + (stageId ? ' (ID ' + stageId + ')' : ' (creation outcome may be uncertain)');
        }
        if (target) message += '; previous destination ID: ' + target.id;
        if (chunk) message += '; upload stage ID: ' + source.id;
        return {
            uncertain: publishAttempted && !definitive,
            response: new Response(message, {
                status: errorStatus(error),
                headers: error instanceof StatusError ? error.headers : undefined,
            }),
        };
    } finally {
        // Also evict after failed/ambiguous writes, not just confirmed ones.
        // Evict after Drive writes so the confirmed result is visible locally.
        // Cache failures must not hide the Drive outcome/recovery IDs or
        // prevent invalidating the other path. Local subtree eviction comes first.
        if (!completed && (targetTrashed || publishAttempted)) {
            await drive.notifySync({
                items: [],
                invalidate: [...new Set([parentId, ...(!copy && sourceParentId ? [sourceParentId] : [])])],
            }).catch(error => console.error('Transfer sync invalidation failed:', error));
        }
        const invalidations = [drive.cache.invalidateTransferPath(destPath, target?.mimeType === FOLDER_MIME || isFolder)];
        if (!copy) invalidations.push(drive.cache.invalidateTransferPath(fpath, isFolder));
        await Promise.all(invalidations.map(promise => promise.catch(error => console.error('Transfer cache invalidation failed:', error))));
    }
}

export function handleMove(drive: DriveClient, request: Request, mount: DavMount, principal: AuthPrincipal): Promise<Response> {
    return handleTransfer(drive, request, mount, principal, false);
}

export function handleCopy(drive: DriveClient, request: Request, mount: DavMount, principal: AuthPrincipal): Promise<Response> {
    return handleTransfer(drive, request, mount, principal, true);
}

// The caller validates the final destination before committing the staged upload.
export async function publishChunkUpload(drive: DriveClient, options: {
    file: UploadedDriveFile & { id: string };
    stagePath: string;
    targetPath: string;
    parentId: string;
    targetId?: string;
    modifiedTime?: string;
    expires: number;
}): Promise<TransferResult> {
    return publishTransfer(drive, {
        source: options.file,
        target: options.targetId ? { id: options.targetId } : undefined,
        fpath: options.stagePath,
        destPath: options.targetPath,
        name: splitPath(options.targetPath).name,
        parentId: options.parentId,
        copy: false,
        descendants: null,
        budget: { usedBatches: 0, maxBatches: FOLDER_COPY_LIMITS.maxBatches },
        chunk: { modifiedTime: options.modifiedTime, expires: options.expires },
    });
}
