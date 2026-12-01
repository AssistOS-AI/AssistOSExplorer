import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { RobotStore } from '../server/robot-store.mjs';

async function withStore(operation) {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'roboteam-robot-test-'));
    try {
        const calls = [];
        const roboWork = { call: async (method, input, options) => { calls.push({ method, input, options }); return {}; } };
        const store = new RobotStore({ dataDir, roboWork });
        await store.initialize();
        await operation(store, dataDir, calls);
    } finally {
        await fs.rm(dataDir, { recursive: true, force: true });
    }
}

test('concurrent CLI users do not serialize execution but prevent deletion until all close', async () => {
    await withStore(async (store) => {
        const robot = await store.create({ name: 'Worker' });
        const releaseFirst = await store.acquireCliUsage(robot.id);
        const releaseSecond = await store.acquireCliUsage(robot.id);
        await assert.rejects(store.assertDeletable(robot.id), { code: 'ROBOT_BUSY', statusCode: 409 });
        await assert.rejects(store.delete(robot.id), /close the robot chat/);
        await releaseFirst();
        await assert.rejects(store.delete(robot.id), /close the robot chat/);
        await releaseSecond();
        assert.equal(await store.delete(robot.id), true);
        await assert.rejects(store.acquireCliUsage(robot.id), /not found/);
    });
});

test('a CLI owner file released while the scan runs does not refuse a delete', async (t) => {
    await withStore(async (store) => {
        const root = store.robotPath('worker-a1b2c3');
        await fs.mkdir(root, { recursive: true });
        const file = path.join(root, '.cli-0123abcd-0123.json');
        await fs.writeFile(file, '{}');
        const open = fs.open;
        t.mock.method(fs, 'open', async (target, ...rest) => {
            if (target === file) throw Object.assign(new Error('released'), { code: 'ENOENT' });
            return open.call(fs, target, ...rest);
        });
        await store.assertDeletable('worker-a1b2c3');
    });
});

test('creates a persistent workspace robot and exposes it in the shared listing', async () => {
    await withStore(async (store, dataDir) => {
        const robot = await store.create({ name: 'Research Analyst' });
        assert.match(robot.id, /^research-analyst-[a-f0-9]{6}$/);
        assert.equal(robot.schema, 'roboteam-robot-v1');
        assert.equal(Object.hasOwn(robot, 'ownerUserId'), false);
        for (const directory of ['runtime']) {
            assert.equal((await fs.stat(path.join(dataDir, 'robots', robot.id, directory))).isDirectory(), true);
        }
        await assert.rejects(fs.stat(path.join(dataDir, 'robots', robot.id, 'home')), { code: 'ENOENT' });
        assert.equal((await store.list()).length, 1);
        assert.equal((await store.get(robot.id)).id, robot.id);
    });
});

test('enforces workspace-wide unique names and deletes by robot id', async () => {
    await withStore(async (store, dataDir) => {
        const robot = await store.create({ name: 'Unique' });
        await assert.rejects(() => store.create({ name: 'Unique' }), /already exists/);
        assert.equal((await store.getByName('Unique')).id, robot.id);
        assert.equal(await store.delete(robot.id), true);
        await assert.rejects(() => fs.stat(path.join(dataDir, 'robots', robot.id)), /ENOENT/);
    });
});

