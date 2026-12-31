# Google Drive mock contract

[test/support/mock-drive.ts](mock-drive.ts) implements `MockDrive`, a bounded in-memory baseline for behavior observed on live Google OAuth and Drive APIs. The WebDAV and TUS suites exercise it in `workerd`. Default tests never load `.dev.vars`, contact Google, or mutate live Drive files.

## Verification commands

```sh
pnpm install --frozen-lockfile
pnpm exec tsc --noEmit
pnpm exec tsc --noEmit -p test/tsconfig.json
pnpm test --run
pnpm run build
```

## Test fixtures

- Worker suites can use `useMockDrive(seed)` from [worker.ts](worker.ts) for a fresh Drive per test. Pass a seed function or use `seedStandardDrive` from [client.ts](client.ts). Use `drive.addFiles(files)` when seeding large trees so inherited Trash state is calculated once.
- Use `request()` for authenticated requests through Miniflare. Use `invokeWorker(bindings, path, init)` to supply custom bindings or exercise request framing directly. It waits for the request's execution context and takes authentication from `init.headers`.
- The unit and Worker setup files share mock, timer, cache, and outbound-fetch cleanup. Worker setup also resets Durable Object storage between tests in each file.
- Add baseline behavior after observing it on real Drive and recording the evidence. Inject faults, response variants, and unsupported service surfaces in the test's outbound HTTP interception.

## Modeled endpoints and verified API behavior

