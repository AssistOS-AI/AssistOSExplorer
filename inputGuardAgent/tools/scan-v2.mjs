import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createScanIdentity, describeScanPolicy, sealScanResult, verifyScanResult } from '../lib/scan-contract.mjs';
import { ignoreMissing, resetExhaustedScan, scanExhausted, scanStatus } from './scan-queue.mjs';
import { sessionId, withSessionLock } from './intake-storage.mjs';

const robo = 'agent:AchillesIDE/roboTeamAgent';
const scripta = 'agent:ScriptaHubAgent/scriptahubAgent';
const fail = () => { throw Error('Invalid v2 scan request'); };
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
const same = (a, b) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));
const exact = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj)
    && Object.keys(obj).length === keys.length && keys.every(key => Object.hasOwn(obj, key));
export const v2Name = /^v2_([0-9a-f-]{36})_([a-f0-9]{64})$/;
export function v2Policy() {
    const { INPUT_GUARD_ANALYSIS_ID: current, SECURITY_FIREWALL_ANALYSIS_ID: previous } = process.env;
    if (current !== undefined && previous !== undefined && current !== previous) fail();
    const analysisId = current ?? previous;
    if (!/^[a-f0-9]{64}$/.test(analysisId || '')) fail();
    return describeScanPolicy({ revision: 'technical-editorial-v1', analysisId });
}
export function authorizedV2(grant) {
    return grant?.actor?.kind === 'agent' && grant.actor.id === grant.sub && [robo, scripta].includes(grant.sub)
        && !grant.usr && !grant.user && !grant.delegation;
}
export function validateContext(caller, context, fields, files) {
    if (!exact(context, ['owner', 'workflow', 'queue', 'kind', 'originalIndexes', 'sources'])
        || !Array.isArray(context.sources) || !Array.isArray(files)) fail();
    if (caller === robo) {
        if (context.owner !== robo || context.workflow !== 'objective' || context.queue !== 'objective' || context.kind !== 'objective'
            || !same(Object.keys(fields), ['objective']) || files.length || !same(context.originalIndexes, [])
            || !same(context.sources, [{ id: 'objective', field: 'objective', role: 'objective' }])) fail();
    } else if (caller === scripta) {
        if (typeof context.owner !== 'string' || !context.owner || !['manuscript', 'book-proposal', 'fork', 'edit', 'animation', 'translation', 'librarian-feedback'].includes(context.kind)
            || context.workflow !== context.queue || context.queue !== (['edit', 'animation'].includes(context.kind) ? 'edit-book' : 'add-books')) fail();
        const expected = Object.keys(fields).map((field, index) => ({ id: 'field-' + index,
            role: /^annotations\.\d+\.[\w-]+$/.test(field) ? 'annotation' : ['edit', 'animation'].includes(context.kind) ? 'edit_instruction' : 'brief', field }));
        for (const [index, originalIndex] of context.originalIndexes.entries()) {
            const source = context.sources[expected.length];
            expected.push({ id: 'file-' + originalIndex, role: source?.role, originalIndex });
        }
        if (!same(context.sources, expected)) fail();
    } else fail();
}
function identityFor(id, context, fields, files) {
    return createScanIdentity({ id, ...context, fields, files, policy: v2Policy() });
}
function assertIdentity(id, supplied, context, fields, files) {
    if (!sessionId.test(id || '') || !same(identityFor(id, context, fields, files), supplied)) fail();
}
export function v2Directory(root, identity) {
    if (!sessionId.test(identity?.id || '')) fail();
    const key = createHash('sha256').update(JSON.stringify(stable(identity))).digest('hex');
    return path.join(root, `v2_${identity.id}_${key}`);
}
async function readJson(file) {
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 2 * 1024 * 1024) fail();
        return JSON.parse(await handle.readFile('utf8'));
    } finally { await handle.close(); }
}
export async function readV2Job(directory) { return readJson(path.join(directory, 'job.json')); }
const objectiveReservation = 8 * 1024 * 1024;
const submissionReservation = 120 * 1024 * 1024;
const globalJobs = 64, ownerJobs = 16;
const globalBytes = 4 * 1024 ** 3, ownerBytes = 1024 ** 3;

