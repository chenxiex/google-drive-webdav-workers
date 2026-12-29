import { createRequire } from 'node:module';
import { WEB_STATIC_PATHS } from '../../src/config';
import { workerEntry, workerRuntime } from './worker-config';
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
export async function buildLocalRuntime(outboundService: (request: Request) => Promise<Response>, bindings: Record<string, string> = {}, assetsDirectory?: string) {
    const bundle = await build({ entryPoints: [workerEntry], bundle: true, write: false, format: 'esm', external: ['cloudflare:workers'] });
    const options = convertV4MiniflareOptions({
        cf: false,
        modules: true,
        script: bundle.outputFiles[0].text,
        ...workerRuntime,
        bindings: { ...workerBindings, ...bindings },
        assets: assetsDirectory ? {
            directory: assetsDirectory,
            binding: 'ASSETS',
            run_worker_first: ['/*', ...WEB_STATIC_PATHS.map(path => '!' + path + (path.endsWith('/') ? '*' : ''))],
            routerConfig: { has_user_worker: true },
            assetConfig: { html_handling: 'none' },
        } : undefined,
        outboundService,
    });
    return (resourcePersistencePath?: string) => new Miniflare({ ...options, resourcePersistencePath });
}
