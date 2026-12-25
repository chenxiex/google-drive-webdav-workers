import { buffer } from 'node:stream/consumers';
import type { Page } from 'playwright';
import { expect } from 'vitest';

function file(page: Page, name: string) {
    return page.getByText(name, { exact: true }).first();
}

async function action(page: Page, name: string, command: string): Promise<void> {
    await file(page, name).click({ button: 'right' });
    await page.getByText(command, { exact: true }).last().click();
}

export async function downloadFile(page: Page, name: string): Promise<Buffer> {
    const [download] = await Promise.all([page.waitForEvent('download'), action(page, name, 'Download')]);
    return buffer(await download.createReadStream());
}

export async function exerciseWebFiles(page: Page): Promise<void> {
    await page.locator('#new-folder-btn').click();
    await page.locator('.oc-modal input').fill('Destination');
    await page.locator('.oc-modal-body-actions-confirm').click();
    await file(page, 'Destination').waitFor();
    await page.locator('#upload-menu-btn').click();
    await page.locator('#files-file-upload-input').setInputFiles([
        { name: 'sample.txt', mimeType: 'text/plain', buffer: Buffer.from('original web bytes') },
        { name: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) },
    ]);
    await file(page, 'sample.txt').waitFor();
    await file(page, 'empty.txt').waitFor();
    expect((await downloadFile(page, 'sample.txt')).toString()).toBe('original web bytes');
    expect((await downloadFile(page, 'empty.txt')).toString()).toBe('');
    await page.locator('#upload-menu-btn').click();
    await page.locator('#files-file-upload-input').setInputFiles({ name: 'sample.txt', mimeType: 'text/plain', buffer: Buffer.from('replacement bytes') });
    await Promise.all([
        page.waitForResponse(response => ['POST', 'PATCH', 'PUT'].includes(response.request().method())
            && new URL(response.url()).pathname.startsWith('/dav/spaces/') && response.ok()),
        page.getByRole('button', { name: 'Replace', exact: true }).click(),
    ]);
    expect((await downloadFile(page, 'sample.txt')).toString()).toBe('replacement bytes');
    await action(page, 'sample.txt', 'Rename');
    await page.locator('.oc-modal input').fill('renamed.txt');
    await page.locator('.oc-modal-body-actions-confirm').click();
    await file(page, 'renamed.txt').waitFor();
}
