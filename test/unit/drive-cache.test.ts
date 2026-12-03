import { describe, expect, it } from 'vitest';
import { MemoryCache } from '../../src/drive/cache';

describe('Drive cache bounds', () => {
    it('evicts the oldest metadata at capacity and retains the newest entry', async () => {
        const cache = new MemoryCache();
        for (let i = 0; i <= 128; i++) {
            await cache.put(`/file-${i}/`, { id: `file-${i}` });
        }
        expect(await cache.get('/file-0/')).toBeNull();
        expect(await cache.get('/file-1/')).toEqual({ id: 'file-1' });
        expect(await cache.get('/file-128/')).toEqual({ id: 'file-128' });
    });
});
