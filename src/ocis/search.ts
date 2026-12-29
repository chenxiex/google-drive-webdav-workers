import { type IndexedDriveClient } from '../drive/client';
import { CAPABILITY_FIELDS, FOLDER_MIME, isVisibleDriveItem } from '../drive/types';
import { StatusError, formatDavHref } from '../http';
import { SPACE_PREFIX } from '../webdav/mount';
import { davProperties, multiStatus, propertyResponse, propstat, readPropertyBody } from '../webdav/properties';
import { elements, parseXml } from '../webdav/property-xml';
import { isDavPath } from './profile';
import { SPACE_ID, encodeResourceId, resourceId, safeResourceName, virtualParentId } from './ids';
import { driveSearchQuery } from './search-query';

const OC_NAMESPACE = 'http://owncloud.org/ns';
const DRIVE_PAGE_SIZE = 1000;
// Leave external subrequests for OAuth and error handling on Workers Free.
const MAX_DRIVE_PAGES = 40;
const MAX_RESULTS = 4000;
const SEARCH_FIELDS = CAPABILITY_FIELDS + ',id,name,parents,mimeType,size,version,headRevisionId,modifiedTime,createdTime,trashed,explicitlyTrashed,thumbnailLink,md5Checksum,sha1Checksum,sha256Checksum';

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

interface SearchCandidate {
    id: string;
    name: string;
    parents?: string[];
    mimeType: string;
    trashed?: boolean;
    explicitlyTrashed?: boolean;
}

function isSearchCandidate(file: Partial<SearchCandidate> | null): file is SearchCandidate {
    return !!file && typeof file.id === 'string' && file.id !== ''
        && typeof file.name === 'string'
        && typeof file.mimeType === 'string' && file.mimeType !== ''
        && file.trashed !== true && file.explicitlyTrashed !== true && isVisibleDriveItem(file);
}

async function searchCandidates(drive: IndexedDriveClient, q: string): Promise<SearchCandidate[]> {
    const candidates = new Map<string, SearchCandidate>();
    const pageTokens = new Set<string>();
    const params: Record<string, string> = {
        q: '(' + q + ') and (mimeType = \'application/vnd.google-apps.folder\' or not mimeType contains \'application/vnd.google-apps.\')',
        corpora: 'user',
        spaces: 'drive',
        pageSize: String(DRIVE_PAGE_SIZE),
        fields: 'nextPageToken,incompleteSearch,files(' + SEARCH_FIELDS + ')',
    };
    for (let page = 0; page < MAX_DRIVE_PAGES; page++) {
        // Drive supplies relevance order for fullText queries and rejects orderBy for them.
        const result = await drive.queryDrive(params);
        if (!result || typeof result !== 'object' || Array.isArray(result) || result.incompleteSearch
            || (result.files !== undefined && !Array.isArray(result.files))) {
            throw new StatusError('Drive returned an incomplete search response', 502);
        }
        for (const file of result.files ?? []) {
            if (isSearchCandidate(file) && !candidates.has(file.id)) {
                candidates.set(file.id, file);
                if (candidates.size > MAX_RESULTS) throw new StatusError('Search returned too many candidates; narrow the search', 422);
            }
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

export async function handleSearchReport(drive: IndexedDriveClient, request: Request, spacePrefix: string, webOrigin?: string): Promise<Response> {
    const { pattern, limit, offset } = await readReport(request);
    // The iOS SDK matches qualified DAV names such as d:response literally.
    const davPrefix = spacePrefix === SPACE_PREFIX ? 'D' : 'd';
    const q = driveSearchQuery(pattern, SPACE_ID);
    if (q === null) return multiStatus('', undefined, davPrefix);
    const candidates = await searchCandidates(drive, q);
    // Every supported match has a usable fallback URL, so only resolve paths for this page.
    const page = candidates.slice(offset, offset + limit);
    if (!page.length) return multiStatus('', undefined, davPrefix);
    const paths = await drive.sync.resolveSearchPaths(page.map(file => ({
        id: file.id, name: file.name, parentId: file.parents?.[0], folder: file.mimeType === FOLDER_MIME,
    })));
    const hrefBase = spacePrefix + encodeResourceId(SPACE_ID);
    const responses: string[] = [];
    for (const file of page) {
        const indexed = paths.get(file.id);
        const folder = file.mimeType === FOLDER_MIME;
        const location = resourceLocation(file, indexed);
        const properties = davProperties(file, {
            mountKind: 'space', webOrigin, isRoot: false,
            folderEtagOverride: folder ? indexed?.folderEtag : undefined,
            publicParentId: location.parentId, davPrefix,
        });
        const href = formatDavHref(hrefBase, location.segments, folder);
        const propXml = [...properties.values()].map(property => property.xml).join('');
        responses.push(propertyResponse(href, propstat(propXml, 200, false, davPrefix), davPrefix));
    }
    return multiStatus(responses.join(''), responses.length > 0
        ? { 'Content-Range': 'rows ' + offset + '-' + (offset + responses.length - 1) + '/' + candidates.length }
        : undefined, davPrefix);
}

interface ResourceLocationInput {
    id: string;
    name: string;
    parents?: string[];
    mimeType: string;
}

interface IndexedResourceLocation {
    segments: string[] | null;
    parentId: string | null;
    parentVisible: boolean;
    ambiguous: boolean;
}

/** Choose a name-bearing URL even for objects outside the My Drive hierarchy. */
export function resourceLocation(file: ResourceLocationInput, indexed?: IndexedResourceLocation): { segments: string[]; parentId: string } {
    const folder = file.mimeType === FOLDER_MIME;
    if (indexed?.segments && isDavPath(indexed.segments, folder)) {
        const segments = [...indexed.segments];
        if (segments[0]?.startsWith('~')) segments[0] = '~' + segments[0];
        return { segments, parentId: resourceId(indexed.parentId ?? 'root') };
    }
    const name = safeResourceName(file.name, file.id);
    if (indexed?.parentVisible && indexed.parentId && !indexed.ambiguous && name === file.name) {
        return { segments: ['~p-' + indexed.parentId, name], parentId: resourceId(indexed.parentId) };
    }
    return { segments: [virtualParentId(file.id), name], parentId: resourceId(virtualParentId(file.id)) };
}
