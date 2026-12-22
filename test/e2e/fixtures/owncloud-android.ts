import { DOMParser } from '@xmldom/xmldom';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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
        .map(node => ({
            id: node.getAttribute('resource-id')?.split('/').pop(),
            text: node.getAttribute('text'),
            bounds: node.getAttribute('bounds')?.match(/\d+/g)?.map(Number),
        }));
}

type Node = Awaited<ReturnType<typeof screen>>[number];

export async function waitFor(label: string, matches: (node: Node) => boolean) {
    const deadline = Date.now() + 60_000;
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

export async function shareTextToFolder(sandbox: string) {
    const subject = 'AndroidShare';
    const content = `shared-${randomUUID()}`;
    await adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.SEND', '-t', 'text/plain',
        '--es', 'android.intent.extra.TEXT', content, '--es', 'android.intent.extra.SUBJECT', subject, '-p', PACKAGE);
    await tap(await waitFor('the personal Space picker', node => node.id === 'spaces_list_item_card'));
    await tap(await waitFor('the share destination', node => node.id === 'filename' && node.text === sandbox));
    await waitFor('the selected share folder', node => !node.id && node.text === sandbox);
    await tap(await waitFor('the upload action', node => node.id === 'uploader_choose_folder'));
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
