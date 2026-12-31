import { DOMParser } from '@xmldom/xmldom';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const PACKAGE = 'com.owncloud.android';

async function adb(...args: string[]) {
    // adb honors ANDROID_SERIAL and refuses to guess when multiple devices are attached.
    const { stdout } = await run('adb', args, { maxBuffer: 4 * 1024 * 1024 });
    return stdout;
}

async function screen() {
    const output = await adb('exec-out', 'uiautomator', 'dump', '/dev/tty');
    const end = '</hierarchy>';
    // UI Automator may report a busy accessibility tree during a transfer.
    if (!output.includes(end)) return [];
    const xml = output.slice(0, output.indexOf(end) + end.length);
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    return Array.from(doc.getElementsByTagName('node'))
        .filter(node => node.getAttribute('package') === PACKAGE)
        .map(node => {
            const id = node.getAttribute('resource-id')?.split('/').pop();
            const row = id === 'ListItemLayout' ? Array.from(node.getElementsByTagName('node')) : [];
            const child = (name: string) => row.find(n => n.getAttribute('resource-id')?.endsWith('/' + name));
            return {
                id,
                text: node.getAttribute('text'),
                bounds: node.getAttribute('bounds')?.match(/\d+/g)?.map(Number),
                // Android 5.0.0 shows the completion date only for a successful transfer.
                uploaded: child('upload_date') && !child('upload_status') ? child('upload_name')?.getAttribute('text') : null,
            };
        });
}

type Node = Awaited<ReturnType<typeof screen>>[number];

export async function waitFor(label: string, matches: (node: Node) => boolean, timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    do {
        const nodes = await screen();
        const match = nodes.find(matches);
        if (match) return match;
    } while (Date.now() < deadline);
    // UI dumps may include account details and unrelated filenames.
    throw new Error(`Timed out waiting for ${label} in ownCloud Android`);
}

async function tap(node: Node) {
    if (node.bounds?.length !== 4) throw new Error('Android UI element has no bounds');
    const [left, top, right, bottom] = node.bounds;
    await adb('shell', 'input', 'tap', String(Math.floor((left + right) / 2)), String(Math.floor((top + bottom) / 2)));
}

export async function refreshFiles() {
    const list = await waitFor('the personal file list', node => node.id === 'swipeRefresh_main_file_list');
    if (list.bounds?.length !== 4) throw new Error('Missing file list bounds');
    const [left, top, right, bottom] = list.bounds;
    const x = String(Math.floor((left + right) / 2));
    const y = (fraction: number) => String(Math.floor(top + (bottom - top) * fraction));
    await adb('shell', 'input', 'swipe', x, y(0.2), x, y(0.8));
}

export async function openItem(name: string) {
    const item = await waitFor('the staging item', node => node.text === name && node.id === 'Filename');
    await tap(item);
}

export async function back() {
    await adb('shell', 'input', 'keyevent', 'KEYCODE_BACK');
}

async function selectShareFolder(sandbox: string) {
    await tap(await waitFor('the personal Space picker', node => node.id === 'spaces_list_item_card'));
    await tap(await findShareDestination(sandbox));
    await waitFor('the selected share folder', node => !node.id && node.text === sandbox);
    await tap(await waitFor('the upload action', node => node.id === 'uploader_choose_folder'));
}

// The share picker can show fewer rows than the main list in landscape.
async function findShareDestination(sandbox: string): Promise<Node> {
    const deadline = Date.now() + 60_000;
    let lastRow = '';
    do {
        const nodes = await screen();
        const rows = nodes.filter(node => node.id === 'filename' && node.bounds?.length === 4);
        const match = rows.find(node => node.text === sandbox);
        if (match) return match;
        const first = rows[0]?.bounds;
        const last = rows.at(-1);
        if (!first || !last?.bounds || !nodes.some(node => node.id === 'uploader_choose_folder')) continue;
        const marker = JSON.stringify([last.text, last.bounds]);
        if (marker === lastRow) continue;
        lastRow = marker;
        const x = String(first[0]);
        await adb('shell', 'input', 'swipe', x, String(last.bounds[3]), x, String(first[1]), '500');
    } while (Date.now() < deadline);
    throw new Error('Timed out waiting for the share destination in ownCloud Android');
}

export async function shareTextToFolder(sandbox: string) {
    const subject = 'AndroidShare';
    const content = `shared-${randomUUID()}`;
    await adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.SEND', '-t', 'text/plain',
        '--es', 'android.intent.extra.TEXT', content, '--es', 'android.intent.extra.SUBJECT', subject, '-p', PACKAGE);
    await selectShareFolder(sandbox);
    await waitFor('the suggested filename', node => node.id === 'inputFileName' && node.text === subject);
    await tap(await waitFor('confirm text upload', node => node.id === 'button1'));
    await waitFor('the file list after sharing', node => node.id === 'root_toolbar_title');
    return { name: subject + '.txt', content };
}

