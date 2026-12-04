import { describe, expect, it, vi } from 'vitest';
import {
	type DriveBatchRequest,
	MAX_BATCH_SIZE,
	executeBatch,
	parseBatchResponse,
	serializeBatchRequest,
} from '../../src/drive/batch';
import { setFetchMock } from '../support/network';

function batchHttpResponse(boundary: string, parts: Array<{ id: string; status: number; headers?: Record<string, string>; body?: string }>): Response {
	const chunks = parts.map(p => {
		const body = p.body ?? '';
		const headerLines = Object.entries({
			'Content-Type': 'application/json; charset=UTF-8',
			'Content-Length': String(new TextEncoder().encode(body).byteLength),
			...p.headers,
		}).map(([k, v]) => `${k}: ${v}`).join('\r\n');
		return `\r\n--${boundary}\r\nContent-Type: application/http\r\nContent-ID: <response-${p.id}>\r\n\r\nHTTP/1.1 ${p.status} Status\r\n${headerLines}\r\n\r\n${body}`;
	});
	return new Response(chunks.join('') + `\r\n--${boundary}--\r\n`, {
		status: 200,
		headers: { 'Content-Type': `multipart/mixed; boundary=${boundary}` },
	});
}

describe('Drive batch serialization and parsing', () => {
	it('serializes GET without body and POST with UTF-8 byte Content-Length', () => {
		const payload = { name: '文件夹-αβγ', parents: ['p1'] };
		const expectedBytes = new TextEncoder().encode(JSON.stringify(payload)).byteLength;
		const serialized = serializeBatchRequest([
			{ id: 'g0', method: 'GET', path: '/drive/v3/files?q=test' },
			{ id: 'p1', method: 'POST', path: '/drive/v3/files?fields=id', body: payload },
		], 'b_test');

		expect(serialized).toContain('--b_test\r\nContent-Type: application/http\r\nContent-ID: <g0>\r\n\r\nGET /drive/v3/files?q=test HTTP/1.1\r\n\r\n\r\n');
		expect(serialized).toContain(`Content-Length: ${expectedBytes}\r\n\r\n${JSON.stringify(payload)}\r\n--b_test--\r\n`);
		expect(expectedBytes).toBeGreaterThan(JSON.stringify(payload).length);
	});

	it.each([0, MAX_BATCH_SIZE + 1])('rejects invalid batch size %i', count => {
		const reqs: DriveBatchRequest[] = Array.from({ length: count }, (_, i) => ({
			id: 'r' + i,
			method: 'GET',
			path: '/drive/v3/files/root',
		}));
		expect(() => serializeBatchRequest(reqs, 'b_limit')).toThrow();
	});

	it('parses quoted/unquoted boundaries, out-of-order response IDs, and error JSON', () => {
		const raw = [
			'\r\n--b_resp\r\nContent-Type: application/http\r\nContent-ID: response-second\r\n\r\nHTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\n\r\n{"error":{"message":"missing"}}',
			'\r\n--b_resp\r\nContent-Type: application/http\r\nContent-ID: <response-first>\r\n\r\nHTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-Custom: val\r\n\r\n{"id":"123"}',
			'\r\n--b_resp--\r\n',
		].join('');
		const parsed = parseBatchResponse('multipart/mixed; boundary="b_resp"', raw);
		expect(parsed.get('first')).toMatchObject({ id: 'first', status: 200, headers: { 'x-custom': 'val' }, json: { id: '123' } });
		expect(parsed.get('second')).toMatchObject({ id: 'second', status: 404, json: { error: { message: 'missing' } } });
	});

	it.each([
		['missing boundary', 'application/json', '--b--\r\n'],
		['truncated body', 'multipart/mixed; boundary=b', '--b\r\nContent-Type: application/http\r\nContent-ID: <response-a>\r\n\r\nHTTP/1.1 200 OK\r\n\r\n{}'],
		['missing Content-ID', 'multipart/mixed; boundary=b', '--b\r\nContent-Type: application/http\r\n\r\nHTTP/1.1 200 OK\r\n\r\n{}\r\n--b--\r\n'],
		['duplicate Content-ID', 'multipart/mixed; boundary=b', '--b\r\nContent-Type: application/http\r\nContent-ID: <response-a>\r\n\r\nHTTP/1.1 200 OK\r\n\r\n{}\r\n--b\r\nContent-Type: application/http\r\nContent-ID: <response-a>\r\n\r\nHTTP/1.1 200 OK\r\n\r\n{}\r\n--b--\r\n'],
		['malformed HTTP status', 'multipart/mixed; boundary=b', '--b\r\nContent-Type: application/http\r\nContent-ID: <response-a>\r\n\r\nNOT_HTTP\r\n\r\n--b--\r\n'],
	])('throws 502 TransferError on %s', (_, ct, body) => {
		expect(() => parseBatchResponse(ct, body)).toThrow(expect.objectContaining({ status: 502, definitive: false }));
	});
});

