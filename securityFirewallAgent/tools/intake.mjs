import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { scanInSandbox } from '../lib/sandbox.mjs';
import { intakeRoot, sessionId, withSessionLock } from './intake-storage.mjs';
import { ignoreMissing, readScanResult, scanDispatcher, writeScanResult } from './scan-queue.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const fail = () => { throw Error('Invalid securityFirewall request'); };
const readInput = directory => fs.readFile(path.join(directory, 'input.json'), 'utf8').then(JSON.parse, ignoreMissing);
const digestOf = ({ fields, files }) => hash(JSON.stringify({ fields, files }));

async function scanStatus(directory, metadata) {
    const result = await readScanResult(directory);
    if (result) return result;
    const now = new Date();
    await fs.utimes(directory, now, now);
    return { state: 'pending', digest: digestOf(metadata) };
}

async function prepare(owner, input) {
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
    if (input.action === 'prepare') return prepare(owner, input);
    if (!sessionId.test(input.id || '')) fail();
    const directory = path.join(intakeRoot, input.id);
    const metadata = await readInput(directory);
    if (metadata?.owner !== owner) fail();
    if (input.action === 'discard') {
        const remove = () => fs.rm(directory, { recursive: true, force: true });
        if (await readScanResult(directory)) await remove();
        else await withSessionLock(directory, remove);
        return { ok: true };
    }
    if (input.action !== 'inspect') fail();
    return scanStatus(directory, metadata);
}

export async function scanObjective(directory, scan = scanInSandbox) {
    await withSessionLock(directory, async () => {
        if (await readScanResult(directory)) return;
        const metadata = await readInput(directory);
        if (!metadata) return;
        const result = await scan(directory).catch(() => ({ state: 'unavailable' }));
        await writeScanResult(directory, { ...result, digest: digestOf(metadata) });
    });
}

export const dispatchObjectives = scanDispatcher(intakeRoot, name => sessionId.test(name) ? [] : null, scanObjective);
