import fs from 'node:fs/promises';
import path from 'node:path';
import { scanInSandbox } from '../lib/sandbox.mjs';
import { captureObservation, finishObservation, mayObserve } from './text-observation.mjs';
import { withSessionLock } from './intake-storage.mjs';
import { v2Name, readV2Job, sealCore, v2Policy, withStableId, reserveJob, reclaimSubmissions } from './scan-v2.mjs';
import { ignoreMissing as missing, resetExhaustedScan, runScanAttempt, scanDispatcher, scanStatus } from './scan-queue.mjs';

const jobs = '/root/submission-scans';
const input = '/quarantine-input';
const digestPattern = /^[a-f0-9]{64}$/;
const idPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const jobKey = /^([^_]+)_([a-f0-9]{64})$/;
const unavailable = { state: 'unavailable' };

const validRequest = (owner, id, digest) => owner === 'agent:ScriptaHubAgent/scriptahubAgent'
    && idPattern.test(id || '') && digestPattern.test(digest || '');

export async function requestScan(owner, id, digest) {
    if (!validRequest(owner, id, digest)) return unavailable;
    const directory = path.join(jobs, id + '_' + digest);
    if (await fs.lstat(directory).catch(missing)) return scanStatus(directory, digest);
    return withStableId(jobs, owner, id, digest, undefined, async () => {
        await reserveJob(jobs, owner, owner, directory, { input });
        await fs.mkdir(directory, { mode: 0o700 }).catch(error => {
            if (error.code !== 'EEXIST') throw error;
        });
        return scanStatus(directory, digest);
    });
}

// Only this explicit request starts a new set of attempts. Polling never does.
export async function retryScan(owner, id, digest, { root = jobs, lock = withSessionLock } = {}) {
    if (!validRequest(owner, id, digest)) return unavailable;
    const directory = path.join(root, id + '_' + digest);
    if (!await fs.lstat(directory).catch(missing)) return { ok: true };
    return { ok: await lock(directory, () => resetExhaustedScan(directory)) === true };
}

async function scanSubmission(directory, id, digest) {
    let observation;
    await withSessionLock(directory, async () => {
        const source = path.join(input, id);
        observation = await captureObservation(directory, source, digest).catch(() => null);
        const result = await runScanAttempt(directory, async () => {
            if (!(await fs.lstat(source)).isDirectory()) throw Error('Invalid scan directory');
            return scanInSandbox(source, { expectedDigest: digest });
        }, digest);
        if (!mayObserve(result)) observation = null;
    });
    if (observation) await finishObservation(directory, observation).catch(() => {});
}

async function scanV2Submission(directory, id) {
    let observation;
    await withSessionLock(directory, async () => {
        const job = await readV2Job(directory).catch(() => null);
        const result = await runScanAttempt(directory, async () => {
            const policy = v2Policy();
            if (!job || job.identity.id !== id || job.identity.policyId !== policy.policyId || job.identity.analysisId !== policy.analysisId) throw Error('Policy changed');
            const source = path.join(input, id);
            observation = await captureObservation(directory, source, job.identity.digest).catch(() => null);
            return sealCore(job.identity, await scanInSandbox(source, { expectedDigest: job.identity.digest }));
        }, job?.identity?.digest ?? 'v2');
        if (!mayObserve(result)) observation = null;
    });
    if (observation) await finishObservation(directory, observation).catch(() => {});
}

export const dispatchScans = scanDispatcher(jobs, name => {
    const v2 = v2Name.exec(name);
    if (v2 && idPattern.test(v2[1])) return ['v2', v2[1]];
    const match = jobKey.exec(name);
    return match && idPattern.test(match[1]) ? ['v1', ...match.slice(1)] : null;
}, (directory, version, ...args) => version === 'v2' ? scanV2Submission(directory, ...args) : scanSubmission(directory, ...args));

export async function cleanupScans() {
    await withSessionLock(jobs, () => reclaimSubmissions(jobs, input));
}
