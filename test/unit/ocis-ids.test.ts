import { describe, expect, it } from 'vitest';
import { encodeResourceId, parseResourceId, privateLinkPath, resourceId, spaceId } from '../../src/ocis/ids';

describe('oCIS resource identities', () => {
    it.each([
        ['gdrive$mount-root', { id: 'gdrive$mount-root', driveId: 'mount-root' }],
        ['gdrive%24mount-root%21file_1-2', { id: 'gdrive$mount-root!file_1-2', driveId: 'file_1-2' }],
        ['gdrive$mount-root!mount-root', { id: 'gdrive$mount-root!mount-root', driveId: 'mount-root' }],
        ['gdrive$other!file', null],
        ['gdrive$mount-root!root', null],
        ['personal$mount-root!file', null],
        ['file', null],
        ['gdrive%2524mount-root%2521file', null],
        ['gdrive$mount-root!file%2fchild', null],
        ['gdrive$mount-root!', null],
    ])('parses mounted identities from %s', (raw, expected) => {
        expect(parseResourceId(raw, 'mount-root')).toEqual(expected);
    });

    it('keeps logical identities separate from URL encoding', () => {
        const space = spaceId('mount-root');
        const file = resourceId(space, 'file_1-2');
        expect(file).toBe('gdrive$mount-root!file_1-2');
        expect(encodeResourceId(file)).toBe('gdrive$mount-root%21file_1-2');
        expect(privateLinkPath(file)).toBe('/f/gdrive$mount-root%21file_1-2');
        expect(privateLinkPath(space)).toBe('/f/gdrive$mount-root');
    });
});
