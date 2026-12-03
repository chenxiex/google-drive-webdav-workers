# My Drive path index probe

The read-only `files.list` probe used the configured test OAuth account, `corpora=user`, and `spaces=drive` with shared-drive flags omitted. Listing with separate Trash filters returned 32 active objects and 80 trashed objects. The unfiltered listing included both groups. Of the trashed objects, 51 reported a parent that was another trashed object in the listing.

Seven active objects omitted `parents` from both `files.list` and `files.get`. The same seven IDs appeared under `sharedWithMe = true`, and all returned `ownedByMe: false`. Every trashed object returned a parent ID. The account provided no parentless recovery sample.

## Write responses and change feed

A separate probe created an isolated test folder and requested `fields=id,name,mimeType,parents,version,trashed,explicitlyTrashed`. Each of the following returned HTTP 200 with all requested fields and one parent ID:

- Folder creation, empty binary file creation, file copy, file move with rename, and metadata update.
- Media overwrite, multipart creation, and the final response of a resumable creation.
- Folder Trash and restore updates.

For Trash and restore, the probe polled `changes.list` until it observed the folder and a nested file. Trashing set `trashed: true` on both, with `explicitlyTrashed: true` only on the folder. Restoring returned both flags to false on both objects. The probe placed its isolated test folder in Trash and verified the cleanup response.

A second isolated probe confirmed that the ordinary descendant's version increased on both Trash and restore. The feed also included a previously independently trashed descendant after folder restore, with both Trash flags cleared and a higher version.
