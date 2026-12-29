import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MockDrive } from '../../support/mock-drive';
import { buildLocalRuntime, serveMockDrive } from '../../support/local-runtime';

export interface RecordedRequest {
    method: string;
    path: string;
    size: number;
    status: number;
    destination?: string;
    range?: string;
    ocChecksum?: string;
    uploadOffset?: number;
    responseOffset?: number;
    location?: string;
    uploadLength?: number;
}

function numericHeader(headers: Headers, name: string): number | undefined {
    const value = headers.get(name);
    return value === null ? undefined : Number(value);
}

/** Run the Worker on loopback, with Google API calls handled by MockDrive. */
export async function createLocalWorker() {
    const drive = new MockDrive();
    const requests: RecordedRequest[] = [];
    const start = await buildLocalRuntime(request => serveMockDrive(drive, request));
    const mf = start();
    const server = createServer((req, res) => {
        void (async () => {
            let size = 0;
            const chunks: Buffer[] = [];
            try {
                for await (const chunk of req) {
                    size += chunk.length;
                    chunks.push(chunk);
                }
                const url = `http://${req.headers.host}${req.url}`;
                const headers = new Headers();
                for (const [key, value] of Object.entries(req.headers)) {
                    if (value) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
                }
                const body = ['GET', 'HEAD'].includes(req.method!) || size === 0 ? undefined : Buffer.concat(chunks);
                const response = await mf.dispatchFetch(url, { method: req.method, headers, body });
                const destination = headers.get('Destination');
                requests.push({
                    method: req.method!,
                    path: new URL(url).pathname,
                    size,
                    status: response.status,
                    destination: destination ? new URL(destination, url).pathname : undefined,
                    range: headers.get('Range') ?? undefined,
                    ocChecksum: headers.get('OC-Checksum') ?? undefined,
                    uploadOffset: numericHeader(headers, 'Upload-Offset'),
                    responseOffset: numericHeader(response.headers, 'Upload-Offset'),
                    location: response.headers.get('Location') ?? undefined,
                    uploadLength: numericHeader(headers, 'Upload-Length'),
                });
                res.writeHead(response.status, Object.fromEntries(response.headers));
                res.end(Buffer.from(await response.arrayBuffer()));
            } catch (error) {
                res.writeHead(500).end(String(error));
            }
        })();
    });
    const dispose = async () => {
        try {
            server.closeAllConnections();
            await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        } finally {
            await mf.dispose();
        }
    };
    try {
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
    } catch (error) {
        await mf.dispose();
        throw error;
    }
    const address = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${address.port}/webdav/`, requests, dispose };
}
