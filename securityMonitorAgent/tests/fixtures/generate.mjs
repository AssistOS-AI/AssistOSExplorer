#!/usr/bin/env node
// Generates the stream fixtures of this folder by driving the real Ploinky sampler (cli/server/workspaceProcesses) with
// the fake /proc, fake reader, manual clock and timers that Ploinky's own unit tests use
// (tests/unit/workspaceProcessesKit.test.mjs). The suite reads the committed NDJSON and never imports Ploinky; only this
// script does, and it needs a Ploinky checkout at the pinned commit:
//
//   PLOINKY_ROOT=<ploinky checkout> node tests/fixtures/generate.mjs [--check] [--allow-dirty]
//
// Without PLOINKY_ROOT the checkout is looked for beside this repository's worktree (see DEFAULT_PLOINKY_ROOT).
// `--check` generates into memory and compares with the committed files instead of writing them.
//
// What is hand-written here and not produced by the sampler is listed in `hand-written` of manifest.json.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PLOINKY_COMMIT = 'dbd7561e1dde9df9be88731755b590bfa5ab5fe4';
const here = path.dirname(fileURLToPath(import.meta.url));
// Beside the Explorer worktree: <workspace>/.worktrees/ploinky-security-monitor.
const DEFAULT_PLOINKY_ROOT = path.resolve(here, '..', '..', '..', '..', 'ploinky-security-monitor');
const CLOCK_START = Date.parse('2026-12-11T09:00:00Z');

const check = process.argv.includes('--check');
const allowDirty = process.argv.includes('--allow-dirty');
const root = path.resolve(process.env.PLOINKY_ROOT || DEFAULT_PLOINKY_ROOT);

function git(...args) {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
}

const head = git('rev-parse', 'HEAD');
const watched = ['cli/server/workspaceProcesses', 'tests/unit/workspaceProcessesKit.test.mjs'];
const dirty = git('status', '--porcelain', '--', ...watched);
if (head !== PLOINKY_COMMIT && !allowDirty) throw new Error(`The Ploinky checkout is at ${head}, not ${PLOINKY_COMMIT}.`);
if (dirty && !allowDirty) throw new Error(`The sampler or its test kit has uncommitted changes:\n${dirty}`);

const kit = await import(pathToFileURL(path.join(root, 'tests/unit/workspaceProcessesKit.test.mjs')).href);
const { createRig, settle } = kit;

