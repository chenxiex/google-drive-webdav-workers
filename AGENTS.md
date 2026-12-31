# Project Guide

## Verification

- Run `pnpm check` (`pnpm typecheck && pnpm lint && pnpm test --run`) after edits; default tests run offline against Miniflare and `MockDrive`.
- Verify API behavior against live Google Drive before adding it to `MockDrive`. Inject synthetic responses at the test's outbound HTTP boundary. See the [MockDrive contract](test/support/mock-drive.md).

## General Rules

- Google Drive enforces file permissions for the shared OAuth account. Use the published `SyncIndex` snapshot for named paths, directory ETags and [search paths](docs/webdav-behavior.md#ocis-file-search). Exact file IDs use live Drive metadata, including for shared files outside My Drive. Do not require a path to the root or walk Drive ancestors to authorize an ID.

## Index

- [Worker Source Guide](src/AGENTS.md) — Workers runtime constraints, Durable Object registration, and isolate cache boundaries.
- [Auth & OIDC Guide](src/auth/AGENTS.md) — `AuthStore` (`AUTH_DO`), constant-time comparison, Cloudflare Access, and OIDC configuration/logging boundaries.
- [TUS Upload Guide](src/tus/AGENTS.md) — `TusUpload` (`TUS_UPLOADS`) Durable Object and upload session boundaries.
- [E2E & Staging Deployment Guide](test/e2e/AGENTS.md) — Staging Cloudflare Worker deployment, secret sync, teardown, and opt-in `rclone` / live E2E tests.
- [WebDAV Behavior](docs/webdav-behavior.md) — Implemented WebDAV, TUS, and OAuth/OIDC protocol semantics and boundaries.
- [oCIS Compatibility Profile](docs/ocis-compatibility.md) — Client targets, personal-Space boundaries and acceptance status for Android, Desktop and Web.
- [Client Probe Report](docs/ocis-probe-report.md) — Target client probe evidence and remaining gates.
- [MockDrive Contract](test/support/mock-drive.md) — Verified Google Drive API behavior modeled by offline tests.
- [Implementation Backlog](todo.md) — Current tasks and release gates.
