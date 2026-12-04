import { FOLDER_MIME } from '../drive/types';
import { StatusError, escapeQuery } from '../http';

const MEDIA_TYPES: Record<string, readonly string[]> = {
    pdf: ['application/pdf'],
    image: ['image/*'],
    video: ['video/*'],
    audio: ['audio/*'],
    folder: [FOLDER_MIME],
    document: [
        'application/msword', 'application/rtf', 'application/vnd.apple.pages', 'text/plain', 'text/markdown',
        'application/vnd.oasis.opendocument.text', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.form',
    ],
    spreadsheet: [
        'application/vnd.ms-excel', 'application/vnd.apple.numbers', 'text/csv',
        'application/vnd.oasis.opendocument.spreadsheet', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ],
    presentation: [
        'application/vnd.ms-powerpoint', 'application/vnd.apple.keynote',
        'application/vnd.oasis.opendocument.presentation', 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    ],
    archive: [
        'application/zip', 'application/gzip', 'application/x-gzip', 'application/x-7z-compressed', 'application/x-rar-compressed',
        'application/x-tar', 'application/x-bzip2', 'application/x-bzip', 'application/x-tgz',
    ],
};

function literal(value: string): string {
    return "'" + escapeQuery(value) + "'";
}

function unquote(value: string): string {
    if (!value.startsWith('"')) return value;
    if (!/^"(?:[^"\\]|\\.)*"$/.test(value)) throw new StatusError('Invalid quoted search term', 400);
    return value.slice(1, -1).replace(/\\(["\\])/g, '$1');
}

function nameQuery(value: string, approximate: boolean): string {
    const term = value.trim();
    if (!term) throw new StatusError('Search term is empty', 400);
    const name = 'name contains ' + literal(term);
    if (!approximate) return name;
    const text = /\s/.test(term) ? '"' + term.replace(/["\\]/g, '\\$&') + '"' : term;
    return '(' + name + ' or fullText contains ' + literal(text) + ')';
}

function mediaQuery(value: string): string {
    const values = value.startsWith('(') && value.endsWith(')')
        ? value.slice(1, -1).trim().split(/\s+OR\s+/i)
        : [value];
    const clauses = values.flatMap(raw => {
        const media = unquote(raw).toLowerCase();
        if (media === 'file') return ['mimeType != ' + literal(FOLDER_MIME)];
        const types = Object.hasOwn(MEDIA_TYPES, media) ? MEDIA_TYPES[media] : [media];
        return types.map(type => {
            if (!/^[a-z0-9][a-z0-9.+-]*\/(?:[a-z0-9][a-z0-9.+-]*|\*)$/.test(type)) {
                throw new StatusError('Unsupported MIME type in search', 400);
            }
            return type.endsWith('*')
                ? 'mimeType contains ' + literal(type.slice(0, -1))
                : 'mimeType = ' + literal(type);
        });
    });
    return '(' + clauses.join(' or ') + ')';
}

function modifiedQuery(raw: string): string {
    const compared = /^(>=|<=|>|<|=)?\s*(.+)$/.exec(raw);
    if (!compared) throw new StatusError('Invalid search modification time', 400);
    const [, operator, value] = compared;
    const time = unquote(value);
    if (!operator) {
        const now = new Date(Date.now());
        const year = now.getUTCFullYear();
        const today = Date.UTC(year, now.getUTCMonth(), now.getUTCDate());
        const day = 86_400_000;
        switch (time.toLowerCase()) {
            case 'today': return modifiedRange(today, today + day);
            case 'last 7 days': return modifiedRange(today - 6 * day);
            case 'last 30 days': return modifiedRange(today - 29 * day);
            case 'this year': return modifiedRange(Date.UTC(year, 0, 1), Date.UTC(year + 1, 0, 1));
            case 'last year': return modifiedRange(Date.UTC(year - 1, 0, 1), Date.UTC(year, 0, 1));
        }
    }

    const date = new Date(time);
    if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(time)
        || Number.isNaN(date.getTime())
        || new Date(time.slice(0, 10)).toISOString().slice(0, 10) !== time.slice(0, 10)) {
        throw new StatusError('Invalid search modification time', 400);
    }
    if (!operator && time.length === 10) return modifiedRange(date.getTime(), date.getTime() + 86_400_000);
    return 'modifiedTime ' + (operator ?? '=') + ' ' + literal(date.toISOString());
}

function modifiedRange(start: number, end?: number): string {
    const lower = 'modifiedTime >= ' + literal(new Date(start).toISOString());
    return end === undefined ? lower : lower + ' and modifiedTime < ' + literal(new Date(end).toISOString());
}

/** Convert the common ownCloud Web search expressions into Drive filters. */
export function driveSearchQuery(pattern: string, spaceId: string): string | null {
    if (!/^[a-z][\w-]*\s*[:<>=]/i.test(pattern)) return 'trashed = false and ' + nameQuery(unquote(pattern), true);

    const clauses = ['trashed = false'];
    let outsideScope = false;
    let rest = pattern;
    while (rest) {
        const match = /^(?:AND\s+)?([a-z][\w-]*)\s*(:|[<>]=?|=)\s*(\([^()]+\)|(?:[<>]=?|=)?\s*"(?:[^"\\]|\\.)*"|[^\s]+)(?=\s|$)/i.exec(rest);
        if (!match) throw new StatusError('Unsupported search expression', 400);
        const [, field, separator, raw] = match;
        const key = field.toLowerCase();
        if (separator !== ':' && key !== 'mtime') throw new StatusError('Unsupported search comparison', 400);
        switch (key) {
            case 'name': {
                const value = unquote(raw);
                // ownCloud Web wraps unqualified search-box terms in a wildcard name filter.
                const wrapped = value.startsWith('*') && value.endsWith('*');
                clauses.push(nameQuery(wrapped ? value.slice(1, -1) : value, wrapped));
                break;
            }
            case 'mtime': clauses.push(modifiedQuery(separator === ':' ? raw : separator + raw)); break;
            case 'mediatype':
            case 'mimetype':
            case 'mime': clauses.push(mediaQuery(raw)); break;
            case 'type': {
                const type = unquote(raw).toLowerCase();
                if (type !== 'file' && type !== 'folder') throw new StatusError('Unsupported search resource type', 400);
                clauses.push(mediaQuery(type));
                break;
            }
            case 'scope': outsideScope ||= unquote(raw) !== spaceId; break;
            default: throw new StatusError('Unsupported search field', 400);
        }
        rest = rest.slice(match[0].length).trimStart();
    }
    if (clauses.length === 1) throw new StatusError('Search requires a term or filter', 400);
    return outsideScope ? null : clauses.join(' and ');
}