const MONITOR = 'agent:AchillesIDE/securityMonitorAgent';
const randomBytes = (fill) => (size) => Buffer.alloc(size, fill);
const lines = (records) => `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;

// Every process that runs the same file has the same bytes, as in a real fleet; `special` gives a pid its own.
function binaries(rig, special = {}) {
    for (const pid of rig.proc.pids()) {
        rig.reader.setExecutable(pid, { content: `binary:${rig.proc.get(pid).exe}`, ...(special[pid] || {}) });
    }
}

function newRig(fill, options = {}) {
    const rig = createRig({ ...options, deps: { randomBytes: randomBytes(fill), ...(options.deps || {}) } });
    rig.clock.set(CLOCK_START);
    return rig;
}

// 1. A session: a switch list, three agents and Ploinky's own programs, planted programs, short-lived programs, an exec
//    replaced in place, a program that rewrites its arguments, a busy program, then the agent switched off and on.
async function session() {
    const rig = newRig(0x11);
    rig.inventory.setPolicy({ revision: 1, off: [], scanPrivateHome: [] }, { setBy: MONITOR });
    const explorer = rig.addAgent('AchillesIDE/explorer', { firstPid: 100 });
    const robo = rig.addAgent('AchillesIDE/roboWorkAgent', { firstPid: 200 });
    const llm = rig.addAgent('local-llms/local-llm', { firstPid: 300 });
    explorer.spawn(101, { comm: 'node', exe: '/usr/local/bin/node', args: ['node', '/code/server.js'] });
    robo.spawn(201, { comm: 'node', exe: '/usr/local/bin/node', args: ['node', '/code/robo.js'] });
    llm.spawn(301, { comm: 'llama-server', exe: '/usr/bin/llama-server', args: ['llama-server', '--port', '8000'] });
    binaries(rig);
    const handle = await rig.open();
    await rig.run(12_000);
    // R2: a copy of sleep planted in /tmp, running for a while.
    explorer.spawn(150, { comm: 'sleep', exe: '/tmp/sleep', args: ['/tmp/sleep', '300'] });
    binaries(rig, { 150: { content: 'planted-sleep', dirWorldWritable: true } });
    // Short-lived programs of a loop: seen on one poll, gone on the next.
    explorer.spawn(160, { comm: 'sleep', exe: '/usr/bin/sleep', args: ['sleep', '0.1'] });
    binaries(rig, { 150: { content: 'planted-sleep', dirWorldWritable: true } });
    await rig.tick(1000);
    rig.proc.remove(160);
    await rig.tick(1000);
    // A program that is replaced in place (exec) with another one.
    robo.spawn(210, { comm: 'sh', exe: '/usr/bin/sh', args: ['sh', '-c', 'wait'] });
    binaries(rig, { 150: { content: 'planted-sleep', dirWorldWritable: true } });
    await rig.run(6000);
    rig.proc.update(210, { startStack: '281474000000999', exe: '/tmp/payload', args: ['/tmp/payload'], comm: 'payload' });
    rig.reader.setExecutable(210, { content: 'replacement-payload', dirWorldWritable: true });
    rig.reader.setExecutable(150, { content: 'planted-sleep', dirWorldWritable: true });
    await rig.run(8000);
    // A busy program: the whole core of local-llm for six minutes (cumulative CPU grows by 100 ticks each second).
    for (let second = 0; second < 330; second += 1) {
        rig.proc.get(301).utime += 100;
        await rig.tick(1000);
    }
    // The switch: roboWorkAgent off, then on again.
    rig.inventory.setPolicy({ revision: 2, off: ['AchillesIDE/roboWorkAgent'], scanPrivateHome: [] }, { setBy: MONITOR });
    await rig.run(6000);
    rig.inventory.setPolicy({ revision: 3, off: [], scanPrivateHome: ['local-llms/local-llm'] }, { setBy: MONITOR });
    await rig.run(6000);
    // Another grant holder's list, as a foreign echo would look.
    rig.inventory.setPolicy({ revision: 4, off: ['AchillesIDE/explorer'], scanPrivateHome: [] }, { setBy: 'agent:Other/holder' });
    await rig.run(3000);
    const records = [...handle.sink];
    handle.subscription.close();
    rig.inventory.close();
    return { records, reader: rig };
}

// 2. A subscriber that reconnects with a cursor it could not have: the Router answers with a hello, its own gap and a fresh snapshot.
async function unknownCursor() {
    const rig = newRig(0x22);
    rig.inventory.setPolicy({ revision: 7, off: [], scanPrivateHome: [] }, { setBy: MONITOR });
    const explorer = rig.addAgent('AchillesIDE/explorer', { firstPid: 100 });
    explorer.spawn(101, { comm: 'node', exe: '/usr/local/bin/node', args: ['node', '/code/server.js'] });
    binaries(rig);
    const handle = await rig.open({ cursor: 'ffffffffffffffff.42' });
    await rig.run(3000);
    const records = [...handle.sink];
    handle.subscription.close();
    rig.inventory.close();
    return records;
}

// 3. A subscriber that reconnects with a usable cursor: hello at the cursor, the later records once, no gap.
async function replay() {
    const rig = newRig(0x33);
    rig.inventory.setPolicy({ revision: 1, off: [], scanPrivateHome: [] }, { setBy: MONITOR });
    const explorer = rig.addAgent('AchillesIDE/explorer', { firstPid: 100 });
    explorer.spawn(101, { comm: 'node', exe: '/usr/local/bin/node', args: ['node', '/code/server.js'] });
    binaries(rig);
    const first = await rig.open();
    await rig.run(3000);
    const cursor = `${rig.inventory.sampler.epoch}.${rig.inventory.sampler.log.head}`;
    explorer.spawn(120, { comm: 'worker', exe: '/usr/bin/worker', args: ['worker'] });
    binaries(rig);
    await rig.run(4000);
    const before = [...first.sink];
    first.subscription.close();
    const second = rig.subscribe({ cursor });
    await settle();
    const records = [...second.sink];
    second.subscription.close();
    rig.inventory.close();
    return { cursor, before, replayed: records };
}

// 4. A deployment the inventory cannot read: only a hello that says so.
async function unsupported() {
    const rig = newRig(0x44, { deps: { supported: false, unsupportedReason: 'the Router is not running inside a Ploinky Box' } });
    const handle = rig.subscribe({});
    await settle();
    const records = [...handle.sink];
    handle.subscription.close();
    rig.inventory.close();
    return records;
}

const sessionRun = await session();
const replayRun = await replay();
const files = {
    'session.ndjson': lines(sessionRun.records),
    'reconnect-gap.ndjson': lines(await unknownCursor()),
    'reconnect-replay.ndjson': lines(replayRun.replayed),
    'replay-source.ndjson': lines(replayRun.before),
    'unsupported.ndjson': lines(await unsupported()),
};
const manifest = {
    ploinkyCommit: head,
    ploinkyDirty: dirty ? dirty.split('\n') : [],
    ploinkyStatusOutsideSampler: git('status', '--short').split('\n').filter(Boolean),
    generator: 'tests/fixtures/generate.mjs',
    clockStart: CLOCK_START,
    cursorOfReplay: replayRun.cursor,
    'hand-written': [],
    files: Object.fromEntries(Object.entries(files).map(([name, content]) => [name, {
        sha256: crypto.createHash('sha256').update(content).digest('hex'),
        records: content.split('\n').filter(Boolean).length,
        types: [...new Set(content.split('\n').filter(Boolean).map((line) => JSON.parse(line).t))].sort(),
    }])),
};

if (check) {
    let bad = 0;
    for (const [name, content] of Object.entries(files)) {
        const committed = fs.existsSync(path.join(here, name)) ? fs.readFileSync(path.join(here, name), 'utf8') : null;
        if (committed !== content) { console.error(`DIFFERS: ${name}`); bad += 1; } else console.log(`same: ${name}`);
    }
    process.exitCode = bad ? 1 : 0;
} else {
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(here, name), content);
    fs.writeFileSync(path.join(here, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(JSON.stringify(manifest.files, null, 2));
}
