# oCIS compatibility probe report

The initial probes on 2026-11-16 and 2026-11-17 used a local **oCIS 8.2.3** server, pinned client releases and upstream client source. Subsequent tests covered the deployed Worker and Google Drive. [ownCloud Android 5.0.0](#owncloud-android-500-on-android-12-2026-12-18) passed personal Space acceptance on 2026-12-24.

## ownCloud Web 12.3.6

**2026-12-24 · Local browser probe passed.** Chromium 141.0.7390.37 opened the personal Space, clicked `ProbeFolder` and displayed its child `probe.png`. The [probe](../test/e2e/owncloud-web.e2e.test.ts) used the unmodified [12.3.6 release archive](https://github.com/owncloud/web/releases/tag/v12.3.6) and its OIDC callback page. The loopback HTTPS server now forwards the entire browser session to Miniflare, including the Worker’s Static Assets binding. The probe starts at the personal Space link and ends at the logout page. The test supplied a signed Access assertion on the authorization route, a test Access JWKS and MockDrive. The Worker handled the authorization code, PKCE exchange, Bearer authentication, Graph and DAV requests.

The Worker serves `/config.json` with the loopback origin for both `server` and `openIdConnect.authority`, the bundled ownCloud theme, a list of disabled extensions in `options`, apps `files`, `preview`, `pdf-viewer` and (with SyncIndex) `search`, client ID `web`, response type `code` and scopes `openid profile email offline_access`. Omitting `options` triggered “Missing or invalid config”. The runner pins the browser locale to `en-US` because the host default `en-US@posix` caused a Collator error after DAV returned the directory.

| Browser request | Final result and observed dependency |
| --- | --- |
| GET `/.well-known/openid-configuration`, GET `/oauth/authorize`, POST `/oauth/token` | Discovery returned 200 twice, authorization redirected to the bundled callback with 302 and token exchange returned 200. |
| GET `/ocs/v2.php/cloud/capabilities` and `/graph/v1.0/me` | Both returned 200. Web used the Graph ID for its settings queries. |
| POST `/api/v0/settings/{roles,assignments,permissions}-list` | All returned 201. Initially roles and assignments returned 404. Web caught the roles error but failed sign-in on the missing assignments response and displayed “Access denied”. |
| GET `/graph/v1beta1/roleManagement/permissions/roleDefinitions` | 200 with a bare array. A 404 stopped Space discovery and a collection wrapper failed at `reduce`. |
| GET `/graph/v1beta1/me/drives` | Two 200 responses for `$filter=driveType eq personal` and `driveType eq project`. A 404 caused `RUNTIME-BOOTSTRAP-040`. Web constructs a URL from the top-level `webUrl` and uses `driveAlias` for navigation. Only the personal query returned a Space. |
| PROPFIND `/dav/spaces/personal%24root` and `/dav/spaces/personal%24root/ProbeFolder` | Both returned 207. The nested file appeared after clicking the folder. |

[Local reproduction instructions](../test/e2e/AGENTS.md#local-owncloud-web). The [permanent link probe](#permanent-links-and-path-recovery) uses a PNG with a thumbnail to exercise Preview.

### Playwright Files acceptance

**2026-12-25 · Web 12.3.6 on desktop Chromium.** [Run the local suite](../test/e2e/AGENTS.md#local-owncloud-web) with Miniflare, the actual Worker and SQLite Durable Objects, a test Access issuer and MockDrive. Each case opens a fresh browser context. No Android device is needed.

| Journey | Observations |
| --- | --- |
| Session renewal | Advancing Chromium’s clock past the advertised access token lifetime triggered a refresh grant. The Worker returned 200 with a new access token. A subsequent PROPFIND used the replacement token and returned 207. The server clock stayed unchanged. |
| Create, upload and download | Files created a directory and uploaded a text file and an empty file. Browser downloads matched the fixture bytes. Selecting Replace for a same-name upload changed the downloaded bytes. Rename in the current directory succeeded. |
| Resumable upload | Playwright interrupted the second PATCH of a 24 MiB + 3 byte upload. Web used HEAD to recover the acknowledged offset and completed the same session with one POST overall. The downloaded bytes matched after a reload. The interruption was transient and the tab stayed open during upload. |
| Previews | From the normal folder listing, the authenticated image request returned 200 and the browser decoded the PNG. The authenticated PDF download matched the source bytes and opened a blob in the native PDF viewer object. Rendering inside the browser's PDF plug-in was not inspected. |
| Search | Loading the bundled Search app exposed the search field. Web sent REPORT and displayed the matching PDF on the results page. The fixture supplies search candidates at the outbound Drive HTTP boundary. Selecting the PDF in the search results fetched the original bytes and opened the viewer. |
| Capability visibility | The file menu omitted sharing, history and favorites. The toolbar omitted notifications. The Activities panel still requested an unsupported Graph endpoint and received 404. Disabling its sidebar extension removed the entry in a second browser run. |

#### Composite resource IDs

**2026-12-25 · Local regression passed.** Web [derives storageId from oc:fileid](https://github.com/owncloud/web/blob/v12.3.6/packages/web-client/src/helpers/resource/functions.ts#L83) by taking the prefix before `!`. [Paste](https://github.com/owncloud/web/blob/v12.3.6/packages/web-pkg/src/composables/actions/files/useFileActionsPaste.ts#L127) uses it to [find the source Space](https://github.com/owncloud/web/blob/v12.3.6/packages/web-pkg/src/composables/spaces/useGetMatchingSpace.ts#L24). Bare IDs had left this field empty. The unmodified browser now uses the [Worker's composite IDs](webdav-behavior.md#ocis-resource-paths-and-permanent-links) for all four previously failing operations.

| Files action | Before | With composite IDs |
| --- | --- | --- |
| Copy and paste | Missing Space in source URL, 404 | COPY 201, downloaded copy matched the source. |
| Cut and paste into a child folder | Misidentified as cross-Space, no MOVE | MOVE 201, file present only in the destination. |
| Delete | Missing Space in source URL, 404 | DELETE 204, file still absent on reload. Web then refreshed the single drive via Graph beta. |
| Open a search result | PROPFIND retried an incomplete path, 404 | PDF GET 200 with matching bytes and viewer object. |

**Reference addressing.** On an isolated oCIS 8.2.3 server, direct file ID GET and HEAD returned 200, PUT returned 204 with unchanged identity and DELETE returned 204. Depth 1 PROPFIND on a directory ID kept the encoded resource ID in its own href (trailing slash) and appended names for children. A direct file href had no trailing slash. MKCOL and PUT under a directory ID returned 201. COPY to a child name created a new ID and MOVE retained the source ID. The [Worker tests](../test/worker/ocis-addressing.test.ts) also select individual same-name siblings, a case the reference storage could not create through MKCOL.

Known storage differences remain. Overwriting COPY retained the destination ID on the reference server. The Worker [stages a new copy](webdav-behavior.md#move--copy-replacement) and returns the new ID. Moving a folder into its descendant returned 409 on the reference and 403 in the Worker. Folder GET returned an empty 200 on the reference and returns 405 in the Worker.

### Live Playwright file operations

**2026-12-29 · ownCloud Web 12.3.6, desktop Chromium, Cloudflare staging and Google Drive.** All three [live cases](../test/e2e/owncloud-web-live.e2e.test.ts) passed with deployed OIDC, the Worker’s SQLite Durable Objects and a dedicated Drive root. Each fresh browser context followed the sandbox folder’s DAV permanent link. The fixture moved the sandbox to Trash and the staging deployment was deleted. No Android device was used.

**Authentication.** An initial file API run used Basic authentication and a local issuer. The final [headless login procedure](../test/e2e/AGENTS.md#live-owncloud-web) used `cloudflared` to log a user in to the Access application protecting only `/oauth/authorize`. Playwright forwarded the Access token only to that endpoint. Web exchanged the authorization code at the deployed Worker and used its Bearer tokens for file operations. Basic credentials were limited to fixture setup and cleanup. A second CLI login reused the cached session without a browser prompt.

The file management case advanced only Chromium’s clock past the access token’s declared lifetime. The deployed token endpoint returned 200 for a refresh grant and supplied a different access token. Web then used that token for a PROPFIND that returned 207. This verifies Worker OIDC renewal within an active Access session. Access session expiry and reauthentication were outside this run.

| Files operation | Live evidence |
| --- | --- |
| Create, upload, download and overwrite | The browser created a directory and uploaded a text file and an empty file. Both downloads matched. The Replace action produced the expected replacement bytes. |
| Rename, copy, move and delete | Web renamed the file, copied it to the new directory and downloaded the copy with matching bytes. Cutting and pasting the empty file moved it out of the source. Deleting the copy returned 204 and it stayed absent after reload. |
| Preview and search | Chromium decoded the authenticated PNG preview. The PDF opened from the listing and again from the search results. Both downloads matched the source bytes and the viewer object appeared. PDF page rendering was outside this check. |
| Upload recovery | A simulated connection reset interrupted the second PATCH of a 24 MiB + 3 byte file. Web used HEAD to recover the previous offset, resumed the same TUS session with one POST overall, and downloaded identical bytes after a reload. The tab remained open during recovery. |

**Search timing.** Submitting immediately after filling the search box sometimes left the list empty on staging. One run issued a list request with limit 200 followed by a suggestion request with limit 8. Only the latter completed, returning 207 with both matching files. Waiting for visible suggestions before pressing Enter allowed the full results page to load and the PDF to open. The test follows that sequence.

### Search timing on the reference server

**2026-12-29 · Chromium 141, Web 12.3.6 and oCIS 8.2.3.** A local oCIS instance served the same unmodified Web release through `WEB_ASSET_CORE_PATH`. The browser signed in through oCIS OIDC and searched for a single text file. On the fast loopback connection, all five immediate submissions and both submissions after suggestions appeared showed the matching file.

To reproduce the overlap seen on staging, Playwright paused the browser clock, filled the search box and pressed Enter immediately. It fetched the real list REPORT with `route.fetch()` and held the response while advancing the clock past Web’s 500 ms suggestion debounce. The response body and status were unchanged.

| Observation | Original oCIS | Local Worker with MockDrive |
| --- | --- | --- |
| Full list REPORT (limit 200) | Server returned 207 | Server returned 207 with the matching PDF |
| Later suggestion REPORT (limit 8) | 207 with one suggestion | 207 with the matching PDF |
| Browser | List request cancelled with `net::ERR_ABORTED`, “No results found” | Same cancellation and empty list |

Web uses the same restartable search task for suggestions and the full list. A later suggestion can cancel a pending list request. Waiting for suggestions before pressing Enter avoids this overlap. The Worker applies no special handling to either limit.

### Files capability review

**2026-12-29 · Unmodified Web 12.3.6, desktop Chromium, Miniflare and MockDrive.** Playwright inspected visible controls and API traffic in a personal Space. The four [local Files journeys](#playwright-files-acceptance) passed after the changes below.

| Surface | Observed behavior |
| --- | --- |
| Application switcher, navigation and top bar | The switcher offered Files only. No project or team Spaces, Space administration, shared items, favorites, deleted files or notification bell appeared. |
| File, folder, current folder and search result menus | No sharing, public link creation, federation, favorites, locks or online editing actions appeared. Copy permanent link remained available and requires authentication. |
| Details, Actions, multi-selection and preview | No activity feed, version history, collaborators or sharing panel appeared. The image opened with viewer controls. Normal Files operations issued no requests for the excluded features. |
| Downloads | Omitting `files.archivers` exposed a legacy archive action. Downloading a folder requested `GET /ocs/v2.php/cloud/user/signing-key` and failed with 404. Returning `files.archivers: []` removed archive downloads for folders and multiple selections. Single-file downloads still passed. |

**Preferences outside Files.** Opening Preferences initially produced two account-data errors. The reference server returned 201 for `POST /api/v0/settings/bundles-list` with `{}` and `values-list` with `account_uuid: "me"`. It also accepted `"me"` for assignments and returned 404 for permissions. An unmatched bundle filter on oCIS returned `{}`. The [Worker’s settings lists](webdav-behavior.md#ocis-bootstrap-discovery-ocs-and-personal-space) consistently return explicit empty arrays for this profile. Preferences now loads without errors. Web still offers email notification and language changes. The Worker sends no notifications and cannot save either preference. Toggling notification mail returned 404 from `POST /api/v0/settings/values-save`, and changing language returned 405 from `PATCH /graph/v1.0/me`.

### Static Assets on staging

**2026-12-24 · Chrome on PFVM10, Android 12.** The [same-origin deployment](owncloud-web.md) served `/`, `/index.html`, both OIDC callback pages and the runtime configuration with 200 and `no-store`. The entry module returned JavaScript. Unauthenticated DAV and Graph calls returned 401 and an unknown route returned 404.

The browser signed in through Cloudflare Access and opened the personal Space. A separate WebDAV fixture created an isolated directory and uploaded `WebAssetsCheck.txt` (201). Chrome opened that directory in Web and listed the 24-byte file. Before the meta endpoint was added, the Graph root link returned 302 to `/index.html#/files/spaces/personal/files`. Opening the link with the dollar sign encoded as `%24` returned the browser to the root.

The initial account menu offered “Log in” despite a working session. A local oCIS 8.2.3 `GET /graph/v1.0/me` returned `onPremisesSamAccountName` equal to the admin login. Returning the authenticated DAV login in that field restored the account menu. After redeployment, Chrome displayed the logout action and confirmed successful Web logout. This did not test Access session expiry or token renewal. The test directory was moved to Trash and staging was deleted. [Remaining acceptance scope](ocis-compatibility.md#owncloud-web-target).

### Selective static routing

A second staging deployment used [selective routing](owncloud-web.md#routing-and-troubleshooting). Before OIDC secrets were installed, a GET for one file in each of the six public directories and for `/manifest.json` returned 200 while the Web entry points, callbacks and configuration returned 503. After secret sync the HTML routes returned 200 with `no-store` and `no-referrer`. A conditional manifest request returned 304. An unauthenticated DAV PROPFIND and Graph profile GET returned 401. A missing script, unknown path and unknown Space link returned 404. The deployment was removed after verification. The local Chromium sign-in, folder and logout probe also passed with the new routing rules.

### Permanent links and path recovery

**2026-12-24 · Worker and unmodified Web 12.3.6.** The [Chromium test](../test/e2e/owncloud-web.e2e.test.ts) saved the folder and image links returned by DAV before moving `ProbeFolder` to `RenamedFolder`. Reloading the old Files URL triggered a 404, a successful lookup of the bare folder ID and navigation to the new path. The saved file link opened the PNG in Preview and the image loaded again on refresh. The saved directory link opened the renamed directory. Miniflare served all requests, including meta, with MockDrive as storage.

**Cloudflare staging and Google Drive.** The deployed Worker advertised `files.privateLinks`. A Basic-authenticated fixture uploaded `Meta Check & 100% #1.txt` and saved both permanent links before renaming the parent from `Before` to `After`. Both the bare and Space-qualified file IDs resolved to the new path. The folder link redirected to the Web hash router and unauthenticated meta returned 401. Chrome on the PFVM10 opened that saved link and displayed the file under `After`. After Web logout and a DAV DELETE of the file, its ID returned 207 with an empty path. The fixture directory was moved to Trash and staging was deleted.

**Reference server.** On [oCIS 8.2.3](#reference-reproduction-outline), create a directory and a file under the personal drive, then request `oc:fileid` and `oc:privatelink` on their DAV paths. The link uses `/f/<spaceId>%21<resourceId>` for the DAV ID `<spaceId>!<resourceId>`. The Graph root link uses just the Space ID. Send the following authenticated request with either ID.

```http
PROPFIND /dav/meta/<id> HTTP/1.1
Depth: 1
Content-Type: application/xml

<d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
    <d:prop><oc:meta-path-for-user/></d:prop>
</d:propfind>
```

The [meta handler](https://github.com/owncloud/reva/blob/1f913eb5c1b8/internal/http/services/owncloud/ocdav/meta.go) returned one response in a 207 multistatus with `oc:meta-path-for-user`, `oc:id`, `oc:fileid` and `oc:spaceid`. Both the Graph Space ID and the DAV root ID resolved to `/`. The folder resolved to `/Docs`. The file path was XML text, with the decoded value `/Docs/测 试 & 100% #1.txt`. After a MOVE to `/renamed.txt`, the same ID returned the new path. Depth 0 with URL-encoded delimiters and a trailing slash also worked.

| Reference request | Observed result |
| --- | --- |
| Missing authentication | 401 |
| Authenticated GET, empty PROPFIND body, allprop or only `oc:fileid` | 400 |
| Bare resource UUID without the Space prefix | 404 |
| Unknown resource UUID in the current Space, or the same ID after DELETE | 207 with an empty path |
| PROPFIND on `/dav/meta/` with the requested property | 207 with a 404 propstat |

[Web matches a Space by ID prefix](https://github.com/owncloud/web/blob/v12.3.6/packages/web-pkg/src/composables/resources/useGetResourceContext.ts) before its [Depth 1 meta lookup](https://github.com/owncloud/web/blob/v12.3.6/packages/web-client/src/webdav/getPathForFileId.ts). The Worker uses Space-qualified permanent links and keeps the existing bare Drive IDs in ordinary DAV responses. Both forms go through the same [SyncIndex root membership check](ocis-compatibility.md#root-membership-for-planned-endpoints).

## Graph drive discovery across versions

**2026-12-24 · Official oCIS 8.2.3 Linux amd64.** A fresh local admin account returned the same personal drive field names, HTTP statuses and sorted drive types for `/graph/v1.0/me/drives` and `/graph/v1beta1/me/drives`. The [49 observations per version](probes/2026-12-24/graph/observations.json) include the unfiltered collection and 48 distinct filters. Both versions included `driveAlias: "personal/admin"`, `webUrl: "https://localhost:9200/f/<spaceId>"` and `root.webDavUrl`. Settings POSTs for roles, assignments and permissions returned 201 with `bundles`, `assignments` and `permissions` respectively. Graph beta role definitions returned 200 with a bare array.

To repeat, use the [local server setup](#reference-reproduction-outline) with the [pinned binary](probes/2026-11-17/http/README.md#reproduce). For each path, GET the unfiltered collection with Basic authentication and find the personal drive ID. Substitute it for `<spaceId>` in each non-null filter, URL-encode the expression as the value of `$filter` and GET the collection again. Compare the status and sorted `value[].driveType` for successful responses. A null `driveTypes` denotes an error. The fixture combines matching results from both versions.

The [Worker tests](../test/worker/ocis-discovery.test.ts) replay the filters once against the shared handler, retaining only personal drives from the reference results. The reference also exposed a virtual drive, an admin owner and a user-specific alias. The Worker maps all authenticated users to one shared root, omits the owner and uses the stable alias `personal/files`. It retains the extra top-level ETag for Desktop. The [Web probe](#owncloud-web-1236) passed with the unified response. The [staging check](#static-assets-on-staging) verified direct navigation to the personal root. The [Android regression](#android-regression-after-graph-unification) also passed against staging.

## Target versions and source references

- **ownCloud Desktop 7.1.1**, commit `9525d7331115d04ab0dd7646db3d0c084c7a1599` ([source](https://github.com/owncloud/client/tree/9525d7331115d04ab0dd7646db3d0c084c7a1599))
  - Linux `ownCloud-7.1.1.19543-x86_64.AppImage` (SHA-256 `d4e97ded7ac09031d1f1d540dd63275c4a1fc28df2ee4798f82b8e6dcbe28548`) extracted cleanly (`Qt 6.8.3`, `OpenSSL 3.4.5`), but has no `owncloudcmd`. Launching GUI under dummy Xorg failed because the sandbox blocks `AF_UNIX` socket creation (`QLocalServer` reported `EPERM` / `"Already running, exiting"` before login).
- **ownCloud CLI 6.0.3.18040**, source `7c8209b457e0fceeb56efcf771384b1eefa9de27` (Linux AppImage SHA-256 `6e86833830398d33b834ff4496e5a2e9a905d5a39e475a1a8e84d23c32b0cc0d`, provides `AppRun --cmd` over Basic auth).
- **Cyberduck CLI 9.6.0.46406**, source `7ca434ece1b7502faec04c9f9c1b2bebbf4e5d35`.
- **rclone 1.76.0**, `vendor = infinitescale`.
- **Official oCIS reference server v8.2.3** (Linux binary SHA-256 `7a386c4e85ffe629d6ffdfb0a0ea4e60c87ac3620892b9534d0a3ec8b14fc68a`).

Inspected source modules:
- **Desktop 7.1.1**: `determineauthtypeadapter.cpp` (Bearer requirement), `discoverwebfingerserviceadapter.cpp` (issuer discovery), `oauthpagecontroller.cpp` (Spaces requirement), `oauth.cpp` (PKCE, token fields, refresh, basic/post client auth), `checkserverjobfactory.cpp` (`status.php`), `fetchuserinfojobfactory.cpp` (OCS user), `capabilities.cpp` (sharing default `true`, notifications presence check, `SHA1` default, `pollinterval` parsed as milliseconds), `graphapi/jobs/drives.cpp` & `graphapi/space.cpp`, `propagateuploadtus.cpp` (`creation-with-upload`, metadata, chunks, `HEAD` recovery, empty POST, completion fallback), `propagateuploadcommon.cpp` (`mtime`/preconditions), `discoveryphase.cpp` (PROPFIND properties), `propagatedownload.cpp` (ETag & resume validation).

## Source-derived compatibility matrix

| Area | Finding | Evidence |
| --- | --- | --- |
| Authentication | Desktop requires Bearer + OAuth code/PKCE; Basic-only rejected | Source + oCIS OIDC HTTP probe |
| Discovery | `status.php`, OCS user/capabilities, Graph drives, enabled Spaces required | Source + oCIS HTTP probe |
| TUS | `creation-with-upload` mandatory on Desktop; clients cap POST/PATCH | Source + CLI 6 / rclone / Cyberduck probes |
| Paths | Desktop sends relative subpath in `filename` | Source |
| Recovery | `HEAD` offsets, completion `ETag`/`OC-FileID`/`OC-Perm` (`PROPFIND` fallback), zero-byte POST | Source + oCIS HTTP probe |
| Download | Desktop requires `ETag` and validates `Content-Range`/length on resume | Source |
| CRUD | Distinct `201`/`204`/`409`/`412` expectations | Source + oCIS HTTP/client probes |
| Sync | Root/directory `eTag` controls subtree traversal skipping | Source + oCIS HTTP probe; Drive strategy open |
| Preview | DAV `preview=1` | oCIS HTTP probe |
| Local rclone baseline | 25 MiB + 123 B in 3 PATCHes under 12 MiB cap; SHA-256/`mtime` match; single PUT `413` | Local Worker + DO + MockDrive |
| 7.1.1 GUI / Windows / Real ingress | Not yet executed end-to-end | Open gate |

## Reference server HTTP and OIDC probes (oCIS 8.2.3)

### HTTP & WebDAV contract (54 requests, 66 assertions)

Captured in [ocis-reference-observations.json](ocis-reference-observations.json) and [probes/2026-11-17/http/validation.json](probes/2026-11-17/http/validation.json):
- **Bootstrap**: OCS user/capabilities, Graph `/me/drives`, OIDC discovery JSON, unauthenticated DAV `401`. Wait for Graph/services beyond `status.php` at startup (early requests returned transient `502`).
- **DAV & preconditions**: `PROPFIND` `207` mixed `200`/`404` propstat; `Range` `206` and out-of-range `416`; missing file `404`; missing-parent `MKCOL` `409`; `COPY` `Overwrite: F` `412`; stale `If-Match` `PUT` returned **`409`** (preserving target bytes; differs from `412`); `COPY`/`MOVE` content checks.
- **TUS lifecycle**: data-bearing `POST` accepted `3/6` bytes; `HEAD` returned offset `3`; stale `PATCH` offset returned `409`; final `PATCH` returned `204` (`Upload-Offset: 6`); completion returned `OC-FileID` without `ETag`/`OC-Perm`; **completed `HEAD` returned `404`** (matching our target `13B` immediate-cleanup design; current `dev` still retains a 24h `200` receipt until migrated). Zero-length `POST` created an empty readable file; `filename` `probe-run/path-file.txt` at Space root resolved to the nested path.
- **Restart recovery**: terminating and restarting the local oCIS process mid-upload preserved offset `3`, resumed via `HEAD`, and completed `abcdef`.
- **Previews**: `96×64` PNG (207 B) with `preview=1&x=32&y=32` returned a `32×32` PNG (103 B) while original `GET` stayed 207 B; plain text returned a generated JPEG (`200`); opaque binary returned `404`.
- **Sync root ETag**: uploading a descendant changed Graph personal `root.eTag`.
- **Locking**: reference `LOCK` returned `200` and conflicting lock returned `423` (Desktop must be tested with locks disabled in our profile).

### Reference OIDC HTTP probe (19 records across two instances)

Captured in [probes/2026-11-17/oidc/results.json](probes/2026-11-17/oidc/results.json):
- Discovery, login, consent (`200`), callback redirect (`302` with `code`), `S256` PKCE exchange (`200` with `access_token`, `id_token`, `refresh_token`, `expires_in`, `token_type`), Bearer Graph `200`, and refresh `200`.
- Wrong-password login returned `204`; invalid Bearer returned `401`; code replay returned `400 invalid_grant`.
- Invalid PKCE verifier returned `400 invalid_grant` and **consumed the code** (subsequent retry with the correct verifier also failed `400 invalid_grant`).

### Reference reproduction outline

Use a disposable temporary directory and local password (never real Drive credentials):

```sh
export OCIS_CONFIG_DIR="$TMPDIR/ocis-probe/config"
export OCIS_BASE_DATA_PATH="$TMPDIR/ocis-probe/data"
export OCIS_URL=https://localhost:9200 OCIS_INSECURE=true
export PROXY_ENABLE_BASIC_AUTH=true
ocis init --insecure true --admin-password "$LOCAL_TEST_PASSWORD"
ocis server &
# Read personal root.webDavUrl from Graph after startup settles:
# AppRun --cmd --trust --non-interactive --user admin --password "$LOCAL_TEST_PASSWORD" \
#   --server https://localhost:9200 LOCAL_DIRECTORY SPACE_WEBDAV_URL /
# rclone: type=webdav, vendor=infinitescale, url=SPACE_WEBDAV_URL
```

## Controlled chunk-announcement experiment

Varied only oCIS `FRONTEND_UPLOAD_MAX_CHUNK_SIZE` across `10,000,000`, `8,388,608` (8 MiB), `12,582,912` (12 MiB), and the selected default `10,485,760` (10 MiB) using a **26,214,403-byte** file (SHA-256 `7be259d71245aebcf1073acdc3c2262f8910873766ce02358df010cbdf2c68a3`) behind a local TLS recording proxy ([ocis-chunk-negotiation.json](ocis-chunk-negotiation.json)):

| Client | Server `max_chunk_size` | Creation `POST` body | Subsequent `PATCH` bodies |
| --- | ---: | ---: | --- |
| ownCloud CLI 6.0.3 | `10,000,000` | `10,000,000` | `10,000,000`; `6,214,403` |
| ownCloud CLI 6.0.3 | `8,388,608` | `8,388,608` | `8,388,608`; `8,388,608`; `1,048,579` |
| ownCloud CLI 6.0.3 | `12,582,912` | `12,582,912` | `12,582,912`; `1,048,579` |
| ownCloud CLI 6.0.3 | `10,485,760` | `10,485,760` | `10,485,760`; `5,242,883` |
| rclone 1.76.0 | all 4 values | `0` | `10,485,760`; `10,485,760`; `5,242,883` |
| Cyberduck CLI 9.6.0 | all 4 values | `0` | `10,485,760`; `10,485,760`; `5,242,883` |

All 12 uploads downloaded with matching SHA-256. Note:
- **ownCloud CLI 6.0.3** uses `min(remaining, max_chunk_size)` (same pattern in Desktop 7.1.1 `propagateuploadtus.cpp`), including on the initial `POST`. oCIS's internal Go client (`User-Agent: Go-http-client/1.1`) forwards `creation-with-upload` bodies as internal `PATCH`es, which the trace validator excludes from client totals.
- **rclone 1.76.0** hard-codes `ChunkSize = 10 MiB` for `vendor = infinitescale` (`webdav.go`). Passing `--webdav-nextcloud-chunk-size 8Mi` or `12Mi` against an 8 MiB server capability still produced 10 MiB chunks.
- **Cyberduck CLI 9.6.0** uses `min(local tus.chunk.size, remaining)` (`TusUploadFeature.java`, default 10 MiB). Overriding via `env 'tus.chunk.size=...'` (`8388608`, `12582912`, `262144`) changed client `PATCH` sizes as expected (3×8 MiB + 1 MiB + 3 B; 2×12 MiB + 1 MiB + 3 B; 100×256 KiB + 3 B), all matching source SHA-256.
- **Selected default**: **10 MiB (`10,485,760` bytes, 40 × 256 KiB)**, aligning CLI clients with rclone/Cyberduck while maintaining a separate accepted ingress ceiling and durable tail reblocking for smaller or unaligned requests (e.g., `10,000,000` leaves `38,528` bytes mod 256 KiB).

### Client CRUD & wire quirks

- **21-command CRUD pass**: `mkdir`, Unicode/space names, empty files, copy, move, overwrite, download, and delete succeeded across all 3 clients (`cli`/`rclone` downloads hash-verified). Cyberduck copy performs `GET` + `PUT` rather than server-side `COPY`. Cyberduck also uploaded and downloaded a **110,000,000-byte** file (empty `POST`, ten `10,485,760`-byte `PATCH`es, `5,142,400`-byte final `PATCH`, matching SHA-256 `d04c2e7d8c8e01027ddd2ba299705657a43306d395aeceeb8f008fa7abd69bf3`).
- **Cyberduck `Upload-Metadata` quirk**: sends `Upload-Metadata: filename <base64>, filetype application/octet-stream,` (unencoded `filetype` and trailing comma).
- **rclone `PROPPATCH` construction**: `rclone touch` sent a 337-byte body containing `{DAV:}lastmodified` (integer Unix seconds) and `{http://owncloud.org/ns}checksums` ([rclone-proppatch-construction.json](probes/2026-11-17/clients/rclone-proppatch-construction.json)).

## Source-verified minimal profile contracts (`OC-02`, 2026-11-27)

To resolve remaining `OC-02` protocol ambiguities without a headless GUI environment, a targeted source and upstream fixture audit was performed against the pinned `owncloud/client@9525d7331115d04ab0dd7646db3d0c084c7a1599` (plus `owncloud/libre-graph-api-cpp-qt-client@main`) and Desktop `test/testconnectionvalidator/` fixtures. Canonical fixtures and field contracts are recorded in [ocis-client-contracts.json](ocis-client-contracts.json). Key parser-enforced invariants identified by the audit:

- **WebFinger & OIDC discovery**: Desktop `urlpagecontroller.cpp:223` falls back cleanly to standard single-instance `status.php` + OIDC discovery when `/.well-known/webfinger` returns `404` (avoiding Desktop's multi-instance `DiscoverWebFingerServiceAdapter` `application/json` check and post-login `acct:me@<host>` `WebFingerLookupAdapter` flow). Desktop uses `client_secret_basic`/`client_secret_post` and calls `/ocs/v2.php/cloud/user` (ignoring `id_token`/`userinfo`/`jwks`); `id_token` signing standardizes on `RS256` to match oCIS 8.2.3.
- **Minimal `status.php` & `capabilities`**: In OCS capabilities, `core.webdav-root` stays `"webdav"` and `checksums` stays lowercase (`["sha1", "md5", "sha256"]` / `"sha1"`) matching oCIS 8.2.3; `files_sharing.api_enabled=false` and `files_sharing.public.enabled=false` must be explicit (Desktop defaults both to `true`), `spaces.version` is required by Desktop `SpaceSupport::isValid()`, and `ocs.data.version` should be populated.
- **Graph `/graph/v1.0/me/drives`**: Desktop `Space::setDrive()` checks `root.eTag`, whereas `ETagWatcher::slotSpaceChanged()` reads top-level `OAIDrive::getETag()` (`space->eTag()`), so **both top-level `eTag` and `root.eTag` must be populated and updated together**; `drive.id` must equal `root.id`. `root.webDavUrl` must use literal `$` and **omit any trailing slash**. `quota`, `owner`, `special`, `webUrl`, `description`, and `virtual/shares` are all safe to omit.
- **DAV, TUS, & Conflicts**: Desktop requires `PROPFIND` `Content-Type: application/xml; charset=utf-8` and non-empty `oc:permissions` (`" WDNVCKRSMmz"`). Desktop journal resume sends `HEAD <tus-location>` **without** `Tus-Resumable` (`propagateuploadtus.cpp:123`), so TUS `HEAD` must tolerate an omitted header. rclone 1.76.0 sends `OC-Checksum` on TUS `POST`. TUS responses advertise `Tus-Extension: creation,creation-with-upload,checksum` and `Tus-Checksum-Algorithm: sha1,md5,sha256` and verify per-chunk digests via Web Crypto. Desktop natively maps `If-Match` `412 Precondition Failed` to conflict/rediscovery.

## Offline upload recovery (`OC-09`)

- The [runtime restart test](../test/unit/tus-runtime-restart.test.ts) stops Miniflare after the DO starts an outbound PUT and before MockDrive accepts its body. A new Worker runtime reopens the same SQLite storage. TUS `HEAD` probes Drive, which returns `308` without a `Range`, and preserves the previously acknowledged tail.
- The [Worker tests](../test/worker/tus.test.ts) cover lost intermediate and final Drive responses, a disconnected final response body, a lost client acknowledgement, offset conflicts, and rate limits after a partial Drive acknowledgement. They check the recovered offsets and Drive request ranges, resume with different chunk sizes, and compare the DAV download SHA-256 with the source bytes.

## ownCloud Android 5.0.0 on Android 12 (2026-12-18)

**Supported for one personal Space.** Device testing began on 2026-12-18 and concluded on 2026-12-24. See the [support scope and known limitations](ocis-compatibility.md#owncloud-android-support).

Tested the installed `com.owncloud.android` release (version code 50000000, build `cfaaa3151`) on a PFVM10 via ADB. The staging custom domain served the Worker with SQLite Durable Objects and a dedicated Google Drive folder. The browser handled Cloudflare Access. Evidence below combines the device UI, sanitized Worker request summaries and independent reads via the generic WebDAV mount.

| Journey | Observed result |
| --- | --- |
| Sign in | WebFinger `404`, status `200`, anonymous `PROPFIND /remote.php/dav/files/` `401`, OIDC discovery `200`, browser authorization `302` with PKCE S256 and `oc://android.owncloud.com`, token exchange `200`. The app opened the file list and retained the account across a cold start. |
| Space discovery | OCS v2 user and capabilities JSON and Graph `/me/drives` returned `200`. The initial `/graph/v1.0/me` requests returned `404`, triggering [the client's empty user ID and group list fallback](https://github.com/owncloud/android/blob/v5.0.0/owncloudDomain/src/main/java/com/owncloud/android/domain/spaces/usecases/RefreshSpacesFromServerAsyncUseCase.kt). The December 23 retest below confirmed both profile requests now succeed. |
| Folder listing | Before the fix, `PROPFIND` returned `207` but the client showed an empty list. Device logs showed `NumberFormatException` parsing an ISO creation date. Omitting `DAV:creationdate` restored the listing. The [Android parser](https://github.com/owncloud/android/blob/v5.0.0/owncloudComLibrary/src/main/java/com/owncloud/android/lib/resources/files/RemoteFile.kt#L111-L113) calls `toLong()` on that value. The Worker now [selects properties by mount](webdav-behavior.md#drive-backed-live-properties) for all clients. |
| Cross-client read and write | The [opt-in Android suite](../test/e2e/AGENTS.md#live-owncloud-android) drives the phone to create a folder, writes `Android 你好 #1.txt` through WebDAV, then checks the displayed contents before and after a same-length overwrite. |
| Folder search | Entering `Android` in the test folder narrowed three files to the two matching names. No `REPORT` was observed, so this verifies only in-folder filtering. |
| Available offline | Marked a text file for offline use, verified the completed download in the Offline tab, then overwrote it through WebDAV. Opening it there while connected displayed the new-version notice and the replacement text. The device remained online. |
| In-app upload | Before enabling Chunking NG, selected a generated 12,582,969-byte file via the Android file picker. A single `PUT` to the personal Space returned `201`. The WebDAV download returned `200` with identical length and SHA-256. The [Android 5.0.0 upload paths](probes/2026-12-22/android/README.md#upload-protocol) implement ordinary PUT and legacy DAV chunking. The picker’s Recent list did not consistently expose newly staged files, so this check remains manual. |
| Large share | With [Chunking NG enabled](probes/2026-12-22/android/README.md#sequential-chunking-ng-on-staging), the app sent 105 MiB in 11 data parts and one empty part. MOVE returned `201` and the downloaded SHA-256 matched the phone file. |
| Image | The Space preview request for a PNG with `preview=1`, `x=256` and `y=256` returned `200`. Opening the image fetched the original with `200` and displayed it correctly. |
| File operations | Folder creation, rename and copying the text file into the renamed folder returned `201` for `MKCOL`, `MOVE` and `COPY`. The copy read back with the original text. Deleting the nonempty folder returned `204` and removed it from the list. |

**Graph profile, retested 2026-12-23.** After signing into staging on Android 5.0.0 and refreshing the personal Space, the Worker logs showed `200` for `/graph/v1.0/me`, `/graph/v1.0/me?$expand=memberOf` and `/graph/v1.0/me/drives`. The app opened the file list and Space PROPFIND returned `207`. A separate Basic Auth probe verified the profile fields and the empty group array. No project Space or group permissions were tested.

**Reopening updated text.** On two runs the first tap after a same-length overwrite left the device on file details or an empty list titled with the filename. A separate manual run with an ASCII filename reproduced the empty view. Both depth-zero and directory DAV responses still reported `text/plain`, and a direct GET returned the new bytes. Returning to the parent and opening the file again displayed the new text. The device test allows one such reopen and requires the replacement body. The [reference comparison](probes/2026-12-22/android/README.md) reproduced both views on official oCIS, including the empty view after a size change.

**Incoming Android shares, retested 2026-12-22.** Selecting a staging subfolder in the Android share picker previously crashed `ReceiveExternalFilesActivity`. The [reference comparison](probes/2026-12-22/android/README.md#incoming-android-shares) isolated the missing `files_sharing.search_min_length` field. After deploying the fix, staging returned the integer `3` in JSON and the corresponding element in XML on both OCS versions. The [device regression test](../test/e2e/owncloud-android.e2e.test.ts) sent text via `ACTION_SEND`, selected the personal Space and a new subfolder, and verified the uploaded contents through WebDAV. Sharing with users and public links remained disabled.

### Android regression after Graph unification

On 2026-12-24 the installed ownCloud app on the PFVM10 (Android 12) signed in to a fresh staging deployment through Cloudflare Access. The authorization redirect returned 302 and token exchange returned 200. Before the separate HTTP probe began, the Worker recorded successful Graph v1.0 `/me` and `/me/drives` requests. The app opened the personal file list.

- The live WebDAV fixture created an isolated folder in Google Drive and uploaded `GraphCheck.txt` (201). After pull-to-refresh, the phone opened the new folder and its text preview matched the uploaded content.
- The phone created `AndroidCheck` in that folder (MKCOL 201). An independent Depth 0 PROPFIND against the new directory returned 207.
- Separate Basic-authenticated GETs to both Graph drive collections returned 200. Each returned the expected alias, the same-origin `/f/<spaceId>` URL and matching drive and root IDs. The beta request came from the fixture. Android used v1.0.

The operator drove the app through Mobile MCP. This focused regression did not repeat the large upload or background camera suites. The fixture moved the sandbox to Trash, the phone returned to the login screen after removal of the temporary account, and the staging Worker was deleted.

### Android regression with a fixed Space ID

**2026-12-31 · PFVM10, Android 12, Worker `ae4319d`.** The [regular Android suite](../test/e2e/owncloud-android.e2e.test.ts) passed all three cases in 273 seconds on a fresh staging deployment. Graph returned `gdrive$root`. The phone shared text and a 12 MiB MediaStore file into a test folder. WebDAV reads matched the text, file length and on-device SHA-256. The phone also created a folder and displayed both revisions of a text file after a same-length overwrite.

In landscape, the share picker initially showed only two rows. The first run timed out before selecting the test folder. The fixture now scrolls the picker to the exact folder name and checks the selection before uploading. The suite cleaned up the sandbox, the phone returned to the sign-in screen after the temporary account was removed, and the staging Worker was deleted. This run did not cover background camera uploads or virtual search paths.

### Android regression with composite IDs

**2026-12-29 · PFVM10, Android 12, ownCloud 5.0.0 release `cfaaa3151`.** The phone signed in to an isolated staging deployment through Cloudflare Access. The [three regular device tests](../test/e2e/owncloud-android.e2e.test.ts) passed in 286 seconds against a real Google Drive test folder.

- The Android share picker accepted text via `ACTION_SEND` and uploaded it into a personal Space subfolder. A separate WebDAV GET matched the submitted text.
- Sharing a 12 MiB MediaStore file through ownCloud produced a download with the expected length and the same SHA-256 as the phone copy.
- The app created a folder and opened `Android 你好 #1.txt`. It displayed the expected text both before and after a same-length WebDAV overwrite. This case allows the [previously observed reopen](#owncloud-android-500-on-android-12-2026-12-18).

A separate Mobile MCP run checked the [new ID model](webdav-behavior.md#ocis-resource-paths-and-permanent-links) through the app and independent authenticated DAV requests. The account survived an app restart. Graph returned one personal Space with matching drive and root IDs. The app displayed the four-color PNG and opened the text fixture. A thumbnail GET by resource ID returned 200 with an image content type and the original PNG download matched the fixture bytes.

| Phone action | Independent check |
| --- | --- |
| Rename the downloaded text file | The resource ID stayed the same. Direct ID GET returned the expected content and `OC-FileID`. Meta returned the renamed path. |
| Copy into a new folder | The copy had a distinct ID and the destination folder’s `oc:fileid` as its `oc:file-parent`. Both the phone and direct ID GET returned the original text. |
| Move the original into another folder | The original ID was preserved, its parent and meta path changed, and HEAD on its old path returned 404. The phone reopened the moved file. |
| Delete the nonempty copy folder | The folder disappeared after refresh. HEAD on its path and GET on the copied file's ID both returned 404. |

Both sandbox folders were moved to Trash. The phone showed an empty file list after refresh. The temporary account was removed and the staging Worker was deleted. This run did not repeat the 105 MiB case, background camera uploads or long-session renewal.

### Android background transfers and token refresh (2026-12-23)

The PFVM10's default background policy froze ownCloud during automatic uploads. One photo reached Drive but appeared as failed on the phone. Two videos completed after bringing ownCloud to the foreground. With full background activity enabled, a JPEG and MP4 uploaded in the background, matched their original SHA-256 values and appeared as successful on the phone.

The phone renewed an expired access token and retried the Graph request without another browser login. A 48 MiB upload interrupted after its first part entered the failed list. One tap after reconnecting restarted the upload at part 0. The downloaded SHA-256 matched the original. The Space picker still allowed a personal Space destination when `/api/v0/settings/permissions-list` returned `404` during this run. See the [device checks and request sequence](probes/2026-12-23/android/README.md).

**Settings permissions, 2026-12-24.** The Worker now [returns an empty permission list](webdav-behavior.md#ocis-bootstrap-discovery-ocs-and-personal-space) for the authenticated user's Graph ID. A staging HTTP probe confirmed `201` with Basic authentication, `404` for a different ID, `400` for a missing ID, `401` without credentials and `405` for GET. Staging logs also confirmed `201` for the Android 5.0.0 Space picker's POST after OIDC sign-in. The `ACTION_SEND` text test selected a personal Space subfolder, uploaded the file and verified its contents over WebDAV.

### Creation time by mount (2026-12-22)

A staging probe read the same Drive file through the configured generic mount and all four oCIS routes. Explicit `PROPFIND` requests with the Android 5.0.0 and generic User-Agent strings returned identical property statuses on each route. The generic mount returned `DAV:creationdate` matching `G:createdTime`. The oCIS routes returned a `404` propstat for `DAV:creationdate` and omitted it from `allprop` and `Prefer: return=minimal` responses. Both Space search `REPORT` routes omitted it too. All 22 responses preserved the same `G:createdTime` and `DAV:getlastmodified` values.

The Android 5.0.0 device suite passed against this deployment in 126 seconds. It created a folder through the app and verified both revisions of the text file in the viewer. The suite still permits one reopen after an overwrite.

## Remaining acceptance gaps and retained artifacts

Open gates tracked in [todo.md](../todo.md#ocis-兼容层实施计划):
- Runtime end-to-end validation and live Staging traffic capture (`wrangler tail` / sanitized logging) for Linux/Windows Desktop OAuth/sync/polling (`OC-10`).
- Minimal-capability fallbacks, conditional TUS overwrite with Drive-digest checksum verification, Drive `changes.list` sync strategy (`OC-03`–`OC-08`).
- Live Cloudflare ingress limits (`OC-10`).

Retained probe artifacts:
- Verified Desktop 7.1.1 source contracts and canonical fixtures: [ocis-client-contracts.json](ocis-client-contracts.json)
- Reference server HTTP captures: [ocis-reference-observations.json](ocis-reference-observations.json)
- Chunk negotiation matrix: [ocis-chunk-negotiation.json](ocis-chunk-negotiation.json)
- Probe scripts, logs, and unit tests: [probes/2026-11-17/README.md](probes/2026-11-17/README.md)
- Real Drive `version` check: [probes/2026-11-18/drive-version.json](probes/2026-11-18/drive-version.json)
