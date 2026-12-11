import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const intakeRoot = path.join(os.tmpdir(), 'securityFirewall-intake');
export const sessionId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const idleTime = 30 * 60_000;

export async function withSessionLock(directory, operation) {
    let handle;
    try {
        handle = await fs.open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
    try {
        // The parent keeps the directory descriptor open after flock exits.
        const acquired = await new Promise((resolve, reject) => {
            const child = spawn('/usr/bin/flock', ['-n', '-E', '75', '3'],
                { stdio: ['ignore', 'ignore', 'ignore', handle.fd] });
            child.once('error', reject);
            child.once('close', code => code === 0 || code === 75
                ? resolve(code === 0) : reject(Error('Could not lock upload session')));
        });
        if (!acquired) return null;
        const stat = await handle.stat();
        return stat.nlink ? await operation(handle, stat) : null;
    } finally { await handle.close(); }
}

export async function removeExpiredSessions(root = intakeRoot, now = Date.now()) {
    let entries;
    try { entries = await fs.readdir(root, { withFileTypes: true }); }
    catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
    }
    for (const entry of entries) {
        if (!entry.isDirectory() || !sessionId.test(entry.name)) continue;
        const directory = path.join(root, entry.name);
        const stat = await fs.lstat(directory).catch(error => {
            if (error.code !== 'ENOENT') throw error;
        });
        if (!stat || now - stat.mtimeMs < idleTime) continue;
        await withSessionLock(directory, async (_handle, stat) => {
            if (now - stat.mtimeMs >= idleTime) await fs.rm(directory, { recursive: true, force: true });
        });
    }
}
