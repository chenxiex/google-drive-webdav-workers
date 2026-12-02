const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const IMF_FIXDATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (?<day>\d{2}) (?<month>[A-Z][a-z]{2}) (?<year>\d{4}) (?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2}) GMT$/;
const RFC_850_DATE = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (?<day>\d{2})-(?<month>[A-Z][a-z]{2})-(?<year>\d{2}) (?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2}) GMT$/;
const ASCTIME_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?<month>[A-Z][a-z]{2}) (?<day>\d{2}| \d) (?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2}) (?<year>\d{4})$/;

function parseHttpDate(header: string | null): number | undefined {
    if (header === null) return undefined;
    const value = header.trim();
    const parts = (IMF_FIXDATE.exec(value) ?? RFC_850_DATE.exec(value) ?? ASCTIME_DATE.exec(value))?.groups;
    if (!parts) return undefined;

    const month = MONTHS.indexOf(parts.month);
    const day = Number(parts.day);
    const hour = Number(parts.hour);
    const minute = Number(parts.minute);
    const second = Number(parts.second);
    if (month < 0 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) return undefined;

    let year = Number(parts.year);
    let limit: Date | undefined;
    if (parts.year.length === 2) {
        // RFC 9110 interprets obsolete two-digit years at most 50 years ahead.
        limit = new Date();
        limit.setUTCFullYear(limit.getUTCFullYear() + 50);
        const limitYear = limit.getUTCFullYear();
        year += Math.floor(limitYear / 100) * 100;
        if (year > limitYear) year -= 100;
    }

    const date = new Date(0);
    date.setUTCFullYear(year, month, day);
    date.setUTCHours(hour, minute, Math.min(second, 59));
    const leapSecond = second === 60 ? 1_000 : 0;
    if (limit && date.getTime() + leapSecond > limit.getTime()) {
        date.setUTCFullYear(year - 100, month, day);
    }
    return date.getUTCDate() === day ? date.getTime() + leapSecond : undefined;
}

// Match the precision of the emitted Last-Modified header.
export function lastModifiedTimestamp(modifiedTime: unknown): number | undefined {
    const timestamp = typeof modifiedTime === 'string' ? Date.parse(modifiedTime) : NaN;
    return Number.isFinite(timestamp) ? Math.floor(timestamp / 1_000) * 1_000 : undefined;
}

function matchesEntityTagList(header: string, etag: string | undefined, exists: boolean, weak: boolean): boolean {
    const value = header.trim();
    if (value === '*') return exists;
    if (!exists || !etag) return false;

    const expected = weak ? etag.replace(/^W\//, '') : etag;
    // Consume each member before accepting a match. Commas can occur inside tags.
    const member = /[ \t]*(?:(W\/)?"([\x21\x23-\x7e\x80-\xff]*)"[ \t]*)?(?:,|$)/gy;
    let matched = false;
    while (member.lastIndex < value.length) {
        const match = member.exec(value);
        if (!match) return false;
        if (match[2] !== undefined && (weak || !match[1]) && `"${match[2]}"` === expected) matched = true;
    }
    return matched;
}

export function matchesIfMatch(header: string | null, etag: string | undefined, exists: boolean): boolean {
    return header === null || matchesEntityTagList(header, etag, exists, false);
}

function isRetrieval(request: Request): boolean {
    return request.method === 'GET' || request.method === 'HEAD';
}

export function hasHttpPreconditions(request: Request): boolean {
    const headers = request.headers;
    return headers.has('If-Match') || headers.has('If-Unmodified-Since') || headers.has('If-None-Match')
        || (isRetrieval(request) && headers.has('If-Modified-Since'));
}

interface ResourceValidators {
    etag?: string;
    lastModified?: number;
}

// RFC 9110 §13.2.2. Call after normal request checks and before ranges or writes.
export function evaluateHttpPreconditions(request: Request, resource: ResourceValidators | null): 304 | 412 | null {
    const { headers } = request;
    const etag = resource?.etag;
    const lastModified = resource?.lastModified;
    const ifMatch = headers.get('If-Match');
    if (ifMatch !== null) {
        if (!matchesIfMatch(ifMatch, etag, resource !== null)) return 412;
    } else if (lastModified !== undefined) {
        const since = parseHttpDate(headers.get('If-Unmodified-Since'));
        if (since !== undefined && lastModified > since) return 412;
    }

    const ifNoneMatch = headers.get('If-None-Match');
    if (ifNoneMatch !== null) {
        if (matchesEntityTagList(ifNoneMatch, etag, resource !== null, true)) return isRetrieval(request) ? 304 : 412;
    } else if (isRetrieval(request) && lastModified !== undefined) {
        const since = parseHttpDate(headers.get('If-Modified-Since'));
        if (since !== undefined && lastModified <= since) return 304;
    }
    return null;
}
