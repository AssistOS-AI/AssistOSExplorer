import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Where the image keeps its copy of the checkout. The scanner runs from that copy, these tools run from the checkout.
const copies = [['lib', 'inspector'], ['package.json', 'package.json'], ['package-lock.json', 'package-lock.json']];
const maxFiles = 1000;
const maxBytes = 8 * 1024 * 1024;
const maxNames = 10;

// Adds the entries under `root` as name -> path. A link or special file has no path, so it never equals anything.
async function list(root, name, found, depth = 0) {
    const stat = await fs.lstat(root);
    if (stat.isDirectory() && depth < 8) {
        for (const entry of await fs.readdir(root)) {
            if (!entry.startsWith('.')) await list(path.join(root, entry), `${name}/${entry}`, found, depth + 1);
        }
        return;
    }
    if (found.size >= maxFiles || (depth === 0 && !stat.isFile())) throw Error('Unexpected scanner files');
    found.set(name, stat.isFile() ? root : null);
}

async function read(file) {
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > maxBytes) throw Error('Unexpected scanner file');
        return await handle.readFile();
    } finally { await handle.close(); }
}

async function differingFiles(source, image) {
    const ours = new Map(), theirs = new Map();
    for (const [ourName, theirName] of copies) {
        await list(path.join(source, ourName), ourName, ours);
        await list(path.join(image, theirName), ourName, theirs);
    }
    const differing = [];
    for (const name of new Set([...ours.keys(), ...theirs.keys()])) {
        const pair = [ours.get(name), theirs.get(name)];
        if (!pair[0] || !pair[1] || !(await read(pair[0])).equals(await read(pair[1]))) differing.push(name);
    }
    return differing.sort();
}

// Warns when the image was built from other scanner files than the checkout has. It only informs: scanning goes on.
export async function warnOnImageMismatch({
    source = fileURLToPath(new URL('..', import.meta.url)), image = '/opt/input-guard', warn = line => console.error(line),
} = {}) {
    try {
        let line;
        try {
            const names = await differingFiles(source, image);
            if (!names.length) return;
            const shown = names.slice(0, maxNames).map(name => name.replace(/[^\w./@+-]/g, '?').slice(0, 80)).join(', ');
            const more = names.length > maxNames ? ` and ${names.length - maxNames} more` : '';
            line = `The Input Guard image is older or newer than its source: ${names.length} ${names.length === 1 ? 'file differs' : 'files differ'} (${shown}${more}). Scans use the scanner in the image. Update the image or the checkout.`;
        } catch { line = 'The Input Guard image could not be compared with its source.'; }
        warn(line);
    } catch { /* A closed log must not stop the worker. */ }
}
