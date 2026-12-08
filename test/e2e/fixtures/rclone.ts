import { execFile } from 'node:child_process';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const supportedVersion = 'rclone v1.76.0';

interface RemoteOptions {
    url: string;
    vendor: 'other' | 'infinitescale';
    user: string;
    password: string;
    headers?: Record<string, string>;
}

function headerList(headers: Record<string, string>): string {
    return Object.entries(headers).flat().map(field => (
        /[",]/.test(field) ? '"' + field.replaceAll('"', '""') + '"' : field
    )).join(',');
}

export async function createRclone() {
    const configuredBinary = process.env.RCLONE_BIN?.trim();
    if (!configuredBinary) throw new Error('Set RCLONE_BIN to the rclone v1.76.0 executable.');
    const binary = resolve(configuredBinary);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('RCLONE_')));
    const secrets = new Set<string>();

    async function invoke(args: string[], timeout: number, stdin?: string) {
        const process = exec(binary, args, { env, timeout });
        if (stdin !== undefined) {
            process.child.stdin?.on('error', () => { /* The subprocess result reports command failure. */ });
            process.child.stdin?.end(stdin);
        }
        try {
            return await process;
        } catch (error) {
            const { code, signal, stderr } = error as { code?: number | string; signal?: string; stderr?: string };
            let detail = stderr?.trim() || '';
            for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
                detail = detail.replaceAll(secret, '[redacted]');
            }
            const reason = signal ?? code ?? 'unknown error';
            throw Object.assign(new Error(`rclone ${args[0]} failed (${reason})${detail ? '\n' + detail : ''}`), { code });
        }
    }

    const { stdout } = await invoke(['version'], 10_000);
    const version = stdout.split('\n')[0].trim();
    if (version !== supportedVersion) {
        throw new Error(`Expected ${supportedVersion}, got ${version}.`);
    }

    const directory = await mkdtemp(join(tmpdir(), 'webdav-rclone-'));
    const config = join(directory, 'rclone.conf');
    try {
        await writeFile(config, '', { mode: 0o600 });
    } catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
    }
    return {
        version,
        directory,
        async configureRemote(name: string, { url, vendor, user, password, headers = {} }: RemoteOptions) {
            const headerValue = headerList(headers);
            if (!/^[a-z][a-z0-9-]*$/.test(name) || [url, user, password, headerValue].some(value => /[\r\n]/.test(value))) {
                throw new Error('Invalid rclone remote configuration.');
            }
            for (const secret of [password, Buffer.from(`${user}:${password}`).toString('base64'), ...Object.values(headers)]) {
                if (secret) secrets.add(secret);
            }
            const { stdout } = await invoke(['obscure', '-'], 10_000, password + '\n');
            const obscuredPassword = stdout.trim();
            if (!obscuredPassword) throw new Error('rclone obscure returned an empty password.');
            secrets.add(obscuredPassword);
            const lines = [`[${name}]`, 'type = webdav', `url = ${url}`, `vendor = ${vendor}`, `user = ${user}`, `pass = ${obscuredPassword}`];
            if (headerValue) lines.push(`headers = ${headerValue}`);
            await appendFile(config, lines.join('\n') + '\n\n');
        },
        run(args: string[], { timeout = 60_000 } = {}) {
            return invoke([...args, '--config', config, '--retries', '1', '--low-level-retries', '1'], timeout);
        },
        dispose: () => rm(directory, { recursive: true, force: true }),
    };
}

export type Rclone = Awaited<ReturnType<typeof createRclone>>;
