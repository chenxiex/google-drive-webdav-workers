import { describe, expect, it } from 'vitest';
import { StatusError } from '../../src/http';
import { type AuthPrincipal } from '../../src/ocis/profile';
import {
    type ParsedIfHeader,
    evaluateParsedIf,
    parseIfHeader,
    resolveIfResourcePath,
} from '../../src/webdav/if-header';

const principal: AuthPrincipal = { owner: 'basic:test', id: 'test', displayName: 'test' };
const baseConfig = { basePath: '/webdav/', rootId: 'root' };

describe('parseIfHeader', () => {
    it.each<[string, string, ParsedIfHeader]>([
        [
            'empty, spaced, and weak ETags in a no-tag list',
            '([""] ["I am an ETag"] [W/"weak-tag"])',
            {
                tagged: false,
                lists: [[
                    { kind: 'etag', not: false, weak: false, etag: '""' },
                    { kind: 'etag', not: false, weak: false, etag: '"I am an ETag"' },
                    { kind: 'etag', not: false, weak: true, etag: 'W/"weak-tag"' },
                ]],
            },
        ],
        [
            'multiple no-tag lists with mixed-case Not, no-LWS adjacency, and state tokens',
            '\t(<urn:uuid:181d4fae-7d8c-11d0-a765-00a0c91e6bf2> Not ["a"])\t(not["b"]NOT<DAV:no-lock>)\t',
            {
                tagged: false,
                lists: [
                    [
                        { kind: 'state-token', not: false, token: 'urn:uuid:181d4fae-7d8c-11d0-a765-00a0c91e6bf2' },
                        { kind: 'etag', not: true, weak: false, etag: '"a"' },
                    ],
                    [
                        { kind: 'etag', not: true, weak: false, etag: '"b"' },
                        { kind: 'state-token', not: true, token: 'DAV:no-lock' },
                    ],
                ],
            },
        ],
        [
            'tagged lists with path-absolute and absolute-URI tags across clauses',
            '</webdav/a.txt> (<opaquelocktoken:1> [W/"w"]) (["s"]) <https://example.com/webdav/b.txt?v=1> (Not ["old"])',
            {
                tagged: true,
                clauses: [
                    {
                        resourceTag: '/webdav/a.txt',
                        lists: [
                            [
                                { kind: 'state-token', not: false, token: 'opaquelocktoken:1' },
                                { kind: 'etag', not: false, weak: true, etag: 'W/"w"' },
                            ],
                            [{ kind: 'etag', not: false, weak: false, etag: '"s"' }],
                        ],
                    },
                    {
                        resourceTag: 'https://example.com/webdav/b.txt?v=1',
                        lists: [[{ kind: 'etag', not: true, weak: false, etag: '"old"' }]],
                    },
                ],
            },
        ],
    ])('parses %s', (_label, raw, expected) => {
        expect(parseIfHeader(raw)).toEqual(expected);
    });

    it.each<[string, string]>([
        ['whitespace only', '   \t  '],
        ['empty list', '()'],
        ['dangling Not', '(Not)'],
        ['double Not', '(Not Not ["a"])'],
        ['Not prefix collision', '(Notice ["a"])'],
        ['mixed no-tag then tagged', '(["a"]) </webdav/a.txt> (["b"])'],
        ['tagged without list', '</webdav/a.txt>'],
        ['unclosed list', '(["a"]'],
        ['unclosed bracket in etag', '(["a")'],
        ['unclosed quote in etag', '(["a])'],
        ['unclosed angle URI', '(<urn:uuid:1)'],
        ['whitespace inside ETag brackets', '([ "a" ])'],
        ['lowercase weak prefix', '([w/"a"])'],
        ['unquoted ETag', '([etag])'],
        ['control character inside ETag', '(["a\x00b"])'],
        ['relative Resource-Tag', '<a.txt> (["a"])'],
        ['network-path Resource-Tag', '<//host/webdav/a.txt> (["a"])'],
        ['query in path-absolute Resource-Tag', '</webdav/a.txt?foo=1> (["a"])'],
        ['path-absolute as State-token', '(</webdav/a.txt>)'],
        ['fragment in URI', '(<urn:uuid:1#frag>)'],
        ['malformed percent-encoding', '</webdav/%zz> (["a"])'],
        ['trailing tokens', '(["a"]) trailing'],
    ])('rejects %s with 400', (_label, raw) => {
        expect(() => parseIfHeader(raw)).toThrowError(StatusError);
        try {
            parseIfHeader(raw);
        } catch (error) {
            expect((error as StatusError).status).toBe(400);
        }
    });
});

