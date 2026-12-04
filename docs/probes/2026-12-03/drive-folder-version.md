# My Drive folder version probe, 2026-12-03

The project OAuth credentials were used against the live Drive v3 REST API. The probe created an isolated folder `A` in My Drive, a folder `B` inside it, and a small text file. Each observation came from `files.get` after the write returned HTTP `200`. The content overwrite used `files.update?uploadType=media` and preserved the file ID and parent. A changed `md5Checksum` confirmed that the overwrite reached Drive. Credentials, file IDs, and change cursors are omitted.

All timestamps are UTC. Folder timestamps shown as unchanged were compared with the previous row.

| Step | A version | A modifiedTime | B version | B modifiedTime | File observation |
| --- | --- | --- | --- | --- | --- |
| After creating A and B | 1 | `07:30:21.044Z` | 1 | `07:30:22.741Z` | Absent |
| Create the file in B | 1 | Unchanged | 1 | Unchanged | Version 2, `07:30:28.709Z` |
| Overwrite file content in B | 1 | Unchanged | 1 | Unchanged | Version 4, `07:30:34.555Z`, checksum changed |
| Move the file from B to A | 2 | Unchanged | 1 | Unchanged | Version 7, `parents` changed to A |
| Trash the file in A | 2 | Unchanged | 1 | Unchanged | Version 8, `trashed: true` |
| Change B's description | 2 | Unchanged | 2 | `07:30:51.783Z` | Unchanged |

The move step showed a version increase on the destination A, while both fields on the source B stayed the same. The immediate `changes.list` read contained the file with its new parent. Other immediate feed reads did not yet include the expected entry. The table records the metadata returned by `files.get` during the probe window.

## Independent overwrite check

The overwrite was repeated in a new A/B tree. The cursor was captured before the overwrite. `changes.list` then returned the file with its new checksum and reached the end of the feed. A second `files.get` readback, about 8 seconds after the overwrite request started, returned the same values as the first readback.

| Item | Version before → after | modifiedTime before → after |
| --- | --- | --- |
| A, grandparent | 1 → 1 | `07:31:27.880Z` → unchanged |
| B, direct parent | 1 → 1 | `07:31:29.811Z` → unchanged |
| File | 2 → 6 | `07:31:31.820Z` → `07:31:38.589Z` |

## Full folder metadata check

A third isolated A/B tree was used to compare the complete JSON bodies from `files.get?fields=*` for both folders. The probe took two baseline reads, one read immediately after the media overwrite, and one after `changes.list` returned the new file checksum and reached the end of the feed. It compared field presence and values recursively.

| Folder | Returned top-level fields | Differences between baseline reads | Differences immediately after overwrite | Differences after change feed read |
| --- | --- | --- | --- | --- |
| A, grandparent | 36 | 0 | 0 | 0 |
| B, direct parent | 36 | 0 | 0 | 0 |

The responses included `version`, `modifiedTime`, `modifiedByMeTime`, `thumbnailVersion`, `quotaBytesUsed`, `permissions`, and `capabilities`. This observation covers the fields Drive returned for those two folders during the content-overwrite probe.

Drive confirmed `trashed: true` for the temporary root after each run.
