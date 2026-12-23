import { DurableObject } from 'cloudflare:workers';
import { resolveConfig } from '../config';
import { type DriveClient, createDriveClient } from '../drive/client';
import { FOLDER_MIME, type UploadedDriveFile } from '../drive/types';
import { StatusError, decodeSegment, escapeXml, splitPath } from '../http';
import {
    DRIVE_FLUSH_SIZE, MAX_TUS_REQUEST_BYTES, TUS_ALIGNMENT, driveUploadError,
    parseDriveUploadResponse, parseNonNegativeInt, parseOcChecksum, parseUnixMtime,
    readBoundedBody, requestDriveUpload, verifyDriveChecksums,
} from '../tus/protocol';
import { evaluateIfHeader } from '../webdav/if-header';
import { checkWritePreconditions } from '../webdav/preconditions';
import { publishChunkUpload } from '../webdav/transfer';

const LIFETIME = 24 * 60 * 60 * 1000;

interface Part {
    length: number;
    digest: string;
}

interface Session {
    expires: number;
    stageName: string;
    uploadUrl?: string;
    next: number;
    size: number;
    tail: Uint8Array;
    pending?: Part;
    closing?: boolean;
    publishing?: { stageId: string; targetId?: string };
}

function partKey(index: number): string {
    return 'part:' + String(index).padStart(16, '0');
}

