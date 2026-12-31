# My Drive identity, search and sync probes

These observations are from one test account on 2026-12-29. They describe the fixtures used to test the [WebDAV implementation](../../webdav-behavior.md#ocis-resource-paths-and-permanent-links). They are not Google latency guarantees.

## Drive v3

The unfiltered `files.list` with `corpora=user` and `spaces=drive` returned 269 objects, including 166 in Trash. The My Drive root was absent. Both `files.get(root)` and a GET by its returned ID identified the same directory. Queries for children of either ID returned the same nine live objects. Their parent fields contained the actual ID. Removing a test directory's sole parent placed it at the root.

Of 103 live objects, 89 were reachable from My Drive. The other 14 were owned by other users. Seven lacked a visible parent and were returned by `sharedWithMe = true`. Seven had a parent and did not match that query. The five shared ordinary files reported `canDownload` and `canCopy`, with `canMoveItemWithinDrive`, `canTrash`, `canModifyContent` and `canEdit` false. All seven external directories allowed listing but not adding children. The 65 reachable ordinary files allowed editing and copying. All 19 reachable directories allowed adding children and had `canCopy=false`. The Worker implements recursive directory copies itself.

The root advertised `canEdit=true`. A metadata PATCH with a temporary private app property returned 403 (`fileNeverWritable`), including when sent without a timestamp. A subsequent read confirmed that the key was absent and the version unchanged. No root move, delete or Trash operation was attempted. No third-party shared items were modified.

Both the default change feed and `restrictToMyDrive=true` eventually reflected creation, renaming, moving a subtree within My Drive, Trash, restoration and permanent deletion of a temporary file. Each feed reported the ancestor deletion before reporting changes for all descendants. In one run, changes for the top directory, child directory and leaf appeared after roughly 0.88, 3.79 and 6.83 seconds. The last restored descendant appeared after 10.98 seconds. The temporary probe objects were removed and the original count verified. No writable external folder was available to verify cross-account moves.

## Search and clients

A broad query using the search response fields returned 103 objects in two pages at page size 100 and one page at 1,000. Excluding native Google types except folders in the Drive query reduced the sample to 96. A full-text query returned 18 candidates before and 14 after MIME filtering, with identical order for the 12 My Drive matches. The Worker also retains supported matches without a normal path.

Desktop Chromium with ownCloud Web 12.3.6 and a local Worker showed that a bare ID href can trigger path recovery via DAV meta. A missing recovered path prevented PDF download. A directory ID embedded in the Space segment could be lost between HEAD and GET. A single synthetic parent below the Space root supported opening the containing folder, browsing a nested directory, downloading, copying and renaming. Web displays the synthetic parent segment in the location column.

A staging Worker verified the fixed Graph identity and matching DAV root ETag with a real Drive root ID. A read-only shared file without a parent returned DAV 207, read-only permissions, a virtual meta path and a working synthetic parent. The staging suite also verified streaming PUT, TUS, Chunking NG, rclone and ownCloud Web. The first live run had transient failures on small PUT and the initial Chunking PUT. The isolated repetitions and subsequent full live run passed. This does not establish the cause of those failures.

## Offline request costs

The comparison used the request handlers and MockDrive from commit `81110dd` and the refactored workspace. A Node in-memory SQLite harness supplied the Durable Object storage interface and a distinct canonical root ID. Each request started on a warm, fresh snapshot within the same activity bucket. The TUS session response was stubbed. Counts cover SyncIndex only.

| Request | Index calls before → after | SQL reads before → after at depth 20 | SQL writes before → after |
| --- | --- | --- | --- |
| Space file GET by path | 2 → 1 | 27 → 23 | 2 → 0 |
| GET, HEAD or Range by file ID | 2 → 0 | 29 → 0 | 2 → 0 |
| Directory PROPFIND Depth 1 | 3 → 1 | 51 → 23 | 3 → 0 |
| Graph personal Space | 1 → 1 | 3 → 2 | 1 → 0 |
| Intermediate TUS PATCH | 1 → 0 | 3 → 0 | 1 → 0 |

At depths 1, 5, 20 and 50 the refactored ID reads used zero SQL statements. At depth 20, 100 directory listings at simulated one-second intervals without background alarms used 100 index calls, 2,300 read statements and four writes, down from 300 calls, 5,100 reads and 300 writes. Both runs made 101 Drive requests. An exact ID Range request now fetches live metadata even when the old cache would have hit, increasing Drive calls from one to two in that case. These are statement counts, not billed rows, CPU time or latency measurements.
