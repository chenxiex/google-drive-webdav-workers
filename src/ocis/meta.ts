import { type IndexedDriveClient } from '../drive/client';
import { escapeXml } from '../http';
import { multiStatus, parsePropfindDepth, propertyResponse, propstat, readPropertyBody } from '../webdav/properties';
import { parseFind } from '../webdav/property-xml';
import { SPACE_ID, encodeResourceId, parseResourceId, virtualParentPath } from './ids';
import { resourceLocation } from './search';
import { FOLDER_MIME } from '../drive/types';

const OC_NAMESPACE = 'http://owncloud.org/ns';

export async function handleMeta(drive: IndexedDriveClient, request: Request, rawId: string): Promise<Response> {
    if (request.method !== 'PROPFIND') return new Response('Bad Request', { status: 400 });
    const selection = parseFind(await readPropertyBody(request));
    if (selection.mode !== 'prop' || !selection.properties.some(property =>
        property.namespace === OC_NAMESPACE && property.name === 'meta-path-for-user')) {
        return new Response('Expected oc:meta-path-for-user', { status: 400 });
    }
    const depth = parsePropfindDepth(request);
    if (depth instanceof Response) return depth;
    if (!rawId) return multiStatus(propertyResponse('/dav/meta/', propstat('', 404, false, 'd'), 'd'), undefined, 'd');

    const resource = parseResourceId(rawId);
    if (!resource) return new Response(null, { status: 404 });
    let path = '';
    if (resource.driveId === 'root') path = '/';
    else {
        const virtual = resource.driveId.startsWith('~i-');
        const id = virtual ? resource.driveId.slice(3) : resource.driveId;
        const file = await drive.getLiveMetadata(id);
        if (file) {
            if (virtual) path = virtualParentPath(id);
            else {
                const paths = await drive.sync.resolveSearchPaths([{
                    id: file.id, name: file.name, parentId: file.parents?.[0], folder: file.mimeType === FOLDER_MIME,
                }]);
                path = '/' + resourceLocation(file, paths.get(id)).segments.join('/');
            }
        }
    }
    const xml = '<oc:meta-path-for-user>' + escapeXml(path) + '</oc:meta-path-for-user>'
        + '<oc:id>' + escapeXml(resource.id) + '</oc:id>'
        + '<oc:fileid>' + escapeXml(resource.id) + '</oc:fileid>'
        + '<oc:spaceid>' + escapeXml(SPACE_ID) + '</oc:spaceid>';
    const href = '/dav/meta/' + encodeResourceId(resource.id) + '/';
    return multiStatus(propertyResponse(href, propstat(xml, 200, false, 'd'), 'd'), undefined, 'd');
}
