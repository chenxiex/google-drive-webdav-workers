import { type Page } from 'playwright';
import { expect } from 'vitest';

function testPdf(): Buffer {
    const stream = 'BT /F1 24 Tf 40 100 Td (Web preview acceptance) Tj ET';
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 160] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    ];
    let pdf = '%PDF-1.4\n';
    const offsets = [0];
    for (const [index, object] of objects.entries()) {
        offsets.push(Buffer.byteLength(pdf));
        pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    }
    const start = Buffer.byteLength(pdf);
    pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
    pdf += offsets.slice(1).map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('');
    pdf += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
    return Buffer.from(pdf);
}

export const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

export function previewFiles(folderName: string) {
    const term = 'webdiscover' + folderName.replaceAll('-', '');
    const files = [
        { name: term + '.png', mimeType: 'image/png', buffer: png },
        { name: term + '.pdf', mimeType: 'application/pdf', buffer: testPdf() },
    ];
    return { term, files };
}

export async function exerciseWebDiscovery(page: Page, folderName: string): Promise<void> {
    const directory = page.url();
    const { term, files: [{ name: pngName }, { name: pdfName, buffer: pdf }] } = previewFiles(folderName);
    await page.getByRole('link', { name: pngName, exact: true }).waitFor({ state: 'visible' });
    await page.getByRole('link', { name: pdfName, exact: true }).waitFor({ state: 'visible' });
    const pdfResponse = page.waitForResponse(response => response.request().method() === 'GET'
        && new URL(response.url()).pathname.endsWith('/' + pdfName) && !new URL(response.url()).searchParams.has('preview'));
    await page.getByRole('link', { name: pdfName, exact: true }).click();
    const downloadedPdf = await pdfResponse;
    expect(downloadedPdf.status()).toBe(200);
    expect(downloadedPdf.request().headers().authorization).toBeTruthy();
    expect((await downloadedPdf.body()).equals(pdf)).toBe(true);
    const viewer = page.locator('object[aria-label="PDF document"]');
    await viewer.waitFor({ state: 'visible' });
    expect(await viewer.getAttribute('type')).toBe('application/pdf');
    expect(await viewer.getAttribute('data')).toMatch(/^blob:/);
    await page.goto(directory);
    await page.getByRole('link', { name: pngName, exact: true }).waitFor();
    const previewResponse = page.waitForResponse(response => response.request().method() === 'GET'
        && new URL(response.url()).pathname.endsWith('/' + pngName) && new URL(response.url()).searchParams.get('preview') === '1');
    await page.getByRole('link', { name: pngName, exact: true }).click();
    const preview = await previewResponse;
    expect(preview.status()).toBe(200);
    expect(preview.request().headers().authorization).toBeTruthy();
    await page.waitForFunction(name => {
        const { images } = (globalThis as unknown as {
            document: { images: ArrayLike<{ alt: string; naturalWidth: number; naturalHeight: number }> };
        }).document;
        return Array.from(images).some(image => image.alt === name && image.naturalWidth > 0 && image.naturalHeight > 0);
    }, pngName);
    await page.goto(directory);

    await page.getByRole('link', { name: pdfName, exact: true }).waitFor();
    const search = page.getByRole('combobox', { name: 'Enter search term' });
    // The suggestions and the full results list share a restartable search task.
    // Wait until Web has rendered the suggestions before submitting the query.
    await search.fill(term);
    await page.locator('#files-global-search-options .preview').first().waitFor({ state: 'visible' });
    const [report] = await Promise.all([
        page.waitForResponse(response => response.request().method() === 'REPORT'
            && new URL(response.url()).pathname === '/dav/spaces'),
        search.press('Enter'),
    ]);
    expect(report.status()).toBe(207);
    expect(report.request().headers().authorization).toBeTruthy();
    await page.waitForURL(url => url.hash.startsWith('#/files/search/list'));
    const result = page.getByRole('link', { name: pdfName, exact: true });
    await result.waitFor({ state: 'visible' });
    const target = await result.getAttribute('href');
    expect(decodeURIComponent(target ?? '')).toContain('/' + folderName + '/' + pdfName);
    const [opened] = await Promise.all([
        page.waitForResponse(response => response.request().method() === 'GET'
            && new URL(response.url()).pathname.endsWith('/' + pdfName) && !new URL(response.url()).searchParams.has('preview')),
        result.click(),
    ]);
    expect(opened.status()).toBe(200);
    expect((await opened.body()).equals(pdf)).toBe(true);
    await viewer.waitFor({ state: 'visible' });
    await page.goto(directory);
    await page.getByRole('link', { name: pdfName, exact: true }).waitFor({ state: 'visible' });
}
