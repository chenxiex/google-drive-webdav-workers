import { type DriveClient } from '../drive/client';
import { FOLDER_MIME, isVisibleDriveItem } from '../drive/types';
import { StatusError, formatDavHref } from '../http';
import { SPACE_PREFIX } from '../webdav/mount';
import { davProperties, multiStatus, propertyResponse, propstat, readPropertyBody } from '../webdav/properties';
import { elements, parseXml } from '../webdav/property-xml';
import { personalSpaceId } from './profile';
import { driveSearchQuery } from './search-query';

const OC_NAMESPACE = 'http://owncloud.org/ns';
const DRIVE_PAGE_SIZE = 100;
// Leave external subrequests for OAuth and error handling on Workers Free.
const MAX_DRIVE_PAGES = 40;
const MAX_RESULTS = DRIVE_PAGE_SIZE * MAX_DRIVE_PAGES;
const SEARCH_FIELDS = 'id,name,parents,mimeType,size,version,headRevisionId,modifiedTime,createdTime,trashed,explicitlyTrashed,thumbnailLink,md5Checksum,sha1Checksum,sha256Checksum';

interface SearchReport {
    pattern: string;
    limit: number;
    offset: number;
}

async function readReport(request: Request): Promise<SearchReport> {
    const root = parseXml(await readPropertyBody(request));
    if (root.namespaceURI !== OC_NAMESPACE || root.localName !== 'search-files') {
        throw new StatusError('Unsupported WebDAV report', 400);
    }
    const sections = elements(root).filter(element => element.namespaceURI === OC_NAMESPACE && element.localName === 'search');
    if (sections.length !== 1) throw new StatusError('Expected one search element', 400);
    const values = new Map<string, string>();
    for (const element of elements(sections[0])) {
        const name = element.localName;
        if (element.namespaceURI !== OC_NAMESPACE || !name || !['pattern', 'limit', 'offset'].includes(name)
            || values.has(name) || element.getElementsByTagName('*').length) {
            throw new StatusError('Invalid search element', 400);
        }
        values.set(name, element.textContent?.trim() ?? '');
    }
    const pattern = values.get('pattern') ?? '';
    if (!pattern || pattern.length > 1024) throw new StatusError('Invalid search pattern length', 400);

    const rawLimit = values.get('limit') || '0';
    const rawOffset = values.get('offset') || '0';
    if (!/^(?:-1|\d+)$/.test(rawLimit) || !/^\d+$/.test(rawOffset)
        || Number(rawLimit) > MAX_RESULTS || Number(rawOffset) > MAX_RESULTS) {
        throw new StatusError('Invalid search limit or offset', 400);
    }
    return { pattern, limit: rawLimit === '-1' ? MAX_RESULTS : Number(rawLimit) || 200, offset: Number(rawOffset) };
}

function isDavSegment(name: string): boolean {
    return name !== '' && name !== '.' && name !== '..' && !/[\\/\x00-\x1f\x7f]/.test(name);
}

interface SearchCandidate {
    id: string;
    name: string;
    parents: [string];
    mimeType: string;
    trashed?: boolean;
    explicitlyTrashed?: boolean;
}

function isSearchCandidate(file: Partial<SearchCandidate> | null): file is SearchCandidate {
    return !!file && typeof file.id === 'string' && file.id !== ''
        && typeof file.name === 'string' && isDavSegment(file.name)
        && typeof file.mimeType === 'string' && file.mimeType !== ''
        && file.trashed !== true && file.explicitlyTrashed !== true && isVisibleDriveItem(file)
        && Array.isArray(file.parents) && file.parents.length === 1
        && typeof file.parents[0] === 'string' && file.parents[0] !== '';
}

async function searchCandidates(drive: DriveClient, q: string): Promise<SearchCandidate[]> {
    const candidates = new Map<string, SearchCandidate>();
    const pageTokens = new Set<string>();
    const params: Record<string, string> = {
        q,
        corpora: 'user',
        spaces: 'drive',
        pageSize: String(DRIVE_PAGE_SIZE),
        fields: 'nextPageToken,incompleteSearch,files(' + SEARCH_FIELDS + ')',
    };
    for (let page = 0; page < MAX_DRIVE_PAGES; page++) {
        // Drive supplies relevance order for fullText queries and rejects orderBy for them.
        const result = await drive.queryDrive(params);
        if (typeof result !== 'object' || Array.isArray(result) || result.incompleteSearch
            || (result.files !== undefined && !Array.isArray(result.files))) {
            throw new StatusError('Drive returned an incomplete search response', 502);
        }
        for (const file of result.files ?? []) {
            if (isSearchCandidate(file) && !candidates.has(file.id)) candidates.set(file.id, file);
        }
        if (result.nextPageToken === undefined || result.nextPageToken === '') return [...candidates.values()];
        if (typeof result.nextPageToken !== 'string' || pageTokens.has(result.nextPageToken)) {
            throw new StatusError('Drive returned an invalid search page token', 502);
        }
        pageTokens.add(result.nextPageToken);
        params.pageToken = result.nextPageToken;
    }
    throw new StatusError('Search returned too many Drive pages; narrow the search', 422);
}

export async function handleSearchReport(drive: DriveClient, request: Request, spacePrefix: string): Promise<Response> {
    const { pattern, limit, offset } = await readReport(request);
    const spaceId = personalSpaceId(drive.config.rootId);
    // The iOS SDK matches qualified DAV names such as d:response literally.
    const davPrefix = spacePrefix === SPACE_PREFIX ? 'D' : 'd';
    const q = driveSearchQuery(pattern, spaceId);
    if (q === null) return multiStatus('', undefined, davPrefix);
    if (!drive.sync) throw new StatusError('Drive search requires the SyncIndex binding', 503);

    const candidates = await searchCandidates(drive, q);
    if (candidates.length === 0) return multiStatus('', undefined, davPrefix);
    const paths = await drive.sync.resolveParentPaths(
        [...new Set(candidates.map(file => file.parents[0]))],
        candidates.filter(file => file.mimeType === FOLDER_MIME).map(file => file.id),
    );
    const hrefBase = spacePrefix + spaceId;
    const responses: string[] = [];
    let total = 0;
    for (const file of candidates) {
        const parent = paths.get(file.parents[0]);
        if (!parent || !parent.segments.every(isDavSegment)) continue;
        const folder = file.mimeType === FOLDER_MIME;
        const segments = [...parent.segments, file.name];
        if (segments[0] === 'tus_uploads' && (folder || segments.length > 1)) continue;
        const resultIndex = total++;
        if (resultIndex < offset || responses.length >= limit) continue;
        const properties = davProperties(file, {
            mountKind: 'space',
            spaceId,
            isRoot: false,
            folderEtagOverride: folder ? paths.get(file.id)?.folderEtag : undefined,
            davPrefix,
        });
        const href = formatDavHref(hrefBase, segments, folder);
        const propXml = [...properties.values()].map(property => property.xml).join('');
        responses.push(propertyResponse(href, propstat(propXml, 200, false, davPrefix), davPrefix));
    }
    return multiStatus(responses.join(''), responses.length > 0
        ? { 'Content-Range': 'rows ' + offset + '-' + (offset + responses.length - 1) + '/' + total }
        : undefined, davPrefix);
}
