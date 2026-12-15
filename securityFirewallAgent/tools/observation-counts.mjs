import fs from 'node:fs/promises';
import path from 'node:path';

// The intake worker is the sole writer; counters contain no job identity or input.
const names = ['complete', 'skipped', 'unavailable', 'withdrawn', 'signals'];
const maximum = 1000000000;
let pending = Promise.resolve();
export function recordObservation(record, root = '/root/security-firewall-observation') {
    const operation = pending.then(async () => {
        await fs.mkdir(root, { recursive: true, mode: 0o700 });
        const file = path.join(root, 'counts.json');
        let counts;
        try { counts = JSON.parse(await fs.readFile(file, 'utf8')); }
        catch (error) {
            if (error.code !== 'ENOENT') throw error;
            counts = { revision: 1, complete: 0, skipped: 0, unavailable: 0, withdrawn: 0, signals: 0 };
        }
        if (counts.revision !== 1 || Object.keys(counts).length !== names.length + 1
            || names.some(name => !Number.isSafeInteger(counts[name]) || counts[name] < 0 || counts[name] > maximum)
            || !names.slice(0, 4).includes(record.status)) throw Error('Invalid observation counts');
        counts[record.status] = Math.min(maximum, counts[record.status] + 1);
        if (record.status === 'complete') {
            if (!Number.isSafeInteger(record.count) || record.count < 0 || record.count > 1000000) throw Error('Invalid observation count');
            counts.signals = Math.min(maximum, counts.signals + record.count);
        }
        const temporary = path.join(root, 'counts.tmp');
        await fs.writeFile(temporary, JSON.stringify(counts), { mode: 0o600 });
        await fs.rename(temporary, file);
    });
    pending = operation.catch(() => {});
    return operation;
}
