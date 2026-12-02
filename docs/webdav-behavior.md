# WebDAV behavior

## Routing and mount path

- Generic WebDAV is mounted at `WEBDAV_PATH` (default `/webdav/`), alongside unified oCIS WebDAV mounts at `/dav/spaces/<spaceId>/`, `/remote.php/webdav/`, and `/remote.php/dav/files/<username>/` backed by the same Drive/WebDAV handler. Requests to `<basePath without trailing slash>` redirect (`301`) to `<basePath>`; oCIS mounts accept requests with or without a trailing slash (`OPTIONS /remote.php/webdav` and `/remote.php/webdav/` return `204` discovery headers). Requests outside configured or matching mounts return `404 Not Found`.
- In `/dav/spaces/<spaceId>/`, `<spaceId>` must match `personal$<rootId>` (treating literal `$` and `%24` identically, rejecting double-encoded `%2524` or unknown space IDs with `404`, and emitting literal `$` in response `<D:href>` and TUS `Location` headers). In `/remote.php/dav/files/<username>/`, `<username>` must match the authenticated principal (`id`, `email`, or OIDC `sub`).
- Each path segment is decoded once; encoded traversal (`.`/`..`), encoded separators (`/`/`\`), control characters, and malformed percent-encoding return `400`. `MOVE`/`COPY` `Destination` headers outside the active mount return `403`, and cross-origin `Destination` headers return `502`.
- To avoid shadowing oCIS endpoints, `WEBDAV_PATH` cannot be `/`, contain query/fragment/dot/empty/percent-encoded/whitespace segments, or overlap reserved oCIS prefixes (`/dav/spaces/`, `/remote.php/`, `/ocs/`, `/graph/`, `/oauth/`, `/status.php`, `/.well-known/`), including `/dav/` (which overlaps `/dav/spaces/`). Misconfigured `WEBDAV_PATH` values fail closed with `500`.

## Authentication and OAuth/OIDC

- **WebDAV authentication & activation**: WebDAV supports HTTP Basic authentication against `USERS` and Bearer token authentication when Cloudflare Access OIDC is configured. Without OIDC configured, missing or empty `USERS` fails closed with `500`. Setting any of `CF_ACCESS_AUD`, `CF_ACCESS_TEAM_DOMAIN`, `OIDC_SIGNING_KEY`, or `OIDC_SIGNING_KID` auto-activates OIDC; partial or invalid configuration (including non-`https://` `CF_ACCESS_TEAM_DOMAIN` or `PUBLIC_ORIGIN`) fails closed with `500`. When OIDC is active, `USERS` becomes optional (omitting it runs Bearer-only mode). All OAuth/OIDC endpoints require HTTPS.
- **Shared Drive view & principal isolation**: Basic (`basic:<username>`) and Bearer (`oidc:<sub>`) principals share the configured Google Drive `ROOT_ID` view while keeping OAuth tokens and TUS upload session ownership isolated per authenticated principal.
- **Cloudflare Access boundary**: Cloudflare Access must protect **only** `/oauth/authorize`; `/.well-known/*`, `/oauth/token`, `/oauth/userinfo`, `/oauth/jwks`, `/oauth/revoke`, and WebDAV paths must bypass Access so non-browser clients are not redirected.
- **Discovery & JWKS**:
  - `GET` and `HEAD` on `/.well-known/webfinger` return `404 Not Found` (`405` for other methods) in this single-instance Worker profile while keeping `/.well-known/` reserved.
  - `GET` and `HEAD` on `/.well-known/openid-configuration` return the issuer and `/oauth/*` endpoints resolved from `PUBLIC_ORIGIN` (or the incoming HTTPS request origin), advertising `response_types_supported: ["code"]`, `grant_types_supported: ["authorization_code", "refresh_token"]`, `code_challenge_methods_supported: ["S256"]`, `id_token_signing_alg_values_supported: ["RS256"]`, `token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"]`, and omitting `registration_endpoint`.
  - `GET` and `HEAD` on `/oauth/jwks` publish the public RSA JWK derived from `OIDC_SIGNING_KEY` (which accepts PKCS#8 PEM with literal or `\n`-escaped newlines, base64-encoded PKCS#8 DER/PEM, or private RSA JWK JSON; uses explicit `OIDC_SIGNING_KID` or its RFC 7638 JWK thumbprint `kid`) and never expose private key material.
- **Authorization (`/oauth/authorize`)**: Accepts `GET` only and requires a valid `Cf-Access-Jwt-Assertion` header verified against `CF_ACCESS_AUD` and `${CF_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs` (JWKS cached in-isolate with key-rotation refresh). Enforces PKCE `S256` and allowlisted clients/redirects (ownCloud Desktop confidential client with loopback `http://127.0.0.1:<port>` or `http://localhost:<port>`; OpenCloud Android public client `OpenCloudAndroid` with exact `oc://android.opencloud.eu`), records a short-lived single-use authorization code in `AuthStore`, and redirects (`302`) with `code` and original `state`.
- **Token, UserInfo, and Revocation**:
  - `POST /oauth/token` supports `authorization_code` (atomic single-use code consumption, PKCE `S256` verification, exact `redirect_uri` check) and reusable `refresh_token` grants, authenticates clients via `client_secret_basic`, `client_secret_post`, or `none` (public clients), and returns opaque `access_token` (`expires_in: 3600`), `refresh_token`, and an `RS256`-signed `id_token` (`sub`, `preferred_username`, `email`, `name`, optional `nonce`).
  - `GET /oauth/userinfo` returns `sub`, `preferred_username`, `email`, and `name` for a valid Bearer access token (`401` with a `Bearer` challenge otherwise).
  - `POST /oauth/revoke` implements RFC 7009 revocation for access and refresh tokens (revoking a refresh token cascades to access tokens issued from it; unknown tokens return `200`).

## oCIS bootstrap discovery, OCS, and personal Space

- **Bootstrap status (`GET` / `HEAD /status.php`)**: Serves unauthenticated `200` JSON (`Cache-Control: no-store`, no redirects) with the tested compatibility profile (`installed: true`, `maintenance: false`, `version: "10.11.0.0"`, `productversion: "8.2.3"`), independent of `package.json`.
- **OCS v1/v2 (`/ocs/{v1,v2}.php/cloud/user`, `/ocs/{v1,v2}.php/cloud/capabilities`)**: Requires Basic or Bearer authentication (`401` challenges prefer `Bearer` when OIDC is enabled), honors `format=json|xml` or `Accept` negotiation (defaulting to XML), and sets `Ocs-Api-Version: 1` (`meta.statuscode: 100`) or `2` (`200`). Capabilities advertise `core.pollinterval: 30000`, `core.webdav-root: "webdav"`, lowercase `checksums` (`sha1`, `md5`, `sha256`, preferred `sha1`), `files.tus_support.max_chunk_size: 10485760`, `spaces.version: "1.0.0"` (`enabled: true`, `projects: false`), `ocs.data.version`, and explicit `false` flags for `files_sharing.api_enabled`, `files_sharing.public.enabled`, and `files_sharing.user.profile_picture`, omitting unimplemented `notifications`, lock capabilities, `archivers`, and `app_providers`.
- **`/remote.php/*` discovery probes**: Unauthenticated requests to `/remote.php/webdav/*` and `/remote.php/dav/files/*` return `401` with `Bearer` challenges when OIDC is enabled. Authenticated `OPTIONS /remote.php/webdav` (with or without trailing `/`) returns `204` (`DAV: 1`, TUS discovery headers, without `LOCK`/`UNLOCK`/non-TUS `PATCH`); `/remote.php/dav/files/<username>/*` routes into the shared Drive/WebDAV handler (returning `404` on nonexistent paths such as `/Personal/` so Cyberduck falls back to OCS/Graph discovery, and `400` on invalid path encoding).
- **Personal Space (`GET` / `HEAD /graph/v1.0/me/drives`)**: Authenticates Basic or Bearer principals against the shared `ROOT_ID` folder and returns a single `personal` drive (`id === root.id === "personal$<encodedRootId>"`), matching top-level `eTag` and `root.eTag`, `root.webDavUrl` (`<origin>/dav/spaces/personal$<encodedRootId>` using `PUBLIC_ORIGIN` or the HTTPS request origin with literal `$` and no trailing slash), no `owner` field (`15A`), and `BigInt`-exact `quota` integers (`total`, `used`, `remaining`, `state`) omitted whenever Drive lacks a finite limit or complete fields.

## Locking

- WebDAV locking is not supported. `OPTIONS` advertises `DAV: 1` (not Class 2) and omits `LOCK`/`UNLOCK` from `Allow`. `PROPFIND` returns an empty `<D:supportedlock/>` element for files and collections.
- Authenticated `LOCK` (including refresh) and `UNLOCK` requests return **501 Not Implemented** without issuing a lock token, creating a resource, or calling Google Drive.
- Clients must operate without locks; there is no lock-based protection against concurrent overwrites.

## Properties (PROPFIND / PROPPATCH)

- `OPTIONS` includes `PROPPATCH`. `PROPFIND` supports `Depth: 0` and `Depth: 1` (default), rejecting `Depth: infinity` with `403` (`<D:propfind-finite-depth/>`) and other invalid `Depth` headers with `400`. It supports an empty body / `allprop`, `propname`, selected `prop`, and `allprop` with `include`, returning `Content-Type: application/xml; charset=utf-8`. Unknown requested properties receive a separate `404` propstat unless `Prefer: return=minimal` is sent, in which case `404` propstats are omitted (emitting an empty `200 OK` propstat when all requested properties are missing) with `Preference-Applied: return=minimal`. Dead properties are included in listings and can be read back after setting them.
- `PROPPATCH` processes `set` / `remove` operations in document order. Property identity is the expanded name (namespace URI plus local name), not the prefix. Dead properties retain XML child elements, attributes, mixed text, significant whitespace, in-scope namespace bindings, and inherited `xml:lang` / `xml:space`. Empty values are distinct from absent properties; removing an absent dead property succeeds. UTF-8 XML is limited to 64 KiB and 128 nesting levels; malformed XML and DTD/entity declarations are rejected before writing.
- `DAV:displayname` is a writable text property stored alongside dead properties. It does **not** rename the Drive file or change its URL; `REMOVE` stores a small tombstone so subsequent `PROPFIND` reports `displayname` absent instead of falling back to the Drive filename, and `SET` makes it visible again. `MOVE` preserves dead properties (including this tombstone) and `COPY` explicitly passes `appProperties` to Drive, since Drive's copy endpoint does not inherit `appProperties` automatically.
- `PROPFIND` sets `getetag` from Drive ID and `headRevisionId` (`"<id>-<headRevisionId>"`, falling back to `version` when `headRevisionId` is absent, and omitting `getetag` if neither exists), matching the strong `ETag` returned by `GET` and `HEAD`. Content writes change `headRevisionId` and advance `version`, whereas `appProperties` and metadata-only updates advance `version` without changing `headRevisionId`.
- `PROPFIND` emits oCIS live properties (`http://owncloud.org/ns`): `oc:id` and `oc:fileid` (stable Drive ID), `oc:spaceid` (`personal$<rootId>`), `oc:file-parent` (omitted on the Space root so parent IDs outside `ROOT_ID` are never exposed), `oc:name`, `oc:permissions` (`RDNVCK` on writable folders, `RDNVW` on writable files, `R` when read-only), `oc:size` (`0` on folders without `DAV:getcontentlength`), `oc:has-preview` (`"1"` when Drive provides a usable `https://` `thumbnailLink` on a visible non-folder file, else `"0"`), and `oc:checksums` (`<oc:checksums><oc:checksum>...</oc:checksum></oc:checksums>` dynamically computed on non-folder files from Drive's real `sha1Checksum`, `md5Checksum`, and `sha256Checksum` fields, and omitted on folders or files without Drive digests). Live `oc:*` properties reject `PROPPATCH` with `403` `cannot-modify-protected-property` (except `oc:checksums`, which is silently ignored as a `200` no-op).
- Quota integers (`quota-used-bytes` and `quota-available-bytes`, returned on `Depth: 0` root `PROPFIND`) are computed with `BigInt` without JavaScript floating-point rounding. If Drive does not report a finite quota limit, `quota-available-bytes` is absent (explicitly requesting it returns `404` in multistatus), not `0` or `NaN`. Exhausted finite quotas report `0` available bytes.

### Drive-backed live properties

Use the project namespace `urn:google:drive` for native Drive extensions (for example, `<G:description xmlns:G="urn:google:drive">Notes</G:description>`). These update real Drive metadata:

| Property | Write value / behavior |
| --- | --- |
| `DAV:getlastmodified` | HTTP-date (`Mon, 16 Nov 2026 08:00:00 GMT`); updates Drive `modifiedTime` |
| `DAV:lastmodified` | Integer Unix seconds (ownCloud/rclone write alias); updates Drive `modifiedTime` (not saved as a dead property) |
| `G:modifiedTime` | RFC 3339 timestamp; updates Drive `modifiedTime` |
| `G:description` | Text description |
| `G:starred` | `true` / `false` (also `1` / `0`) |
| `G:folderColorRgb` | `#rrggbb` on folders; Drive quantizes to its nearest supported palette color |

Present native live properties cannot be removed (`409`): set an empty description or `starred=false` to clear those values. Removing an already absent optional native property succeeds as a no-op without calling `files.update`.

`DAV:creationdate` / `G:createdTime` are read-only, as are `getcontentlength`, `getcontenttype`, `getetag`, `resourcetype`, `supportedlock`, `lockdiscovery`, `quota-used-bytes`, `quota-available-bytes`, and unsupported `urn:google:drive` names. Metadata-only updates do not change an existing binary file's MIME type; use file-content operations for content and `MOVE` for renaming.

Writes (`set` or `remove`) to `{http://owncloud.org/ns}checksums` in `PROPPATCH` (such as `rclone` batching `oc:checksums` with `DAV:lastmodified`) are silently ignored as a `200` no-op without persisting client digests to `appProperties` (still returning `424 Failed Dependency` if another property in the batch fails).

Property semantics follow [RFC 4918](https://www.rfc-editor.org/rfc/rfc4918.html); backend limits follow [Drive custom properties](https://developers.google.com/workspace/drive/api/guides/properties).

### Storage and failure semantics

- Dead properties are stored on the resource in OAuth-client-private Drive `appProperties` under reserved keys `wdp00` through `wdp29`. Keep the same OAuth application to read them, and do not edit those keys directly. Unrelated `appProperties` are preserved; corrupt stored `wdp*` data fails with `500` rather than being overwritten.
- Drive permits 30 private properties per application per file, each at most 124 UTF-8 bytes for key plus value. Each 5-byte chunk key leaves 119 payload bytes: at most 3,570 bytes **including the versioned JSON/XML wrapper**, and less if other `appProperties` occupy slots (Drive also enforces an aggregate 100-property limit across applications). Exceeding capacity returns `507` without applying any updates in the batch.
- All operations are parsed and validated before a single `files.update` `PATCH`. Invalid values receive `409`, protected writes receive `403` with `cannot-modify-protected-property`, and sibling properties in a rejected batch receive `424`. Missing resources receive `404`. Inspect per-property statuses inside the `207` multistatus response.
- The single Drive `PATCH` is the atomic boundary for one request, not a cross-request transaction or lock; concurrent read-modify-write requests can overwrite each other. A lost `PATCH` response returns `502` without retry or rollback.
- Property writes invalidate the current isolate's metadata and parent directory caches before returning.
- Dead-property writes advance Drive's `modifiedTime` unless the same `PATCH` explicitly sets `modifiedTime`. Folder colors and timestamp precision may be normalized by Drive; read-back reflects Drive's stored values.

## PUT uploads

- `PUT` validates `Content-Length` as a nonnegative safe integer (`400` for negative, non-numeric, fractional, empty, or unsafe values) and rejects bodies whose byte count does not match `Content-Length` with `400` before committing (returning `502` if the incoming stream errors). Overwriting an existing collection (with or without a trailing slash) is rejected with `405 Method Not Allowed` without mutating Drive.
- `PUT` supports `X-OC-Mtime` (integer or fractional Unix seconds), strong `If-Match` preconditions (`412 Precondition Failed` on mismatch), and optional whole-file `OC-Checksum` (`SHA1:<hex>`, `MD5:<hex>`, or `SHA256:<hex>`, rejecting mismatches with `400`, trashing newly created mismatched files, and leaving overwritten files recoverable via Drive Revisions). Completed responses include `ETag`, `OC-FileID`, and `OC-Perm: RDNVW`.
- `PUT` with a known `Content-Length` streams files `<= 5 MiB` via `uploadType=media` (overwrite) or `uploadType=multipart` (new). Empty uploads (`Content-Length: 0` or no body) create an empty file or truncate an existing file via `uploadType=media` and validate `OC-Checksum` against empty-input digest constants.
- `PUT` without `Content-Length` and `PUT` with `Content-Length > 5 MiB` both stream through Drive resumable uploads (`putResumable`) instead of buffering the entire body. The uploader buffers at most one 10 MiB chunk plus one read lookahead to detect EOF (including exact 10 MiB boundaries), forwards upstream `init`/chunk `4xx`/`5xx` statuses (`502` if `Location` is missing), verifies each intermediate `308` status and `Range` header, and requires `200`/`201` on the final chunk before verifying `OC-Checksum`, invalidating caches, or returning success. Streaming reduces Worker memory usage but does not bypass Cloudflare's per-request ingress limit.
- Creating collections (`MKCOL`) or uploading files (`PUT`) requires the immediate parent collection to exist as a folder; missing or non-folder parents return `409 Conflict` per RFC 4918 rather than auto-creating intermediate directories.
- Uploads do not automatically retry or roll back on error; an ambiguous network/upstream failure can follow a committed write, so inspect the destination before retrying.

## TUS and rclone uploads

TUS is a separate resumable-upload protocol outside WebDAV; an ordinary WebDAV `PUT` receiving `413` will not automatically retry with TUS.

The server implements TUS 1.0 core with `creation`, `creation-with-upload`, and `checksum` extensions (`Tus-Extension: creation,creation-with-upload,checksum`, `Tus-Checksum-Algorithm: sha1,md5,sha256`, omitting `termination`/`expiration`, while OCS `files.tus_support.extension` remains `"creation,creation-with-upload"`). Unsupported `Tus-Resumable` versions return `412`; TUS `HEAD` tolerates an omitted `Tus-Resumable` header for Desktop journal resume while still returning `412` on non-empty unsupported versions.

- **Creation, paths, and metadata (`14A`)**: Creation accepts `Upload-Length` (rejecting `Upload-Defer-Length` with `400`), optional initial `POST` payload (`creation-with-upload`, up to a 16 MiB per-request ceiling independent of the 10 MiB OCS `max_chunk_size`), optional `X-OC-Mtime`, optional `OC-Checksum`, optional `If-Match` (`412` on mismatch), and `Upload-Metadata`. Core metadata keys (`filename`, `mtime`, `checksum`) are strictly validated (accepting Desktop relative subpaths and Android basenames, and integer/fractional Unix `mtime`); trailing commas and plaintext `filetype` (e.g., Cyberduck 9.6.0) are tolerated with invalid `filetype` values falling back to `application/octet-stream`, and unknown metadata keys are ignored without Base64 validation. Missing or non-folder parent collections return `409 Conflict`, and overwriting a folder returns `409`.
- **Per-chunk and whole-file checksums**: Data-bearing `POST` and `PATCH` requests carrying `Upload-Checksum` (`sha1`/`md5`/`sha256` in Base64 or hex) are verified via native Web Crypto before persisting or flushing to Drive (`460` on mismatch). Whole-file `checksum` metadata and `OC-Checksum` are verified against Drive's returned `md5Checksum`/`sha1Checksum`/`sha256Checksum` upon completion (or empty-input digest constants for zero-byte uploads); on mismatch (`460`), newly created files are moved to Drive Trash while overwritten files remain recoverable via Drive Revisions.
- **Durable Object flushing (`5A`) and immediate cleanup (`13B`)**: Zero-byte `POST` and single-shot `creation-with-upload` (`POST` carrying the entire file) complete directly without creating a Durable Object and return `Upload-Offset`, `ETag`, `OC-FileID`, and `OC-Perm`. Multi-request sessions serialize through `TusUpload` (`TUS_UPLOADS`): `PATCH` requests (accepted only on `<basePath>tus_uploads/<sessionId>`, up to 16 MiB per request) flush `<= 10 MiB` (`10,485,760` B) 256 KiB-aligned blocks directly to Drive and persist only the `< 256 KiB` unaligned `tail` and an `inflight` marker in SQLite. If a flush is interrupted while `inflight` is set, recovery queries Drive via `bytes */<total>`, preserving `tail` if Drive accepted nothing new or advancing `offset`/`driveOffset` to Drive's real range. Upon completion, DO state and its 24-hour orphan-cleanup alarm are deleted immediately (`deleteAll()` + `deleteAlarm()`), so subsequent `HEAD`/`PATCH` requests return `404` without `Upload-Offset`. Sessions are scoped to the authenticated principal (`basic:<username>` or `oidc:<sub>`).

For rclone, configure its WebDAV remote with `vendor = infinitescale` to use TUS:

```ini
[worker]
type = webdav
url = https://YOUR-WORKER/webdav/
vendor = infinitescale
user = YOUR-WEBDAV-USER
pass = YOUR-RCLONE-OBSCURED-PASSWORD
```

Use `rclone config` to obscure the password and `rclone copy /path/to/file worker:`. Each TUS chunk sent by rclone must fit the deployment's ingress limit (in rclone v1.76.0, `vendor = infinitescale` sends 10 MiB chunks, does not resume failed TUS sessions, and sets `filename` from the source basename—so use `copy` and rename afterward rather than `copyto`).

### Reproducing the local rclone check

An opt-in test runs an installed `rclone` binary against a local Worker with SQLite Durable Objects, `MockDrive`, and a simulated 12 MiB ingress cap:

```bash
RCLONE_BIN=/path/to/rclone pnpm test:e2e
```

Verified with rclone v1.76.0: uploading a 26,214,523-byte file produced `PATCH` bodies of 10,485,760, 10,485,760, and 5,243,003 bytes (matching SHA-256 and `mtime`), while an oversized single `PUT` received `413`.

## File downloads and validators

- `GET` on a collection returns `405 Method Not Allowed` with an `Allow` header; HTML directory listings are not served.
- File `GET` uses Drive **v3** exclusively (no Drive v2 endpoints). It prefers immutable revision downloads from `GET /drive/v3/files/{id}/revisions/{headRevisionId}?alt=media` and falls back to `GET /drive/v3/files/{id}?supportsAllDrives=true&alt=media` when `headRevisionId` is absent, or when the revision endpoint returns `403` (excluding `cannotDownloadAbusiveFile`, such as read-only shared items) or `404` (purged revision, after invalidating cached metadata). Images with `thumbnailLink` download their original bytes rather than a preview CDN, and the legacy `param` query parameter is ignored. `?abuse=true` redirects (`302`) when Drive rejects abusive downloads unless already set.
- `GET`, `HEAD`, and `PROPFIND` emit the unified strong validator `"<id>-<headRevisionId>"` (falling back to `version` when `headRevisionId` is absent, and omitting `ETag` / `getetag` if neither exists). `HEAD` omits `ETag` on collections while returning `Content-Length`, `Content-Type`, `Last-Modified` (falling back to current UTC time if `modifiedTime` is null), `Accept-Ranges: bytes`, and `ETag` on files when available.
- `HEAD`, whole-file `GET` (without `Range`), and conditional `Range` + `If-Range` requests bypass the short file leaf cache (while still reusing cached parent folder IDs) to fetch live metadata and refresh the short file cache. Plain `Range` `GET` requests (without `If-Range`) use the 30-second file metadata cache for low-latency immutable revision reads without extra Drive metadata lookups.
- Ordinary `Range` requests are forwarded to Drive (returning `206` or `416` with `Content-Range` intact alongside `Accept-Ranges: bytes` and `ETag`). Because Drive ignores `If-Range` on `alt=media`, when a client supplies both `Range` and `If-Range`, the worker resolves live metadata for the path (reusing cached parent folder IDs and evicting stale leaf entries if gone):
  - If `If-Range` is a strong tag matching the live unified `ETag`, the worker forwards the `Range` request against the live revision (`206` or `416`).
  - On mismatch, weak tag, or HTTP-date `If-Range`, the worker clears `Range` and performs a full `GET` (`200`) of the latest revision directly.

### Android previews (`?preview=1`)

- Authenticated `GET` requests carrying `preview=1` across generic and oCIS mounts proxy Drive's `thumbnailLink` server-side without redirecting to or exposing Google URLs, cookies, or upstream tokens; `GET` without `preview=1` (including `preview=0` or legacy `?param=...`) continues to serve original file bytes.
- Optional query parameters `x` and `y` must be positive integers up to `4096`, and `c` accepts a cache validator hint up to 512 non-control characters (`400` on invalid parameters before querying Drive). A non-empty `c` mismatching the cached file's `ETag` (ignoring outer quotes) bypasses the 30-second file leaf metadata cache to fetch live Drive metadata.
- Returns `404` for missing files, folders, hidden Workspace documents, and files without a valid `https://` `thumbnailLink` (rather than falling back to original file bytes). Because Drive's pre-signed `/drive-storage/` thumbnail URLs work unauthenticated, thumbnails are currently fetched without a Google OAuth `Bearer` header and follow up to 2 trusted Google HTTPS redirects server-side without automatic metadata/token retry loops.
- `If-None-Match` (`304`) short-circuits against metadata validators (`ETag: "preview-<id>-<validator>"`, `Cache-Control: private, max-age=300`, `Vary: Authorization`, `X-Content-Type-Options: nosniff`) before requesting the thumbnail URL. Upstream `200` `image/*` responses (excluding `image/svg+xml`) are streamed directly without buffering in Worker heap or imposing a Worker byte cap; upstream `404`/`410` map to `404`, `429` maps to `429` (preserving safe `Retry-After`), and other upstream or validation failures map to `502` (mapping upstream `401` to `502` so clients do not mistake a thumbnail failure for an expired WebDAV session).

## MOVE / COPY replacement

- `Overwrite: F` rejects an existing destination with `412`. Otherwise, successful replacement returns `204` and creating a new destination returns `201` (`MOVE` to a new destination also sets `Location`).
- `MOVE` trashes the previous destination, then renames/moves the source by ID. File `COPY` to a new destination uses a single copy request, while overwriting `COPY` stages a uniquely named `.webdav-copy-<UUID>` copy in the destination folder, trashes the previous destination, then renames the staged copy to its final name.
- Folder `COPY` follows RFC 4918 `Depth`: `Depth: 0` creates a shallow folder shell with copied metadata and properties (`description`, `starred`, `modifiedTime`, `folderColorRgb`, `appProperties` dead properties and `DAV:displayname` tombstone) without copying descendants. `Depth: infinity` (or omitted `Depth`) stages a `.webdav-copy-<UUID>` folder and copies visible descendants level-by-level (BFS) via Drive v3 Batch (`POST /batch/drive/v3`, up to 100 calls per batch, bounded at 1,000 items / 40 batches, with up to 2 lightweight retries on transient `429`/`5xx` sub-items, skipping hidden Google Workspace docs/Shortcuts) before trashing any existing target and publishing by rename. Invalid `Depth` headers return `400`, and exceeding item or batch limits returns `413`.
- Overlapping path trees, same-ID targets, and `/` endpoints are rejected (`403`) before any mutation; missing or non-folder destination parents return `409`.
- Replacement never permanently deletes the previous destination. If staging/copying fails, destination trashing fails, or the final publish rename fails with a definitive `4xx` (other than `408`), the worker attempts to trash the unpublished `.webdav-copy-<UUID>` stage (`trashed: true`, best-effort) and (after destination trashing) restore the trashed destination (`trashed: false`), returning a single error status. Restoring a replaced folder also restores descendants that had been explicitly trashed prior to replacement.
- When copying a descendant fails, the worker aborts the staged folder `COPY` and returns a single error so clients can detect the failure and the incomplete tree stays unpublished. This is a deliberate deviation from RFC 4918, which requires `207 Multi-Status` for descendant errors. rclone 1.76.0 discards the `COPY` response body and can treat `207` as success. OpenCloud Android 1.3.1 handles `207` as a generic error without parsing the per-resource results. [RFC 4918 §9.8.3](https://www.rfc-editor.org/rfc/rfc4918.html#section-9.8.3) · [rclone COPY](https://github.com/rclone/rclone/blob/v1.76.0/backend/webdav/webdav.go#L1167) · [rclone response handling](https://github.com/rclone/rclone/blob/v1.76.0/lib/rest/rest.go#L497) · [OpenCloud Android COPY](https://github.com/opencloud-eu/android/blob/958f6a8c4142f621989f616b66d3906f08ddc669/opencloudComLibrary/src/main/java/eu/opencloud/android/lib/resources/files/CopyRemoteFileOperation.kt)
- Ambiguous final-publish errors (network errors, `5xx`, `408`, or unreadable/mismatched `id` responses) return an error without retry, destination restore, or stage cleanup, including known target/stage IDs and the `.webdav-copy-<UUID>` recovery name in the response text so an already-committed publish is never destroyed. Inspect Drive before retrying or deleting staged copies.
- This is a multi-request workflow, not an atomic transaction. Local metadata and descendant caches are evicted in `finally`. Ordinary `DELETE` likewise moves resources to Drive Trash (see [DELETE](#delete)).

## DELETE

- `DELETE` moves the target file or folder to Google Drive Trash via `PATCH /drive/v3/files/{id}?supportsAllDrives=true&fields=id` with `{ trashed: true }` (never permanently deleting items), returning `204 No Content` on success (`403` on the mount root `/`, `404` when missing or already trashed, and preserving upstream Drive error statuses such as `403`).
- Trashing a folder moves the entire folder tree to Trash while preserving content, `modifiedTime`, and `appProperties` (dead properties); local metadata, descendant, and parent listing caches are evicted in `finally`, so deleted paths return `404` immediately even while Drive propagates descendant `trashed` flags asynchronously.
- Trashed items and folders can be restored in Google Drive (`trashed: false`) with their original Drive IDs, bytes, timestamps, and dead properties intact (note Drive's settled folder-restore behavior also clears `explicitlyTrashed` on previously trashed descendants).
- Permissions: trashing requires `supportsAllDrives=true` and owner permission in My Drive or Content Manager / Manager permissions in a Shared Drive.

## Google Workspace native documents and Shortcuts

- Directory listings (`PROPFIND`) and path resolution (`getMetadata`) exclude every Drive item whose `mimeType` starts with `application/vnd.google-apps.` except `application/vnd.google-apps.folder` (such as Google Docs, Sheets, Slides, Drawings, Forms, third-party Drive apps, and Drive Shortcuts).
- Hidden Workspace items and Shortcuts return `404` for direct reads, property requests, `MOVE`/`COPY` sources, and `DELETE` without calling `alt=media` or mutating Drive, and cannot be traversed as collections.
- Because hidden items are filtered out during resolution and never cached, an ordinary file or folder sharing the same name in Drive resolves normally, and writes (`PUT`, `MKCOL`, `MOVE`/`COPY` destinations, TUS uploads) treat a path occupied only by a hidden item as absent without overwriting or trashing it.

## Metadata and listing caches

- A single SQLite-backed Durable Object (`SyncIndex` / `SYNC_INDEX`, one instance per configured `ROOT_ID`) maintains a lightweight visible item index `items(id, parent_id, is_folder, etag_gen)`, Drive's `changes.list` `pageToken` cursor, and hot in-memory `root.eTag` plus a 30-second polling throttle timestamp.
- Local WebDAV/TUS mutations (`MKCOL`, `PUT`, `DELETE`, `PROPPATCH`, `MOVE`, `COPY`, TUS completion) and throttled `changes.list` polls (on Graph `/graph/v1.0/me/drives` and `PROPFIND`) bubble `etag_gen` upward along affected `parent_id` ancestors to `ROOT_ID`, keeping untouched sibling subtrees at their existing `etag_gen` and ignoring changes outside `ROOT_ID` or hidden Workspace items. Directory `PROPFIND` `getetag` and Space `root.eTag` / `eTag` emit `"<id>-<epoch>-<etag_gen>"`; invalid/expired cursors, missing DO state, or root removals automatically re-seed from `changes/startPageToken` with a new `epoch`.
- Folder metadata is cached in isolate-local memory for 300 seconds, while file leaf metadata and directory listings (`objects`) are cached for 30 seconds, each keyed by `(epoch, directory etag_gen)` with the starting generation pinned per request before querying Drive so concurrent writes cannot pair a newer ETag with a stale listing. Cache hits do not extend TTL; expired or missing entries fetch from Drive. `HEAD`, whole-file `GET`, and `Range` + `If-Range` `GET` bypass the file leaf cache (reusing cached parent folder IDs) and refresh it with the live result.
- Each cache namespace holds at most 128 entries (excluding the fixed `/` root mapping). Expired entries are purged on write, and the oldest inserted entry is evicted at capacity. Entries whose key plus serialized JSON value exceed 64 KiB are not cached.
- There is no Workers KV binding or shared cache across isolates; external Drive edits are discovered on demand once the 30-second `SyncIndex` poll throttle elapses (and local mutations immediately invalidate affected isolate cache entries and `SyncIndex` generations). TUS upload sessions remain durable in Durable Objects.

See [test/support/mock-drive.md](../test/support/mock-drive.md) for the Drive mock contract and verified API behavior.

[Back to README](../README.md)
