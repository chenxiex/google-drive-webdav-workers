import { type DriveClient } from '../drive/client';
import { invalidateAccessToken } from '../drive/oauth';
import { type UploadedDriveFile } from '../drive/types';
import { StatusError } from '../http';
import { driveUploadError, requestDriveUpload } from '../tus/protocol';

export interface Stage extends UploadedDriveFile {
    id: string;
    name: string;
    headRevisionId: string;
    parents: string[];
}

export function isStage(file: UploadedDriveFile, name: string): file is Stage {
    return Boolean(file.id && file.name === name && file.headRevisionId && file.parents?.length === 1 && file.parents[0]);
}

// The upload response is the baseline. Never adopt a later files.get revision
// as our own, even when the user has kept the temporary name.
export async function checkStage(drive: DriveClient, stage: Stage, action: 'verify' | 'trash'): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
        try {
            const root = drive.config.rootId === 'root' ? (await drive.getUploadStage('root')).id : drive.config.rootId;
            if (stage.parents[0] !== root) return false;
            const current = await drive.getUploadStage(stage.id);
            if (current.id !== stage.id || current.name !== stage.name || current.trashed !== false
                || current.parents?.length !== 1 || current.parents[0] !== root
                || current.headRevisionId !== stage.headRevisionId) return false;
            if (action === 'trash') await drive.trashUploadStage(stage.id);
            return true;
        } catch (error) {
            if (attempt || !(error instanceof StatusError) || error.status !== 401) throw error;
            // A rejected PATCH must repeat the ownership check with fresh credentials.
            invalidateAccessToken(drive.config);
        }
    }
}

// The final PUT may have committed before its response was lost. A status
// request must not finalize an empty upload that never reached Drive.
export async function recoverStage(drive: DriveClient, url: string, size: number, name: string): Promise<Stage | undefined> {
    const response = await requestDriveUpload(() => drive.uploadResumableChunk(
        url, 0, `bytes */${size || '*'}`, new Uint8Array(), false, AbortSignal.timeout(10_000),
    ));
    if ([308, 401, 404, 410].includes(response.status)) {
        await response.body?.cancel();
        return;
    }
    if (!response.ok) throw await driveUploadError(response, 'Could not check upload');
    const file = await response.json<UploadedDriveFile>().catch(() => null);
    if (!file?.id) throw new StatusError('Incomplete Drive upload response', 502);
    return isStage(file, name) ? file : undefined;
}

const DELAYS = [30_000, 120_000];
const BUDGET = DELAYS[0] + DELAYS[1];

export interface CleanupRetry {
    attempts: number;
    waited: number;
}

export function nextCleanupRetry(error: unknown, previous?: CleanupRetry) {
    const attempts = previous?.attempts ?? 0;
    const waited = previous?.waited ?? 0;
    if (attempts >= DELAYS.length || !(error instanceof StatusError)) return;
    if (error.status !== 408 && error.status !== 429 && error.status < 500) return;
    let delay = DELAYS[attempts];
    const retryAfter = new Headers(error.headers).get('Retry-After');
    if (retryAfter) {
        const minimum = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
        if (minimum > delay) delay = minimum;
    }
    if (waited + delay > BUDGET) return;
    return { delay, state: { attempts: attempts + 1, waited: waited + delay } };
}
