import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evaluateHttpPreconditions, matchesIfMatch } from '../../src/http-preconditions';

describe('matchesIfMatch', () => {
    it.each<[string | null, string | undefined, boolean, boolean]>([
        [null, undefined, false, true],
        ['*', '"f-r1"', true, true],
        ['*', undefined, false, false],
        ['"f-r1"', '"f-r1"', true, true],
        ['"other", "f-r1"', '"f-r1"', true, true],
        [', "contains,a,comma", ,', '"contains,a,comma"', true, true],
        ['W/"f-r1", "f-r1"', '"f-r1"', true, true],
        ['W/"f-r1"', '"f-r1"', true, false],
        ['"f-r1"', 'W/"f-r1"', true, false],
        ['"f-r1", invalid', '"f-r1"', true, false],
        ['"stale"', '"f-r1"', true, false],
        ['"f-r1"', undefined, false, false],
        ['unquoted', '"f-r1"', true, false],
        ['', '"f-r1"', true, false],
    ])('evaluates %j against etag=%j (exists=%s) -> %s', (header, etag, exists, expected) => {
        expect(matchesIfMatch(header, etag, exists)).toBe(expected);
    });
});

describe('HTTP date validation', () => {
    const lastModified = Date.UTC(1994, 10, 6, 8, 49, 37);

    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2025, 0, 1) });
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it.each([
        ['Sunday, 06-Nov-94 08:49:37 GMT', 304],
        ['Saturday, 01-Feb-75 00:00:00 GMT', null],
        ['Sun Nov  6 08:49:37 1994', 304],
        ['1994-11-06T08:49:37Z', null],
        ['Sun, 31 Feb 1994 08:49:37 GMT', null],
        ['Sun, 06 Nov 1994 08:49:37 GMT, Sun, 06 Nov 1994 08:49:37 GMT', null],
    ])('evaluates If-Modified-Since %j as %s', (date, status) => {
        const request = new Request('https://example.test/file', { headers: { 'If-Modified-Since': date } });
        expect(evaluateHttpPreconditions(request, { lastModified })).toBe(status);
    });
});
