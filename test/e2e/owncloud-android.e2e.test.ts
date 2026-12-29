import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLiveSandbox, type LiveSandbox, sha256Hex } from './fixtures/live-sandbox';
import { back, createFolder, openItem, refreshFiles, shareLargeFile, shareTextToFolder, waitFor, withCameraSamples } from './fixtures/owncloud-android';

const cameraFolder = process.env.LIVE_ANDROID_CAMERA_DIR;
const scanPeriod = 15 * 60_000;

describe.skipIf(process.env.LIVE_OWNCLOUD_ANDROID !== '1')('ownCloud Android against staging', () => {
    let sandbox: LiveSandbox;

    beforeAll(async () => {
        if (!process.env.LIVE_WEBDAV_URL?.startsWith('https://')) {
            throw new Error('Set LIVE_WEBDAV_URL to the staging HTTPS origin used by ownCloud Android.');
        }
        sandbox = await createLiveSandbox();
    }, 60_000);

    afterAll(async () => {
        await sandbox?.cleanup();
    }, 60_000);

    it('shares text through ACTION_SEND into a personal Space subfolder', async () => {
        await refreshFiles();
        await waitFor('the new sandbox', node => node.id === 'Filename' && node.text === sandbox.sandboxName);
        const { name, content } = await shareTextToFolder(sandbox.sandboxName);
        await openItem(sandbox.sandboxName);
        await waitFor('the uploaded text file', node => node.id === 'Filename' && node.text === name);
        await back();

        const result = await sandbox.request({ method: 'GET', url: sandbox.fileUrl(name) });
        expect(result.status).toBe(200);
        expect(result.bodyText).toBe(content);
    }, 240_000);

    it('uploads a large MediaStore file through ACTION_SEND and verifies the download', async () => {
        await refreshFiles();
        await waitFor('the new sandbox', node => node.id === 'Filename' && node.text === sandbox.sandboxName);
        const sizeMiB = Number(process.env.LIVE_CHUNKING_MB || 12);
        if (!Number.isSafeInteger(sizeMiB) || sizeMiB < 10) {
            throw new Error('Android requires LIVE_CHUNKING_MB to be an integer of at least 10 MiB');
        }
        const { name, digest } = await shareLargeFile(sandbox.sandboxName, sizeMiB);
        const result = await sandbox.getAndHash(name);
        expect(result.status).toBe(200);
        expect(result.bytes).toBe(sizeMiB * 1024 * 1024);
        expect(result.sha256).toBe(digest);
    }, 1_200_000);

    it('creates a folder on Android and opens both revisions of a WebDAV file', async () => {
        await refreshFiles();
        await openItem(sandbox.sandboxName);
        const folder = await createFolder(sandbox.sandboxName);

        const name = 'Android 你好 #1.txt';
        for (const [revision, status] of [['v1', 201], ['v2', 204]] as const) {
            // Same length and path, different bytes. The viewer must not reuse stale content.
            const content = `ownCloud ${sandbox.sandboxName} ${revision}`;
            const put = await sandbox.request({
                method: 'PUT',
                url: sandbox.fileUrl(folder + '/' + encodeURIComponent(name)),
                headers: { 'Content-Type': 'text/plain' },
                bodyBuffer: Buffer.from(content),
            });
            expect(put.status).toBe(status);

            if (revision === 'v1') await openItem(folder);
            else await refreshFiles();
            await openItem(name);
            if (revision === 'v2') {
                // 5.0.0 can stop on details or an empty list while replacing the local copy.
                // Reopen once from that state. Never accept a screen showing the old text.
                const view = await waitFor('the replacement file view', node =>
                    node.id === 'list_empty_dataset_title' || node.id === 'fileDetailsLayout' || node.id === 'text_preview'
                    || node.text?.trim() === content);
                if (view.id === 'list_empty_dataset_title' || view.id === 'fileDetailsLayout') {
                    await back();
                    await openItem(name);
                }
            }
            await waitFor(`the downloaded ${revision} text`, node => node.text?.trim() === content);
            await back();
        }
        await back();
        await back();
    }, 300_000);

    it.skipIf(!cameraFolder)('uploads new camera photos and videos in the background', {
        tags: ['slow'],
        timeout: 2 * scanPeriod + 120_000,
    }, async () => {
        const target = process.env.LIVE_ANDROID_CAMERA_TARGET;
        if (!target || !/^[a-zA-Z0-9_-]+$/.test(target)) {
            throw new Error('Set LIVE_ANDROID_CAMERA_TARGET to a dedicated top-level staging folder');
        }
        const destination = sandbox.baseUrl + target + '/';
        await withCameraSamples(cameraFolder!, async samples => {
            const urls = samples.map(sample => destination + sample.name);
            try {
                // Follow the 30-second OCS poll interval. Only proceed once both uploads are visible.
                await expect.poll(async () => {
                    for (const url of urls) {
                        if ((await sandbox.request({ method: 'HEAD', url })).status !== 200) return false;
                    }
                    return true;
                }, { interval: 30_000, timeout: 2 * scanPeriod }).toBe(true);
                for (const [index, url] of urls.entries()) {
                    const result = await sandbox.request({ method: 'GET', url, hashResponse: true });
                    expect(result.status).toBe(200);
                    expect(result.bytes).toBe(samples[index].bytes.length);
                    expect(result.sha256).toBe(sha256Hex(samples[index].bytes));
                }
            } finally {
                for (const url of urls) {
                    const { status } = await sandbox.request({ method: 'DELETE', url });
                    expect([204, 404]).toContain(status);
                }
            }
        });
    });
});
