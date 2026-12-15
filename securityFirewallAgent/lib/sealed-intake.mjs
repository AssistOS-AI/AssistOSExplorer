import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { withSessionLock } from '../tools/intake-storage.mjs';

const maxManifest = 2 * 1024 * 1024;
const slotBytes = 112 * 1024 * 1024;
const slotCount = 4;
const formats = new Set(['pdf', 'docx', 'png', 'jpg', 'webp']);
const digest = value => createHash('sha256').update(value).digest('hex');
const invalid = () => { throw Error('Scan input unavailable'); };

async function privateDir(directory) {
    await fs.mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) invalid();
}

async function readFile(file, limit) {
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const { size } = await handle.stat().then(stat => stat.isFile() ? stat : invalid());
        if (!Number.isSafeInteger(size) || size > limit) invalid();
        const bytes = Buffer.alloc(size);
        for (let offset = 0; offset < size;) {
            const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
            if (!bytesRead) invalid();
            offset += bytesRead;
        }
        if ((await handle.stat()).size !== size) invalid();
        return bytes;
    } finally { await handle.close(); }
}

export async function readManifest(source, expectedDigest) {
    if (!(await fs.lstat(source)).isDirectory()) invalid();
    const { fields, files } = JSON.parse((await readFile(path.join(source, 'input.json'), maxManifest)).toString('utf8'));
    if (!fields || Array.isArray(fields) || typeof fields !== 'object' || !Array.isArray(files)
        || files.length > 9 || Object.values(fields).some(value => typeof value !== 'string')) invalid();
    const manifest = JSON.stringify({ fields, files });
    if (digest(manifest) !== expectedDigest || Buffer.byteLength(manifest) > maxManifest) invalid();
    let size = Buffer.byteLength(manifest);
    for (const file of files) {
        if (!formats.has(file.format) || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > 50000000
            || !/^[a-f0-9]{64}$/.test(file.sha256)) invalid();
        size += file.size;
    }
    if (size > slotBytes) invalid();
    return { fields, files, manifest, size };
}

export async function readAttachment(source, index, file) {
    const bytes = await readFile(path.join(source, String(index)), file.size);
    if (bytes.length !== file.size || digest(bytes) !== file.sha256) invalid();
    return bytes;
}

async function slots() {
    const parent = path.join(await fs.realpath(os.tmpdir()), 'security-firewall-snapshots');
    await privateDir(parent);
    return Array.from({ length: slotCount }, (_, index) => path.join(parent, String(index)));
}

// Each lock reserves one fixed disk allowance across processes. Only its holder can reclaim a prior interrupted copy.
async function useSlot(slot, operation) {
    await privateDir(slot);
    return withSessionLock(slot, async () => {
        const directory = path.join(slot, 'input');
        await fs.rm(directory, { recursive: true, force: true });
        if (!operation) return true;
        await fs.mkdir(directory, { mode: 0o700 });
        try { return { result: await operation(directory) }; }
        finally { await fs.rm(directory, { recursive: true, force: true }); }
    });
}

export async function reclaimSnapshots() {
    for (const slot of await slots()) await useSlot(slot);
}

export async function withSealedInput(source, expectedDigest, inspect) {
    const { files, manifest, size } = await readManifest(source, expectedDigest);
    for (const slot of await slots()) {
        const owned = await useSlot(slot, async directory => {
            const disk = await fs.statfs(directory);
            if (disk.bavail * disk.bsize < size + 8 * 1024 * 1024) invalid();
            const write = (name, data) => fs.writeFile(path.join(directory, name), data, { mode: 0o400, flag: 'wx' });
            await write('input.json', manifest);
            for (const [index, file] of files.entries()) {
                await write(String(index), await readAttachment(source, index, file));
            }
            return inspect(directory);
        });
        if (owned) return owned.result;
    }
    invalid();
}
