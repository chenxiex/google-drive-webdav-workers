import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** cloudflared verifies the cached session at the edge and starts browser login when needed. */
export async function loginToAccess(origin: string): Promise<string> {
    const app = new URL('/oauth/authorize', origin);
    if (app.protocol !== 'https:') throw new Error('Live Access login requires HTTPS');
    const linkFile = '.dev.vars.web-login-' + randomUUID() + '.txt';
    let created = false;
    const login = run('cloudflared', ['access', 'login', '--quiet', '--app', app.href], { timeout: 600_000 });
    const lines = createInterface({ input: login.child.stderr! });
    lines.on('line', line => {
        const link = URL.parse(line.trim());
        if (created || link?.origin !== app.origin || link.pathname !== '/cdn-cgi/access/cli') return;
        // The interactive URL includes the app audience and transfer key. Keep it out of logs.
        try {
            writeFileSync(linkFile, link.href + '\n', { flag: 'wx', mode: 0o600 });
            created = true;
            console.log(`Open the link in ${linkFile} to sign in to Cloudflare Access. Leave this test running.`);
        } catch {
            login.child.kill();
        }
    });

    try {
        await login;
        const { stdout } = await run('cloudflared', ['access', 'token', '--app', app.href], { timeout: 30_000 });
        const token = stdout.trim();
        if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) throw new Error('Missing Access application token');
        return token;
    } catch {
        // Child process errors include argv, stdout and stderr, which can contain credentials.
        throw new Error('Cloudflare Access login failed. Check cloudflared, the staging Access policy and the login link.');
    } finally {
        lines.close();
        if (created) unlinkSync(linkFile);
    }
}