| Endpoint | Modeled behavior & verified quirks |
| --- | --- |
| `POST /oauth2/v4/token` | Form-encoded `refresh_token` grant; checks `client_id`, `client_secret`, and `refresh_token` errors (`invalid_request`, `invalid_client`, `invalid_grant`, `unsupported_grant_type`). |
| `GET /drive/v3/about` | Requires `fields`; projects `storageQuota` subfields with quota integers serialized as JSON decimal strings. |
| `GET /drive/v3/changes/startPageToken` | Returns `{ kind: "drive#startPageToken", startPageToken }` with optional `fields` projection. |
| `GET /drive/v3/changes` | Requires a valid `pageToken` and supports `pageSize` (1–1000), `includeRemoved`, deduplicated change pagination (`nextPageToken` and `newStartPageToken`), and nested `fields` projection. Issued fixture cursors remain usable. |
| `GET /drive/v3/files` | Supports flat user-corpus pagination, `fields` projection, `q` conjunctions (`'id' in parents`, `name`/`mimeType` `=`/`!=`, `trashed`), escaped `'` and `\`, and `orderBy` (`folder`, `name`, `name_natural`, `modifiedTime`). Unknown parents return `404`. Unissued page tokens and changes to `q` or `orderBy` return `400` for `pageToken`. |
| `POST /drive/v3/files` | Persistent UUID identity, parent validation (`404`/`403`), `Untitled` default name, zero-byte file size with `headRevisionId` and `md5Checksum` only (omitting `sha1Checksum`/`sha256Checksum`) vs omitted folder size/checksums, MIME parameter stripping (`text/plain; charset=utf-8` -> `text/plain`), `description`, `starred`, millisecond `modifiedTime`, `appProperties`, and quantized `folderColorRgb` on folders (`403 colorNotSupportedForItem` on non-folders). |
| `PATCH /drive/v3/files/{id}` | Rename, `addParents`/`removeParents` (adding a single new parent moves the item even without `removeParents`), direct `parents` replacement (`403 fieldNotWritable`), empty `name` and metadata-only binary MIME updates ignored, monotonic `version` increment, `headRevisionId` and existing content digests preserved. |
| `POST /drive/v3/files/{id}/copy` | Folder copy returns `403 cannotCopyFile`; copies content, `size`, `description`, and `starred`, but **does not inherit `appProperties`** unless explicitly supplied in the request body. |
| `POST /batch/drive/v3` | `multipart/mixed` request/response wrapper (up to 100 parts, 0 or >100 parts or invalid boundary returns outer `400` JSON array); outer `200` even when outer `Authorization` is missing/invalid (returning inner `403`/`401` per part); mirrors `Content-ID` (`<id>` -> `<response-id>`, `id` -> `response-id`), inherits outer `Authorization` when omitted inside a part, validates UTF-8 `Content-Length`, and rejects media/upload operations in batch. |
| `DELETE /drive/v3/files/{id}` | Returns empty `204`, `404` when missing, and recursively deletes descendants when deleting a folder. |
| Multipart & media uploads | `POST ?uploadType=multipart` parses quoted/unquoted boundaries, strips MIME parameters, preserves UTF-8 metadata and exact binary bytes; `PATCH ?uploadType=media` overwrites/truncates while preserving the existing MIME type; both advance `headRevisionId` and populate `md5Checksum`, `sha1Checksum`, and `sha256Checksum`. |
| Resumable uploads (`uploadType=resumable`) | Verified 2026-11-28: empty `200` `Location` session init; status `PUT` (`bytes */total`, `bytes */*`, and mismatched `bytes */wrongTotal`) and non-final chunks return `308` with `Range` once >= 256 KiB accepted; omitted `X-Upload-Content-Length` (`*`) supported until final chunk; non-final chunks require >= 256 KiB and acknowledge only whole 256 KiB multiples (discarding unaligned tails); replay/overlapping chunks preserve already-accepted prefix bytes; offset gaps (`start > acceptedOffset`) return `503` without poisoning the session; unknown `upload_id` returns `404` (`Not Found`); `bytes */0` finalizes empty files; MIME parameters are stripped, `PATCH` overwrites update `mimeType` for non-`application/octet-stream` `X-Upload-Content-Type` values, and millisecond `modifiedTime` is preserved; post-completion `bytes */total` probes and final-chunk replays repeatedly return `200` with projected `fields` (`headRevisionId`, `md5Checksum`, `sha1Checksum`, `sha256Checksum`); conflicting totals or small non-final chunks fail with `400` and poison the session. |
| Media download (`GET /drive/v3/files/{id}/revisions/{revisionId}?alt=media`, `GET /drive/v3/files/{id}?alt=media`) | Returns exact revision or current file bytes and MIME; tracks `headRevisionId` across creation and content updates (retaining prior immutable revision snapshots while keeping `headRevisionId` unchanged on metadata-only `PATCH`); supports in-bounds closed `Range` (`206`) and `416` when `start >= length`. |
| Thumbnails (`GET https://lh3.googleusercontent.com/drive-storage/...`) | Verified 2026-11-28: non-folder files with `thumbnailContent` auto-generate `/drive-storage/...=s220` links, track `hasThumbnail`/`thumbnailVersion`, rotate `thumbnailLink` on content overwrites (retaining prior `/drive-storage/` paths serving updated thumbnail bytes), return `200` (`image/*`, `Content-Length`, `Cache-Control: private, max-age=86400, no-transform`, `Vary: Origin`) regardless of `Authorization`, and return `400` `text/html` on unknown `/drive-storage/` paths. |

### Capability projection

The [2026-12-29 probes](../../docs/probes/2026-12-29/my-drive.md) verified the nested `capabilities` field mask. MockDrive supplies the observed writable My Drive defaults for files and folders. Tests inject permission restrictions at the outbound boundary. Missing parents alone do not determine permissions.

### Index listing probe

The [2026-12-03 read-only Drive probe](../../docs/probes/2026-12-03/drive-index-list.md) verified the user-corpus request, pagination, error reasons, and My Drive root projection. Both list endpoints returned `invalidParameter` at `page_size` for integer sizes outside 1–1000 and `invalid` without a location for a fractional size.

The account had no accessible shared-drive fixture. `MockDrive` models the observed My Drive field projection.

### Non-obvious Drive contracts modeled in `MockDrive`

