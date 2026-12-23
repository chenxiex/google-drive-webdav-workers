import { DurableObject } from 'cloudflare:workers';
import { resolveConfig } from '../config';
import { DriveClient } from '../drive/client';
import { StatusError, decodeSegment, escapeXml } from '../http';
import {
    DRIVE_FLUSH_SIZE, MAX_TUS_REQUEST_BYTES, TUS_ALIGNMENT, driveUploadError,
    parseDriveUploadResponse, parseNonNegativeInt, parseOcChecksum,
    readBoundedBody, requestDriveUpload, verifyDriveChecksums,
} from '../tus/protocol';
import { type CleanupRetry, type Stage, checkStage, isStage, nextCleanupRetry, recoverStage } from './cleanup';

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
    rootId?: string;
    stage?: Stage;
    publishing?: { stageId: string; targetId?: string; claim?: string };
    cleanup?: CleanupRetry;
}

export interface Publication {
    file: Stage;
    claim: string;
    expires: number;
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

    // A late acknowledgement from a prior MOVE must not release a newer claim.
    finish(claim: string, outcome: 'published' | 'rejected' | 'uncertain'): Promise<void> {
        return this.serialize(async () => {
            const session = await this.ctx.storage.get<Session>('session');
            if (!session?.publishing || session.publishing.claim !== claim || session.cleanup) return;
            if (outcome === 'published') return this.clear();
            if (outcome === 'rejected') delete session.publishing;
            else delete session.publishing.claim;
            await this.ctx.storage.put('session', session);
        });
    }

    alarm(): Promise<void> {
        return this.serialize(async () => {
            const session = await this.ctx.storage.get<Session>('session');
            if (!session) return;
            if (session.expires > Date.now()) await this.ctx.storage.setAlarm(session.expires);
            else await this.cleanup(session);
        });
    }

    private async save(session: Session, part?: Part): Promise<void> {
        await this.ctx.storage.transaction(async tx => {
            await tx.put('session', session);
            if (part) await tx.put(partKey(session.next - 1), part);
            await tx.setAlarm(session.expires);
        });
    }

    private async clear(): Promise<void> {
        await this.ctx.storage.deleteAll();
        await this.ctx.storage.deleteAlarm();
    }

    private async cleanup(session: Session): Promise<void> {
        if (session.closing) {
            try {
                const config = resolveConfig(this.env);
                if (!session.rootId || session.rootId === config.rootId) {
                    const drive = new DriveClient(config);
                    if (!session.stage && session.uploadUrl) {
                        session.stage = await recoverStage(drive, session.uploadUrl, session.size, session.stageName);
                    }
                    const stage = session.stage;
                    if (stage && (!session.publishing || session.publishing.stageId === stage.id)) {
                        await checkStage(drive, stage, 'trash');
                    }
                }
            } catch (error) {
                const retry = nextCleanupRetry(error, session.cleanup);
                if (retry) {
                    session.expires = Date.now() + retry.delay;
                    session.cleanup = retry.state;
                    await this.save(session);
                    return;
                }
                if (!(error instanceof StatusError && error.status === 404)) {
                    console.warn('Chunk cleanup abandoned', {
                        stageId: session.stage?.id ?? session.publishing?.stageId,
                        status: error instanceof StatusError ? error.status : 502,
                    });
                }
            }
        }
        await this.clear();
    }

    private async handle(request: Request): Promise<Response> {
        const { storage } = this.ctx;
        let session = await storage.get<Session>('session');
        if (session && session.expires <= Date.now()) {
            await this.cleanup(session);
            session = await storage.get<Session>('session');
        }
        if (session?.cleanup) return new Response(null, { status: request.method === 'MKCOL' ? 409 : 404 });
        if (request.method === 'MKCOL') {
            if (session) return new Response(null, { status: 405 });
            await this.save({
                rootId: resolveConfig(this.env).rootId,
                stageName: '.webdav-upload/' + crypto.randomUUID(), expires: Date.now() + LIFETIME,
                next: 0, size: 0, tail: new Uint8Array(),
            });
            return new Response(null, { status: 201 });
        }
        if (!session) return new Response(null, { status: 404 });
        if (request.method === 'DELETE') {
            if (session.publishing?.claim) return new Response('Publication in progress', { status: 409 });
            await this.cleanup(session);
            return new Response(null, { status: 204 });
        }
        if (session.publishing) {
            const { stageId, targetId } = session.publishing;
            const message = 'Publication outcome uncertain. Inspect upload ID ' + stageId
                + (targetId ? ' and previous destination ID ' + targetId : '');
            return new Response(message, { status: 409 });
        }
        if (request.method === 'PROPFIND') return this.list(request, session.next);
        const drive = new DriveClient(resolveConfig(this.env));
        if (request.method === 'PUT') return this.put(request, drive, session);
        if (request.method === 'MOVE') return this.prepare(request, drive, session);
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
        session.expires = Date.now() + LIFETIME;
        await this.save(session, part);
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

    private async prepare(request: Request, drive: DriveClient, session: Session): Promise<Response> {
        const { size, tail, uploadUrl } = session;
        if (session.pending || !session.next) throw new StatusError('Incomplete upload', 409);
        if (parseNonNegativeInt(request.headers.get('OC-Total-Length')) !== size) {
            throw new StatusError('Incorrect OC-Total-Length', 400);
        }
        const checksum = request.headers.has('OC-Checksum') ? parseOcChecksum(request.headers.get('OC-Checksum')!) : undefined;
        const resuming = session.closing;
        if (!session.stage) {
            if (!uploadUrl) throw new StatusError('Missing Drive session', 410);
            session.closing = true;
            session.expires = Date.now() + LIFETIME;
            await this.save(session);
            const range = size ? `bytes ${size - tail.length}-${size - 1}/${size}` : 'bytes */0';
            const response = await requestDriveUpload(() => drive.uploadResumableChunk(uploadUrl, tail.length, range, tail));
            const result = await parseDriveUploadResponse(response, size);
            if (!result.completed || !isStage(result.file, session.stageName)) {
                throw new StatusError('Drive did not confirm staged upload', 502);
            }
            session.stage = result.file;
            session.tail = new Uint8Array();
            delete session.uploadUrl;
        }
        // A repeated final PUT returns the original completion receipt even
        // when the user has since moved or edited the file in Drive.
        if (resuming && !await checkStage(drive, session.stage, 'verify')) {
            await this.clear();
            throw new StatusError('Staged file changed', 409);
        }

        const file = session.stage;
        if (checksum && !verifyDriveChecksums([checksum], file, !size)) {
            await this.cleanup(session);
            throw new StatusError('Checksum mismatch', 400);
        }
        const claim = crypto.randomUUID();
        session.publishing = { stageId: file.id, targetId: request.headers.get('x-chunk-target-id') ?? undefined, claim };
        session.expires = Date.now() + LIFETIME;
        await this.save(session);
        return Response.json({ file, claim, expires: session.expires } satisfies Publication);
    }
}