// Called only for new jobs under the root lock. Directories are the durable ledger:
// removal releases a reservation, including after a restart or interrupted creation.
export async function reserveJob(root, caller, owner, directory, { input, lock = withSessionLock } = {}) {
    if (await fs.lstat(directory).catch(ignoreMissing) || await hasCapacity(root, caller, owner)) return;
    if (caller !== scripta || !input) fail();
    await reclaimSubmissions(root, input, lock);
    if (!await hasCapacity(root, caller, owner)) fail();
}

async function hasCapacity(root, caller, owner) {
    const entries = await fs.readdir(root, { withFileTypes: true });
    let total = 0, owned = 0, bytes = 0, ownedBytes = 0;
    const reservation = caller === scripta ? submissionReservation : objectiveReservation;
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const v2 = v2Name.test(entry.name);
        const legacy = caller === scripta ? /^[0-9a-f-]{36}_[a-f0-9]{64}$/i.test(entry.name) : sessionId.test(entry.name);
        if (!v2 && !legacy) continue;
        let currentOwner;
        try {
            if (v2) currentOwner = (await readV2Job(path.join(root, entry.name))).context.owner;
            else if (caller === scripta) currentOwner = scripta;
            else currentOwner = (await readJson(path.join(root, entry.name, 'input.json'))).owner;
        } catch { currentOwner = null; }
        // Charge unreadable records to every owner rather than granting free capacity.
        if (typeof currentOwner !== 'string' || !currentOwner) currentOwner = owner;
        total++; bytes += reservation;
        if (currentOwner === owner) { owned++; ownedBytes += reservation; }
    }
    return total < globalJobs && owned < ownerJobs && bytes + reservation <= globalBytes && ownedBytes + reservation <= ownerBytes;
}

// Admission and periodic maintenance both hold the queue root before taking job locks.
// A withdrawn producer input releases a reservation once the job has a matching terminal
// result or has used every attempt. Running jobs hold their lock.
export async function reclaimSubmissions(root, input, lock = withSessionLock) {
    if (!(await fs.lstat(input).catch(ignoreMissing))?.isDirectory()) return;
    const entries = await fs.readdir(root, { withFileTypes: true });
    for (const entry of entries) {
        const versioned = v2Name.exec(entry.name);
        const match = versioned || /^([0-9a-f-]{36})_([a-f0-9]{64})$/i.exec(entry.name);
        if (!entry.isDirectory() || !match || !sessionId.test(match[1].toLowerCase())) continue;
        const source = path.join(input, match[1]);
        const directory = path.join(root, entry.name);
        if (await fs.lstat(source).catch(ignoreMissing)) continue;
        await lock(directory, async () => {
            try {
                const result = await readJson(path.join(directory, 'result.json')).catch(ignoreMissing);
                const exhausted = await scanExhausted(directory);
                if (!exhausted && !['passed', 'review', 'rejected'].includes(result?.state)) return;
                if (versioned) {
                    const { identity, caller } = await readV2Job(directory);
                    if (caller !== scripta || identity.id !== match[1] || v2Directory(root, identity) !== directory) return;
                    if (!exhausted) verifyScanResult(identity, result);
                } else if (exhausted) {
                    if (result && result.digest !== match[2]) return;
                } else {
                    if (result.digest !== match[2] || !Array.isArray(result.findings)
                        || (result.pendingChecks !== undefined && (!Array.isArray(result.pendingChecks) || result.pendingChecks.length))
                        || result.findings.some(item => !['review', 'rejected'].includes(item?.state) || !item.reason)) return;
                    const state = result.findings.some(item => item.state === 'rejected') ? 'rejected'
                        : result.findings.length ? 'review' : 'passed';
                    if (result.state !== state) return;
                }
            } catch { return; } // An unreadable record is still charged.
            if (await fs.lstat(source).catch(ignoreMissing)) return;
            await fs.rm(directory, { recursive: true, force: true });
        });
    }
}

