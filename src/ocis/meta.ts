import { type DriveClient } from '../drive/client';
import { escapeXml, StatusError } from '../http';
import { multiStatus, parsePropfindDepth, propertyResponse, propstat, readPropertyBody } from '../webdav/properties';
import { parseFind } from '../webdav/property-xml';
import { encodeResourceId, parseResourceId, spaceId } from './ids';
import { isDavPath } from './profile';

const OC_NAMESPACE = 'http://owncloud.org/ns';

export async function handleMeta(drive: DriveClient, request: Request, rawId: string): Promise<Response> {
    if (request.method !== 'PROPFIND') return new Response('Bad Request', { status: 400 });
    const selection = parseFind(await readPropertyBody(request));
    if (selection.mode !== 'prop' || !selection.properties.some(property =>
        property.namespace === OC_NAMESPACE && property.name === 'meta-path-for-user')) {
        return new Response('Expected oc:meta-path-for-user', { status: 400 });
    }
    const depth = parsePropfindDepth(request);
    if (depth instanceof Response) return depth;
    if (!rawId) return multiStatus(propertyResponse('/dav/meta/', propstat('', 404, false, 'd'), 'd'), undefined, 'd');

    if (!drive.sync) throw new StatusError('Drive path lookup requires the SyncIndex binding', 503);
    const rootId = await drive.canonicalRootId();
    const resource = parseResourceId(rawId, rootId);
    if (!resource) return new Response(null, { status: 404 });
    const resolved = await drive.sync.resolvePathById(resource.driveId);
    const path = resolved && isDavPath(resolved.segments, resolved.folder) ? '/' + resolved.segments.join('/') : '';
    const xml = '<oc:meta-path-for-user>' + escapeXml(path) + '</oc:meta-path-for-user>'
        + '<oc:id>' + escapeXml(resource.id) + '</oc:id>'
        + '<oc:fileid>' + escapeXml(resource.id) + '</oc:fileid>'
        + '<oc:spaceid>' + escapeXml(spaceId(rootId)) + '</oc:spaceid>';
    const href = '/dav/meta/' + encodeResourceId(resource.id) + '/';
    return multiStatus(propertyResponse(href, propstat(xml, 200, false, 'd'), 'd'), undefined, 'd');
}
