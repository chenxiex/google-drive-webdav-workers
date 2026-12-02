import { type RuntimeConfig } from '../config';
import { type DriveClient } from '../drive/client';
import { FOLDER_MIME, fileEtag } from '../drive/types';
import { StatusError } from '../http';
import { type AuthPrincipal } from '../ocis/profile';
import { type DavMount, resolveDavMount } from './mount';

export type IfCondition =
    | { kind: 'state-token'; not: boolean; token: string }
    | { kind: 'etag'; not: boolean; weak: boolean; etag: string };

export type IfList = IfCondition[];

export interface TaggedIfClause {
    resourceTag: string;
    lists: IfList[];
}

export type ParsedIfHeader =
    | { tagged: false; lists: IfList[] }
    | { tagged: true; clauses: TaggedIfClause[] };

const SCHEME_PREFIX_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const NOT_PREFIX_RE = /not(?=[\x20\t<[])/iy;
const INVALID_ANGLE_CONTENT_RE = /[\s\x00-\x1f\x7f<>#]/;
const MALFORMED_PERCENT_RE = /%(?![0-9A-Fa-f]{2})/;

class IfHeaderParser {
    private pos = 0;
    private readonly len: number;

    constructor(private readonly header: string) {
        this.len = header.length;
    }

    parse(): ParsedIfHeader {
        this.skipLws();
        if (this.pos >= this.len) {
            throw new StatusError('Empty If header', 400);
        }

        const first = this.header[this.pos];
        if (first === '(') {
            const lists: IfList[] = [];
            while (this.pos < this.len && this.header[this.pos] === '(') {
                lists.push(this.parseList());
                this.skipLws();
            }
            if (this.pos !== this.len) {
                throw new StatusError('Unexpected token in If header', 400);
            }
            return { tagged: false, lists };
        }

        if (first === '<') {
            const clauses: TaggedIfClause[] = [];
            while (this.pos < this.len && this.header[this.pos] === '<') {
                const resourceTag = this.parseAngleToken('resource-tag');
                this.skipLws();
                if (this.pos >= this.len || this.header[this.pos] !== '(') {
                    throw new StatusError('Expected condition list after Resource-Tag in If header', 400);
                }
                const lists: IfList[] = [];
                while (this.pos < this.len && this.header[this.pos] === '(') {
                    lists.push(this.parseList());
                    this.skipLws();
                }
                clauses.push({ resourceTag, lists });
            }
            if (this.pos !== this.len) {
                throw new StatusError('Unexpected token in If header', 400);
            }
            return { tagged: true, clauses };
        }

        throw new StatusError('Invalid If header', 400);
    }

    private skipLws(): void {
        while (this.pos < this.len) {
            const ch = this.header[this.pos];
            if (ch !== ' ' && ch !== '\t') break;
            this.pos++;
        }
    }

    private parseList(): IfList {
        this.pos++; // consume '('
        this.skipLws();
        const conditions: IfList = [];

        while (this.pos < this.len && this.header[this.pos] !== ')') {
            let not = false;
            NOT_PREFIX_RE.lastIndex = this.pos;
            if (NOT_PREFIX_RE.test(this.header)) {
                not = true;
                this.pos += 3;
                this.skipLws();
            }

            if (this.pos >= this.len) {
                throw new StatusError('Unclosed condition list in If header', 400);
            }

            const ch = this.header[this.pos];
            if (ch === '<') {
                const token = this.parseAngleToken('state-token');
                conditions.push({ kind: 'state-token', not, token });
            } else if (ch === '[') {
                const { weak, etag } = this.parseEntityTag();
                conditions.push({ kind: 'etag', not, weak, etag });
            } else {
                throw new StatusError('Invalid condition in If header', 400);
            }
            this.skipLws();
        }

        if (this.pos >= this.len || this.header[this.pos] !== ')') {
            throw new StatusError('Unclosed condition list in If header', 400);
        }
        this.pos++; // consume ')'

        if (conditions.length === 0) {
            throw new StatusError('Empty condition list in If header', 400);
        }
        return conditions;
    }

    private parseAngleToken(kind: 'resource-tag' | 'state-token'): string {
        this.pos++; // consume '<'
        const closeIdx = this.header.indexOf('>', this.pos);
        if (closeIdx === -1) {
            throw new StatusError('Unclosed URI reference in If header', 400);
        }
        const raw = this.header.slice(this.pos, closeIdx);
        this.pos = closeIdx + 1;

        if (!raw || INVALID_ANGLE_CONTENT_RE.test(raw) || MALFORMED_PERCENT_RE.test(raw)) {
            throw new StatusError(`Invalid ${kind} in If header`, 400);
        }

        if (kind === 'resource-tag' && raw.startsWith('/') && !raw.startsWith('//') && !raw.includes('?')) {
            return raw;
        }

        if (SCHEME_PREFIX_RE.test(raw)) {
            try {
                new URL(raw);
                return raw;
            } catch {
                // Fall through to 400 below.
            }
        }

        throw new StatusError(`Invalid ${kind} in If header`, 400);
    }

    private parseEntityTag(): { weak: boolean; etag: string } {
        this.pos++; // consume '['
        let weak = false;
        if (this.header.startsWith('W/', this.pos)) {
            weak = true;
            this.pos += 2;
        }
        if (this.pos >= this.len || this.header[this.pos] !== '"') {
            throw new StatusError('Invalid entity-tag in If header', 400);
        }
        this.pos++; // consume '"'
        const opaqueStart = this.pos;
        while (this.pos < this.len && this.header[this.pos] !== '"') {
            const code = this.header.charCodeAt(this.pos);
            const valid = code === 0x20 || code === 0x21 || (code >= 0x23 && code <= 0x7e) || (code >= 0x80 && code <= 0xff);
            if (!valid) {
                throw new StatusError('Invalid character in entity-tag', 400);
            }
            this.pos++;
        }
        if (this.pos >= this.len || this.header[this.pos] !== '"') {
            throw new StatusError('Unclosed entity-tag in If header', 400);
        }
        const opaque = this.header.slice(opaqueStart, this.pos);
        this.pos++; // consume '"'
        if (this.pos >= this.len || this.header[this.pos] !== ']') {
            throw new StatusError('Unclosed entity-tag bracket in If header', 400);
        }
        this.pos++; // consume ']'
        return {
            weak,
            etag: `${weak ? 'W/' : ''}"${opaque}"`,
        };
    }
}

/**
 * Parses an RFC 4918 §10.4.2 WebDAV `If` header into either a no-tag-list
 * sequence or tagged-list clauses, throwing `StatusError(..., 400)` on syntax errors.
 */
export function parseIfHeader(header: string): ParsedIfHeader {
    return new IfHeaderParser(header).parse();
}

function canonicalizeFpath(fpath: string): string {
    return fpath.replace(/\/+$/, '') || '/';
}

/**
 * Resolves a Resource-Tag URI against the request URL and active WebDAV mounts.
 * Returns `null` when the URI targets another origin or lies outside active mounts,
 * while letting `StatusError(400)` propagate for malformed path segments.
 */
export function resolveIfResourcePath(
    resourceTag: string,
    requestUrl: string,
    config: Pick<RuntimeConfig, 'basePath' | 'rootId' | 'publicOrigin'>,
    principal: AuthPrincipal,
): string | null {
    let tagUrl: URL;
    try {
        tagUrl = new URL(resourceTag, requestUrl);
    } catch {
        return null;
    }
    const requestOrigin = new URL(requestUrl).origin;
    if (
        tagUrl.origin !== requestOrigin
        && (config.publicOrigin === undefined || tagUrl.origin !== config.publicOrigin)
    ) {
        return null;
    }
    const tagMount = resolveDavMount(tagUrl.pathname, config, principal);
    if (!tagMount) {
        return null;
    }
    return canonicalizeFpath(tagMount.fpath);
}

/**
 * Resolves the current strong ETag for a WebDAV path, using `SyncIndex` folder
 * generations for collections when enabled and bypassing the short file leaf cache.
 */
export async function resolveResourceEtag(drive: DriveClient, fpath: string): Promise<string | undefined> {
    const normalized = canonicalizeFpath(fpath);
    const metadata = await drive.getMetadata(normalized, { bypassLeafCache: true });
    if (!metadata) return undefined;

    if (metadata.mimeType === FOLDER_MIME) {
        if (drive.sync) {
            await drive.sync.getGeneration(metadata.id);
            const folderEtags = await drive.sync.getFolderEtags([metadata.id]);
            const syncEtag = folderEtags.get(metadata.id);
            if (syncEtag) return syncEtag;
        }
        if (normalized === '/') {
            const rootMeta = await drive.getPropertyMetadata(metadata.id);
            return fileEtag(rootMeta);
        }
        return fileEtag(metadata);
    }

    return fileEtag(metadata);
}

/**
 * Evaluates a parsed RFC 4918 `If` header using strong ETag comparison and
 * no active state tokens (locks/sync tokens always evaluate to unmatched).
 */
export async function evaluateParsedIf(
    parsed: ParsedIfHeader,
    getTargetEtag: (resourceTag: string | null) => Promise<string | undefined>,
): Promise<boolean> {
    const evaluateCondition = async (cond: IfCondition, target: string | null): Promise<boolean> => {
        let matched = false;
        if (cond.kind === 'etag' && !cond.weak) {
            const etag = await getTargetEtag(target);
            matched = etag !== undefined && cond.etag === etag;
        }
        return cond.not ? !matched : matched;
    };

    const evaluateList = async (list: IfList, target: string | null): Promise<boolean> => {
        for (const cond of list) {
            if (!(await evaluateCondition(cond, target))) {
                return false;
            }
        }
        return true;
    };

    if (!parsed.tagged) {
        for (const list of parsed.lists) {
            if (await evaluateList(list, null)) {
                return true;
            }
        }
        return false;
    }

    for (const clause of parsed.clauses) {
        for (const list of clause.lists) {
            if (await evaluateList(list, clause.resourceTag)) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Parses and evaluates the HTTP `If` header (if present) for a WebDAV or TUS creation request.
 */
export async function evaluateIfHeader(
    drive: DriveClient,
    request: Request,
    mount: DavMount,
    principal: AuthPrincipal,
): Promise<boolean> {
    const raw = request.headers.get('If');
    if (raw === null) return true;

    const parsed = parseIfHeader(raw);
    const resolvedTags = new Map<string, string | null>();
    if (parsed.tagged) {
        for (const clause of parsed.clauses) {
            if (!resolvedTags.has(clause.resourceTag)) {
                resolvedTags.set(
                    clause.resourceTag,
                    resolveIfResourcePath(clause.resourceTag, request.url, drive.config, principal),
                );
            }
        }
    }

    const etagCache = new Map<string, string | undefined>();
    const requestFpath = canonicalizeFpath(mount.fpath);

    const getTargetEtag = async (resourceTag: string | null): Promise<string | undefined> => {
        const fpath = resourceTag === null ? requestFpath : (resolvedTags.get(resourceTag) ?? null);
        if (fpath === null) return undefined;
        if (etagCache.has(fpath)) {
            return etagCache.get(fpath);
        }
        const etag = await resolveResourceEtag(drive, fpath);
        etagCache.set(fpath, etag);
        return etag;
    };

    return evaluateParsedIf(parsed, getTargetEtag);
}
