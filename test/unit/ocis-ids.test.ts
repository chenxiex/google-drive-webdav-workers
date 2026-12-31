import { describe, expect, it } from 'vitest';
import { SPACE_ID, ROOT_RESOURCE_ID, encodeResourceId, parseResourceId, privateLinkPath, resourceId, virtualParentId, safeResourceName } from '../../src/ocis/ids';

describe('oCIS resource identities', () => {
    it.each([
        ['gdrive$root', { id: SPACE_ID, driveId: 'root' }],
        ['gdrive%24root%21file_1-2', { id: resourceId('file_1-2'), driveId: 'file_1-2' }],
        [ROOT_RESOURCE_ID, { id: ROOT_RESOURCE_ID, driveId: 'root' }],
        [resourceId('~i-file'), { id: resourceId('~i-file'), driveId: '~i-file' }],
        ['gdrive$other!file', null], ['personal$root!file', null], ['file', null],
        ['gdrive%2524root%2521file', null], ['gdrive$root!file%2fchild', null], ['gdrive$root!', null],
    ])('parses %s', (raw, expected) => {
        expect(parseResourceId(raw)).toEqual(expected);
    });
    it('formats stable logical identities and safe virtual names', () => {
        const file = resourceId('file_1-2');
        expect(encodeResourceId(file)).toBe('gdrive$root%21file_1-2');
        expect(privateLinkPath(file)).toBe('/f/gdrive$root%21file_1-2');
        expect(privateLinkPath(SPACE_ID)).toBe('/f/gdrive$root');
        expect(virtualParentId('file')).toBe('~i-file');
        for (const name of ['', '.', '..', 'a/b', 'a\\b']) expect(safeResourceName(name, 'file')).toBe('file');
        expect(safeResourceName('a %?#', 'file')).toBe('a %?#');
    });
});
