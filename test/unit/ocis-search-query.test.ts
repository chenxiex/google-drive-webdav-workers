import { describe, expect, it, vi } from 'vitest';
import { driveSearchQuery } from '../../src/ocis/search-query';

const SPACE = 'personal$root';

describe('Drive search filters', () => {
    it.each([
        {
            label: 'a bare term with Drive query metacharacters',
            pattern: String.raw`O'Brien\files`,
            clauses: [String.raw`(name contains 'O\'Brien\\files' or fullText contains 'O\'Brien\\files')`],
        },
        {
            label: 'the Web client wildcard, MIME group and relative time',
            pattern: 'name:"*annual report*" AND mediatype:("pdf" OR "image") AND mtime:"last 7 days"',
            clauses: [
                '(name contains \'annual report\' or fullText contains \'"annual report"\')',
                "(mimeType = 'application/pdf' or mimeType contains 'image/')",
                "modifiedTime >= '2026-11-28T00:00:00.000Z'",
            ],
        },
        {
            label: 'a date comparison with an explicit offset',
            pattern: 'mtime>=2026-12-03T13:30:00+01:00',
            clauses: ["modifiedTime >= '2026-12-03T12:30:00.000Z'"],
        },
    ])('maps $label', ({ pattern, clauses }) => {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-04T12:00:00Z'));
        try {
            expect(driveSearchQuery(pattern, SPACE)).toBe(['trashed = false', ...clauses].join(' and '));
        } finally {
            clock.mockRestore();
        }
    });

    it.each(['name:"*report*" AND tag:private', 'mediatype:jpeg', 'mtime:2026-02-30'])(
        'rejects an unsupported or invalid filter (%s)',
        pattern => expect(() => driveSearchQuery(pattern, SPACE)).toThrow(expect.objectContaining({ status: 400 })),
    );
});
