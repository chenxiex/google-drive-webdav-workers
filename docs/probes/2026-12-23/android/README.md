# ownCloud Android background transfers and authentication

On 2026-12-23, ownCloud Android 5.0.0 on a PFVM10 running Android 12 connected to a staging Worker backed by a dedicated Google Drive folder. Times are UTC. The test used the app's OIDC account and independent Basic-authenticated DAV reads of the same files. Request summaries omit credentials, hostnames, paths and account identifiers.

## Access token expiry

A disposable staging build set the access token and ID token lifetimes to 120 seconds. Refresh token lifetime and authentication checks were unchanged. The original 3,600-second build was redeployed after sign-in, preserving the AuthStore database. A refresh during sign-in at 06:54:37 issued the short-lived token used for this check. A directory refresh at 06:55:31 succeeded before expiry.

| Time | Observation |
| --- | --- |
| 06:56:39 | Opening a folder triggered `GET /graph/v1.0/me` with a `401` response, followed by `GET /status.php` with `200`. |
| 06:56:40 | The client's DAV connection check returned `401`. |
| 06:56:42 | AuthStore handled `/tokens/refresh` and the public `POST /oauth/token` returned `200`. |
| 06:56:43 | Retrying the Graph request returned `200`. Personal Space PROPFIND returned `207` and the folder opened. |

No browser sign-in or user intervention was needed after expiry. The [client checks for a 401](https://github.com/owncloud/android/blob/v5.0.0/owncloudComLibrary/src/main/java/com/owncloud/android/lib/common/OwnCloudClient.java#L153-L176) and [chooses client authentication from discovery](https://github.com/owncloud/android/blob/v5.0.0/owncloudApp/src/main/java/com/owncloud/android/presentation/authentication/AccountAuthenticator.java#L336-L407). The [offline regression](../../../../test/worker/oidc-auth.test.ts) expires the stored access token deterministically and exercises a form-authenticated refresh with the original scope before retrying the Graph request.

## Interrupted upload

The phone shared a generated 48 MiB file into the test folder. With cellular data disabled, the test switched off Wi-Fi after the first numbered PUT returned `201` for 10,240,000 bytes. Android reported no default network. The upload list showed a failed transfer with a connection error. A separate HEAD returned `404` and the parent listing omitted the unfinished file.

After Wi-Fi reconnected and the staging host became reachable, the upload still appeared in the failed group. Tapping the row once triggered another MKCOL and a new PUT of part 0, followed by the remaining parts. The downloaded file contained 50,331,648 bytes and its SHA-256 matched the phone's original. Both network settings were restored.

This observed retry restarted at byte zero. It does not establish that every loss of connectivity requires manual retry. [WorkManager's network constraint](https://github.com/owncloud/android/blob/v5.0.0/owncloudApp/src/main/java/com/owncloud/android/usecases/transfers/uploads/UploadFileFromSystemUseCase.kt#L55-L76) can keep queued work waiting. The [file upload worker](https://github.com/owncloud/android/blob/v5.0.0/owncloudApp/src/main/java/com/owncloud/android/workers/UploadFileFromFileSystemWorker.kt#L266-L297) constructs a new transfer ID on each run. The data check uses a direct download because the app does not check the result returned by the final chunk MOVE at that call site.

## Space picker

When the system share picker and automatic upload destination picker opened, Android requested `POST /api/v0/settings/permissions-list` after receiving the current Graph user ID. This unsupported endpoint returned `404`. The [client hides Space creation on failure](https://github.com/owncloud/android/blob/v5.0.0/owncloudApp/src/main/java/com/owncloud/android/presentation/spaces/SpacesListFragment.kt#L200-L236). Selecting the personal Space and its subfolder still worked. The Worker does not advertise project Spaces.

## Automatic photo and video uploads

Both upload settings pointed at a new, empty DCIM subfolder through Android's system picker and a dedicated remote sandbox. The phone kept originals. All JPEG and MP4 samples were generated for the test. The app's [periodic worker](https://github.com/owncloud/android/blob/v5.0.0/owncloudApp/src/main/java/com/owncloud/android/workers/AutomaticUploadsWorker.kt#L125-L168) filters new files in the chosen folder. We exercised file detection and upload without taking a photo or recording the camera.

The initial scan uploaded a 3,876-byte JPEG with PUT `201`. A DAV download matched the original byte for byte. The next periodic scan ran with the phone on the launcher, USB charging and Wi-Fi connected. The device's “Allow full background activity” setting was off.

| Time | Observation |
| --- | --- |
| 07:21:02 | Android unfroze ownCloud. WorkManager started one scan and three uploads for a JPEG and two videos. |
| 07:21:12 | The device's OplusHansManager logged a freeze of the ownCloud process. |
| 07:21:33–07:22:25 | The remote folder contained the JPEG. The videos were still missing. |
| 07:22:34 | Bringing ownCloud to the foreground unfroze it. One worker reported failure immediately. |
| 07:22:39–07:22:43 | The two videos uploaded automatically with PUT `201`, and both workers reported success. |

After this run the app marked the 9,445-byte JPEG as failed with an unknown error, despite its matching download. Both video downloads (27,041 and 197,626 bytes) also matched. The timing implicates device background restrictions. The trace did not capture the JPEG response, so it cannot establish whether the app received that acknowledgement.

With “Allow full background activity” enabled for ownCloud, the next scan started at 07:36:02 with one JPEG and one MP4. Both PUTs returned `201`, and WorkManager reported both transfers successful by 07:36:13. The two downloaded files matched before the app returned to the foreground. An implicit ADB launch intent failed during the subsequent UI check. Opening the upload list through the explicit launcher activity confirmed both success rows. The two runs also differed in batch size, so they do not isolate the power setting as the only variable.

The [opt-in camera test](../../../../test/e2e/AGENTS.md#background-camera-uploads) now checks for both remote files before opening the app and requires successful rows in the upload list. The [Android transfer adapter](https://github.com/owncloud/android/blob/v5.0.0/owncloudApp/src/main/java/com/owncloud/android/presentation/transfers/TransfersAdapter.kt#L132-L170) exposes a completion date on successful transfers and a status label while pending or failed.

The full automated rerun passed in 773 seconds including the wait for the next scheduled scan. WorkManager started the scan at 07:51:02 and reported both transfers successful by 07:51:13. The Worker returned `201` for the 9,445-byte JPEG and 27,041-byte MP4. Both downloads matched the source lengths and SHA-256 digests. The app showed both files as uploaded.
