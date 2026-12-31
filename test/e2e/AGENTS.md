# End-to-End Testing & Staging Deployment Guide

All tests under `test/e2e/` are **opt-in** and excluded from the default offline `pnpm test --run` / `pnpm check` suite.

## Choosing a test run

| Command | What runs |
| --- | --- |
| `pnpm check` | Type checks, lint and offline unit and Worker tests |
| `pnpm test:e2e` | Regular E2E cases with their existing fixture requirements and environment gates. The default Vitest filter excludes `slow`, even when all camera variables are set. |
| `pnpm test:e2e:slow` | Only cases tagged `slow`, subject to the same fixture requirements and environment gates. Currently this selects [background camera uploads](#background-camera-uploads). |

Use a controlled clock or a simulated event when that covers the behavior. Tag a case with `{ tags: ['slow'] }` when it must wait for a real device or external service to schedule work. Document the trigger, observed duration and timeout alongside its run command. A generous network timeout alone does not warrant the tag.

## E2E Suites

- **Offline `rclone` E2E** (`test/e2e/rclone.e2e.test.ts`, Miniflare + `MockDrive`):
  ```bash
  RCLONE_BIN=/path/to/rclone pnpm test:e2e test/e2e/rclone.e2e.test.ts
  ```
  - Requires exactly rclone `v1.76.0`. Missing binaries or a different version fail the selected suite.
  - Runs `vendor=other` and `vendor=infinitescale` against the same loopback `/webdav/` mount. Covers file operations, downloads and ranges, direct overwrites and incremental sync, authentication and quota, plus Infinite Scale mtime, SHA-1 and multi-chunk TUS. Infinite Scale sync uses `--checksum` to verify same-size content updates. The local HTTP fixture records requests and forwards them to Miniflare.
- **Live deployment E2E** (`test/e2e/live-deployment.e2e.test.ts`, real Cloudflare Workers + SQLite Durable Objects + Google Drive):
  - Skipped automatically unless `LIVE_WEBDAV_URL` is set.
- **Live `rclone` E2E** (`test/e2e/rclone-live.e2e.test.ts`, real deployment and Google Drive)
  - Enabled explicitly with `LIVE_RCLONE=1`. Requires `LIVE_WEBDAV_URL` in the environment and `RCLONE_BIN` pointing to exactly rclone `v1.76.0`.
  - Uses `vendor=infinitescale` under the configured generic `WEBDAV_PATH`, with the shared live sandbox credentials and optional `X-Dev-Gate` header. Validates downloaded TUS bytes, Drive SHA-1 and mtime. The live HTTP suite provides streaming `PUT` acceptance.

### Local ownCloud Web

Use Node.js, OpenSSL, tar and the project dependencies. Prepare the [pinned release](../../docs/owncloud-web.md#enable-web) once per checkout. On Linux, add `--with-deps` to the Playwright install command if Chromium system libraries are missing.

```bash
pnpm exec playwright install chromium --only-shell
pnpm run web:prepare
OWNCLOUD_WEB_DIST=dist/web pnpm test:e2e test/e2e/owncloud-web.e2e.test.ts --reporter=verbose
```

The [Playwright suite](../../docs/ocis-probe-report.md#playwright-files-acceptance) uses desktop Chromium on loopback with ephemeral keys, Miniflare Static Assets and MockDrive. It needs no Android device or staging credentials. It skips when `OWNCLOUD_WEB_DIST` is unset. The test advances the browser clock for token renewal and interrupts one PATCH to verify TUS recovery. It supplies a synthetic Drive search page at the outbound HTTP boundary. Keep callback URLs, headers and request bodies out of logs.

### Live ownCloud Web

Deploy [staging](#staging-worker-workflow) with Web assets, a dedicated Drive sandbox and Cloudflare Access protecting `/oauth/authorize`. Install the Playwright browser as above. The [Dev Container](../../.devcontainer/devcontainer.json) includes `cloudflared` after rebuild. Elsewhere, [install the CLI](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/) on the test host.

```bash
LIVE_OWNCLOUD_WEB=1 LIVE_WEBDAV_URL='https://<staging-host>' pnpm test:e2e test/e2e/owncloud-web-live.e2e.test.ts
```

1. The [Access fixture](fixtures/cloudflare-access.ts) runs [cloudflared access login](https://developers.cloudflare.com/cloudflare-one/tutorials/cli/) for the protected path. A valid cached session is reused. If prompted, leave the test running and open the link in the indicated `.dev.vars.web-login-*.txt` file in your browser. Sign in through Access. The file is private, ignored by Git and removed when login finishes. If the process is forcibly stopped, delete the temporary file. Keep its contents and the CLI's token cache private.
2. Playwright sends the Access user token only to the staging origin's `GET /oauth/authorize`. Each fresh browser context uses Web's OIDC flow and the deployed Worker's Bearer tokens. The file management case advances Chromium's clock and checks that Web uses a refreshed token on the next DAV request. Basic credentials are used only by the sandbox fixture for setup and cleanup.
3. Each context opens the temporary directory via its DAV permanent link. The fixture moves it to Trash after the run. The [live report](../../docs/ocis-probe-report.md#live-playwright-file-operations) explains why the search test waits for visible suggestions. Tear down staging immediately after verification.

If a recently recreated staging hostname fails to resolve, check DNS from inside the container. A cached negative answer can outlive the TTL of the new address records. Keep the deployment in place until the resolver sees the new address.

### Live ownCloud Android

Use a dedicated, unlocked Android device with USB debugging authorized and ownCloud 5.0.0 (`com.owncloud.android`) installed. Set `ANDROID_SERIAL` when more than one device is connected. The app must be able to reach the staging origin directly. It cannot add the fixture's `X-Dev-Gate` header.

For interactive setup in a trusted Codex workspace, the [project MCP configuration](../../.codex/config.toml) forwards the Dev Container's `ADB_SERVER_SOCKET` and selects the legacy Android driver. Reconnect Mobile MCP after changing this configuration. The test suite uses the same ADB bridge.

1. Deploy staging and sync secrets as described below. Keep the Access policy on `/oauth/authorize`.
2. If staging overrides `OIDC_CLIENTS`, include `owncloud-android`. In ownCloud, enter the HTTPS origin without the DAV path. Complete Access in the browser, accept the return to ownCloud and open the personal file list. Dismiss any first-run dialogs. The signed-in account and the Basic Auth fixture must see the same dedicated test account.
3. Leave the list at the top with the screen on. Run the following command without interacting with the phone.

```bash
LIVE_OWNCLOUD_ANDROID=1 LIVE_WEBDAV_URL=https://<staging-host> pnpm test:e2e test/e2e/owncloud-android.e2e.test.ts
```

The suite uses ADB and UI Automator. The large-file case generates a 12 MiB MediaStore file by default in Downloads, shares it through the app, compares the downloaded SHA-256 to the phone copy and removes the generated file. Set `LIVE_CHUNKING_MB=105` to exercise an upload beyond a 100 MB ingress limit. The device needs enough space for the file and the ownCloud cache. The `ACTION_SEND` case shares generated text into the sandbox through the personal Space picker, then reads the uploaded file back over WebDAV. The file-viewer case creates a folder in ownCloud, writes a text file there through the generic WebDAV mount and checks the Android text viewer before and after a same-length overwrite. If the first tap after replacement opens details or an empty view, it returns to the list and opens the file once more. See the [device report](../../docs/ocis-probe-report.md#owncloud-android-500-on-android-12-2026-12-18) for the observed limitation. Teardown trashes the sandbox. Sign out of the temporary account and tear down staging after verification.

### Background camera uploads

**Slow, opt-in.** The last automated run took 12 minutes 53 seconds. Android schedules the installed app's folder scan on a 15-minute cycle. Mocking the Vitest clock cannot trigger it. Allow up to 30 minutes for the files to appear and 32 minutes for the test case, plus suite setup and teardown. The test continues as soon as both files are visible. A filename or `-t` filter on the regular command still excludes this case.

On the dedicated phone, create an empty folder such as `DCIM/OCtest`. Create a separate top-level staging folder such as `OCmedia`. In ownCloud settings, enable automatic picture and video uploads for the staging account. For both media types, choose that local folder with the system picker, keep the originals and select the same remote folder. Leave settings so Android schedules the worker. Never select a folder containing personal media.

With FFmpeg (including libx264) installed on the workstation, run the camera case separately from the personal file list. It generates a JPEG and an MP4, puts ownCloud in the background and pushes the files into the chosen folder. It checks DAV visibility every 30 seconds for up to two 15-minute scan periods, verifies both downloads against the source hashes and opens the uploads tab to check the two success rows. Cleanup removes only the generated files. After the test, turn off both automatic uploads and remove the test folders before signing out.

Leave the screen unlocked and avoid opening ownCloud during the run. Record the device's background activity policy. If the OS freezes ownCloud, the transfer list may show a failure even after Drive accepted the bytes. See the [PFVM10 observations](../../docs/probes/2026-12-23/android/README.md#automatic-photo-and-video-uploads).

```bash
LIVE_OWNCLOUD_ANDROID=1 LIVE_WEBDAV_URL=https://<staging-host> LIVE_ANDROID_CAMERA_DIR=OCtest LIVE_ANDROID_CAMERA_TARGET=OCmedia pnpm test:e2e:slow test/e2e/owncloud-android.e2e.test.ts
```

---

## Staging Worker Workflow

### 1. Local Config & Security Boundaries

- Copy `wrangler.staging.example.jsonc` to `wrangler.staging.jsonc` (gitignored) and set your staging custom domain. For [Web staging](../../docs/owncloud-web.md#enable-web), copy the optional `build` and `assets` settings from `wrangler.jsonc` into that local file. Never commit `wrangler.staging.jsonc`, `.env`, personal hostnames, or secrets, and never print secret values in terminal output or logs.
- Keep `"workers_dev": false` and `"preview_urls": false` in `wrangler.staging.jsonc` so all staging traffic is forced through your custom domain and its Cloudflare Edge WAF gate (e.g. requiring the `X-Dev-Gate` header from `.env`).
- **Google Drive sandbox isolation**:
  - Use a dedicated test Google account. All authenticated users can access the account's supported Drive items, including shared files. The fixture creates a temporary directory to organize and clean up its own test files. That directory does not constrain the Worker's access.

### 2. Deploy, Test, and Tear Down

```bash
# 1. Deploy the isolated staging Worker with the SQLite DO bindings and migrations from wrangler.staging.example.jsonc
pnpm exec wrangler deploy -c wrangler.staging.jsonc

# 2. Sync allowlisted runtime bindings from .env (excludes X_DEV_GATE; Worker validates config at runtime)
node scripts/sync-staging-secrets.mjs

# 3. Run live E2E tests (default: 12 MiB each for streaming PUT, TUS and sequential Chunking NG replacement)
LIVE_WEBDAV_URL=https://<staging-host> pnpm test:e2e test/e2e/live-deployment.e2e.test.ts

# Optional: large-payload / isolate-memory acceptance (e.g. OC-06 / OC-10)
LIVE_WEBDAV_URL=https://<staging-host> LIVE_PUT_MB=95 LIVE_TUS_MB=105 LIVE_TUS_CHUNK_MB=10 pnpm test:e2e test/e2e/live-deployment.e2e.test.ts

# Optional: real rclone TUS upload and Drive metadata (default 12 MiB)
LIVE_RCLONE=1 LIVE_WEBDAV_URL=https://<staging-host> RCLONE_BIN=/path/to/rclone pnpm test:e2e test/e2e/rclone-live.e2e.test.ts

# Optional OC-10: set the confirmed deployment ingress limit in MiB.
# The payload defaults to that limit plus 10 MiB.
LIVE_RCLONE=1 LIVE_WEBDAV_URL=https://<staging-host> RCLONE_BIN=/path/to/rclone LIVE_RCLONE_INGRESS_MB=100 pnpm test:e2e test/e2e/rclone-live.e2e.test.ts

# 4. Tear down staging immediately after verification (unless explicitly asked to keep it running)
pnpm exec wrangler delete -c wrangler.staging.jsonc --force
```

[The secret sync script](../../scripts/sync-staging-secrets.mjs) uploads only nonempty allowlisted bindings. Run `node scripts/sync-staging-secrets.mjs --help` to list eligible keys or use `--dry-run` to see which keys would be uploaded.

---

## Writing Live E2E Tests & Fixtures

- **Reuse the sandbox fixture**: import `createLiveSandbox`, `loadLiveConfig`, `deterministicBytes`, and `sha256Hex` from `test/e2e/fixtures/live-sandbox.ts`.
  - `createLiveSandbox()` creates an isolated `e2e-sandbox-<timestamp>-<rand>/` folder under `WEBDAV_PATH` via `MKCOL` and exposes `putStream()`, `getAndHash()`, `chunkedUpload()`, `tusUpload()`, `request()`, and `cleanup()`.
  - Create one suite-level sandbox in `beforeAll` and always call `await sandbox?.cleanup()` in `afterAll` (moves the temporary folder to Google Drive Trash).
- **Gate opt-in execution**: wrap live HTTP suites in `describe.skipIf(!process.env.LIVE_WEBDAV_URL)`. Live rclone additionally requires `LIVE_RCLONE=1` and fails setup if the target URL or pinned binary is missing.
- **Keep scope focused on our system**: test real Worker + Durable Object + Google Drive integration contracts (streaming memory behavior, TUS chunk persistence, Drive v3 ETags/revisions/range reads, Drive metadata/listing consistency). Do **not** add tests for Cloudflare platform behavior (e.g. Edge WAF `403` rules or plan-level `413` ingress limits) or duplicate unit/mocked assertions already covered in `test/worker/`.

### Environment Variables

| Variable | Source / Default | Purpose |
| --- | --- | --- |
| `LIVE_WEBDAV_URL` | Required (env or `.env`) | Target HTTPS origin; gates live E2E execution |
| `WEBDAV_PATH` | `.env` or env / `/webdav/` | Mounted generic WebDAV base path |
| `USERS` | `.env` or env | JSON map of WebDAV credentials (uses first entry by default) |
| `LIVE_WEBDAV_USER` / `LIVE_WEBDAV_PASS` | Optional override | Overrides `USERS` credentials for Basic Auth |
| `X_DEV_GATE` | Optional (`.env` or env) | Sent as `X-Dev-Gate` header when present to pass Edge WAF |
| `LIVE_PUT_MB` | `12` | Streaming resumable `PUT` payload size in MiB |
| `LIVE_CHUNKING_MB` | `12` | Sequential Android-style DAV replacement size in MiB, above 10,240,000 bytes |
| `LIVE_TUS_MB` | `12` | Total TUS multi-chunk upload size in MiB |
| `LIVE_TUS_CHUNK_MB` | `4` | Per-`PATCH` TUS chunk size in MiB |
| `RCLONE_BIN` | Required for selected rclone suites | Path to an exact rclone `v1.76.0` binary |
| `LIVE_OWNCLOUD_WEB` | unset (`1` to enable) | Run desktop Chromium with cloudflared user login against staging |
| `LIVE_OWNCLOUD_ANDROID` | unset (`1` to enable) | Run the installed Android app against the live sandbox |
| `LIVE_ANDROID_CAMERA_DIR` | unset (camera case skipped) | Dedicated local directory name under DCIM for `test:e2e:slow`, using letters, digits, hyphens or underscores |
| `LIVE_ANDROID_CAMERA_TARGET` | Required for the camera case | Dedicated top-level staging folder name with the same character restrictions |
| `FFMPEG_BIN` | `ffmpeg` | Workstation FFmpeg executable for generating camera samples |
| `LIVE_RCLONE` | unset (`1` to enable) | Explicitly enables the live rclone suite |
| `LIVE_RCLONE_MB` | `12`, or `LIVE_RCLONE_INGRESS_MB + 10` | Live rclone payload size in MiB, required to exceed 10 MiB and any supplied ingress limit |
| `LIVE_RCLONE_INGRESS_MB` | Optional | Confirmed deployed per-request ingress limit in MiB, used to validate payload size for OC-10 |
| `LIVE_KEEP_SANDBOX` | unset (`1` to keep) | Skip `afterAll` Drive Trash deletion when debugging |
