import { createRequire } from 'node:module';
import { workerBindings } from './drive-bindings';
import type { MockDrive } from './mock-drive';

// Use Wrangler's runtime and bundler for the standalone Miniflare tests.
const requireWrangler = createRequire(createRequire(import.meta.url).resolve('wrangler/package.json'));
const { Miniflare, convertV4MiniflareOptions } = requireWrangler('miniflare');
const { build } = requireWrangler('esbuild');

export async function serveMockDrive(drive: MockDrive, request: Request): Promise<Response> {
    const body = request.body ? new Uint8Array(await request.arrayBuffer()) : undefined;
    const response = await drive.handle(request.url, { method: request.method, headers: Object.fromEntries(request.headers), body });
    return new Response(response.body, { status: response.status, headers: response.headers });
}

/** Bundle once and allow the restart test to reopen the same SQLite directory. */
export async function buildLocalRuntime(outboundService: (request: Request) => Promise<Response>, bindings: Record<string, string> = {}) {
    const bundle = await build({ entryPoints: ['src/index.ts'], bundle: true, write: false, format: 'esm', external: ['cloudflare:workers'] });
    const options = convertV4MiniflareOptions({
        cf: false,
        modules: true,
        script: bundle.outputFiles[0].text,
        compatibilityDate: '2026-04-15',
        durableObjects: {
            AUTH_DO: { className: 'AuthStore', useSQLite: true },
            TUS_UPLOADS: { className: 'TusUpload', useSQLite: true },
            CHUNK_UPLOADS: { className: 'ChunkUpload', useSQLite: true },
            SYNC_INDEX: { className: 'SyncIndex', useSQLite: true },
        },
        bindings: { ...workerBindings, ...bindings },
        outboundService,
    });
    return (resourcePersistencePath?: string) => new Miniflare({ ...options, resourcePersistencePath });
}