// Only terminal cancellations from older controllers lack a persisted scan identity.
// Keep a bounded, text-free record across restarts for delayed prepare requests.
const fenceFile = root => path.join(root, '.withdrawn-objectives.json');
const fenceKey = id => createHash('sha256').update(JSON.stringify([robo, id])).digest('hex');
const maxWithdrawals = 4096;
const withdrawalWindow = 30 * 60_000;

async function withdrawals(root) {
    const rows = await readJson(fenceFile(root)).catch(ignoreMissing) ?? [];
    if (!Array.isArray(rows) || rows.length > maxWithdrawals || rows.some(row =>
        !exact(row, ['key', 'hash', 'until']) || !/^[a-f0-9]{64}$/.test(row.key)
        || !/^[a-f0-9]{64}$/.test(row.hash) || !Number.isSafeInteger(row.until))) fail();
    const now = Date.now();
    return rows.filter(row => row.until > now);
}

async function checkWithdrawalTarget(root, directory, id, objectiveSha256) {
    const input = await readJson(path.join(directory, 'input.json'));
    const { fields, files } = input;
    if (!exact(fields, ['objective']) || typeof fields.objective !== 'string'
        || !Array.isArray(files) || files.length
        || createHash('sha256').update(fields.objective).digest('hex') !== objectiveSha256) fail();
    // An older migration can leave the matching v1 reservation beside v2.
    if (path.basename(directory) === id) {
        if (!exact(input, ['owner', 'fields', 'files']) || input.owner !== robo) fail();
        return;
    }
    const job = await readV2Job(directory);
    validateContext(robo, job.context, fields, files);
    if (!exact(input, ['fields', 'files']) || job.caller !== robo || job.identity.id !== id
        || v2Directory(root, job.identity) !== directory) fail();
    const { contractVersion, policyId, analysisId, mode } = job.identity;
    const identity = createScanIdentity({ id, ...job.context, fields, files,
        policy: { contractVersion, policyId, analysisId, mode } });
    if (!same(identity, job.identity)) fail();
}

async function withdrawLegacyObjective(root, { id, objectiveSha256 }, lock) {
    if (!sessionId.test(id || '') || typeof objectiveSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(objectiveSha256)) fail();
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const removed = await lock(root, async () => {
        const key = fenceKey(id);
        const hash = createHash('sha256').update(JSON.stringify([key, objectiveSha256])).digest('hex');
        const rows = await withdrawals(root);
        const prior = rows.find(row => row.key === key);
        if (prior ? prior.hash !== hash : rows.length >= maxWithdrawals) fail();
        const matches = [];
        for (const entry of await fs.readdir(root, { withFileTypes: true })) {
            if (entry.name !== id && v2Name.exec(entry.name)?.[1] !== id) continue;
            if (!entry.isDirectory()) fail();
            const directory = path.join(root, entry.name);
            await checkWithdrawalTarget(root, directory, id, objectiveSha256);
            matches.push(directory);
        }
        const file = fenceFile(root);
        const next = rows.filter(row => row.key !== key);
        next.push({ key, hash, until: Date.now() + withdrawalWindow });
        await fs.rm(file + '.tmp', { force: true });
        await fs.writeFile(file + '.tmp', JSON.stringify(next), { flag: 'wx', mode: 0o600 });
        await fs.rename(file + '.tmp', file);
        for (const directory of matches) {
            const done = await lock(directory, async () => {
                await checkWithdrawalTarget(root, directory, id, objectiveSha256);
                await fs.rm(directory, { recursive: true, force: true });
                return true;
            });
            if (!done) return false;
        }
        return true;
    });
    return { ok: removed === true };
}

