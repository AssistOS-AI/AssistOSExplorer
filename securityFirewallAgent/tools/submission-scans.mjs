import fs from 'node:fs/promises';
import path from 'node:path';
import { scanInSandbox } from '../lib/sandbox.mjs';
import { withSessionLock } from './intake-storage.mjs';
import { ignoreMissing as missing, readScanResult, scanDispatcher, scanResultFile, writeScanResult } from './scan-queue.mjs';

const jobs = '/root/submission-scans';
const input = '/quarantine-input';
const digestPattern = /^[a-f0-9]{64}$/;
const idPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const jobKey = /^([^_]+)_([a-f0-9]{64})$/;
const unavailable = { state: 'unavailable' };

export async function requestScan(owner, id, digest) {
    if (owner !== 'agent:ScriptaHubAgent/scriptahubAgent' || !idPattern.test(id || '')
        || !digestPattern.test(digest || '')) return unavailable;
    await fs.mkdir(jobs, { recursive: true, mode: 0o700 });
    const directory = path.join(jobs, id + '_' + digest);
    await fs.mkdir(directory, { mode: 0o700 }).catch(error => {
        if (error.code !== 'EEXIST') throw error;
    });
    const result = await readScanResult(directory);
    if (result?.state === 'unavailable') {
        await withSessionLock(directory, async () => {
            const current = await readScanResult(directory);
            if (current?.state === 'unavailable') await fs.rm(path.join(directory, scanResultFile), { force: true });
        });
        return { state: 'pending', digest };
    }
    return result ?? { state: 'pending', digest };
}

async function scanSubmission(directory, id, digest) {
    await withSessionLock(directory, async () => {
        if (await readScanResult(directory)) return;
        const source = path.join(input, id);
        let result;
        try {
            if (!(await fs.lstat(source)).isDirectory()) throw Error('Invalid scan directory');
            result = await scanInSandbox(source, { expectedDigest: digest });
        } catch { result = unavailable; }
        await writeScanResult(directory, { ...result, digest });
    });
}

export const dispatchScans = scanDispatcher(jobs, name => {
    const match = jobKey.exec(name);
    return match && idPattern.test(match[1]) ? match.slice(1) : null;
}, scanSubmission);

export async function cleanupScans() {
    const entries = await fs.readdir(jobs, { withFileTypes: true }).catch(missing) ?? [];
    for (const entry of entries) {
        const match = jobKey.exec(entry.name);
        if (!entry.isDirectory() || !match || !idPattern.test(match[1])) continue;
        if (await fs.lstat(path.join(input, match[1])).catch(missing)) continue;
        const directory = path.join(jobs, entry.name);
        await withSessionLock(directory, () => fs.rm(directory, { recursive: true, force: true }));
    }
}