- **Completed upload receipts**: On 2026-12-23, after updating a freshly uploaded three-byte file with different three-byte content via `files.update`, the resumable session's `bytes */3` probe and final PUT replay both returned the original `headRevisionId`. Chunk cleanup compares this receipt with a fresh `files.get` before moving a stage to Trash.
- **Non-atomic invalid `fields` behavior**: an invalid `fields` mask on metadata `create`, `update`, and `copy` returns `400` **after** applying the mutation, whereas on `uploadType=media` / `multipart` / `resumable` init it returns `400` before mutating.
- **Decimal string sizes & quotas**: `size` and `storageQuota` integers are serialized as JSON decimal strings (fixture setup still accepts numeric `size`).
- **Settled Trash & restore side effects**: models `explicitlyTrashed` alongside effective `trashed` across nested folders. Real Drive propagates descendant trash flags asynchronously; the mock publishes settled, versioned change entries for descendants whose Trash flags change. Restoring a folder also clears `explicitlyTrashed` on previously trashed descendants. Trash/restore preserves `modifiedTime`; rename/move updates it. [Live probe](../../docs/probes/2026-12-03/drive-path-index.md)
- **`appProperties` & native property rules**:
  - `appProperties` merge by key (`null` removes, `""` keeps an empty value), limited to 124 UTF-8 bytes per `key + value` (`403 propertyLengthLimitExceeded`) and 30 private keys (`403 propertyCountLimitExceeded`).
  - Non-empty `appProperties` and `description` changes bump `modifiedTime` (unless `modifiedTime` is supplied in the same PATCH); `starred` and `folderColorRgb` updates do not; `description: null` is ignored while `""` clears it.
  - `createdTime` updates return `403 fieldNotWritable`; invalid timestamps return `400`. Rejected mixed updates leave all supplied fields unchanged.
  - Folder color quantization models the measured palette mappings (`#ff0000` -> `#f83a22`, `#f83a22`, `#8f8f8f`, `nope` -> `#8f8f8f`, default `#8f8f8f`); binary file color writes return `403 colorNotSupportedForItem`.
  - Root (`root`) metadata can be read via `files.get` without appearing in `files.list`.

## Deliberate limits

`MockDrive` fails loudly (`MockDrive does not implement ...`) for unverified or unimplemented features instead of faking success, including:
- Media downloads of folders/Workspace documents, missing fixture bytes/mismatched size, and open/suffix/multipart/out-of-bounds ranges (other than `start >= length` `416`)
- Unverified `folderColorRgb` values, `createdTime` on `create`, writes to `root`, Workspace conversions, nested non-`files` `fields` selectors, and unmodeled `q` operators or `orderBy` keys
- Moving items from/into Trash, changing trash state under a trashed ancestor, and folder cycles
- Media/upload operations inside `POST /batch/drive/v3` (rejected by Google Drive)
- `headRevisionId` and `revisions.get?alt=media` (including immutable post-overwrite `Range` reads and `416`) are modeled; read-only shared `403` and `cannotDownloadAbusiveFile` responses are injected at the fetch boundary in tests.
- Asynchronous thumbnail generation for text files and dynamic `=s<N>` resizing are not synthesized automatically (fixtures supply `thumbnailContent` explicitly); non-`/drive-storage/` hosts, redirects, `401` token refreshes, and `403`/`404`/`429`/`5xx`/malformed-body faults are injected at the fetch boundary in tests.
- Shared-drive enumeration and permissions, changes cursor rejection after issuance, revision eviction, cross-app 100-property aggregate quotas, real OAuth token expiry/revocation, network/rate-limit retries, and asynchronous trash propagation delays (injected at the HTTP boundary when needed).

## Official Google Drive references

- [File resource](https://developers.google.com/workspace/drive/api/reference/rest/v3/files)
- [Files list](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/list)
- [Files update](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/update)
- [About and quota](https://developers.google.com/workspace/drive/api/reference/rest/v3/about)
- [Partial responses](https://developers.google.com/workspace/drive/api/guides/fields-parameter)
- [Upload protocols](https://developers.google.com/workspace/drive/api/guides/manage-uploads)
- [Copy limitations](https://developers.google.com/workspace/drive/api/guides/create-file#copy-files)
- [Drive errors](https://developers.google.com/workspace/drive/api/guides/handle-errors)
- [Trash and restore semantics](https://developers.google.com/workspace/drive/api/guides/delete)
