import { deterministicBytes } from './live-sandbox';
import { downloadFile } from './web-files';
import type { Page, Route, Response } from 'playwright';
import { expect } from 'vitest';

/** Interrupt one chunk and verify that the unmodified uploader resumes the same session. */
export async function exerciseWebResume(page: Page): Promise<void> {
    const filename = 'resumed-large.bin';
    const payload = deterministicBytes(0, 24 * 1024 * 1024 + 3);
    let interrupted = false;
    let patches = 0;
    const events: { method: string; url: string; offset: number; status: number }[] = [];
    const handler = async (route: Route) => {
        const request = route.request();
        if (request.method() === 'PATCH' && ++patches === 2) {
            interrupted = true;
            await route.abort('connectionreset');
            return;
        }
        await route.fallback();
    };
    const observe = (response: Response) => {
        const request = response.request();
        if (['POST', 'PATCH', 'HEAD'].includes(request.method()) && new URL(request.url()).pathname.startsWith('/dav/spaces/')) {
            events.push({ method: request.method(), url: request.url(), offset: Number(response.headers()['upload-offset'] ?? 0), status: response.status() });
        }
    };
    await page.route('**/dav/spaces/**', handler);
    page.on('response', observe);
    try {
        await page.getByRole('button', { name: 'Upload files or folders', exact: true }).click();
        await Promise.all([
            page.waitForResponse(response => response.request().method() === 'PATCH'
                && response.headers()['upload-offset'] === String(payload.length), { timeout: 120000 }),
            page.locator('#files-file-upload-input').setInputFiles({ name: filename, mimeType: 'application/octet-stream', buffer: payload }),
        ]);
        await page.reload();
        await page.getByText(filename, { exact: true }).first().waitFor();
        expect(interrupted).toBe(true);
        const [first, last] = events.filter(event => event.method === 'PATCH' && event.status === 204);
        const head = events.find(event => event.method === 'HEAD' && event.status === 200);
        expect(events.filter(event => event.method === 'POST')).toHaveLength(1);
        expect(first.offset).toBeGreaterThan(0);
        expect(head?.offset).toBe(first.offset);
        expect(head?.url === first.url && last.url === first.url).toBe(true);
        expect(last.offset).toBe(payload.length);
        const downloaded = await downloadFile(page, filename);
        expect(downloaded.equals(payload)).toBe(true);
    } finally {
        page.off('response', observe);
        await page.unroute('**/dav/spaces/**', handler);
    }
}
