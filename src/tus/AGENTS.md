# TUS Upload Guide

- **Durable Object (`TUS_UPLOADS`)**: `TusUpload` (`src/tus/upload-do.ts`, SQLite migration `v1-tus`) stores TUS upload session state and serializes chunk flushing. Follow the [shared registration guide](../AGENTS.md) for binding and migration changes.
- **Session boundaries**: Never expose or log Google Drive resumable upload URLs (`Location` must remain Worker-scoped), and keep session ownership isolated per authenticated principal (`basic:<username>` / `oidc:<sub>`).