export async function createFolder(sandbox: string) {
    // A stale list or failed navigation must never create a folder in the account root.
    await waitFor('the sandbox title', node => node.text === sandbox && !node.id);
    const name = 'AndroidFolder';
    for (const id of ['fab_expand_menu_button', 'fab_mkdir']) {
        await tap(await waitFor(id, node => node.id === id));
    }
    await waitFor('the folder name field', node => node.id === 'user_input');
    await adb('shell', 'input', 'text', name);
    await waitFor('the entered folder name', node => node.id === 'user_input' && node.text === name);
    await tap(await waitFor('confirm folder creation', node => node.id === 'button1'));
    await waitFor('the created folder', node => node.id === 'Filename' && node.text === name);
    return name;
}

// MediaStore provides a content URI readable by the share receiver on scoped storage.
export async function shareLargeFile(sandbox: string, sizeMiB: number) {
    const name = `Android-${randomUUID()}.bin`;
    const collection = 'content://media/external/file';
    const where = `--where "_display_name='${name}'"`;
    await adb('shell', `content insert --uri ${collection} --bind _display_name:s:${name} --bind mime_type:s:application/octet-stream --bind relative_path:s:Download/`);
    try {
        const row = await adb('shell', `content query --uri ${collection} --projection _id ${where}`);
        const id = row.match(/_id=(\d+)/)?.[1];
        if (!id) throw new Error('Android MediaStore did not create the test file');
        const uri = `${collection}/${id}`;
        const output = await adb('shell', `dd if=/dev/urandom bs=1048576 count=${sizeMiB} 2>/dev/null | content write --uri ${uri} && sha256sum /sdcard/Download/${name}`);
        const digest = output.match(/^[0-9a-f]{64}/m)?.[0];
        if (!digest) throw new Error('Could not read the generated Android file');
        // Android grants URI read access through Intent.data. EXTRA_STREAM alone
        // opens the picker but can leave the receiver unable to copy the file.
        await adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.SEND', '-d', uri, '-t', 'application/octet-stream',
            '--eu', 'android.intent.extra.STREAM', uri, '--grant-read-uri-permission', '-n', PACKAGE + '/.ui.activity.ReceiveExternalFilesActivity');
        await selectShareFolder(sandbox);
        await waitFor('the file list after sharing', node => node.id === 'root_toolbar_title');
        await openItem(sandbox);
        await waitFor('the completed large file', node => node.id === 'Filename' && node.text === name, 900_000);
        await back();
        return { name, digest };
    } finally {
        await adb('shell', `content delete --uri ${collection} ${where}`);
    }
}

// The operator grants ownCloud access to a dedicated DCIM folder through
// Android's system picker. Never enumerate or modify the real camera roll.
export async function withCameraSamples(
    folder: string,
    verify: (samples: { name: string; bytes: Buffer }[]) => Promise<void>,
) {
    if (!/^[a-zA-Z0-9_-]+$/.test(folder) || folder.toLowerCase() === 'camera') {
        throw new Error('Use an isolated test folder directly under DCIM');
    }
    const source = '/sdcard/DCIM/' + folder;
    await adb('shell', 'test', '-d', source);
    const dir = await mkdtemp(join(tmpdir(), 'oc-media-'));
    const base = 'OCprobe-' + randomUUID();
    const names = [base + '.jpg', base + '.mp4'];
    const pushed: string[] = [];
    try {
        await run(process.env.FFMPEG_BIN || 'ffmpeg', [
            '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=12:d=1',
            '-frames:v', '1', join(dir, names[0]), '-c:v', 'libx264', join(dir, names[1]),
        ]);
        const samples = [];
        await adb('shell', 'input', 'keyevent', 'KEYCODE_HOME');
        for (const name of names) {
            const file = join(dir, name);
            const path = source + '/' + name;
            await adb('push', file, path);
            pushed.push(path);
            samples.push({ name, bytes: await readFile(file) });
        }
        await verify(samples);
        // A frozen app may have sent the body and missed the acknowledgement.
        // Check the client too, but only foreground it after both downloads match.
        if ((await screen()).length) throw new Error('ownCloud was foregrounded during the background upload check');
        await adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER',
            '-n', PACKAGE + '/.ui.activity.SplashActivity');
        await tap(await waitFor('the uploads tab', node => node.id === 'nav_uploads'));
        for (const name of names) {
            await waitFor('a successful ' + name.slice(-3) + ' upload in the app', node => node.uploaded === name);
        }
        await back();
    } finally {
        await rm(dir, { recursive: true, force: true });
        if (pushed.length) await adb('shell', 'rm', '-f', ...pushed);
    }
}
