import { splitPath } from '../http';

// Bounded metadata cache shared only within this isolate.
const CACHE_ENTRIES = 128;
const CACHE_ENTRY_BYTES = 64 * 1024;
const CACHE_SCOPE_PREFIX = /^[0-9a-f]+:\d+:/;

export interface CacheScope {
    epoch: string;
    gen: number;
}

export function scopedCacheKey(key: string, scope?: CacheScope | null): string {
    return scope ? `${scope.epoch}:${scope.gen}:${key}` : key;
}

function stripCacheScope(key: string): string {
    return key.replace(CACHE_SCOPE_PREFIX, '');
}

export class MemoryCache {
    private entries: Record<string, { data: any; expire: number }> = {};

    clear(): void {
        this.entries = {};
    }

    async get(k: string): Promise<any> {
        const entry = this.entries[k];
        if (entry && entry.expire > Date.now()) return entry.data;
        delete this.entries[k];
        return null;
    }

    async put(k: string, v: any, ttl = 300000): Promise<void> {
        const now = Date.now();
        for (const key of Object.keys(this.entries)) {
            if (this.entries[key].expire <= now) delete this.entries[key];
        }
        delete this.entries[k];
        if (!v || new TextEncoder().encode(k + JSON.stringify(v)).byteLength > CACHE_ENTRY_BYTES) return;
        const keys = Object.keys(this.entries);
        if (keys.length >= CACHE_ENTRIES) delete this.entries[keys[0]];
        this.entries[k] = { data: v, expire: now + ttl };
    }

    async delete(k: string): Promise<void> {
        if (!k.endsWith('/')) k += '/';
        if (k === '/') return;
        for (const key of Object.keys(this.entries)) {
            if (stripCacheScope(key) === k) delete this.entries[key];
        }
    }

    async invalidateFileAndParent(fpath: string): Promise<void> {
        const { parent } = splitPath(fpath);
        await this.delete(fpath);
        if (parent !== fpath) await this.delete(parent);
    }

    async invalidateTransferPath(path: string, tree = false): Promise<void> {
        const prefix = path.replace(/\/+$/, '') + '/';
        if (tree) {
            for (const key of Object.keys(this.entries)) {
                if (stripCacheScope(key).startsWith(prefix)) delete this.entries[key];
            }
        }
        await this.invalidateFileAndParent(path);
    }
}

export const isolateCache = new MemoryCache();
