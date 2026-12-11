import fs from 'node:fs/promises';
import path from 'node:path';

export const scanResultFile = 'result.json';
export const ignoreMissing = error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
};

export function readScanResult(directory) {
    return fs.readFile(path.join(directory, scanResultFile), 'utf8').then(JSON.parse, ignoreMissing);
}

export async function writeScanResult(directory, result) {
    const temporary = path.join(directory, 'result.tmp');
    await fs.writeFile(temporary, JSON.stringify(result), { mode: 0o600 });
    await fs.rename(temporary, path.join(directory, scanResultFile));
}

export function scanDispatcher(root, selectJob, scanJob, capacity = 2) {
    const active = new Set();
    return async () => {
        if (active.size >= capacity) return;
        const entries = await fs.readdir(root, { withFileTypes: true }).catch(ignoreMissing) ?? [];
        for (const entry of entries) {
            if (!entry.isDirectory() || active.has(entry.name)) continue;
            const job = selectJob(entry.name);
            if (!job) continue;
            const directory = path.join(root, entry.name);
            if (await fs.stat(path.join(directory, scanResultFile)).catch(ignoreMissing)) continue;
            active.add(entry.name);
            void scanJob(directory, ...job)
                .catch(() => console.error('Could not complete a securityFirewall scan'))
                .finally(() => active.delete(entry.name));
            if (active.size >= capacity) break;
        }
    };
}
