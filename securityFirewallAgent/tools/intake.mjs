import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { scanInSandbox } from '../lib/sandbox.mjs';
import { captureObservation, finishObservation, mayObserve } from './text-observation.mjs';
import { intakeRoot, sessionId, withSessionLock } from './intake-storage.mjs';
import { v2Name, readV2Job, sealCore, v2Policy, withStableId, reserveJob } from './scan-v2.mjs';
import { ignoreMissing, runScanAttempt, scanDispatcher, scanStatus as retryStatus } from './scan-queue.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const fail = () => { throw Error('Invalid securityFirewall request'); };
const readInput = directory => fs.readFile(path.join(directory, 'input.json'), 'utf8').then(JSON.parse, ignoreMissing);
const digestOf = ({ fields, files }) => hash(JSON.stringify({ fields, files }));

async function scanStatus(directory, metadata) {
    const status = await retryStatus(directory, digestOf(metadata));
    if (status.state === 'pending') {
        const now = new Date();
        await fs.utimes(directory, now, now);
    }
    return status;
}

async function prepareUnlocked(owner, input) {
    const { fields } = input;
    if (!fields || Array.isArray(fields) || typeof fields !== 'object'
        || Object.entries(fields).some(([key, value]) => !/^[\w.\[\]-]{1,120}$/.test(key) || typeof value !== 'string')
        || Buffer.byteLength(JSON.stringify(fields)) > 1024 * 1024) fail();
    const id = input.id ?? randomUUID();
    if (!sessionId.test(id)) fail();
    await fs.mkdir(intakeRoot, { mode: 0o700, recursive: true });
    const directory = path.join(intakeRoot, id);
    const metadata = { owner, fields, files: [] };
    const existing = await readInput(directory);
    if (existing) {
        if (existing.owner !== owner || digestOf(existing) !== digestOf(metadata)) fail();
        return { id, ...await scanStatus(directory, existing) };
    }
    const staging = await fs.mkdtemp(path.join(intakeRoot, '.prepare-'));
    try {
        await fs.writeFile(path.join(staging, 'input.json'), JSON.stringify(metadata), { mode: 0o600, flag: 'wx' });
        await fs.rename(staging, directory);
    } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
        const inserted = await readInput(directory);
        if (inserted?.owner !== owner || digestOf(inserted) !== digestOf(metadata)) fail();
    } finally { await fs.rm(staging, { recursive: true, force: true }); }
    return { id, ...await scanStatus(directory, metadata) };
}

export async function inspectIntake(owner, input) {
    if (input.action === 'prepare') {
        const id = input.id ?? randomUUID();
        if (!sessionId.test(id)) fail();
        const digest = digestOf({ fields: input.fields, files: [] });
        const directory = path.join(intakeRoot, id);
        return withStableId(intakeRoot, owner, id, digest, undefined, async () => {
            await reserveJob(intakeRoot, owner, owner, directory);
            return prepareUnlocked(owner, { ...input, id });
        });
    }
    if (!sessionId.test(input.id || '')) fail();
    const directory = path.join(intakeRoot, input.id);
    const metadata = await readInput(directory);
    if (!metadata && input.action === 'discard' && !await fs.lstat(directory).catch(ignoreMissing)) return { ok: true };
    if (metadata?.owner !== owner) fail();
    if (input.action === 'discard') {
        const removed = await withSessionLock(directory, async () => {
            if ((await readInput(directory))?.owner !== owner) fail();
            await fs.rm(directory, { recursive: true, force: true });
            return true;
        });
        return { ok: removed === true };
    }
    if (input.action !== 'inspect') fail();
    return scanStatus(directory, metadata);
}

export async function scanObjective(directory, scan = scanInSandbox) {
    let observation;
    await withSessionLock(directory, async () => {
        const metadata = await readInput(directory);
        if (!metadata) return;
        const digest = digestOf(metadata);
        observation = await captureObservation(directory, directory, digest).catch(() => null);
        const result = await runScanAttempt(directory, () => scan(directory, { expectedDigest: digest }), digest);
        if (!mayObserve(result)) observation = null;
    });
    if (observation) await finishObservation(directory, observation).catch(() => {});
}

async function scanV2Objective(directory) {
    let observation;
    await withSessionLock(directory, async () => {
        const result = await runScanAttempt(directory, async () => {
            const job = await readV2Job(directory);
            const policy = v2Policy();
            if (job.identity.policyId !== policy.policyId || job.identity.analysisId !== policy.analysisId) throw Error('Policy changed');
            observation = await captureObservation(directory, directory, job.identity.digest).catch(() => null);
            return sealCore(job.identity, await scanInSandbox(directory, { expectedDigest: job.identity.digest }));
        }, (await readV2Job(directory).catch(() => null))?.identity?.digest ?? 'v2');
        if (!mayObserve(result)) observation = null;
    });
    if (observation) await finishObservation(directory, observation).catch(() => {});
}

export const dispatchObjectives = scanDispatcher(intakeRoot, name => sessionId.test(name) ? ['v1']
    : v2Name.test(name) ? ['v2'] : null, (directory, version) => version === 'v2' ? scanV2Objective(directory) : scanObjective(directory));