test('a rename changes only the display name; the default robot keeps its name and no other robot takes it', async () => {
    await withStore(async (store) => {
        const fallback = await store.ensureDefaultRobot();
        const robot = await store.create({ name: 'Analyst' });
        await store.create({ name: 'Taken' });
        const renamed = await store.rename(robot.id, '  Researcher  ');
        assert.equal(renamed.id, robot.id);
        assert.equal(renamed.name, 'Researcher');
        assert.equal((await store.get(robot.id)).name, 'Researcher');
        assert.equal(await store.getByName('Analyst'), null);
        assert.equal((await store.rename(robot.id, 'Researcher')).name, 'Researcher');
        await assert.rejects(store.rename(robot.id, 'Taken'), { code: 'ROBOT_NAME_TAKEN', statusCode: 409 });
        await assert.rejects(store.rename(robot.id, 'default'), { code: 'ROBOT_NAME_RESERVED', statusCode: 409 });
        await assert.rejects(store.rename(fallback.id, 'Main'), { code: 'ROBOT_PROTECTED', statusCode: 409 });
        await assert.rejects(store.rename(robot.id, '   '), /robot name is required/);
        await assert.rejects(store.rename('missing-000000', 'Other'), /robot not found/);
        assert.equal((await store.getDefault()).id, fallback.id);
    });
});

test('startup reuses an ordinary default robot unchanged and refuses its deletion', async () => {
    await withStore(async (store, dataDir, calls) => {
        const existing = await store.create({ name: 'default' });
        const metadataFile = path.join(dataDir, 'robots', existing.id, 'metadata.json');
        const before = await fs.readFile(metadataFile, 'utf8');
        assert.deepEqual(await store.ensureDefaultRobot(), existing);
        assert.deepEqual(await new RobotStore({ dataDir, roboWork: store.roboWork }).ensureDefaultRobot(), existing);
        assert.equal(await fs.readFile(metadataFile, 'utf8'), before);
        assert.deepEqual(calls.map(call => call.method), ['robot_ensure', 'robot_ensure', 'robot_ensure']);
        for (const call of calls.slice(1)) {
            assert.deepEqual(call.input, { robotId: existing.id, name: existing.name, codingAgents: existing.codingAgents, seed: false });
            assert.deepEqual(call.options, { waitForMigration: true });
        }
        await assert.rejects(store.assertDeletable(existing.id), { code: 'ROBOT_PROTECTED', statusCode: 409 });
        await assert.rejects(store.delete(existing.id), /default robot cannot be deleted/);
        assert.deepEqual(await store.getByName('default'), existing);
        assert.equal(await fs.readFile(metadataFile, 'utf8'), before);
        assert.deepEqual(Object.keys(existing).sort(),
            ['codingAgents', 'createdAt', 'id', 'name', 'schema', 'updatedAt']);
        assert.equal((await store.list()).length, 1);
    });
});

test('startup retries a failed default ensure with its persisted identity', async () => {
    await withStore(async (store, dataDir) => {
        const attempts = [];
        const failure = Object.assign(new Error('migration pending'), { code: 'OPENCODE_MIGRATING' });
        store.roboWork = { call: async (_method, input) => { attempts.push(input); throw failure; } };
        await assert.rejects(store.ensureDefaultRobot(), failure);
        const [saved] = await store.list();
        const restarted = new RobotStore({ dataDir, roboWork: { call: async (_method, input, options) => {
            attempts.push(input);
            assert.deepEqual(options, { waitForMigration: true });
        } } });
        assert.deepEqual(await restarted.ensureDefaultRobot(), saved);
        assert.deepEqual(attempts[1], attempts[0]);
        assert.equal((await restarted.list()).length, 1);
    });
});

test('concurrent startup and ordinary creation produce exactly one default across processes', async () => {
    await withStore(async (store, dataDir) => {
        const moduleUrl = new URL('../server/robot-store.mjs', import.meta.url).href;
        const source = `import { RobotStore } from ${JSON.stringify(moduleUrl)};
const store = new RobotStore({ dataDir:process.argv[1], roboWork: { call: async () => ({}) } });
await store.initialize();
if (process.argv[2] === 'create') {
    try { await store.create({name:'default'}); }
    catch (error) { if (error.message !== 'robot name already exists') throw error; }
}
console.log(JSON.stringify(await store.ensureDefaultRobot()));`;
        const start = (mode) => new Promise((resolve, reject) => {
            const child = spawn(process.execPath, ['--input-type=module', '-e', source, dataDir, mode],
                { stdio: ['ignore', 'pipe', 'pipe'] });
            let output = '';
            let errors = '';
            child.stdout.on('data', (chunk) => { output += chunk; });
            child.stderr.on('data', (chunk) => { errors += chunk; });
            child.on('error', reject);
            child.on('close', (code) => code === 0 ? resolve(JSON.parse(output)) : reject(new Error(errors)));
        });
        const robots = await Promise.all(['create', 'ensure', 'ensure', 'ensure'].map(start));
        assert.equal(new Set(robots.map((robot) => robot.id)).size, 1);
        assert.equal((await store.list()).filter((robot) => robot.name === 'default').length, 1);
    });
});

