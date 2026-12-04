import { describe, expect, it, vi } from 'vitest';
import { StatusError } from '../../src/http';
import { SyncIndexClient } from '../../src/sync/client';
import { type SyncIndex } from '../../src/sync/index-do';

function indexClient(fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): SyncIndexClient {
    const namespace = {
        idFromName: () => ({ toString: () => 'test-index' }),
        get: () => ({ fetch }),
    } as unknown as DurableObjectNamespace<SyncIndex>;
    return new SyncIndexClient(namespace, 'root');
}

describe('SyncIndexClient refresh waiting', () => {
    it('waits for a cold index for sixty seconds before returning 504', async () => {
        vi.useFakeTimers({ now: Date.UTC(2026, 11, 3) });
        const startedAt = Date.now();
        const requests: Array<{ url: string; body: unknown; at: number }> = [];
        const client = indexClient(async (input, init) => {
            const request = new Request(input, init);
            requests.push({ url: request.url, body: await request.json(), at: Date.now() });
            return new Response(null, { status: 202 });
        });
        let settled = false;
        const result = client.resolve(['a', 'file.txt']).catch((error: unknown) => {
            settled = true;
            return error;
        });

        await vi.advanceTimersByTimeAsync(59_999);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        const error = await result;
        expect(error).toBeInstanceOf(StatusError);
        expect(error).toMatchObject({ status: 504, message: 'Drive index refresh timed out' });
        expect(requests.length).toBeGreaterThan(1);
        expect(requests.at(-1)?.at).toBe(startedAt + 60_000);
        expect(requests.every(request => request.url === 'https://sync.internal/resolve'
            && JSON.stringify(request.body) === JSON.stringify({ rootId: 'root', segments: ['a', 'file.txt'], selections: {} }))).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('returns the resolved path when a cold index finishes before the deadline', async () => {
        vi.useFakeTimers({ now: Date.UTC(2026, 11, 3) });
        const item = { id: 'file-id', name: 'file.txt', mimeType: 'text/plain', parentId: 'folder-id' };
        const fetch = vi.fn(async () => new Response(null, { status: 202 }));
        fetch.mockImplementationOnce(async () => new Response(null, { status: 202 }));
        fetch.mockImplementationOnce(async () => Response.json({
            epoch: '00000001', rootId: 'root', rootGen: 1, rootEtag: '"root-00000001-1"', item,
        }));
        const pending = indexClient(fetch).resolve(['a', 'file.txt']);

        await vi.advanceTimersToNextTimerAsync();
        expect(await pending).toMatchObject({ item });
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(vi.getTimerCount()).toBe(0);
    });
});
