#!/usr/bin/env node
import { execFile } from 'node:child_process';
import console from 'node:console';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const VERSION = '12.3.6';
const RELEASE_URL = `https://github.com/owncloud/web/releases/download/v${VERSION}/web.tar.gz`;
// Baseline from the release's sha256sum.txt. Verify downloaded bytes before extraction.
const ARCHIVE_SHA256 = '86ffa8f9b9b878f3b302b2a28860b7530facc1abbb6d286cc13f2217ebbbdb6d';
const repository = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(repository, 'dist');
const destination = join(dist, 'web');
const run = promisify(execFile);

async function prepare() {
    await mkdir(dist, { recursive: true });
    const temporary = await mkdtemp(join(dist, '.owncloud-web-'));
    try {
        const response = await globalThis.fetch(RELEASE_URL, { signal: globalThis.AbortSignal.timeout(120_000) });
        if (!response.ok) throw new Error(`Release download failed with HTTP ${response.status}`);
        const archive = new Uint8Array(await response.arrayBuffer());
        const digest = createHash('sha256').update(archive).digest('hex');
        if (digest !== ARCHIVE_SHA256) throw new Error('Release archive SHA-256 mismatch. Existing assets were preserved.');
        const archivePath = join(temporary, 'web.tar.gz');
        const extracted = join(temporary, 'assets');
        await writeFile(archivePath, archive);
        await mkdir(extracted);
        await run('tar', [
            '-xzf', archivePath, '-C', extracted,
            '--exclude=*.gz', '--exclude=*.br', '--exclude=config.json.dist',
        ]);
        for (const path of ['index.html', 'oidc-callback.html', 'oidc-silent-redirect.html']) {
            if (!(await readFile(join(extracted, path))).length) throw new Error(`Missing release asset ${path}`);
        }
        await rm(destination, { recursive: true, force: true });
        await rename(extracted, destination);
        console.log(`Prepared ownCloud Web ${VERSION} in dist/web`);
    } finally {
        await rm(temporary, { recursive: true, force: true });
    }
}

prepare().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
