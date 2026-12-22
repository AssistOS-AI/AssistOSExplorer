import fs from 'node:fs/promises';
import path from 'node:path';
import { withSessionLock } from './intake-storage.mjs';

export const scanResultFile = 'result.json';
export const ignoreMissing = error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
};

export function readScanResult(directory) {
    return fs.readFile(path.join(directory, scanResultFile), 'utf8').then(text => {
        const result = JSON.parse(text);
        if (!result || !['passed', 'review', 'rejected', 'unavailable'].includes(result.state)) throw Error('Invalid scan result');
        return result;
    }, ignoreMissing);
}

export async function writeScanResult(directory, result) {
    const temporary = path.join(directory, 'result.tmp');
    await fs.writeFile(temporary, JSON.stringify(result), { mode: 0o600 });
    await fs.rename(temporary, path.join(directory, scanResultFile));
}

const retryFile = 'retry.json';
const delays = [30_000, 120_000, 120_000];

export function readRetry(directory) {
    return fs.readFile(path.join(directory, retryFile), 'utf8').then(text => {
        const retry = JSON.parse(text);
        if (!retry || !Number.isInteger(retry.attempts) || retry.attempts < 1 || retry.attempts > 3
            || !Number.isFinite(retry.nextAt) || typeof retry.completed !== 'boolean') throw Error('Invalid retry state');
        return retry;
    }, ignoreMissing);
}

async function writeRetry(directory, retry) {
    const temporary = path.join(directory, 'retry.tmp');
    await fs.writeFile(temporary, JSON.stringify(retry), { mode: 0o600 });
    await fs.rename(temporary, path.join(directory, retryFile));
}

export async function scanStatus(directory, digest, now = Date.now(), lock = withSessionLock) {
    try {
        const result = await readScanResult(directory);
        if (result && result.state !== 'unavailable') return result;
        const retry = await readRetry(directory);
        if (retry?.attempts >= 3 && retry.completed) return { state: 'unavailable', digest };
        if (retry?.attempts >= 3 && now >= retry.nextAt) {
            // A timed-out attempt is terminal only after its writer has released the lock.
            const recovered = await lock(directory, async () => {
                const latest = await readScanResult(directory);
                if (latest && latest.state !== 'unavailable') return latest;
                const current = await readRetry(directory);
                if (current?.attempts >= 3 && (current.completed || now >= current.nextAt)) return { state: 'unavailable', digest };
                return { state: 'pending', digest };
            });
            return recovered ?? { state: 'pending', digest };
        }
        return { state: 'pending', digest };
    } catch {
        return { state: 'unavailable', digest };
    }
}

export async function scanDue(directory, now = Date.now()) {
    const result = await readScanResult(directory);
    if (result && result.state !== 'unavailable') return false;
    const retry = await readRetry(directory);
    return !retry || (retry.attempts < 3 && now >= retry.nextAt);
}

// Call under the per-job lock. This matches what scanStatus reports as unavailable:
// every attempt is used and no worker can still finish the last one.
export async function scanExhausted(directory, now = Date.now()) {
    const result = await readScanResult(directory);
    if (result && result.state !== 'unavailable') return false;
    const retry = await readRetry(directory);
    return retry?.attempts >= 3 && (retry.completed || now >= retry.nextAt);
}

// Call under the per-job lock. The attempt record goes last, so an interrupted reset
// leaves the job exhausted and a later retry can finish it.
export async function resetExhaustedScan(directory) {
    if (!await scanExhausted(directory).catch(() => false)) return false;
    await fs.rm(path.join(directory, scanResultFile), { force: true });
    await fs.rm(path.join(directory, retryFile));
    return true;
}

// Call under the per-job lock. Persist the attempt before executing external work.
export async function runScanAttempt(directory, scan, digest, now) {
    const started = now ?? Date.now();
    if (!await scanDue(directory, started)) return;
    const previous = await readRetry(directory);
    const attempts = (previous?.attempts ?? 0) + 1;
    const retry = { attempts, nextAt: started + delays[attempts - 1], completed: false };
    await writeRetry(directory, retry);
    let result;
    try { result = await scan(); } catch { result = { state: 'unavailable' }; }
    result = { ...result, digest };
    if (result.state === 'unavailable') {
        await writeRetry(directory, { ...retry, nextAt: (now ?? Date.now()) + delays[attempts - 1], completed: true });
    } else {
        await writeScanResult(directory, result);
        return result;
    }
}

export function scanDispatcher(root, selectJob, scanJob, capacity = 2) {
    const active = new Set();
    const cache = new Map();
    async function due(directory) {
        const stats = await Promise.all([scanResultFile, retryFile].map(name => fs.stat(path.join(directory, name)).catch(ignoreMissing)));
        const signature = stats.map(stat => stat ? `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : '-').join('/');
        const cached = cache.get(directory);
        const now = Date.now();
        if (cached?.signature === signature && now < cached.expires) return cached.due;
        let ready = false;
        let expires = Infinity;
        try {
            ready = await scanDue(directory, now);
            const retry = await readRetry(directory);
            if (!ready && retry && retry.attempts < 3 && retry.nextAt > now) expires = retry.nextAt;
        } catch { /* Leave a corrupt job untouched; other jobs remain dispatchable. */ }
        cache.set(directory, { signature, due: ready, expires });
        return ready;
    }
    return async () => {
        if (active.size >= capacity) return;
        const entries = await fs.readdir(root, { withFileTypes: true }).catch(ignoreMissing) ?? [];
        const existing = new Set(entries.map(entry => path.join(root, entry.name)));
        for (const directory of cache.keys()) if (!existing.has(directory)) cache.delete(directory);
        for (const entry of entries) {
            if (!entry.isDirectory() || active.has(entry.name)) continue;
            const job = selectJob(entry.name);
            if (!job) continue;
            const directory = path.join(root, entry.name);
            try { if (!await due(directory)) continue; } catch { continue; }
            active.add(entry.name);
            void scanJob(directory, ...job)
                .catch(() => console.error('Could not complete an Input Guard scan'))
                .finally(() => active.delete(entry.name));
            if (active.size >= capacity) break;
        }
    };
}