describe('executeBatch', () => {
	it('chunks requests and returns results in request order', async () => {
		const reqs: DriveBatchRequest[] = Array.from({ length: 102 }, (_, i) => ({
			id: `r${i}`,
			method: 'GET',
			path: '/drive/v3/files/root',
		}));
		const batches: string[][] = [];
		setFetchMock(async (_input: any, init?: RequestInit) => {
			const ct = (init?.headers as Record<string, string>)['Content-Type'];
			const boundary = ct.match(/boundary=([^\s;]+)/)![1];
			const ids = [...String(init?.body).matchAll(/Content-ID: <([^>]+)>/g)].map(m => m[1]);
			batches.push(ids);
			return batchHttpResponse(boundary, ids.toReversed().map(id => ({ id, status: 200 })));
		});

		const budget = { usedBatches: 0, maxBatches: 2 };
		const results = await executeBatch(reqs, async () => 'tok', budget);
		expect(batches.map(batch => batch.length)).toEqual([100, 2]);
		expect(results.map(result => result.id)).toEqual(reqs.map(req => req.id));
		expect(budget.usedBatches).toBe(2);
	});

	it.each([
		{ kind: 'outer', status: 503 },
		{ kind: 'sub-request', status: 429 },
	])('returns the $kind failure before sending any further batch', async ({ kind, status }) => {
		const reqs: DriveBatchRequest[] = Array.from({ length: 101 }, (_, i) => ({
			id: `r${i}`,
			method: 'POST',
			path: '/drive/v3/files',
			body: { name: `file${i}` },
		}));
		const headers = { 'Retry-After': '17' };
		const fetch = vi.fn(async (_input: any, init?: RequestInit) => {
			if (kind === 'outer') return new Response('unavailable', { status, headers });
			const boundary = (init?.headers as Record<string, string>)['Content-Type'].match(/boundary=([^\s;]+)/)![1];
			return batchHttpResponse(boundary, reqs.slice(0, MAX_BATCH_SIZE).map(({ id }, index) =>
				index === 1 ? { id, status, headers } : { id, status: 200 }));
		});
		setFetchMock(fetch);

		const budget = { usedBatches: 0, maxBatches: 3 };
		await expect(executeBatch(reqs, async () => 'tok', budget)).rejects.toMatchObject({ status, headers });
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it('throws 502 when a batch response omits a pending Content-ID', async () => {
		const reqs: DriveBatchRequest[] = [
			{ id: 'r0', method: 'GET', path: '/drive/v3/files/root' },
			{ id: 'r1', method: 'GET', path: '/drive/v3/files/root' },
		];
		setFetchMock(vi.fn(async (_input: any, init?: RequestInit) => {
			const boundary = (init?.headers as Record<string, string>)['Content-Type'].match(/boundary=([^\s;]+)/)![1];
			return batchHttpResponse(boundary, [{ id: 'r0', status: 200, body: '{"id":"root"}' }]);
		}));
		await expect(executeBatch(reqs, async () => 'tok', { usedBatches: 0, maxBatches: 5 }))
			.rejects.toMatchObject({ status: 502, definitive: false });
	});
});