function propertyResponse(href: string, size?: number): string {
    const props = size === undefined
        ? '<d:resourcetype><d:collection/></d:resourcetype>'
        : `<d:resourcetype/><d:getcontentlength>${size}</d:getcontentlength>`;
    return `<d:response><d:href>${escapeXml(href)}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
}

// One object per root, authenticated owner and upload directory. Only the
// uncommitted suffix and part receipts survive between sequential PUTs.
export class ChunkUpload extends DurableObject<Env> {
    private queue: Promise<unknown> = Promise.resolve();

    private serialize<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.queue.then(operation);
        this.queue = result.catch(() => undefined);
        return result;
    }

    fetch(request: Request): Promise<Response> {
        return this.serialize(() => this.handle(request)).catch(error => {
            if (error instanceof StatusError) return new Response(error.message, { status: error.status, headers: error.headers });
            return new Response('Chunk upload temporarily unavailable', { status: 503 });
        });
    }

    alarm(): Promise<void> {
        return this.serialize(async () => {
            const session = await this.ctx.storage.get<Session>('session');
            if (session && session.expires > Date.now()) await this.ctx.storage.setAlarm(session.expires);
            else await this.clear(session);
        });
    }

    private async clear(session?: Session): Promise<void> {
        // Before MOVE the unknown-length Drive session has no visible file.
        // Never trash a file whose final rename might have succeeded.
        if (session?.closing && !session.publishing && session.uploadUrl) {
            const drive = createDriveClient(resolveConfig(this.env), this.env);
            const response = await requestDriveUpload(() => drive.uploadResumableChunk(
                session.uploadUrl!, 0, `bytes */${session.size}`, new Uint8Array(),
            ));
            if (response.ok) {
                const file = await response.json<UploadedDriveFile>();
                if (file.id && file.name === session.stageName) {
                    const metadata = await drive.getPropertyMetadata(file.id);
                    if (metadata.name === session.stageName) {
                        const cleanup = await drive.trashFile(file.id);
                        if (!cleanup.ok) throw await driveUploadError(cleanup, 'Could not clean up upload');
                        await cleanup.body?.cancel();
                    }
                }
            } else if ([308, 404, 410].includes(response.status)) {
                await response.body?.cancel();
            } else throw await driveUploadError(response, 'Could not check upload');
        }
        await this.ctx.storage.deleteAll();
        await this.ctx.storage.deleteAlarm();
    }

    private async handle(request: Request): Promise<Response> {
        const { storage } = this.ctx;
        let session = await storage.get<Session>('session');
        if (session && session.expires <= Date.now()) {
            await this.clear(session);
            session = undefined;
        }
        if (request.method === 'MKCOL') {
            if (session) return new Response(null, { status: 405 });
            const expires = Date.now() + LIFETIME;
            await storage.transaction(async tx => {
                await tx.put<Session>('session', {
                    stageName: '.webdav-upload/' + crypto.randomUUID(), expires,
                    next: 0, size: 0, tail: new Uint8Array(),
                });
                await tx.setAlarm(expires);
            });
            return new Response(null, { status: 201 });
        }
        if (!session) return new Response(null, { status: 404 });
        if (request.method === 'DELETE') {
            await this.clear(session);
            return new Response(null, { status: 204 });
        }
        if (session.publishing) {
            const { stageId, targetId } = session.publishing;
            const message = 'Publication outcome uncertain. Inspect upload ID ' + stageId
                + (targetId ? ' and previous destination ID ' + targetId : '');
            return new Response(message, { status: 409 });
        }
        if (request.method === 'PROPFIND') return this.list(request, session.next);
        const drive = createDriveClient(resolveConfig(this.env), this.env);
        if (request.method === 'PUT') return this.put(request, drive, session);
        if (request.method === 'MOVE') return this.move(request, drive, session);
        return new Response(null, { status: 405 });
    }

    private list(request: Request, count: number): Response {
        const href = new URL(request.url).pathname.replace(/\/?$/, '/');
        const { storage } = this.ctx;
        const encoder = new TextEncoder();
        const end = request.headers.get('Depth') === '0' ? 0 : count;
        let index = 0;
        // Bound memory even when a client submits many small parts.
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(encoder.encode('<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">' + propertyResponse(href)));
            },
            async pull(controller) {
                if (index < end) {
                    const parts = await storage.list<Part>({ start: partKey(index), end: partKey(end), limit: 128 });
                    if (!parts.size) throw new Error('Upload directory removed during listing');
                    let xml = '';
                    for (const part of parts.values()) xml += propertyResponse(href + index++, part.length);
                    controller.enqueue(encoder.encode(xml));
                }
                if (index === end) {
                    controller.enqueue(encoder.encode('</d:multistatus>'));
                    controller.close();
                }
            },
        });
        return new Response(stream, {
            status: 207, headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'no-store' },
        });
    }

    private async put(request: Request, drive: DriveClient, session: Session): Promise<Response> {
        const raw = decodeSegment(new URL(request.url).pathname.split('/').pop()!);
        const index = parseNonNegativeInt(raw);
        if (index === null || String(index) !== raw) throw new StatusError('Invalid part number', 400);
        if (index > session.next || session.closing) throw new StatusError('Unexpected part', 409);
        const header = request.headers.get('Content-Length');
        const declaredLength = parseNonNegativeInt(header);
        if (header !== null && declaredLength === null) throw new StatusError('Invalid Content-Length', 400);
        const bytes = await readBoundedBody(request.body, { maxBytes: MAX_TUS_REQUEST_BYTES, declaredLength });
        const hash = await crypto.subtle.digest('SHA-256', bytes);
        const part = { length: bytes.length, digest: btoa(String.fromCharCode(...new Uint8Array(hash))) };
        const previous = index < session.next ? await this.ctx.storage.get<Part>(partKey(index)) : session.pending;
        if (previous && (previous.length !== part.length || previous.digest !== part.digest)) {
            throw new StatusError('Part content changed', 409);
        }
        if (index < session.next) return new Response(null, { status: 204 });

        if (!session.uploadUrl) {
            const mimeType = request.headers.get('Content-Type')?.split(';')[0].trim() || 'application/octet-stream';
            const init = await requestDriveUpload(() => drive.initResumableUpload({
                name: session.stageName, parentId: drive.config.rootId, existingFileId: null,
                mimeType: mimeType.toLowerCase().startsWith('application/vnd.google-apps.') ? 'application/octet-stream' : mimeType,
            }));
            if (!init.ok) throw await driveUploadError(init, 'Drive upload initialization failed');
            await init.body?.cancel();
            const location = init.headers.get('Location');
            if (!location) throw new StatusError('Missing Drive session', 502);
            session.uploadUrl = location;
        }

        const combined = session.tail.length ? new Uint8Array(session.tail.length + bytes.length) : bytes;
        if (combined !== bytes) {
            combined.set(session.tail);
            combined.set(bytes, session.tail.length);
        }
        // Keep one final block even at an exact alignment boundary. Drive must
        // not commit until MOVE supplies the destination and total length.
        const aligned = Math.max(0, Math.floor((combined.length - 1) / TUS_ALIGNMENT) * TUS_ALIGNMENT);
        if (aligned) await this.flush(drive, session, part, combined.subarray(0, aligned));
        session.tail = combined.slice(aligned);
        session.size += bytes.length;
        session.next++;
        delete session.pending;
        await this.ctx.storage.put({ session, [partKey(index)]: part });
        return new Response(null, { status: 201 });
    }

    private async flush(drive: DriveClient, session: Session, part: Part, bytes: Uint8Array): Promise<void> {
        const url = session.uploadUrl!;
        const start = session.size - session.tail.length;
        const total = session.size + part.length;
        let offset = start;
        if (session.pending) {
            // An identical retry can reconstruct all bytes, including a prefix
            // acknowledged by Drive before the previous response was lost.
            const response = await requestDriveUpload(() => drive.uploadResumableChunk(url, 0, 'bytes */*', new Uint8Array()));
            const result = await parseDriveUploadResponse(response, total);
            if (result.completed || result.confirmedOffset < start || result.confirmedOffset > start + bytes.length) {
                throw new StatusError('Inconsistent Drive upload state', 502);
            }
            offset = result.confirmedOffset;
        } else {
            session.pending = part;
            await this.ctx.storage.put('session', session);
        }
        while (offset < start + bytes.length) {
            const end = Math.min(offset + DRIVE_FLUSH_SIZE, start + bytes.length);
            const response = await requestDriveUpload(() => drive.uploadResumableChunk(
                url, end - offset, `bytes ${offset}-${end - 1}/*`, bytes.subarray(offset - start, end - start),
            ));
            const result = await parseDriveUploadResponse(response, total);
            if (result.completed || result.confirmedOffset <= offset || result.confirmedOffset > end) {
                throw new StatusError('Unexpected Drive acknowledgement', 502);
            }
            offset = result.confirmedOffset;
        }
    }

    private async move(request: Request, drive: DriveClient, session: Session): Promise<Response> {
        const { size, tail, uploadUrl } = session;
        if (!uploadUrl || session.pending) throw new StatusError('Incomplete upload', 409);
        if (parseNonNegativeInt(request.headers.get('OC-Total-Length')) !== size) {
            throw new StatusError('Incorrect OC-Total-Length', 400);
        }
        const modifiedTime = request.headers.has('X-OC-Mtime') ? parseUnixMtime(request.headers.get('X-OC-Mtime')!) : undefined;
        const checksum = request.headers.has('OC-Checksum') ? parseOcChecksum(request.headers.get('OC-Checksum')!) : undefined;
        const targetPath = decodeURIComponent(request.headers.get('x-chunk-target')!);
        const principal = JSON.parse(decodeURIComponent(request.headers.get('x-chunk-principal')!));
        const parent = await drive.getFolderMetadata(splitPath(targetPath).parent);
        if (!parent) throw new StatusError('Missing destination parent', 409);
        const target = await drive.getMetadata(targetPath, { bypassLeafCache: true });
        if (target && request.headers.get('Overwrite')?.toUpperCase() === 'F') return new Response(null, { status: 412 });
        if (target?.mimeType === FOLDER_MIME) throw new StatusError('Cannot overwrite a collection', 409);
        const precondition = await checkWritePreconditions(drive, request, target);
        if (precondition) return precondition;
        if (!(await evaluateIfHeader(drive, request, { fpath: targetPath }, principal))) {
            return new Response(null, { status: 412 });
        }

        session.closing = true;
        await this.ctx.storage.put('session', session);
        const range = size ? `bytes ${size - tail.length}-${size - 1}/${size}` : 'bytes */0';
        const response = await requestDriveUpload(() => drive.uploadResumableChunk(uploadUrl, tail.length, range, tail));
        const result = await parseDriveUploadResponse(response, size);
        if (!result.completed || !result.file.id || result.file.name !== session.stageName) {
            throw new StatusError('Drive did not confirm staged upload', 502);
        }
        const file = { ...result.file, id: result.file.id };
        if (checksum && !verifyDriveChecksums([checksum], file, !size)) {
            await this.clear(session);
            throw new StatusError('Checksum mismatch', 400);
        }
        // Persist recovery IDs before the first mutation. After an interrupted
        // rename a retry must never trash the newly published file.
        session.publishing = { stageId: file.id, targetId: target?.id };
        await this.ctx.storage.put('session', session);
        const { response: published, uncertain } = await publishChunkUpload(drive, {
            file, stagePath: '/' + session.stageName, targetPath, parentId: parent.id, targetId: target?.id, modifiedTime,
        });
        if (published.ok) {
            await this.clear();
        } else if (!uncertain) {
            delete session.publishing;
            await this.ctx.storage.put('session', session);
        }
        return published;
    }
}
