# WebDAV behavior

## Routing and mount path

- Generic WebDAV is mounted at `WEBDAV_PATH` (default `/webdav/`), alongside unified oCIS WebDAV mounts at `/dav/spaces/<spaceId>/`, `/remote.php/dav/spaces/<spaceId>/`, `/remote.php/webdav/`, and `/remote.php/dav/files/<username>/` backed by the same Drive/WebDAV handler. Requests to `<basePath without trailing slash>` redirect (`301`) to `<basePath>`; oCIS mounts accept requests with or without a trailing slash (`OPTIONS /remote.php/webdav` and `/remote.php/webdav/` return `204` discovery headers). Requests outside configured or matching mounts return `404 Not Found`.
- In `/dav/spaces/<spaceId>/`, `<spaceId>` must match `personal$<rootId>` (treating literal `$` and `%24` identically, rejecting double-encoded `%2524` or unknown space IDs with `404`, and emitting literal `$` in response `<D:href>` and TUS `Location` headers). In `/remote.php/dav/files/<username>/`, `<username>` must match the authenticated principal (`id`, `email`, or OIDC `sub`).
- Each path segment is decoded once; encoded traversal (`.`/`..`), encoded separators (`/`/`\`), control characters, and malformed percent-encoding return `400`. `MOVE`/`COPY` `Destination` headers outside the active mount return `403`, and cross-origin `Destination` headers return `502`.
- To avoid shadowing oCIS endpoints, `WEBDAV_PATH` cannot be `/`, contain query/fragment/dot/empty/percent-encoded/whitespace segments, or overlap reserved oCIS prefixes (`/dav/spaces/`, `/remote.php/`, `/ocs/`, `/graph/`, `/oauth/`, `/status.php`, `/.well-known/`), including `/dav/` (which overlaps `/dav/spaces/`). Misconfigured `WEBDAV_PATH` values fail closed with `500`.

## Authentication and OAuth/OIDC

- **WebDAV authentication & activation**: WebDAV supports HTTP Basic authentication against `USERS` and Bearer token authentication when Cloudflare Access OIDC is configured. Without OIDC configured, missing or empty `USERS` fails closed with `500`. Setting any of `CF_ACCESS_AUD`, `CF_ACCESS_TEAM_DOMAIN`, `OIDC_SIGNING_KEY`, `OIDC_SIGNING_KID` or `OIDC_CLIENTS` auto-activates OIDC; partial or invalid configuration (including non-`https://` `CF_ACCESS_TEAM_DOMAIN` or `PUBLIC_ORIGIN`) fails closed with `500`. When OIDC is active, `USERS` becomes optional (omitting it runs Bearer-only mode). All OAuth/OIDC endpoints require HTTPS.
- **Mounted view and principal isolation**: Basic (`basic:<username>`) and Bearer (`oidc:<sub>`) principals share the configured Google Drive `ROOT_ID` view while keeping OAuth tokens and TUS upload session ownership isolated per authenticated principal.
- **Cloudflare Access boundary**: Cloudflare Access must protect **only** `/oauth/authorize`; `/.well-known/*`, `/oauth/token`, `/oauth/userinfo`, `/oauth/jwks`, `/oauth/revoke`, and WebDAV paths must bypass Access so non-browser clients are not redirected.
- **Discovery & JWKS**:
  - `GET` and `HEAD` on `/.well-known/webfinger` return `404 Not Found` (`405` for other methods) in this single-instance Worker profile while keeping `/.well-known/` reserved.
  - `GET` and `HEAD` on `/.well-known/openid-configuration` return the issuer and `/oauth/*` endpoints resolved from `PUBLIC_ORIGIN` (or the incoming HTTPS request origin), advertising `response_types_supported: ["code"]`, `grant_types_supported: ["authorization_code", "refresh_token"]`, `code_challenge_methods_supported: ["S256"]`, `id_token_signing_alg_values_supported: ["RS256"]`, `token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"]`, and omitting `registration_endpoint`.
  - `GET` and `HEAD` on `/oauth/jwks` publish the public RSA JWK derived from `OIDC_SIGNING_KEY` (which accepts PKCS#8 PEM with literal or `\n`-escaped newlines, base64-encoded PKCS#8 DER/PEM, or private RSA JWK JSON; uses explicit `OIDC_SIGNING_KID` or its RFC 7638 JWK thumbprint `kid`) and never expose private key material.
- **Authorization (`/oauth/authorize`)**: Accepts `GET` only and requires a valid `Cf-Access-Jwt-Assertion` header verified against `CF_ACCESS_AUD` and `${CF_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs` (JWKS cached in-isolate with key-rotation refresh). Enforces PKCE `S256`, records a short-lived single-use authorization code in `AuthStore`, and redirects (`302`) with `code` and the original `state`. Each client has its own callback allowlist.
- **Token, UserInfo, and Revocation**:
  - `POST /oauth/token` supports `authorization_code` (atomic single-use code consumption, PKCE `S256` verification, exact `redirect_uri` check) and reusable `refresh_token` grants, authenticates clients via `client_secret_basic`, `client_secret_post`, or `none` (public clients), and returns opaque `access_token` (`expires_in: 3600`), `refresh_token`, and an `RS256`-signed `id_token` (`sub`, `preferred_username`, `email`, `name`, optional `nonce`).
  - `GET /oauth/userinfo` returns `sub`, `preferred_username`, `email`, and `name` for a valid Bearer access token (`401` with a `Bearer` challenge otherwise).
  - `POST /oauth/revoke` implements RFC 7009 revocation for access and refresh tokens (revoking a refresh token cascades to access tokens issued from it; unknown tokens return `200`).

### OAuth client registry

`OIDC_CLIENTS` controls applications signing in to this Worker. Google Drive's `CLIENT_ID` and `CLIENT_SECRET` belong to a separate OAuth flow. Leave `OIDC_CLIENTS` unset for Basic-only deployments. With OIDC enabled, omitting it enables all five [built-in registrations](../src/auth/client-presets.json).

| Preset | Client and source | Allowed callbacks |
| --- | --- | --- |
| `owncloud-desktop` | [ownCloud Desktop](https://github.com/owncloud/client/blob/v7.2.0/src/gui/creds/oauth.cpp#L354-L405) on Windows, macOS and Linux | HTTP loopback on `127.0.0.1` or `localhost` with a dynamic port |
| `owncloud-android` | [ownCloud Android](https://github.com/owncloud/android/blob/v5.0.0/owncloudApp/src/main/res/values/setup.xml#L76-L96) | `oc://android.owncloud.com` |
| `owncloud-ios` | [ownCloud iPhone and iPad](https://github.com/owncloud/ios-app/blob/v12.7.1/doc/configuration.adoc) | `oc://ios.owncloud.com` |
| `owncloud-web` | [ownCloud Web](https://github.com/owncloud/ocis/blob/v8.2.4/services/idp/pkg/config/defaults/defaultconfig.go#L74-L86), client ID `web` | `/`, `/oidc-callback.html`, `/oidc-silent-redirect.html` on the HTTPS issuer origin |
| `opencloud-android` | [OpenCloud Android](https://github.com/opencloud-eu/android/blob/v1.2.0/opencloudApp/src/main/res/values/setup.xml#L86-L105), client ID `OpenCloudAndroid` | `oc://android.opencloud.eu` |

The ownCloud native presets use the shared app credentials published in the [oCIS 8.2.4 IdP registry](https://github.com/owncloud/ocis/blob/v8.2.4/services/idp/pkg/config/defaults/defaultconfig.go#L88-L116). These values are distributed with the clients and cannot prove app identity. Cloudflare Access authenticates the user, and every client must use PKCE S256. The Web and OpenCloud Android presets use `none` for token endpoint authentication.

Set the binding to a JSON array of preset names and custom registrations. It replaces the whole list. This example keeps two presets and adds a public native app and a private service.

```json
[
    "owncloud-desktop",
    "owncloud-android",
    { "client_id": "mobile", "redirect_uris": ["com.example.mobile:/callback"] },
    { "client_id": "service", "client_secret": "replace-me", "redirect_uris": ["https://service.example.org/oauth/callback"] }
]
```

- Each object requires a unique `client_id` and a nonempty `redirect_uris` array. To replace a preset with your own settings, omit its name and supply one complete registration. Unknown presets, duplicate IDs, invalid callbacks and malformed JSON fail closed with `500`.
- Omit `client_secret` for public clients. Otherwise use a nonempty secret and send it via HTTP Basic or the token request form. Store the full JSON as a Worker secret when it contains private credentials. See [.env.example](../.env.example) for the quoted dotenv syntax.
- Callback matching is exact. A leading slash resolves against `PUBLIC_ORIGIN` or the incoming HTTPS issuer origin. Register an absolute HTTPS URL for a separate site. Private native schemes are supported. Only `http://127.0.0.1:{port}` and `http://localhost:{port}` permit variable ports (1–65535, optional trailing slash, no other path or query). Wildcards, fragments and URL credentials are rejected.
- Removing a client ID blocks authorization, token exchange, refresh, revocation and use of its existing Bearer tokens while absent. This leaves stored grants intact. Re-enabling the ID can restore access until expiry or revocation. Revoke grants before removal when permanent invalidation is needed. `[]` disables all OAuth clients and leaves WebDAV Basic authentication available if configured.
- To restore defaults, remove the Worker binding. The secrets sync script only uploads nonempty entries and does not delete existing bindings.

Registration covers the OAuth flow. The Worker does not host ownCloud Web or its callback pages. A separate Web origin needs matching absolute callbacks and a suitable CORS policy at the deployment boundary. The [iOS SDK refresh code](https://github.com/owncloud/ios-sdk/blob/master/ownCloudSDK/Authentication/OCAuthenticationMethodOpenIDConnect.m#L139-L145) may send form credentials alongside [HTTP Basic](https://github.com/owncloud/ios-sdk/blob/master/ownCloudSDK/Authentication/OCAuthenticationMethodOAuth2.m#L945-L982). The Worker rejects mixed authentication methods. Verify refresh on the target iOS build.

## oCIS bootstrap discovery, OCS, and personal Space

- **Bootstrap status (`GET` / `HEAD /status.php`)**: Serves unauthenticated `200` JSON (`Cache-Control: no-store`, no redirects) with the tested compatibility profile (`installed: true`, `maintenance: false`, `version: "10.11.0.0"`, `productversion: "8.2.3"`), independent of `package.json`.
- **OCS v1/v2 (`/ocs/{v1,v2}.php/cloud/user`, `/ocs/{v1,v2}.php/cloud/capabilities`)**: Requires Basic or Bearer authentication (`401` challenges prefer `Bearer` when OIDC is enabled), honors `format=json|xml` or `Accept` negotiation (defaulting to XML), and sets `Ocs-Api-Version: 1` (`meta.statuscode: 100`) or `2` (`200`). Capabilities advertise `core.pollinterval: 30000`, `core.webdav-root: "webdav"`, lowercase `checksums` (`sha1`, `md5`, `sha256`, preferred `sha1`), `files.tus_support.max_chunk_size: 10485760`, `spaces.version: "1.0.0"` (`enabled: true`, `projects: false`), `ocs.data.version`, and explicit `false` flags for `files_sharing.api_enabled`, `files_sharing.public.enabled`, and `files_sharing.user.profile_picture`, omitting unimplemented `notifications`, lock capabilities, `archivers`, and `app_providers`.
- `files_sharing.search_min_length` is the minimum query length for share recipients. Both OCS versions return the integer `3` so Android can parse capabilities even with sharing disabled. File search is unaffected.
- **`/remote.php/*` discovery probes**: Unauthenticated requests to `/remote.php/webdav/*` and `/remote.php/dav/files/*` return `401` with `Bearer` challenges when OIDC is enabled. Authenticated `OPTIONS /remote.php/webdav` (with or without trailing `/`) returns `204` (`DAV: 1`, TUS discovery headers, without `LOCK`/`UNLOCK`/non-TUS `PATCH`); `/remote.php/dav/files/<username>/*` routes into the shared Drive/WebDAV handler (returning `404` on nonexistent paths such as `/Personal/` so Cyberduck falls back to OCS/Graph discovery, and `400` on invalid path encoding).
- **Current user (`GET` / `HEAD /graph/v1.0/me`)** returns the authenticated user's Graph profile without contacting Google Drive. The opaque `id` is `basic:<username>` or `oidc:<sub>`, so a change of OIDC email does not change the ID. The profile includes `displayName`, `userType: "Member"` and `mail` when available. The Worker has no user groups, so `$expand=memberOf` adds `memberOf: []`. The default response omits that field. The OCS login name and DAV paths are unchanged.
- **Personal Space (`GET` / `HEAD /graph/v1.0/me/drives`)**: Authenticates Basic or Bearer principals against the shared `ROOT_ID` folder and returns a single `personal` drive (`id === root.id === "personal$<encodedRootId>"`), matching top-level `eTag` and `root.eTag`, `root.webDavUrl` (`<origin>/dav/spaces/personal$<encodedRootId>` using `PUBLIC_ORIGIN` or the HTTPS request origin with literal `$` and no trailing slash), no `owner` field (`15A`), and `BigInt`-exact `quota` integers (`total`, `used`, `remaining`, `state`) omitted whenever Drive lacks a finite limit or complete fields.

### oCIS file search

- With `SYNC_INDEX` bound, OCS advertises the `search-files` report. Authenticated `REPORT /dav/spaces/` and `REPORT /remote.php/dav/spaces` accept `oc:search-files` with an `oc:pattern` and optional `oc:limit` and `oc:offset`. Both return `207 Multi-Status` with personal-Space DAV hrefs under the requested prefix and a `Content-Range` total for nonempty result slices. The `/remote.php/dav/spaces` response uses lowercase `d:` DAV element names for the iOS SDK. The default limit is 200, and the offset and explicit limit are bounded at 4,000. A limit of `-1` returns all matches within the search budget.
- Simple terms, phrases, and the Web client's `name:"*term*"` use Drive filename prefix and full-text matching. Explicit `name:` filters without surrounding wildcards use filename prefixes. The report supports MIME filters and modification times, preserves Drive ordering, and rejects unsupported query expressions with `400`. Queries needing more than 40 Drive pages return `422` and require a narrower query. Match semantics and ranking follow Drive.
- The Worker collects Drive pages and sends one batch of distinct parent IDs to the `SyncIndex` DO for a ready snapshot. The DO shares ancestor lookups within the batch and returns the directory names used to build DAV hrefs. The Worker filters visible results before applying the requested offset and limit. Searches activate the normal index refresh, so external folder moves or renames can affect results after the next snapshot is published.

## Locking

- WebDAV locking is not supported. `OPTIONS` advertises `DAV: 1` (not Class 2) and omits `LOCK`/`UNLOCK` from `Allow`. `PROPFIND` returns an empty `<D:supportedlock/>` element for files and collections.
- Authenticated `LOCK` (including refresh) and `UNLOCK` requests return **501 Not Implemented** without issuing a lock token, creating a resource, or calling Google Drive.
- Clients must operate without locks; there is no lock-based protection against concurrent overwrites.

## Conditional requests (`If` header)

- Authenticated requests to `PROPFIND`, `PROPPATCH`, `MKCOL`, `GET` (including `?preview=1`), non-TUS `HEAD`, `PUT`, `MOVE`, `COPY`, `DELETE`, and TUS session creation `POST` evaluate the RFC 4918 §10.4 `If` request header before executing the operation (`OPTIONS`, `LOCK`, `UNLOCK`, unsupported methods, and TUS `HEAD`/`PATCH` on `tus_uploads/<sessionId>` ignore `If`).
- Supports `No-tag-list` (evaluated against the request URI) and `Tagged-list` (`path-absolute` and `absolute-URI` Resource-Tags resolved against active WebDAV mounts), `Not` negation, logical AND within each parenthesized `List`, and logical OR across `List`s and tagged clauses. Syntax errors or malformed encoded tag segments return `400 Bad Request`; unsatisfied conditions return `412 Precondition Failed` (with an empty body on `HEAD`, and `Tus-Resumable` headers on TUS `POST`) without mutating Google Drive.
- Entity-tags use strong comparison. For an indexed collection, the validator comes from the same `SyncIndex` snapshot that resolved its path. File validators use live Drive metadata and bypass the file leaf cache. Deployments without `SyncIndex` use Drive validators for collections as well. Weak tags (`W/"..."`), state tokens (no lock or directory sync tokens exist), unmapped/cross-origin/out-of-mount URIs, and missing or hidden Google Workspace resources evaluate as unmatched unless negated with `Not`.
- On TUS `POST` creation, untagged lists evaluate against the request URI (typically the collection URL), whereas tagged lists evaluate against the explicit Resource-Tag URI (such as the target file path specified in `Upload-Metadata`).

## HTTP preconditions

- `PUT`, `MKCOL`, `DELETE`, `PROPPATCH`, `COPY`, and `MOVE` check `If-Match` (strong ETag comparison), `If-Unmodified-Since` (only when `If-Match` is absent), and `If-None-Match` (weak ETag comparison) in that order. A failed check returns `412 Precondition Failed` before any Drive mutation. `PUT` with `If-None-Match: *` creates a file only when its URI is unmapped. Collection ETags use the same SyncIndex validator or Drive fallback as `DAV:getetag`.
- For `COPY` and `MOVE`, the HTTP validators apply to the source URI. `Overwrite` controls whether an existing destination can be replaced.
- Ordinary file `GET` and `HEAD` perform the same checks after authentication and normal request validation. A matching `If-None-Match` returns `304 Not Modified`. When that header is absent, `If-Modified-Since` returns `304` if the file has stayed unchanged since the given date. A failed `If-Match` or `If-Unmodified-Since` returns `412`. Both statuses skip the Drive media request and precede `Range` and `If-Range` processing. A `304` has no body and includes the available `ETag` and `Last-Modified` validators.
- Date conditions compare Drive's recorded `modifiedTime` at HTTP-date second precision. Invalid date fields and missing modification times are ignored. The Worker checks live metadata before it sends a write to Drive, so a separate concurrent change can still occur between the check and the mutation. [RFC 9110 §13.2](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.2)

## Properties (PROPFIND / PROPPATCH)

- `OPTIONS` includes `PROPPATCH`. `PROPFIND` supports `Depth: 0` and `Depth: 1` (default), rejecting `Depth: infinity` with `403` (`<D:propfind-finite-depth/>`) and other invalid `Depth` headers with `400`. It supports an empty body / `allprop`, `propname`, selected `prop`, and `allprop` with `include`, returning `Content-Type: application/xml; charset=utf-8`. Unknown requested properties receive a separate `404` propstat unless `Prefer: return=minimal` is sent, in which case `404` propstats are omitted (emitting an empty `200 OK` propstat when all requested properties are missing) with `Preference-Applied: return=minimal`. Dead properties are included in listings and can be read back after setting them.
- Both methods accept UTF-8, UTF-16LE, and UTF-16BE request XML. A byte order mark (BOM) takes precedence over the `Content-Type` charset. Without a BOM, the charset selects the encoding and defaults to UTF-8 when omitted. The generic `charset=utf-16` requires a BOM. Invalid byte sequences and malformed XML return `400`, and unsupported charsets return `415`. Request bodies and the UTF-8 representation of parsed XML are each limited to 64 KiB (`413`), and XML nesting is limited to 128 levels. DTD and entity declarations are rejected before writing. [RFC 7303 §3](https://www.rfc-editor.org/rfc/rfc7303.html#section-3)
- `PROPPATCH` processes `set` / `remove` operations in document order. Property identity is the expanded name (namespace URI plus local name), not the prefix. Dead properties retain XML child elements, attributes, mixed text, significant whitespace, in-scope namespace bindings, and inherited `xml:lang` / `xml:space`. Empty values are distinct from absent properties; removing an absent dead property succeeds.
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

The generic WebDAV mount (`WEBDAV_PATH`, default `/webdav/`) exposes Drive's RFC 3339 `createdTime` as `DAV:creationdate`. The oCIS mounts (`/dav/spaces/`, `/remote.php/dav/spaces/`, `/remote.php/dav/files/` and `/remote.php/webdav/`) follow [oCIS 8.2.4](https://github.com/owncloud/reva/blob/186771d6ab3d/internal/http/services/owncloud/ocdav/propfind/propfind.go#L1619-L1685) and leave `DAV:creationdate` undefined for every client. Their `allprop`, `propname` and search `REPORT` results omit it. Explicit `PROPFIND` requests receive a `404` propstat for this property unless `Prefer: return=minimal` applies. All mounts retain `G:createdTime` and `DAV:getlastmodified` when Drive provides the corresponding timestamps.

`DAV:creationdate` / `G:createdTime` are read-only, as are `getcontentlength`, `getcontenttype`, `getetag`, `resourcetype`, `supportedlock`, `lockdiscovery`, `quota-used-bytes`, `quota-available-bytes`, and unsupported `urn:google:drive` names. Metadata-only updates do not change an existing binary file's MIME type; use file-content operations for content and `MOVE` for renaming.

Writes (`set` or `remove`) to `{http://owncloud.org/ns}checksums` in `PROPPATCH` (such as `rclone` batching `oc:checksums` with `DAV:lastmodified`) are silently ignored as a `200` no-op without persisting client digests to `appProperties` (still returning `424 Failed Dependency` if another property in the batch fails).

Property semantics follow [RFC 4918](https://www.rfc-editor.org/rfc/rfc4918.html); backend limits follow [Drive custom properties](https://developers.google.com/workspace/drive/api/guides/properties).

### Storage and failure semantics

- Dead properties are stored on the resource in OAuth-client-private Drive `appProperties` under reserved keys `wdp00` through `wdp29`. Keep the same OAuth application to read them, and do not edit those keys directly. Unrelated `appProperties` are preserved; corrupt stored `wdp*` data fails with `500` rather than being overwritten.
- Drive permits 30 private properties per application per file, each at most 124 UTF-8 bytes for key plus value. Each 5-byte chunk key leaves 119 payload bytes: at most 3,570 bytes **including the versioned JSON/XML wrapper**, and less if other `appProperties` occupy slots (Drive also enforces an aggregate 100-property limit across applications). Exceeding capacity returns `507` without applying any updates in the batch.
- All operations are parsed and validated before a single `files.update` `PATCH`. Invalid values receive `409`, protected writes receive `403` with `cannot-modify-protected-property`, and sibling properties in a rejected batch receive `424`. Missing resources receive `404`. Inspect per-property statuses inside the `207` multistatus response.
- The single Drive `PATCH` is the atomic boundary for one request, not a cross-request transaction or lock; concurrent read-modify-write requests can overwrite each other. A lost `PATCH` response returns `502` without retry or rollback.
- Property writes invalidate cached metadata for the resource and its parent before returning.
- Dead-property writes advance Drive's `modifiedTime` unless the same `PATCH` explicitly sets `modifiedTime`. Folder colors and timestamp precision may be normalized by Drive; read-back reflects Drive's stored values.

## PUT uploads

- `PUT` validates `Content-Length` as a nonnegative safe integer (`400` for negative, non-numeric, fractional, empty, or unsafe values) and rejects bodies whose byte count does not match `Content-Length` with `400` before committing (returning `502` if the incoming stream errors). Overwriting an existing collection (with or without a trailing slash) is rejected with `405 Method Not Allowed` without mutating Drive.
- `PUT` supports `X-OC-Mtime` (integer or fractional Unix seconds), [HTTP preconditions](#http-preconditions), and optional whole-file `OC-Checksum` (`SHA1:<hex>`, `MD5:<hex>`, or `SHA256:<hex>`, rejecting mismatches with `400`, trashing newly created mismatched files, and leaving overwritten files recoverable via Drive Revisions). Completed responses include `ETag`, `OC-FileID`, and `OC-Perm: RDNVW`.
- `PUT` with a known `Content-Length` streams files `<= 5 MiB` via `uploadType=media` (overwrite) or `uploadType=multipart` (new). Empty uploads (`Content-Length: 0` or no body) create an empty file or truncate an existing file via `uploadType=media` and validate `OC-Checksum` against empty-input digest constants.
- `PUT` without `Content-Length` and `PUT` with `Content-Length > 5 MiB` both stream through Drive resumable uploads (`putResumable`) instead of buffering the entire body. The uploader buffers at most one 10 MiB chunk plus one read lookahead to detect EOF (including exact 10 MiB boundaries), forwards upstream `init`/chunk `4xx`/`5xx` statuses (`502` if `Location` is missing), verifies each intermediate `308` status and `Range` header, and requires `200`/`201` on the final chunk before verifying `OC-Checksum`, invalidating caches, or returning success. Streaming reduces Worker memory usage but does not bypass Cloudflare's per-request ingress limit.
- Creating collections (`MKCOL`) or uploading files (`PUT`) requires the immediate parent collection to exist as a folder; missing or non-folder parents return `409 Conflict` per RFC 4918 rather than auto-creating intermediate directories.
- `MKCOL` accepts an empty request body. A nonempty body returns `415 Unsupported Media Type` before creating a collection. [RFC 4918 §9.3](https://www.rfc-editor.org/rfc/rfc4918.html#section-9.3)
- Uploads do not automatically retry or roll back on error; an ambiguous network/upstream failure can follow a committed write, so inspect the destination before retrying.

## ownCloud Chunking NG

With the SQLite Durable Object binding `CHUNK_UPLOADS` (class `ChunkUpload`, migration `v4-chunks`), the OCS capabilities include `files.bigfilechunking: true` and `dav.chunking: "1.0"`. Without the binding the Worker disables this route and advertises the previous disabled values. The same policy applies to all clients. ownCloud Android 5.0.0 uses this protocol for files larger than 10,240,000 bytes and ordinary PUT for smaller files and files exactly at that boundary. See the [Android probe](probes/2026-12-22/android/README.md#upload-protocol).

1. `MKCOL /remote.php/dav/uploads/<user>/<transfer>` creates a session scoped to the Drive root and authenticated principal. `DELETE` cancels the session. The 24-hour inactivity timer starts at creation and resets on each accepted new part and valid MOVE attempt. Identical part retries, PROPFIND and invalid requests leave the deadline unchanged.
2. `PUT <session>/0`, `PUT <session>/1`, etc. accept sequential decimal parts of at most 16 MiB each, including a trailing empty part. Successful writes return `201`. The session stores each part's length and SHA-256 to recognize an identical retry (`204`). A different body for the same part or a gap returns `409`. Parallel out-of-order uploads and edits to earlier parts are unsupported. `PROPFIND` on the session lists accepted part numbers and lengths.
3. `MOVE <session>/.file` requires `OC-Total-Length` matching the accepted byte count and a same-origin `Destination` under `/remote.php/dav/files/<user>/`. The destination must have an existing parent. The Worker checks overwrite and destination preconditions before committing the last block and accepts `X-OC-Mtime` and a whole-file `OC-Checksum`. Success returns `201` for a new file or `204` for a replacement, with the published file's `ETag`, `OC-FileID` and `OC-Perm`.

Each PUT forwards aligned blocks to one unknown-length Drive resumable session. The Durable Object retains up to 256 KiB of file data, including a final block at exact alignment boundaries. After a lost acknowledgement the client can repeat the same PUT. The Worker queries Drive's confirmed offset and sends only the remaining prefix of the part that can be flushed. A new transfer ID starts a separate upload.

**Replacement changes the file ID.** On MOVE the Durable Object commits the remaining bytes under a temporary Drive name containing a literal slash (`.webdav-upload/<UUID>`). DAV listings and the sync index hide this file. The object records the original file ID, parent and content revision, then gives one Worker request exclusive permission to publish it. The Worker uses the [ordinary MOVE procedure](#move--copy-replacement) to trash the old file and publish the new one. The old file retains its revisions in Trash. Links, independent permissions and custom properties do not transfer to the new file. Use ordinary PUT or TUS for in-place updates.

**Publication and recovery.** Concurrent publication or cancellation during an active MOVE returns `409`. Successful publication clears the session and alarm immediately. A definite rejection allows another client MOVE after rechecking the staged file. The Worker attempts to restore a previous destination that it already trashed. An uncertain write or lost acknowledgement blocks further publication until the session expires. The Worker never automatically repeats MOVE. If the old destination reached Trash before a failure, it may need manual restoration.

**Temporary file cleanup.** Cancellation, checksum failure and expiry all use the same cleanup rules. Before finalization there is no Drive file to trash. If the final PUT response was lost, the object queries the upload session for its original completion receipt. It reads live Drive metadata by ID and only trashes an untrashed file with the exact temporary name, original parent, current mount root and original `headRevisionId`. Renamed, moved, edited, already trashed or inaccessible files are left alone. The checks and Trash update are separate Drive operations.

Network errors, timeouts, rate limits and Drive 5xx responses can schedule up to two further attempts, normally after 30 seconds and then 2 minutes. Each attempt rechecks the file. A longer `Retry-After` is honored within a total scheduled delay budget of 150 seconds. A `401` permits one credential refresh. During cleanup retries the upload is closed and the transfer ID cannot be reused. Permanent failures or exhausted retries release the session and alarm. A residual temporary file can still be inspected in Google Drive. Cleanup never permanently deletes files or scans unrelated uploads.

## TUS and rclone uploads

TUS is a separate resumable-upload protocol outside WebDAV; an ordinary WebDAV `PUT` receiving `413` will not automatically retry with TUS.

The server implements TUS 1.0 core with `creation`, `creation-with-upload`, and `checksum` extensions (`Tus-Extension: creation,creation-with-upload,checksum`, `Tus-Checksum-Algorithm: sha1,md5,sha256`, omitting `termination`/`expiration`, while OCS `files.tus_support.extension` remains `"creation,creation-with-upload"`). Unsupported `Tus-Resumable` versions return `412`; TUS `HEAD` tolerates an omitted `Tus-Resumable` header for Desktop journal resume while still returning `412` on non-empty unsupported versions.

- **Upstream upload errors**: A missing or expired Drive resumable session returns `410` without an offset. Drive rate limits return `429`, including `403` with `rateLimitExceeded` or `userRateLimitExceeded`. Other Drive HTTP errors retain their status and a safe `Retry-After` when present. Drive authentication failures, interrupted upstream connections, and unusable upstream responses return `502`. A later client `HEAD` or `PATCH` can check the confirmed offset of an interrupted upload.
- **Creation, paths, and metadata (`14A`)**: Creation accepts `Upload-Length` (rejecting `Upload-Defer-Length` with `400`), optional initial `POST` payload (`creation-with-upload`, up to a 16 MiB per-request ceiling independent of the 10 MiB OCS `max_chunk_size`), optional `X-OC-Mtime`, optional `If-Match` (`412` on mismatch), and `Upload-Metadata`. Core metadata keys (`filename`, `mtime`, `checksum`) are strictly validated (accepting basenames and relative subpaths, and integer/fractional Unix `mtime`); trailing commas and plaintext `filetype` (e.g., Cyberduck 9.6.0) are tolerated with invalid `filetype` values falling back to `application/octet-stream`, and unknown metadata keys are ignored without Base64 validation. TUS `POST` ignores `OC-Checksum`, matching oCIS 8.2.3. Missing or non-folder parent collections return `409 Conflict`, and overwriting a folder returns `409`.
- **Per-chunk and whole-file checksums**: Data-bearing `POST` and `PATCH` requests carrying `Upload-Checksum` (`sha1`/`md5`/`sha256` in Base64 or hex) are verified via native Web Crypto before persisting or flushing to Drive (`460` on mismatch). The whole-file `checksum` in `Upload-Metadata` is verified against Drive's returned `md5Checksum`/`sha1Checksum`/`sha256Checksum` upon completion (or empty-input digest constants for zero-byte uploads); on mismatch (`460`), newly created files are moved to Drive Trash while overwritten files remain recoverable via Drive Revisions.
- **Existing sessions**: In-progress Durable Object sessions retain the checksum expectations stored when they were created. The `OC-Checksum` handling above applies when creating a new session.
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

On an in-place TUS overwrite, rclone v1.76.0 can send the destination file's previous SHA-1 in `OC-Checksum`. The Worker ignores this header on TUS `POST`, matching oCIS 8.2.3 and allowing direct overwrites. TUS clients can supply the new file's whole-file digest through `Upload-Metadata`'s `checksum` field. [rclone TUS request construction](https://github.com/rclone/rclone/blob/v1.76.0/backend/webdav/tus.go#L77-L87) · [oCIS 8.2.3 TUS implementation](https://github.com/owncloud/reva/blob/1f913eb5c1b8/internal/http/services/owncloud/ocdav/tus.go#L83-L114)

### Reproducing the local rclone matrix

The opt-in matrix requires exactly rclone `v1.76.0` and runs against a loopback Worker with SQLite Durable Objects and `MockDrive`. Both `vendor=other` and `vendor=infinitescale` use the same generic `/webdav/` mount. The HTTP fixture forwards requests to Miniflare and records the methods, paths and protocol fields needed by assertions.

```bash
RCLONE_BIN=/path/to/rclone pnpm test:e2e test/e2e/rclone.e2e.test.ts
```

The matrix covers ordinary and empty files, encoded names, nested directories, downloads and ranges, server-side copy and move, deletion, incremental sync, quota and authentication. `vendor=other` exercises ordinary `PUT`. `vendor=infinitescale` additionally exercises direct TUS overwrites, same-size content updates with `sync --checksum`, mtime updates, SHA-1 properties and a 26,214,523-byte TUS upload. The multi-chunk case checks three `PATCH` bodies of 10,485,760, 10,485,760 and 5,243,003 bytes with continuous offsets, then downloads through rclone to compare size and SHA-256 with the source file.

### Real deployment rclone acceptance

The live rclone suite uses the same generic `WEBDAV_PATH` and sandbox fixture as the live HTTP suite. It checks TUS uploads through deployed SQLite Durable Objects, downloaded content, real Drive SHA-1 and mtime. The existing live HTTP suite provides streaming `PUT` acceptance.

```bash
LIVE_RCLONE=1 LIVE_WEBDAV_URL=https://<staging-host> RCLONE_BIN=/path/to/rclone pnpm test:e2e test/e2e/rclone-live.e2e.test.ts
```

The default payload is 12 MiB. For OC-10 acceptance above a confirmed deployed per-request ingress limit, set `LIVE_RCLONE_INGRESS_MB` to that limit in MiB. The payload then defaults to the limit plus 10 MiB. `LIVE_RCLONE_MB` can override it and must exceed both the supplied limit and 10 MiB. See the [staging workflow](../test/e2e/AGENTS.md) for deployment, credentials and cleanup.

## File downloads and validators

- `GET` on a collection returns `405 Method Not Allowed` with an `Allow` header; HTML directory listings are not served.
- File `GET` uses Drive **v3**. It downloads immutable bytes from `GET /drive/v3/files/{id}/revisions/{headRevisionId}?alt=media`. If the initial metadata has no `headRevisionId`, it uses `GET /drive/v3/files/{id}?alt=media`, with the weaker consistency of separate metadata and content reads. Images with `thumbnailLink` download their original bytes, and the legacy `param` query parameter is ignored. When Drive rejects an abusive download, the worker redirects (`302`) to `?abuse=true` unless already set.
- A revision download that returns `404` or `403 download_restricted_for_revision` triggers one uncached metadata lookup. The worker rechecks preconditions and downloads a different revision only if the conditions pass. A missing file returns `404`. A revision `404` with the file still visible and no different revision to download, or a `404` on the second revision download, returns `502`. Other Drive download errors retain their status and any safe `Retry-After` header.
- File `GET`, `HEAD`, and `PROPFIND` emit the unified strong validator `"<id>-<headRevisionId>"`, falling back to `version` when `headRevisionId` is absent and omitting the validator when both are absent. File `GET` and `HEAD` use Drive's `modifiedTime` for `Last-Modified` when available. `HEAD` returns `Content-Length`, `Content-Type`, and `Last-Modified` (falling back to current UTC time), with `Accept-Ranges: bytes` and the available `ETag` on files.
- `HEAD`, whole-file `GET` (without `Range`), and `GET` with any supported HTTP precondition or `If-Range` bypass the short file leaf cache (while still reusing cached parent folder IDs) to fetch live metadata and refresh the short file cache. Unconditional `Range` requests use the 30-second file metadata cache for low-latency immutable revision reads.
- Ordinary `Range` requests are forwarded to Drive (returning `206` or `416` with `Content-Range` intact alongside `Accept-Ranges: bytes` and `ETag`). Because Drive ignores `If-Range` on `alt=media`, when a client supplies both `Range` and `If-Range`, the worker resolves live metadata for the path (reusing cached parent folder IDs and evicting stale leaf entries if gone):
  - If `If-Range` is a strong tag matching the live unified `ETag`, the worker forwards the `Range` request against the live revision (`206` or `416`).
  - On mismatch, weak tag, or HTTP-date `If-Range`, the worker clears `Range` and performs a full `GET` (`200`) of the latest revision directly.

### Previews (`?preview=1`)

- Authenticated `GET` requests carrying `preview=1` across generic and oCIS mounts proxy Drive's `thumbnailLink` server-side without redirecting to or exposing Google URLs, cookies, or upstream tokens; `GET` without `preview=1` (including `preview=0` or legacy `?param=...`) continues to serve original file bytes.
- Optional query parameters `x` and `y` must be positive integers up to `4096`, and `c` accepts a cache validator hint up to 512 non-control characters (`400` on invalid parameters before querying Drive). A non-empty `c` mismatching the cached file's `ETag` (ignoring outer quotes) bypasses the 30-second file leaf metadata cache to fetch live Drive metadata.
- Returns `404` for missing files, folders, hidden Workspace documents, and files without a valid `https://` `thumbnailLink` (rather than falling back to original file bytes). Because Drive's pre-signed `/drive-storage/` thumbnail URLs work unauthenticated, thumbnails are currently fetched without a Google OAuth `Bearer` header and follow up to 2 trusted Google HTTPS redirects server-side without automatic metadata/token retry loops.
- `If-None-Match` (`304`) short-circuits against metadata validators (`ETag: "preview-<id>-<validator>"`, `Cache-Control: private, max-age=300`, `Vary: Authorization`, `X-Content-Type-Options: nosniff`) before requesting the thumbnail URL. Upstream `200` `image/*` responses (excluding `image/svg+xml`) are streamed directly without buffering in Worker heap or imposing a Worker byte cap; upstream `404`/`410` map to `404`, `429` maps to `429` (preserving safe `Retry-After`), and other upstream or validation failures map to `502` (mapping upstream `401` to `502` so clients do not mistake a thumbnail failure for an expired WebDAV session).

## MOVE / COPY replacement

- `Overwrite: F` rejects an existing destination with `412`. Otherwise, successful replacement returns `204` and creating a new destination returns `201` (`MOVE` to a new destination also sets `Location`).
- `MOVE` trashes the previous destination, then renames/moves the source by ID. File `COPY` to a new destination uses a single copy request, while overwriting `COPY` stages a uniquely named `.webdav-copy-<UUID>` copy in the destination folder, trashes the previous destination, then renames the staged copy to its final name.
- Folder `COPY` accepts `Depth: 0` for a shallow copy of the folder and its properties. With `Depth: infinity` or omitted `Depth`, the worker reads descendant IDs, parent relationships, and copy properties from one SyncIndex snapshot. The snapshot excludes trashed items and hidden Google Workspace files and shortcuts. The worker uses Drive listings if the index binding is absent or an existing index is still backfilling copy properties.
- Recursive `COPY` checks the 1,000-descendant limit before creating a temporary folder. It copies descendants level by level with Drive batches of up to 100 requests and a 40-batch budget. A batch or sub-request failure stops the copy and returns the Drive error status and any safe `Retry-After` header. After a successful copy, the worker trashes any existing destination and renames the staged folder. Invalid depth returns `400`. Exceeding either limit returns `413`.
- Overlapping path trees, same-ID targets, and `/` endpoints are rejected (`403`) before any mutation; missing or non-folder destination parents return `409`.
- Replacement never permanently deletes the previous destination. If staging/copying fails, destination trashing fails, or the final publish rename fails with a definitive `4xx` (other than `408`), the worker attempts to trash the unpublished `.webdav-copy-<UUID>` stage (`trashed: true`, best-effort) and (after destination trashing) restore the trashed destination (`trashed: false`), returning a single error status. Restoring a replaced folder also restores descendants that had been explicitly trashed prior to replacement.
- When copying a descendant fails, the worker aborts the staged folder `COPY` and returns a single error so clients can detect the failure and the incomplete tree stays unpublished. This is a deliberate deviation from RFC 4918, which requires `207 Multi-Status` for descendant errors. rclone 1.76.0 discards the `COPY` response body and can treat `207` as success. [RFC 4918 §9.8.3](https://www.rfc-editor.org/rfc/rfc4918.html#section-9.8.3) · [rclone COPY](https://github.com/rclone/rclone/blob/v1.76.0/backend/webdav/webdav.go#L1167) · [rclone response handling](https://github.com/rclone/rclone/blob/v1.76.0/lib/rest/rest.go#L497)
- Ambiguous final-publish errors (network errors, `5xx`, `408`, or unreadable/mismatched `id` responses) return an error without retry, destination restore, or stage cleanup, including known target/stage IDs and the `.webdav-copy-<UUID>` recovery name in the response text so an already-committed publish is never destroyed. Inspect Drive before retrying or deleting staged copies.
- This is a multi-request workflow, not an atomic transaction. Local metadata and descendant caches are evicted in `finally`. Ordinary `DELETE` likewise moves resources to Drive Trash (see [DELETE](#delete)).

## DELETE

- `DELETE` moves the target file or folder to Google Drive Trash via `PATCH /drive/v3/files/{id}` with `{ trashed: true }` (never permanently deleting items), returning `204 No Content` on success (`403` on the mount root `/`, `404` when missing or already trashed, and preserving upstream Drive error statuses such as `403`).
- Trashing a folder moves the entire folder tree to Trash while preserving content, `modifiedTime`, and `appProperties` (dead properties). The worker evicts cached metadata for the folder, its parent, and its descendants in `finally`, so deleted paths return `404` immediately even while Drive propagates descendant `trashed` flags asynchronously.
- Trashed items and folders can be restored in Google Drive (`trashed: false`) with their original Drive IDs, bytes, timestamps, and dead properties intact (note Drive's settled folder-restore behavior also clears `explicitlyTrashed` on previously trashed descendants).
- Trashing in My Drive requires owner permission.

## Google Workspace native documents and Shortcuts

- Directory listings (`PROPFIND`) and path resolution (`getMetadata`) exclude every Drive item whose `mimeType` starts with `application/vnd.google-apps.` except `application/vnd.google-apps.folder` (such as Google Docs, Sheets, Slides, Drawings, Forms, third-party Drive apps, and Drive Shortcuts).
- Hidden Workspace items and Shortcuts return `404` for direct reads, property requests, `MOVE`/`COPY` sources, and `DELETE` without calling `alt=media` or mutating Drive, and cannot be traversed as collections.
- Because hidden items are filtered out during resolution and never cached, an ordinary file or folder sharing the same name in Drive resolves normally, and writes (`PUT`, `MKCOL`, `MOVE`/`COPY` destinations, TUS uploads) treat a path occupied only by a hidden item as absent without overwriting or trashing it.

## Metadata cache and directory listings

- One SQLite `SyncIndex` Durable Object per `ROOT_ID` indexes the account's My Drive user corpus, including items shared from My Drive and files already in Trash. It keeps names, parents, types, file versions, and Trash flags. An item with no visible parent keeps a null parent. Every WebDAV path starts at `ROOT_ID` and excludes inaccessible, hidden, and trashed branches.
- A Durable Object Alarm maintains the index. Initial indexing takes a change cursor, stages flat `files.list` pages, and then catches up from the cursor. Later refreshes checkpoint `changes.list` pages and resume when an invocation reaches its work budget. SQLite publishes the complete view and next cursor together. Shared drives are outside the supported corpus.
- The Alarm refreshes active mounts every 2 minutes 30 seconds and stops after 10 idle minutes once it catches up. Reads and writes use snapshots under 5 minutes old. External changes can make an old path temporarily address its former object or make a new path temporarily return `404`. Cold and expired requests wait up to 60 seconds for the same refresh, returning `504` if it is still pending.
- Confirmed Worker writes update indexed objects and directory generations before responding when the index is available. A failed submission is retried with the same operation ID. A confirmed Drive write still returns success if the index remains unavailable, and the change feed catches up. The index uses Drive file versions to prevent older changes from undoing a local write.
- The Worker resolves a complete path in one index call and fetches live properties by file ID as needed. When a path segment has multiple visible candidates with the same name, it uses the Drive lookup order for that segment. Each directory listing fetches detailed properties through Drive pagination and uses the index for membership. Listings pin their own and their child folders' generations before fetching Drive pages.
- Directory `DAV:getetag` and the Graph space's `eTag` and `root.eTag` use `"<id>-<epoch>-<etag_gen>"`. Changes bump affected old and new ancestor directories. The isolate metadata cache is keyed by index epoch and parent generation. It keeps at most 128 entries, skips entries over 64 KiB, and expires file metadata after 30 seconds and folder metadata after 5 minutes.

See [test/support/mock-drive.md](../test/support/mock-drive.md) for the Drive mock contract and verified API behavior.

[Back to README](../README.md)