// Serializes admission of all generations sharing a stable ID. Legacy submission
// records bind only the authenticated service, not an end-user identity.
export async function withStableId(root, caller, id, digest, owner, operation, lock = withSessionLock) {
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    let result;
    for (let attempt = 0; attempt < 4; attempt++) {
        result = await lock(root, async () => {
            if (caller === robo && (await withdrawals(root)).some(row => row.key === fenceKey(id))) fail();
            const entries = await fs.readdir(root, { withFileTypes: true });
            for (const entry of entries) {
                if (!entry.isDirectory()) continue;
                const v2 = v2Name.exec(entry.name);
                if (v2 && v2[1] === id) {
                    const job = await readV2Job(path.join(root, entry.name));
                    if (job.caller !== caller || job.identity.id !== id || job.identity.digest !== digest
                        || (owner !== undefined && job.context.owner !== owner)) fail();
                } else if (caller === scripta && entry.name.startsWith(id + '_')) {
                    if (entry.name !== id + '_' + digest) fail();
                } else if (caller === robo && entry.name === id) {
                    const legacy = await readJson(path.join(root, entry.name, 'input.json'));
                    const legacyDigest = createHash('sha256').update(JSON.stringify({ fields: legacy.fields, files: legacy.files })).digest('hex');
                    if (legacy.owner !== caller || legacyDigest !== digest) fail();
                }
            }
            return operation();
        });
        if (result !== null) break;
        if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 25));
    }
    if (result === null) fail();
    return result;
}
async function createJob(directory, job, input) {
    await fs.mkdir(path.dirname(directory), { recursive: true, mode: 0o700 });
    const staging = await fs.mkdtemp(path.join(path.dirname(directory), '.v2-'));
    try {
        await fs.writeFile(path.join(staging, 'job.json'), JSON.stringify(job), { flag: 'wx', mode: 0o600 });
        if (input) await fs.writeFile(path.join(staging, 'input.json'), JSON.stringify(input), { flag: 'wx', mode: 0o600 });
        try { await fs.rename(staging, directory); } catch (error) { if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error; }
    } finally { await fs.rm(staging, { recursive: true, force: true }); }
    if (!same(await readV2Job(directory), job)) fail();
}
export function sealCore(identity, result) {
    if (!Array.isArray(result.findings) && !['pending', 'unavailable'].includes(result.state)) fail();
    const findings = (result.findings ?? []).map(({ excerpt, ...finding }) => finding);
    return sealScanResult(identity, { state: result.state, findings, pendingChecks: result.pendingChecks ?? [] });
}
async function status(directory, identity) {
    const result = await scanStatus(directory, identity.digest, Date.now(), async (_directory, action) => action());
    if (result.state === 'pending' || result.state === 'unavailable') return sealCore(identity, result);
    const core = verifyScanResult(identity, result);
    return sealCore(identity, core);
}
export async function requestV2(caller, input, roots, lock = withSessionLock) {
    if (input.action === 'discard' && Object.hasOwn(input, 'objectiveSha256')) {
        if (caller !== robo || input.contractVersion !== 2 || !exact(input, ['action', 'contractVersion', 'id', 'objectiveSha256'])) fail();
        return withdrawLegacyObjective(roots.objectives, input, lock);
    }
    const keys = input.action === 'describe' ? ['action', 'contractVersion']
        : input.action === 'prepare' ? ['action', 'contractVersion', 'id', 'identity', 'context', 'fields', 'files']
            : input.action === 'scan' ? ['action', 'contractVersion', 'id', 'digest', 'identity', 'context']
                : ['action', 'contractVersion', 'id', 'identity'];
    if (input.contractVersion !== 2 || !exact(input, keys)) fail();
    if (input.action === 'describe') return v2Policy();
    if (!input.identity || input.id !== input.identity.id) fail();
    const objective = caller === robo;
    if (!objective && caller !== scripta || objective && input.action === 'retry') fail();
    const root = objective ? roots.objectives : roots.submissions;
    const directory = v2Directory(root, input.identity);
    if (input.action === 'discard') {
        if (!await fs.lstat(directory).catch(ignoreMissing)) return { ok: true };
        const removed = await lock(directory, async () => {
            const job = await readV2Job(directory);
            if (job.caller !== caller || !same(job.identity, input.identity)) fail();
            await fs.rm(directory, { recursive: true, force: true });
            return true;
        });
        return { ok: removed === true };
    }
    const policy = v2Policy();
    if (!same([input.identity.policyId, input.identity.analysisId, input.identity.mode],
        [policy.policyId, policy.analysisId, policy.mode])) fail();
    if (input.action === 'retry') {
        if (!await fs.lstat(directory).catch(ignoreMissing)) return { ok: true };
        const reset = await lock(directory, async () => {
            const job = await readV2Job(directory);
            if (job.caller !== caller || !same(job.identity, input.identity)) fail();
            return resetExhaustedScan(directory);
        });
        return { ok: reset === true };
    }
    if (input.action === 'prepare' && objective || input.action === 'scan' && !objective) {
        const source = objective ? { fields: input.fields, files: input.files } : await readJson(path.join(roots.input, input.id, 'input.json'));
        if (!source.fields || typeof source.fields !== 'object' || Array.isArray(source.fields)) fail();
        validateContext(caller, input.context, source.fields, source.files);
        assertIdentity(input.id, input.identity, input.context, source.fields, source.files);
        if (!objective && input.digest !== input.identity.digest) fail();
        if (Buffer.byteLength(JSON.stringify(source.fields)) > 1024 * 1024) fail();
        const existing = await readV2Job(directory).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
        if (!existing) await withStableId(root, caller, input.id, input.identity.digest, input.context.owner, async () => {
            const entries = await fs.readdir(root, { withFileTypes: true });
            for (const entry of entries) {
                const match = v2Name.exec(entry.name);
                if (!entry.isDirectory() || !match || match[1] !== input.id) continue;
                const oldDirectory = path.join(root, entry.name);
                if (oldDirectory === directory) continue;
                const oldJob = await readV2Job(oldDirectory);
                if (oldJob.caller !== caller || oldJob.context.owner !== input.context.owner
                    || oldJob.identity.digest !== input.identity.digest
                    || (oldJob.identity.policyId === policy.policyId && oldJob.identity.analysisId === policy.analysisId)) continue;
                const retired = await lock(oldDirectory, async () => {
                    const current = await readV2Job(oldDirectory);
                    if (!same(current, oldJob)) fail();
                    await fs.rm(oldDirectory, { recursive: true, force: true });
                    return true;
                });
                if (retired !== true) fail();
            }
            await reserveJob(root, caller, input.context.owner, directory, { input: roots.input, lock });
            await createJob(directory, { caller, identity: input.identity, context: input.context }, objective ? source : null);
        }, lock);
        else if (existing.caller !== caller || !same(existing.identity, input.identity) || !same(existing.context, input.context)) fail();
        const result = await lock(directory, async () => {
            const value = await status(directory, input.identity);
            if (objective && value.state === 'pending') { const now = new Date(); await fs.utimes(directory, now, now); }
            return value;
        });
        return result ?? sealCore(input.identity, { state: 'pending' });
    }
    if (input.action !== 'inspect') fail();
    const initial = await readV2Job(directory);
    if (initial.caller !== caller || !same(initial.identity, input.identity)) fail();
    const result = await lock(directory, async () => {
        const job = await readV2Job(directory);
        if (job.caller !== caller || !same(job.identity, input.identity)) fail();
        const value = await status(directory, input.identity);
        if (objective && value.state === 'pending') { const now = new Date(); await fs.utimes(directory, now, now); }
        return value;
    });
    return result ?? sealCore(input.identity, { state: 'pending' });
}