test('default provisioning reports corrupt and ambiguous registry metadata without overwriting it', async () => {
    await withStore(async (store, dataDir) => {
        const robot = await store.create({ name: 'default' });
        const file = path.join(dataDir, 'robots', robot.id, 'metadata.json');
        for (const invalid of ['{corrupt', JSON.stringify({ ...robot, name: null })]) {
            await fs.writeFile(file, invalid);
            await assert.rejects(store.ensureDefaultRobot(), /metadata is invalid/u);
            assert.equal(await fs.readFile(file, 'utf8'), invalid);
        }
        await fs.writeFile(file, JSON.stringify(robot));
        const duplicate = await store.create({ name: 'another' });
        const duplicateFile = path.join(dataDir, 'robots', duplicate.id, 'metadata.json');
        const bytes = JSON.stringify({ ...duplicate, name: 'default' });
        await fs.writeFile(duplicateFile, bytes);
        await assert.rejects(store.ensureDefaultRobot(), /more than one/u);
        assert.equal(await fs.readFile(duplicateFile, 'utf8'), bytes);
        assert.equal((await store.list()).length, 2);
    });
});

async function writeDeadRegistryOwner(dataDir) {
    const lock = path.join(dataDir, 'robots', '.registry.lock');
    const owner = { pid: process.pid, start: '0', token: crypto.randomUUID(),
        boot: (await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim() };
    await fs.writeFile(lock, JSON.stringify(owner), { mode: 0o600 });
    return { lock, owner };
}

// A virtiofs guest can report another inode for a hard link of an unchanged host file.
function mockRecoveryLink(t, writeClaim) {
    const link = fs.link.bind(fs);
    t.mock.method(fs, 'link', async (source, target) => (String(target).endsWith('.recovery')
        ? writeClaim(source, target) : link(source, target)));
}

test('dead registry owner recovery trusts the owner token when the claim has another inode', async (t) => {
    await withStore(async (store, dataDir) => {
        const { lock } = await writeDeadRegistryOwner(dataDir);
        mockRecoveryLink(t, (source, target) => fs.copyFile(source, target, fsConstants.COPYFILE_EXCL));
        const robot = await store.create({ name: 'Recovered' });
        assert.equal(robot.name, 'Recovered');
        await assert.rejects(fs.lstat(lock), { code: 'ENOENT' });
        await assert.rejects(fs.lstat(`${lock}.recovery`), { code: 'ENOENT' });
    });
});

test('dead registry owner recovery refuses a claim whose owner token differs', async (t) => {
    await withStore(async (store, dataDir) => {
        const { lock, owner } = await writeDeadRegistryOwner(dataDir);
        mockRecoveryLink(t, (_source, target) => fs.writeFile(target,
            JSON.stringify({ ...owner, token: crypto.randomUUID() }), { flag: 'wx', mode: 0o600 }));
        await assert.rejects(store.create({ name: 'Refused' }), /owner changed/);
        assert.equal(JSON.parse(await fs.readFile(lock, 'utf8')).token, owner.token);
        await assert.rejects(fs.lstat(`${lock}.recovery`), { code: 'ENOENT' });
    });
});
