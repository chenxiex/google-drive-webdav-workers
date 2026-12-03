# Drive index listing probe, 2026-12-03

Read-only requests against the Google Drive v3 REST API used the test OAuth credentials configured for the Worker. The token exchange returned `200`. The observations below omit credentials, IDs, names, and cursors.

## My Drive and user corpus

| Request | Observed result |
| --- | --- |
| `files.get` for the configured mount and for `root` with `supportsAllDrives=true` and `fields=id,mimeType,parents,trashed,driveId` | `200` for both folders. The configured mount returned `parents`. The My Drive root omitted `parents`. Both omitted `driveId`. |
| `files.list` with `corpora=user`, `spaces=drive`, `supportsAllDrives=true`, `includeItemsFromAllDrives=true`, `q=trashed = false`, `pageSize=1000`, and `fields=nextPageToken,incompleteSearch,files(id,mimeType,parents)` | `200`, 32 visible items, `incompleteSearch=false`, and no continuation. |
| User-corpus listing at `pageSize=1`, followed by its continuation | Both returned `200` and one item. The second item differed from the first. Both reported `incompleteSearch=false`. |
| Reuse that files page token with a different `q`, with `orderBy=name`, or supply an unissued token | `400`, reason `invalid`, location `pageToken`. |
| Filter by a nonexistent parent ID | `404`, reason `notFound`, location `fileId`. |
| Filter a known parent's children by a nonexistent name, or use an existing nonfolder item as the parent | `200` with `files: []`. |
| `files.list` and `changes.list` with `pageSize` of `0`, `-1`, or `1001` | `400`, reason `invalidParameter`, location `page_size`. A size of `1.5` returned `400`, reason `invalid`, with no location. |
| `changes.getStartPageToken`, followed by `changes.list` with the Worker's `spaces=drive` | `200` on both requests. Listing returned zero changes and a `newStartPageToken`. Replaying the issued cursor returned `200` again. |
| `changes.list` without a cursor, or with `0`, `abc`, or an out-of-range numeric token | Missing token returned `400 required` at `pageToken`. The other values returned `400 invalid` at `pageToken`. |

## Shared-drive coverage

- `drives.list` returned `200` with zero shared drives. A complete `sharedWithMe = true and trashed = false` user-corpus page projected no `driveId`. The configured mount is in My Drive.
- `files.list?corpora=drive` without a drive ID returned `403` with reason `teamDriveIdRequiresTeamDriveCorpora`. An unknown drive ID returned `404 notFound` at `driveId`, including when the request carried a user-corpus page token.
- Successful shared-drive enumeration and folder-only access require a shared-drive fixture. Those response shapes are injected in the Worker tests while the live verification is pending.
