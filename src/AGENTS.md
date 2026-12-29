# Worker Source Guide

- **Workers runtime constraints**: Code under `src/` runs on Cloudflare Workers without `nodejs_compat`. Use pure Web APIs only (`crypto.subtle`, `Uint8Array`, `TextEncoder`/`TextDecoder`, `atob`/`btoa`); never import `node:*` modules or use `Buffer`.
- **Durable Object registration**: Export every SQLite Durable Object class from `src/index.ts`. Keep bindings and migrations consistent in `wrangler.jsonc` and `wrangler.staging.example.jsonc` and update `worker-configuration.d.ts`. Vitest and standalone Miniflare read the main Wrangler configuration through [worker-config.ts](../test/support/worker-config.ts).
- **Caching boundary**: Isolate-local memory caches must remain bounded and are never the source of truth for durable state.