describe('resolveIfResourcePath', () => {
    it.each<[string, string, string, { basePath: string; rootId: string; publicOrigin?: string }, string | null]>([
        ['relative path-absolute with trailing slash', '/webdav/docs/', 'https://example.com/webdav/', baseConfig, '/docs'],
        ['same-origin absolute URI', 'https://example.com/webdav/a.txt', 'https://example.com/webdav/', baseConfig, '/a.txt'],
        ['PUBLIC_ORIGIN absolute URI', 'https://files.example.org/webdav/sub/b.txt', 'https://internal.local/webdav/a.txt', { ...baseConfig, publicOrigin: 'https://files.example.org' }, '/sub/b.txt'],
        ['cross-origin URI', 'https://other.example/webdav/a.txt', 'https://example.com/webdav/a.txt', baseConfig, null],
        ['non-HTTP URI scheme', 'urn:uuid:1234', 'https://example.com/webdav/a.txt', baseConfig, null],
        ['path outside mount', '/other/a.txt', 'https://example.com/webdav/a.txt', baseConfig, null],
    ])('resolves %s', (_label, tag, requestUrl, config, expected) => {
        expect(resolveIfResourcePath(tag, requestUrl, config, principal)).toBe(expected);
    });

    it('propagates 400 for malformed encoded path segments', () => {
        expect(() => resolveIfResourcePath('/webdav/a%2fb.txt', 'https://example.com/webdav/', baseConfig, principal))
            .toThrowError(new StatusError('Invalid path segment', 400));
    });
});

describe('evaluateParsedIf', () => {
    const etags: Record<string, string | undefined> = {
        __request__: '"req-1"',
        '/webdav/a.txt': '"a-1"',
        '/webdav/b.txt': '"b-2"',
        '/webdav/missing.txt': undefined,
    };

    it.each<[string, string, boolean]>([
        ['matching strong ETag', '(["req-1"])', true],
        ['mismatched strong ETag', '(["req-old"])', false],
        ['negated mismatched ETag', '(Not ["req-old"])', true],
        ['weak ETag fails strong comparison', '([W/"req-1"])', false],
        ['state token fails without locks', '(<urn:uuid:123>)', false],
        ['RFC 4918 §10.4.8 always-true fallback', '(<urn:uuid:123>) (Not <DAV:no-lock>)', true],
        ['AND inside a list requires all conditions', '(["req-1"] ["req-old"])', false],
        ['AND inside a list passes when all match', '(["req-1"] Not <DAV:no-lock>)', true],
        ['OR across no-tag lists passes on second match', '(["req-old"]) (["req-1"])', true],
        ['missing resource fails and negated passes', '</webdav/missing.txt> (["any"])', false],
        ['negated missing resource passes', '</webdav/missing.txt> (Not ["any"])', true],
        ['OR across lists within a tagged clause', '</webdav/a.txt> (<urn:uuid:1> ["a-1"]) (["a-1"])', true],
        ['OR across tagged clauses', '</webdav/a.txt> (["a-old"]) </webdav/b.txt> (["b-2"])', true],
        ['all tagged clauses fail', '</webdav/a.txt> (["a-old"]) </webdav/b.txt> (["b-old"])', false],
    ])('evaluates %s -> %s', async (_label, raw, expected) => {
        expect(await evaluateParsedIf(parseIfHeader(raw), async target => etags[target ?? '__request__'])).toBe(expected);
    });

    it('short-circuits ETag lookups for state tokens, weak tags, and satisfied OR branches', async () => {
        let calls = 0;
        const resolve = async (target: string | null) => {
            calls++;
            return etags[target ?? '__request__'];
        };

        expect(await evaluateParsedIf(parseIfHeader('(<urn:uuid:1> ["req-1"])'), resolve)).toBe(false);
        expect(await evaluateParsedIf(parseIfHeader('(Not <DAV:no-lock>)'), resolve)).toBe(true);
        expect(await evaluateParsedIf(parseIfHeader('([W/"req-1"] ["req-1"])'), resolve)).toBe(false);
        expect(calls).toBe(0);

        expect(await evaluateParsedIf(parseIfHeader('(["req-1"]) (["req-old"])'), resolve)).toBe(true);
        expect(calls).toBe(1);
    });
});
