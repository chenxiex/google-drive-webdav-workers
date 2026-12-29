import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { createLiveSandbox, deterministicBytes, type LiveSandbox } from './fixtures/live-sandbox';
import { createRclone, type Rclone } from './fixtures/rclone';

const MIB = 1024 * 1024;
const LIVE_ENABLED = process.env.LIVE_RCLONE === '1';

function positiveMiB(name: string, fallback?: number): number | undefined {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0 || !Number.isSafeInteger(Math.ceil(value * MIB))) {
        throw new Error(`${name} must be a positive MiB size representable as a safe byte count.`);
    }
    return value;
}

describe.skipIf(!LIVE_ENABLED)('live rclone TUS upload and Drive metadata', () => {
    let sandbox: LiveSandbox | undefined;
    let rclone: Rclone | undefined;
    let totalBytes: number;

    beforeAll(async () => {
        if (!process.env.LIVE_WEBDAV_URL?.trim()) {
            throw new Error('Set LIVE_WEBDAV_URL when enabling LIVE_RCLONE=1.');
        }
        const ingressMiB = positiveMiB('LIVE_RCLONE_INGRESS_MB');
        const payloadMiB = positiveMiB('LIVE_RCLONE_MB', ingressMiB === undefined ? 12 : ingressMiB + 10)!;
        totalBytes = Math.ceil(payloadMiB * MIB);
        if (totalBytes <= 10 * MIB) {
            throw new Error('LIVE_RCLONE_MB must exceed 10 MiB to exercise multiple rclone TUS chunks.');
        }
        if (ingressMiB !== undefined && totalBytes <= ingressMiB * MIB) {
            throw new Error('LIVE_RCLONE_MB must exceed the confirmed deployment limit in LIVE_RCLONE_INGRESS_MB.');
        }

        rclone = await createRclone();
        sandbox = await createLiveSandbox();
        const credentials = Buffer.from(sandbox.config.authHeader.slice('Basic '.length), 'base64').toString('utf8');
        const separator = credentials.indexOf(':');
        await rclone.configureRemote('live', {
            url: sandbox.sandboxUrl,
            vendor: 'infinitescale',
            user: credentials.slice(0, separator),
            password: credentials.slice(separator + 1),
            headers: sandbox.config.gateHeaders,
        });
    }, 60_000);

    afterAll(async () => {
        try {
            await sandbox?.cleanup();
        } finally {
            await rclone?.dispose();
        }
    }, 60_000);

    it('downloads committed TUS bytes and reads Drive SHA-1 and modified time through rclone', async () => {
        const source = join(rclone!.directory, 'live-payload.bin');
        const sourceSha1 = createHash('sha1');
        const sourceSha256 = createHash('sha256');
        const file = await open(source, 'w');
        try {
            for (let offset = 0; offset < totalBytes; offset += MIB) {
                const bytes = deterministicBytes(offset, Math.min(MIB, totalBytes - offset));
                await file.writeFile(bytes);
                sourceSha1.update(bytes);
                sourceSha256.update(bytes);
            }
        } finally {
            await file.close();
        }
        const expectedSha1 = sourceSha1.digest('hex');
        const expectedSha256 = sourceSha256.digest('hex');
        const uploadedTime = new Date('2025-01-02T03:04:05Z');
        await utimes(source, uploadedTime, uploadedTime);
        await rclone!.run(['copy', source, 'live:'], { timeout: 600_000 });

        const uploadedInfo = JSON.parse((await rclone!.run(['lsjson', 'live:live-payload.bin', '--stat'])).stdout) as { Size: number; ModTime: string };
        expect(uploadedInfo.Size).toBe(totalBytes);
        expect(new Date(uploadedInfo.ModTime).toISOString()).toBe(uploadedTime.toISOString());
        const { stdout: uploadedSha1 } = await rclone!.run(['sha1sum', 'live:live-payload.bin']);
        expect(uploadedSha1.trim().split(/\s+/)[0]).toBe(expectedSha1);

        const downloaded = join(rclone!.directory, 'downloaded.bin');
        await rclone!.run(['copyto', 'live:live-payload.bin', downloaded], { timeout: 600_000 });
        expect((await stat(downloaded)).size).toBe(totalBytes);
        const downloadedSha256 = createHash('sha256');
        for await (const chunk of createReadStream(downloaded)) downloadedSha256.update(chunk);
        expect(downloadedSha256.digest('hex')).toBe(expectedSha256);

        const touchedTime = new Date('2025-02-03T04:05:06Z');
        await rclone!.run(['touch', 'live:live-payload.bin', '--timestamp', touchedTime.toISOString()]);
        const touchedInfo = JSON.parse((await rclone!.run(['lsjson', 'live:live-payload.bin', '--stat'])).stdout) as { ModTime: string };
        expect(new Date(touchedInfo.ModTime).toISOString()).toBe(touchedTime.toISOString());
        const { stdout: touchedSha1 } = await rclone!.run(['sha1sum', 'live:live-payload.bin']);
        expect(touchedSha1.trim().split(/\s+/)[0]).toBe(expectedSha1);

        process.stdout.write(JSON.stringify({ rclone: rclone!.version, totalBytes, sha256: expectedSha256 }) + '\n');
    }, 1_500_000);
});
