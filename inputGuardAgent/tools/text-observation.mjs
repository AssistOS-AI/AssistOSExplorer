import fs from 'node:fs/promises';
import path from 'node:path';
import { observeText, readTextObservationInput } from '../lib/text-observation.mjs';
import { withSessionLock } from './intake-storage.mjs';
import { recordObservation } from './observation-counts.mjs';

export async function captureObservation(directory, source, digest) {
    if ((process.env.INPUT_GUARD_OBSERVE_TEXT ?? process.env.SECURITY_FIREWALL_OBSERVE_TEXT) !== '1') return null;
    const identity = await fs.stat(directory);
    const bytes = await readTextObservationInput(source, digest).catch(() => null);
    return { bytes, identity, digest };
}

const technicalHold = new Set(['invalid-pdf', 'invalid-word-document', 'inspection-incomplete', 'embedded-content']);

export function mayObserve(result) {
    return ['passed', 'review'].includes(result?.state) && Array.isArray(result.findings)
        && !result.findings.some(finding => technicalHold.has(finding.reason));
}

export async function finishObservation(directory, observation) {
    const controller = new AbortController();
    const alive = async () => {
        const stat = await fs.stat(directory).catch(() => null);
        return stat && stat.dev === observation.identity.dev && stat.ino === observation.identity.ino;
    };
    const timer = setInterval(async () => { if (!await alive()) controller.abort(); }, 200);
    let result;
    try {
        if (!await alive()) { await recordObservation({ status: 'withdrawn' }); return; }
        result = observation.bytes ? await observeText(observation.bytes, { signal: controller.signal }) : null;
    } finally { clearInterval(timer); }
    const record = result ? { status: 'complete', ...result }
        : { revision: 1, status: observation.bytes ? 'unavailable' : 'skipped' };
    if (!await alive()) record.status = 'withdrawn';
    await recordObservation(record).catch(() => {});
    await withSessionLock(directory, async (_handle, stat) => {
        if (stat.dev !== observation.identity.dev || stat.ino !== observation.identity.ino) return;
        const current = JSON.parse(await fs.readFile(path.join(directory, 'result.json'), 'utf8'));
        if (current.digest !== observation.digest || !['passed', 'review'].includes(current.state)) return;
        const temporary = path.join(directory, 'observation.tmp');
        await fs.writeFile(temporary, JSON.stringify(record), { mode: 0o600 });
        await fs.rename(temporary, path.join(directory, 'observation.json'));
    });
}
