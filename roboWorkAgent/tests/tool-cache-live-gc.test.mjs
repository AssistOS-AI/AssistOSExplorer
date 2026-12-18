import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { ToolCache, toolCacheInternals } from '../server/tool-cache.mjs';
import { readToolCacheHolds } from '../server/tool-cache-holds.mjs';

const { CACHE_SCHEMA, generationName } = toolCacheInternals;
const MINUTE = 60 * 1000;
const START = Date.UTC(2026, 11, 18, 12, 0, 0);
const UPTIME_S = 1_000_000;
const gen = value => value.toString(16).padStart(64, '0');
const exists = target => fs.lstat(target).then(() => true, () => false);
const names = directory => fs.readdir(directory).catch(() => []);

// A tool cache with a fixture /proc. `f.clock` is the uptime; `f.skew` is how far the wall clock has been stepped from it. Processes
// are described by what the kernel shows of them.
async function fixture(t, options = {}) {
    const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rw-live-gc-')));
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    const root = path.join(base, 'root', 'tool-cache'), proc = path.join(base, 'proc');
    await fs.mkdir(root, { recursive: true });
    const f = { base, root, proc, lines: [], clock: START, skew: 0, pauses: 0, onPause: null, ownNamespace: 'mnt:[4026531841]', otherNamespace: 'mnt:[4026532500]' };
    // The service sees its home as one mount of a directory on the disk, as in a deployment.
    f.serviceMounts = `1 0 0:50 / / rw - overlay overlay rw\n2 1 8:2 /srv/data ${path.join(base, 'root')} rw - ext4 /dev/sda2 rw\n`;
    f.cacheOnDisk = '/srv/data/tool-cache';
    await fs.mkdir(path.join(proc, 'self'), { recursive: true });
    await fs.writeFile(path.join(proc, 'self', 'mountinfo'), f.serviceMounts);
    await fs.mkdir(path.join(proc, 'self', 'ns'));
    await fs.symlink(f.ownNamespace, path.join(proc, 'self', 'ns', 'mnt'));
    f.start = async (pid, { cmdline = ['sleep'], environ = {}, maps = '', mounts = f.serviceMounts, exe = '/usr/bin/node', cwd = '/', startedAt = f.clock, comm = 'node', state = 'S', threads = 1, ns = f.ownNamespace, ppid = 0, stdin = null } = {}) => {
        const directory = path.join(proc, String(pid));
        await fs.mkdir(directory, { recursive: true });
        const ticks = Math.round((UPTIME_S + (startedAt - START) / 1000) * 100);
        // After the command name: state, parent, 15 fields, num_threads, one field, start time in ticks.
        await fs.writeFile(path.join(directory, 'stat'), `${pid} (${comm}) ${state} ${ppid} ${'0 '.repeat(15)}${threads} 0 ${ticks} 0 0\n`);
        await fs.writeFile(path.join(directory, 'cmdline'), cmdline.join('\0') + '\0');
        await fs.writeFile(path.join(directory, 'environ'), Object.entries(environ).map(([key, value]) => `${key}=${value}\0`).join(''));
        await fs.writeFile(path.join(directory, 'maps'), maps);
        await fs.writeFile(path.join(directory, 'mountinfo'), mounts);
        await fs.symlink(exe, path.join(directory, 'exe'));
        await fs.symlink(cwd, path.join(directory, 'cwd'));
        await fs.mkdir(path.join(directory, 'ns'), { recursive: true });
        await fs.symlink(ns, path.join(directory, 'ns', 'mnt'));
        if (stdin) f.stdin.set(pid, stdin); else f.stdin.delete(pid);
    };
    // Permissions and device numbers cannot be made in a test, so what a process reads from is answered at the file system call:
    // 'tty' is a character device of major 136, 'pipe' something else; a process without an entry has none to show.
    f.stdin = new Map();
    const stat = fs.stat;
    t.mock.method(fs, 'stat', async (file, ...rest) => {
        const match = String(file).startsWith(proc + path.sep) ? /\/([0-9]+)\/fd\/0$/u.exec(String(file)) : null;
        if (!match) return stat(file, ...rest);
        const kind = f.stdin.get(Number(match[1]));
        if (!kind) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return { isCharacterDevice: () => kind === 'tty', rdev: kind === 'tty' ? 136 << 8 : 0 };
    });
    f.stop = pid => fs.rm(path.join(proc, String(pid)), { recursive: true });
    f.cache = new ToolCache({ root, log: line => f.lines.push(line), now: () => f.clock + f.skew, uptimeMs: () => UPTIME_S * 1000 + f.clock - START, versionPins: {},
        readHolds: input => readToolCacheHolds({ ...input, procRoot: proc, pause: async () => { f.pauses += 1; await f.onPause?.(); } }), ...options });
    f.pass = async (minutes = 0, rules = {}) => { f.clock += minutes * MINUTE; await f.cache.collectSuperseded(rules); };
    return f;
}

async function makeGeneration(f, bundle, generation) {
    const directory = path.join(f.root, bundle, 'generations', generation);
    await fs.mkdir(path.join(directory, 'bin'), { recursive: true });
    await fs.writeFile(path.join(directory, 'stamp.json'), JSON.stringify({ schema: CACHE_SCHEMA, name: bundle, generation, versions: {} }));
    return directory;
}

async function setCurrent(f, bundle, generation) {
    await fs.mkdir(path.join(f.root, bundle), { recursive: true });
    await fs.writeFile(path.join(f.root, bundle, 'current.json'), JSON.stringify({ schema: CACHE_SCHEMA, name: bundle, generation, versions: {} }));
}

async function makeShell(f, shell, links) {
    const bin = path.join(f.root, 'shell-generations', shell, 'bin');
    await fs.mkdir(bin, { recursive: true });
    for (const [bundle, generation] of Object.entries(links)) await fs.symlink(`../../../${bundle}/generations/${generation}/bin/${bundle}`, path.join(bin, bundle));
    return path.dirname(bin);
}

async function select(f, shell, view = 'shell') {
    const link = path.join(f.root, 'shell-selections', view);
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.rm(link, { force: true });
    await fs.symlink(path.join('..', 'shell-generations', shell), link);
}

// codex: generation 1 was replaced by generation 2.
async function superseded(t, options) {
    const f = await fixture(t, options);
    f.old = await makeGeneration(f, 'codex', gen(1));
    f.current = await makeGeneration(f, 'codex', gen(2));
    await setCurrent(f, 'codex', gen(2));
    return f;
}

test('a superseded generation goes after the grace period, counted from the first pass that saw it', async (t) => {
    const f = await superseded(t);
    await f.pass();
    assert.equal(await exists(f.old), true, 'first seen now');
    await f.pass(59);
    assert.equal(await exists(f.old), true, 'a minute short of the grace period');
    await f.pass(1);
    assert.equal(await exists(f.old), false);
    assert.equal(await exists(f.current), true);
    assert.deepEqual(await names(path.join(f.root, '.trash')), [], 'the trash is deleted by the same pass');
    assert.deepEqual(f.lines, [`[tool-cache] removed codex generation ${gen(1).slice(0, 12)}`]);
});

test('a generation that is current again loses its mark, so a later supersession starts a new grace period', async (t) => {
    const f = await superseded(t);
    await f.pass();
    await setCurrent(f, 'codex', gen(1));
    await f.pass(50);
    await setCurrent(f, 'codex', gen(2));
    await f.pass(20);
    assert.equal(await exists(f.old), true, 'superseded for at most 20 minutes, although first marked 70 minutes ago');
    await f.pass(60);
    assert.equal(await exists(f.old), false);
});

// Every way a process names a generation exactly.
const exactHolders = {
    'a run through the environment of ALA': f => ({ environ: { CODEX_BIN: path.join(f.old, 'bin/codex'), PATH: `${f.old}/bin:/usr/bin` } }),
    'a program by its command line': f => ({ cmdline: ['node', path.join(f.old, 'lib/cli.js')] }),
    'a native program by its executable': f => ({ exe: path.join(f.old, 'bin/codex') }),
    'a loaded library': f => ({ maps: `7f00-7f01 r-xp 00000000 08:02 99 ${f.old}/lib/addon.node\n` }),
    'a working directory': f => ({ cwd: path.join(f.old, 'lib') }),
    'a container that mounts exactly it, under another name': f => ({ mounts: `9 1 8:2 ${f.cacheOnDisk}/codex/generations/${gen(1)} /opt/roboteam-tools ro - ext4 /dev/sda2 rw\n` }),
};
for (const [label, describe] of Object.entries(exactHolders)) {
    test(`a live process holds a generation: ${label}`, async (t) => {
        const f = await superseded(t);
        await f.start(40, describe(f));
        await f.pass(); await f.pass(600);
        assert.equal(await exists(f.old), true);
        await f.stop(40);
        await f.pass();
        assert.equal(await exists(f.old), false, 'collected by the first pass after the process ended');
    });
}

// A terminal names the view only. Its Node program resolved the view when it started and loads files from that generation later.
async function movedView(t) {
    const f = await superseded(t);
    f.oldShell = await makeShell(f, gen(10), { codex: gen(1) });
    f.newShell = await makeShell(f, gen(11), { codex: gen(2) });
    await select(f, gen(10));
    f.view = path.join(f.root, 'shell-selections/shell/bin');
    return f;
}

test('a process started through a view holds the shell generation it saw and the agent generations that one links', async (t) => {
    const f = await movedView(t);
    await f.start(50, { cmdline: ['node', path.join(f.view, 'codex')], environ: { PATH: `${f.view}:/usr/bin` } });
    await f.pass(5);
    await select(f, gen(11));
    await f.pass(5); await f.pass(600);
    for (const kept of [f.oldShell, f.old]) assert.equal(await exists(kept), true, kept);
    await f.stop(50);
    await f.pass();
    for (const gone of [f.oldShell, f.old]) assert.equal(await exists(gone), false, gone);
    for (const kept of [f.newShell, f.current]) assert.equal(await exists(kept), true, kept);
});

test('a process started through the view after a pass saw it move holds only what is selected now', async (t) => {
    const f = await movedView(t);
    await select(f, gen(11));
    await f.pass();
    await f.start(51, { environ: { PATH: `${f.view}:/usr/bin` }, startedAt: f.clock + 5 * MINUTE });
    await f.pass(90);
    for (const gone of [f.oldShell, f.old]) assert.equal(await exists(gone), false, gone);
    assert.equal(await exists(f.newShell), true);
});

// Permissions do not bind a root test user, so a refusal is injected at the file system call.
function refuse(t, f, pid, entries) {
    const refused = new Set(entries.map(name => path.join(f.proc, String(pid), name)));
    for (const method of ['readFile', 'readlink']) {
        const original = fs[method];
        t.mock.method(fs, method, (file, ...rest) => (refused.has(file) ? Promise.reject(Object.assign(new Error('refused'), { code: 'EACCES' })) : original(file, ...rest)));
    }
}
const HIDDEN = ['environ', 'maps', 'exe', 'cwd'];

test('a process the kernel hides stops the pass when its mounts show the cache, and only then', async (t) => {
    const ws = '/srv/ws', data = `${ws}/.data/agents/roboWork`;
    const cases = [
        { label: 'the service\'s own mounts', mounts: f => f.serviceMounts, waits: true },
        { label: 'the whole cache at its own path', mounts: f => `1 0 0:70 / / rw - overlay o rw\n2 1 8:2 ${f.cacheOnDisk} ${f.root} ro - ext4 d rw\n`, waits: true },
        { label: 'an empty root, as pasta has', mounts: () => '1 0 0:71 / / rw - tmpfs tmpfs rw\n', waits: false },
        { label: 'the workspace with .data covered', cacheOnDisk: `${data}/tool-cache`, waits: false,
            mounts: () => `1 0 0:70 / / rw - overlay o rw\n2 1 8:2 ${ws} ${ws} ro - ext4 d rw\n3 2 0:72 / ${ws}/.data ro - tmpfs t rw\n` },
        { label: 'the workspace with .data visible', cacheOnDisk: `${data}/tool-cache`, waits: true,
            mounts: () => `1 0 0:70 / / rw - overlay o rw\n2 1 8:2 ${ws} ${ws} ro - ext4 d rw\n3 2 0:72 / ${ws}/.git ro - tmpfs t rw\n` },
    ];
    for (const { label, mounts, cacheOnDisk, waits } of cases) {
        await t.test(label, async (t) => {
            const f = await superseded(t);
            if (cacheOnDisk) await fs.writeFile(path.join(f.proc, 'self', 'mountinfo'), `2 1 8:2 ${path.dirname(cacheOnDisk)} ${path.dirname(f.root)} rw - ext4 d rw\n`);
            await f.start(60, { mounts: mounts(f) });
            refuse(t, f, 60, HIDDEN);
            await f.pass(); await f.pass(90);
            assert.equal(await exists(f.old), waits);
            assert.deepEqual(f.lines.filter(line => line.includes('waits')), waits ? ['[tool-cache] live collection waits: a process cannot be read (process 60); 0 past the grace period; no removal since this service started'] : [], 'a repeated reason is logged once');
        });
    }
});

test('a hidden GUI process still holds the generations its container mounts', async (t) => {
    const f = await superseded(t);
    await f.start(61, { mounts: `1 0 0:70 / / rw - overlay o rw\n9 1 8:2 ${f.cacheOnDisk}/codex/generations/${gen(1)} /opt/x ro - ext4 d rw\n` });
    refuse(t, f, 61, HIDDEN);
    await f.pass(); await f.pass(90);
    assert.equal(await exists(f.old), true);
});

test('nothing goes when processes cannot be examined: no /proc, a hidden command line, a failing read', async (t) => {
    const f = await superseded(t);
    await f.pass();
    await fs.rename(f.proc, `${f.proc}-away`);
    f.clock += 90 * MINUTE;
    await f.cache.collectSuperseded();
    await fs.rename(`${f.proc}-away`, f.proc);
    await f.start(62);
    for (const [entry, code] of [['cmdline', 'EACCES'], ['mountinfo', 'EPERM'], ['environ', 'EIO']]) {
        await t.test(`${entry} ${code}`, async (t) => {
            const original = fs.readFile;
            t.mock.method(fs, 'readFile', (file, ...rest) => (file === path.join(f.proc, '62', entry) ? Promise.reject(Object.assign(new Error('no'), { code })) : original(file, ...rest)));
            await f.pass(1);
            assert.equal(await exists(f.old), true);
        });
    }
    await f.pass(1);
    assert.equal(await exists(f.old), false, 'the marks survived the passes that could not decide');
});

test('a process that ends while it is read is ignored, and a child it started meanwhile is found', async (t) => {
    const f = await superseded(t);
    await f.pass();
    await f.start(70);
    const original = fs.readFile;
    t.mock.method(fs, 'readFile', async (file, ...rest) => {
        if (file === path.join(f.proc, '70', 'cmdline') && await exists(file)) {
            await f.start(71, { exe: path.join(f.old, 'bin/codex') });
            await f.stop(70);
        }
        return original(file, ...rest);
    });
    await f.pass(90);
    assert.equal(await exists(f.old), true);
});

test('a command name with spaces and parentheses does not confuse the start time', async (t) => {
    const f = await movedView(t);
    await f.start(72, { comm: 'a) S 1 (b', environ: { PATH: f.view } });
    const holds = await readToolCacheHolds({ root: f.root, procRoot: f.proc });
    assert.equal(holds.oldestViewUser, UPTIME_S * 1000 + f.clock - START - 1000, 'the start time in uptime, less the margin for rounding');
});

test('a busy service postpones the pass, also when a session begins to start while processes are read', async (t) => {
    let reason = 'a run is starting';
    const f = await superseded(t);
    await f.pass();
    await f.pass(90, { busy: () => reason });
    assert.equal(await exists(f.old), true);
    reason = null;
    const { readHolds } = f.cache;
    f.cache.readHolds = async input => { const holds = await readHolds(input); reason = 'a GUI session is starting'; return holds; };
    await f.pass(1, { busy: () => reason });
    assert.equal(await exists(f.old), true, 'checked again before the renames');
    assert.deepEqual(f.lines, ['[tool-cache] live collection waits: a run is starting; 1 past the grace period; no removal since this service started',
        '[tool-cache] live collection waits: a GUI session is starting; 1 past the grace period; no removal since this service started']);
    f.cache.readHolds = readHolds; reason = null;
    await f.pass(1, { busy: () => reason });
    assert.equal(await exists(f.old), false);
});

const plan = (f, version, hooks = {}) => async () => ({ identity: { version }, versions: { tool: version }, install: async () => { await hooks.install?.(); }, validate: async directory => {
    await hooks.validate?.(directory); if (!await exists(directory)) throw new Error('gone'); }, result: directory => ({ path: directory }) });

test('a pass does not begin beside a preparation', async (t) => {
    const f = await superseded(t);
    await f.pass();
    let release, installing;
    const started = new Promise(resolve => { installing = resolve; });
    const preparing = f.cache._prepare('pi', plan(f, '1', { install: () => { installing(); return new Promise(resolve => { release = resolve; }); } }));
    await started;
    await f.pass(90);
    assert.equal(await exists(f.old), true);
    assert.deepEqual(f.lines.filter(line => line.includes('waits')), ['[tool-cache] live collection waits: a preparation is running; 1 past the grace period; no removal since this service started']);
    release(); await preparing;
    await f.pass();
    assert.equal(await exists(f.old), false);
});

test('a preparation that begins during a pass waits, so a version that upstream rolls back to is never current and removed', async (t) => {
    const f = await fixture(t);
    const first = await f.cache._prepare('pi', plan(f, '1'));
    await f.cache._prepare('pi', plan(f, '2'));
    await f.pass();
    const { readHolds } = f.cache;
    let rollback;
    f.cache.readHolds = async input => { rollback = f.cache._prepare('pi', plan(f, '1')); await new Promise(resolve => setTimeout(resolve, 30)); return readHolds(input); };
    await f.pass(90);
    const prepared = await rollback;
    assert.equal(prepared.path, first.path);
    assert.equal(await exists(path.join(prepared.path, 'stamp.json')), true, 'installed again after the pass removed it');
    assert.equal(JSON.parse(await fs.readFile(path.join(f.root, 'pi', 'current.json'), 'utf8')).generation, path.basename(prepared.path));
    assert.equal(f.lines.filter(line => line.startsWith('[tool-cache] preparing pi 1')).length, 2);
});

test('the timer runs passes until it is stopped', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const f = await superseded(t);
    const passes = [];
    f.cache.collectSuperseded = async options => { passes.push(options); if (passes.length === 1) throw Object.assign(new Error('no'), { code: 'ETEST' }); };
    const stop = f.cache.startCollection({ keepBundles: ['opencode'] });
    t.mock.timers.tick(30 * MINUTE); await null; await null;
    t.mock.timers.tick(30 * MINUTE);
    assert.deepEqual(passes, [{ keepBundles: ['opencode'] }, { keepBundles: ['opencode'] }], 'a failed pass does not stop the next');
    assert.ok(f.lines.includes('[tool-cache] live collection failed: ETEST'));
    stop();
    t.mock.timers.tick(90 * MINUTE);
    assert.equal(passes.length, 2);
});

// Versions 1 and 2 of codex behind the real shell view: `f.selectVersion` sets current.json and relinks the view through
// _linkShellView, as prepareShellTools does, so the clearing of marks at selection is exercised.
async function realView(t) {
    const f = await fixture(t);
    f.versions = {};
    for (const version of [1, 2]) {
        const directory = await makeGeneration(f, 'codex', gen(version));
        await fs.writeFile(path.join(directory, 'bin', 'codex'), '#!/bin/sh\n', { mode: 0o755 });
        const agents = { codex: { path: directory, binPath: path.join(directory, 'bin') } };
        f.versions[version] = { agents, agent: directory, shell: path.join(f.root, 'shell-generations', generationName({ codex: directory })) };
    }
    f.view = path.join(f.root, 'shell-selections/shell/bin');
    f.selectVersion = async (version) => {
        await setCurrent(f, 'codex', gen(version));
        await f.cache._preparing(() => f.cache._linkShellView('shell', f.versions[version].agents));
    };
    return f;
}

test('a version that is selected again loses its mark, so a terminal started meanwhile keeps it', async (t) => {
    const f = await realView(t);
    await f.selectVersion(1); await f.selectVersion(2);
    await f.pass();
    f.clock += 10 * MINUTE;
    await f.selectVersion(1);
    await f.start(80, { environ: { PATH: `${f.view}:/usr/bin` } });
    f.clock += 10 * MINUTE;
    await f.selectVersion(2);
    await f.pass(); await f.pass(90);
    for (const kept of [f.versions[1].shell, f.versions[1].agent]) assert.equal(await exists(kept), true, 'the terminal started through the view while version 1 was selected');
    await f.stop(80);
    await f.pass();
    for (const gone of [f.versions[1].shell, f.versions[1].agent]) assert.equal(await exists(gone), false, gone);
    for (const kept of [f.versions[2].shell, f.versions[2].agent]) assert.equal(await exists(kept), true, kept);
});

test('a version that is selected and replaced again between two passes gets a full new grace period', async (t) => {
    const f = await realView(t);
    await f.selectVersion(1); await f.selectVersion(2);
    await f.pass();
    f.clock += 30 * MINUTE; await f.selectVersion(1);
    f.clock += 10 * MINUTE; await f.selectVersion(2);
    const { shell, agent } = f.versions[1];
    await f.pass(30);
    for (const kept of [shell, agent]) assert.equal(await exists(kept), true, `${kept}: first marked 70 minutes ago, superseded again 30 minutes ago`);
    await f.pass(59);
    for (const kept of [shell, agent]) assert.equal(await exists(kept), true, kept);
    await f.pass(1);
    for (const gone of [shell, agent]) assert.equal(await exists(gone), false, gone);
});

test('a version that upstream rolls back to and away from again between two passes gets a full new grace period', async (t) => {
    const f = await fixture(t);
    const first = await f.cache._prepare('pi', plan(f, '1'));
    await f.cache._prepare('pi', plan(f, '2'));
    await f.pass();
    f.clock += 50 * MINUTE;
    await f.cache._prepare('pi', plan(f, '1'));
    await f.cache._prepare('pi', plan(f, '2'));
    await f.pass(20);
    assert.equal(await exists(first.path), true, 'first marked 70 minutes ago, superseded again 20 minutes ago');
    await f.pass(59);
    assert.equal(await exists(first.path), true);
    await f.pass(1);
    assert.equal(await exists(first.path), false);
});

test('a version that was removed, installed again and superseded again gets a full grace period', async (t) => {
    const f = await fixture(t);
    const first = await f.cache._prepare('pi', plan(f, '1'));
    await f.cache._prepare('pi', plan(f, '2'));
    await f.pass(); await f.pass(61);
    assert.equal(await exists(first.path), false);
    await f.cache._prepare('pi', plan(f, '1'));
    await f.cache._prepare('pi', plan(f, '2'));
    await f.pass();
    assert.equal(await exists(first.path), true, 'the mark of the removal does not carry over');
    await f.pass(59);
    assert.equal(await exists(first.path), true);
    await f.pass(1);
    assert.equal(await exists(first.path), false);
});

test('a step of the wall clock moves neither the grace period nor a hold', async (t) => {
    await t.test('grace', async (t) => {
        const f = await superseded(t);
        await f.pass();
        f.skew += 5 * 60 * MINUTE;
        await f.pass(10);
        assert.equal(await exists(f.old), true, 'five hours ahead on the wall clock, ten minutes on the uptime');
        f.skew -= 10 * 60 * MINUTE;
        await f.pass(49);
        assert.equal(await exists(f.old), true, 'five hours behind');
        await f.pass(1);
        assert.equal(await exists(f.old), false, 'sixty minutes on the uptime');
    });
    await t.test('hold', async (t) => {
        const f = await movedView(t);
        await f.start(50, { environ: { PATH: `${f.view}:/usr/bin` } });
        f.clock += 5 * MINUTE;
        await select(f, gen(11));
        await f.pass();
        f.skew += 5 * 60 * MINUTE;
        await f.pass(30);
        f.skew -= 8 * 60 * MINUTE;
        await f.pass(60);
        for (const kept of [f.oldShell, f.old]) assert.equal(await exists(kept), true, kept);
        await f.stop(50);
        await f.pass();
        for (const gone of [f.oldShell, f.old]) assert.equal(await exists(gone), false, gone);
    });
});

// What a terminal leaves running while it is open, all in a mount namespace of their own that shows the whole cache: the launcher,
// the private wrapper (bwrap) and the interactive shell, plus the dead bwrap that every terminal leaves behind.
const LAUNCHER = '/opt/robowork-terminal/scripts/robot-shell.mjs';
async function prompt(f, pid, ppid) {
    await f.start(pid, { ns: f.otherNamespace, ppid, exe: '/bin/bash', cmdline: ['bash', '--login', '-i'],
        environ: { PATH: `${f.view}:/usr/bin`, ROBOWORK_MANAGED_PROMPT: '1' }, stdin: 'tty' });
    const fds = path.join(f.proc, String(pid), 'fd');
    await fs.mkdir(fds);
    await fs.writeFile(path.join(f.proc, String(pid), 'status'), `NSpid:\t${pid}\t2\n`);
    await fs.symlink('/proc/2/fdinfo/0', path.join(fds, '10'));
    await fs.mkdir(path.join(f.proc, String(pid), 'fdinfo'));
    await fs.writeFile(path.join(f.proc, String(pid), 'fdinfo', '10'), 'pos:\t0\n');
}
// The terminal was opened at the current time, so it is older than a generation that the next pass marks.
async function openTerminal(f, t) {
    const ns = f.otherNamespace;
    await f.start(100, { ns, cmdline: ['node', LAUNCHER, '--inner', JSON.stringify({ binPath: f.view })] });
    await f.start(101, { ns, ppid: 100, exe: '/usr/bin/bwrap', cmdline: ['bwrap', '--setenv', 'PATH', `${f.view}:/usr/bin`, '--', '/bin/bash'] });
    await f.start(102, { ns, ppid: 100, exe: '/opt/robowork-bwrap', cmdline: ['bwrap', '--setenv', 'PATH', `${f.view}:/usr/bin`, '--', '/bin/bash'] });
    await prompt(f, 103, 101);
    // The kernel answers mountinfo of a zombie with EINVAL.
    await f.start(108, { ns, ppid: 100, state: 'Z', exe: '/usr/bin/bwrap', cmdline: ['bwrap'] });
    invalid(t, f, 108);
}
// A program of that terminal: another namespace, and it names nothing (it set its title and has an empty environment).
const tool = (f, pid, ppid, options = {}) => f.start(pid, { ns: f.otherNamespace, ppid, cmdline: ['title'], environ: {}, stdin: 'tty', ...options });
// The view moves on after the terminal is open, and a pass marks what it left.
async function afterUpdate(f, minutes = 5) {
    f.clock += minutes * MINUTE;
    await select(f, gen(11));
    await f.pass();
}
const held = async (f, expected, label = '') => {
    for (const directory of [f.oldShell, f.old]) assert.equal(await exists(directory), expected, `${label} ${directory}`);
};

test('an idle terminal, with its dead bwrap, holds nothing that was superseded after it opened', async (t) => {
    const f = await movedView(t);
    await openTerminal(f, t);
    await afterUpdate(f);
    await f.pass(90);
    await held(f, false);
    for (const kept of [f.newShell, f.current]) assert.equal(await exists(kept), true, kept);
});

test('an idle terminal inside another agent\'s image, beside its container monitor and filesystem daemon, holds nothing', async (t) => {
    const f = await movedView(t);
    const descriptor = JSON.stringify({ binPath: f.view, innerEnvironment: true });
    // The Podman client names the view in the descriptor for the whole life of the terminal. It, the container monitor and the
    // overlay file system daemon run in the service's mount namespace and show the whole cache.
    await f.start(110, { exe: '/usr/bin/podman', cmdline: ['podman', 'run', '--rm', '-it', 'image', '/usr/bin/env', '-i', 'node', LAUNCHER, '--inner', descriptor] });
    await f.start(114, { exe: '/usr/bin/conmon', cmdline: ['conmon', '--cid', 'abc', '--runtime', '/usr/bin/crun'] });
    await f.start(115, { exe: '/usr/bin/fuse-overlayfs', cmdline: ['fuse-overlayfs', '-o', 'lowerdir=/x', '/y'] });
    const ns = f.otherNamespace;
    await f.start(111, { ns, ppid: 114, exe: '/usr/local/bin/node', cmdline: ['node', LAUNCHER, '--inner', descriptor] });
    await f.start(112, { ns, ppid: 111, exe: '/opt/robowork-bwrap', cmdline: ['bwrap', '--setenv', 'PATH', `${f.view}:/usr/bin`, '--', '/bin/bash'] });
    await prompt(f, 113, 112);
    await f.start(116, { ns, ppid: 111, state: 'Z', exe: '/usr/bin/bwrap', cmdline: ['bwrap'] });
    invalid(t, f, 116);
    await afterUpdate(f);
    await f.pass(90);
    await held(f, false);
});

test('a GUI container that mounts exact generations holds those, not every one superseded since it opened', async (t) => {
    const f = await movedView(t);
    const third = await makeShell(f, gen(12), { codex: gen(3) });
    await makeGeneration(f, 'codex', gen(3));
    // It opened with the view at generation 10 and mounts exactly that one over the view; the view then moved twice.
    await f.start(52, { ns: f.otherNamespace, environ: { PATH: `${f.view}:/usr/bin` },
        mounts: `9 1 8:2 ${f.cacheOnDisk}/shell-generations/${gen(10)} ${path.dirname(f.view)} ro - ext4 /dev/sda2 rw\n10 1 8:2 ${f.cacheOnDisk}/codex/generations/${gen(1)} /opt/codex ro - ext4 /dev/sda2 rw\n` });
    f.clock += 5 * MINUTE; await select(f, gen(11)); await f.pass();
    f.clock += 5 * MINUTE; await select(f, gen(12)); await setCurrent(f, 'codex', gen(3)); await f.pass();
    await f.pass(90);
    for (const kept of [f.oldShell, f.old]) assert.equal(await exists(kept), true, 'mounted exactly');
    for (const gone of [f.newShell, f.current]) assert.equal(await exists(gone), false, gone);
    assert.equal(await exists(third), true);
});

test('a tool started before an update holds what it may load, whatever it names: its worker started later, with the parent gone or alive', async (t) => {
    await t.test('the parent has exited and the sandbox\'s first process has adopted the worker', async (t) => {
        const f = await movedView(t);
        await openTerminal(f, t);
        await afterUpdate(f);
        await tool(f, 151, 101, { startedAt: f.clock + 5 * MINUTE });
        await f.pass(90);
        await held(f, true);
        await f.stop(151);
        await f.pass();
        await held(f, false);
    });
    await t.test('the parent is alive', async (t) => {
        const f = await movedView(t);
        await openTerminal(f, t);
        await tool(f, 150, 103);
        await afterUpdate(f);
        await tool(f, 151, 150, { startedAt: f.clock + 5 * MINUTE });
        await f.stop(150);
        await tool(f, 150, 103);
        await f.pass(90);
        await held(f, true);
    });
    await t.test('the tool execs into a plain interactive shell while its worker stays', async (t) => {
        const f = await movedView(t);
        await openTerminal(f, t);
        await f.start(180, { ns: f.otherNamespace, ppid: 101, exe: '/bin/bash', cmdline: ['bash', '-i'], stdin: 'tty' });
        await afterUpdate(f);
        await tool(f, 181, 180, { startedAt: f.clock + 5 * MINUTE });
        await f.pass(90);
        await held(f, true);
    });
    await t.test('in a run sandbox, every bundle: an agent generation that no shell generation links', async (t) => {
        const f = await superseded(t);
        await f.start(160, { ns: f.otherNamespace, cmdline: ['title'], environ: {} });
        await f.pass(5); await f.pass(90);
        assert.equal(await exists(f.old), true, 'a run takes its agent path from current.json');
        await f.stop(160);
        await f.pass();
        assert.equal(await exists(f.old), false);
    });
});

test('a managed shell sourcing a script keeps the tools until it returns to the prompt', async t => {
    const f = await movedView(t);
    await openTerminal(f, t);
    const marker = path.join(f.proc, '103', 'fd', '10');
    const metadata = path.join(f.proc, '103', 'fdinfo', '10');
    await fs.writeFile(metadata, 'pos:\t1\n');
    await afterUpdate(f);
    await f.pass(90);
    await held(f, true);
    await fs.unlink(marker);
    await fs.writeFile(metadata, 'pos:\t0\n');
    await fs.symlink('/proc/3/fdinfo/0', marker);
    await f.pass();
    await held(f, true, 'a command substitution inherited a different process’s prompt');
    await fs.unlink(marker);
    await fs.symlink('/proc/2/fdinfo/1', marker);
    await f.pass();
    await held(f, true, 'an unrelated open file is not a prompt');
    await fs.unlink(marker);
    await fs.symlink('/proc/2/fdinfo/0', marker);
    await f.pass();
    await held(f, false);
});

test('a shell that runs a command or a script is not idle, and the program it starts holds from the start of its terminal', async (t) => {
    await t.test('a shell that ran a tool\'s script and then changed folder, started after the mark', async (t) => {
        const f = await movedView(t);
        await openTerminal(f, t);
        await afterUpdate(f);
        await f.start(170, { ns: f.otherNamespace, ppid: 101, exe: '/bin/bash', cmdline: ['bash', 'tool.sh'], cwd: '/', stdin: 'tty', startedAt: f.clock + 5 * MINUTE });
        await f.pass(90);
        await held(f, true);
    });
    const shapes = {
        'a shell without the managed prompt': { cmdline: ['bash', '--login', '-i'], stdin: 'tty' },
        '-lc': { cmdline: ['bash', '-lc', '-x'], stdin: 'tty' },
        '-c': { cmdline: ['bash', '-c', '-x'], stdin: 'tty' },
        '-ic': { cmdline: ['sh', '-ic', '-x'], stdin: 'tty', exe: '/bin/sh' },
        'a command': { cmdline: ['bash', '-i', 'tool'], stdin: 'tty' },
        'a script': { cmdline: ['bash', 'run.sh'], stdin: 'tty' },
        'standard input that is a pipe': { cmdline: ['bash', '-i'], stdin: 'pipe' },
        'no standard input to show': { cmdline: ['bash', '-i'], stdin: null },
    };
    for (const [label, shape] of Object.entries(shapes)) {
        await t.test(label, async (t) => {
            const f = await movedView(t);
            await f.start(171, { ns: f.otherNamespace, exe: '/bin/bash', ...shape });
            await afterUpdate(f);
            await f.pass(90);
            await held(f, true);
        });
    }
});

test('a process counts by what it can see, whatever it names', async (t) => {
    await t.test('naming one exact generation does not switch it off', async (t) => {
        const f = await movedView(t);
        await tool(f, 190, 0, { environ: { X: path.join(f.current, 'bin/codex') } });
        await afterUpdate(f);
        await f.pass(90);
        await held(f, true);
    });
    await t.test('a mount of one bundle, which is more than an exact generation', async (t) => {
        const f = await movedView(t);
        await tool(f, 191, 0, { mounts: `1 0 0:71 / / rw - tmpfs t rw\n9 1 8:2 ${f.cacheOnDisk}/codex /x ro - ext4 /dev/sda2 rw\n` });
        await afterUpdate(f);
        await f.pass(90);
        await held(f, true);
    });
    await t.test('a mount of all shell generations', async (t) => {
        const f = await movedView(t);
        await tool(f, 192, 0, { mounts: `1 0 0:71 / / rw - tmpfs t rw\n9 1 8:2 ${f.cacheOnDisk}/shell-generations /x ro - ext4 /dev/sda2 rw\n` });
        await afterUpdate(f);
        await f.pass(90);
        await held(f, true);
    });
    await t.test('mounts that do not show the cache, and no ancestor that does, do not count', async (t) => {
        const f = await movedView(t);
        await tool(f, 193, 0, { mounts: '1 0 0:71 / / rw - tmpfs t rw\n' });
        await afterUpdate(f);
        await f.pass(90);
        await held(f, false);
    });
    await t.test('the same process in the namespace of the service, naming nothing, does not count', async (t) => {
        const f = await movedView(t);
        await tool(f, 194, 0, { ns: f.ownNamespace });
        await afterUpdate(f);
        await f.pass(90);
        await held(f, false);
    });
    // The terminal's bwrap is a wrapper that sees the cache: it holds nothing itself, but it is the earliest on the chain.
    await t.test('a foreign ancestor that sees the cache counts a process that does not, from the start of the chain', async (t) => {
        const f = await movedView(t);
        await openTerminal(f, t);
        await afterUpdate(f);
        await tool(f, 196, 101, { mounts: '1 0 0:71 / / rw - tmpfs t rw\n', startedAt: f.clock + 5 * MINUTE });
        await f.pass(90);
        await held(f, true);
    });
    await t.test('a child in a nested bwrap, in yet another namespace, opened after the mark', async (t) => {
        const f = await movedView(t);
        const nested = 'mnt:[4026539999]', hidden = { mounts: '1 0 0:71 / / rw - tmpfs t rw\n' };
        await openTerminal(f, t);
        await f.start(199, { ns: nested, ppid: 101, exe: '/usr/bin/bwrap', cmdline: ['bwrap', '--unshare-all'], ...hidden });
        await afterUpdate(f);
        await tool(f, 200, 199, { ns: nested, ...hidden, startedAt: f.clock + 5 * MINUTE });
        await f.pass(90);
        await held(f, true);
    });
    await t.test('a process whose namespace is unreadable in the middle of a chain', async (t) => {
        const f = await movedView(t);
        const hidden = { mounts: '1 0 0:71 / / rw - tmpfs t rw\n' };
        await openTerminal(f, t);
        await f.start(202, { ns: f.otherNamespace, ppid: 101, exe: '/usr/bin/bwrap', cmdline: ['bwrap'], ...hidden });
        refuse(t, f, 202, ['ns/mnt']);
        await afterUpdate(f);
        await tool(f, 203, 202, { ...hidden, startedAt: f.clock + 5 * MINUTE });
        await f.pass(90);
        await held(f, true);
    });
    await t.test('a foreign process that refuses environ is counted instead of stopping the pass', async (t) => {
        const f = await movedView(t);
        await tool(f, 204, 0);
        refuse(t, f, 204, ['environ']);
        await afterUpdate(f);
        await f.pass(90);
        await held(f, true);
        assert.equal(f.lines.some(line => line.includes('a process cannot be read')), false);
    });
    await t.test('a foreign process whose executable is refused is not a wrapper', async (t) => {
        const f = await movedView(t);
        await f.start(205, { ns: f.otherNamespace, exe: '/usr/bin/bwrap', cmdline: ['bwrap'] });
        refuse(t, f, 205, ['exe']);
        await afterUpdate(f);
        await f.pass(90);
        await held(f, true);
    });
    await t.test('a program that is not a shell is never idle, whatever it reads', async (t) => {
        const f = await movedView(t);
        await tool(f, 207, 0, { exe: '/usr/bin/python3' });
        await afterUpdate(f);
        await f.pass(90);
        await held(f, true);
    });
    await t.test('a Podman client outside the namespace of the service is not a wrapper', async (t) => {
        const f = await movedView(t);
        await tool(f, 206, 0, { exe: '/usr/bin/podman' });
        await afterUpdate(f);
        await f.pass(90);
        await held(f, true);
    });
});

test('the parent chain: a reused id is read again, a parent that vanishes is replaced, an unresolved chain stops the pass', async (t) => {
    const stat = (f, pid) => path.join(f.proc, String(pid), 'stat');
    const setParent = async (f, pid, parent) => fs.writeFile(stat(f, pid), (await fs.readFile(stat(f, pid), 'utf8')).replace(/^(\S+ \(.*\) \S) \d+ /u, `$1 ${parent} `));
    const hidden = { mounts: '1 0 0:71 / / rw - tmpfs t rw\n' };
    await t.test('the parent id was reused by a younger process; the next look finds the real parent', async (t) => {
        const f = await movedView(t);
        await openTerminal(f, t);
        await afterUpdate(f);
        await tool(f, 216, 0, { ...hidden, startedAt: f.clock + 30 * MINUTE });
        await tool(f, 213, 216, { ...hidden, startedAt: f.clock + 10 * MINUTE });
        f.onPause = async () => { await setParent(f, 213, 101); };
        await f.pass(90);
        assert.equal(f.pauses, 1);
        await held(f, true);
    });
    await t.test('a parent id that stays reused: the pass stops with the pid', async (t) => {
        const f = await movedView(t);
        await openTerminal(f, t);
        await afterUpdate(f);
        await tool(f, 216, 0, { ...hidden, startedAt: f.clock + 30 * MINUTE });
        await tool(f, 213, 216, { ...hidden, startedAt: f.clock + 10 * MINUTE });
        await f.pass(90);
        await held(f, true);
        assert.ok(f.lines.some(line => line.includes('waits: the parent of a process cannot be determined (process 213)')), f.lines.join('\n'));
    });
    await t.test('a parent that vanishes twice, the third one found', async (t) => {
        const f = await movedView(t);
        await openTerminal(f, t);
        await afterUpdate(f);
        await tool(f, 218, 990, { ...hidden, startedAt: f.clock + 5 * MINUTE });
        let looks = 0;
        f.onPause = async () => { looks += 1; await setParent(f, 218, looks === 1 ? 991 : 101); };
        await f.pass(90);
        assert.equal(looks, 2);
        await held(f, true);
    });
    await t.test('a parent that is missing throughout: the pass stops with the pid', async (t) => {
        const f = await movedView(t);
        await tool(f, 219, 995);
        await afterUpdate(f);
        await f.pass(90);
        await held(f, true);
        assert.ok(f.lines.some(line => line.includes('waits: the parent of a process cannot be determined (process 219)')));
    });
    await t.test('a cycle stops the pass', async (t) => {
        const f = await movedView(t);
        await tool(f, 220, 221);
        await tool(f, 221, 220);
        await afterUpdate(f);
        await f.pass(90);
        await held(f, true);
        assert.ok(f.lines.some(line => line.includes('waits: the parent chain of a process is a cycle')));
    });
});

// The scan records a worker and its parent A, but A's own parent T has exited before its turn. A exits during the wait for T's record,
// so the worker's start is unknown; the pass is skipped, and the next one finds the worker adopted by the sandbox's bwrap.
test('an ancestor that exits during the walk skips the pass instead of shortening the chain', async (t) => {
    const hidden = { mounts: '1 0 0:71 / / rw - tmpfs t rw\n' };
    const statFile = (f, pid) => path.join(f.proc, String(pid), 'stat');
    const setup = async (t) => {
        const f = await movedView(t);
        await openTerminal(f, t);
        await afterUpdate(f);
        // A is a wrapper, so only the worker's walk visits the missing parent. Test the
        // original-record case separately, without depending on the order of PID listings.
        await tool(f, 230, 999, { ...hidden, exe: '/usr/bin/bwrap', startedAt: f.clock + 5 * MINUTE });
        await tool(f, 231, 230, { ...hidden, startedAt: f.clock + 6 * MINUTE });
        return f;
    };
    const skipLine = line => line.includes('waits: the parent of a process cannot be determined (process 231)');
    await t.test('A exits during the wait: skipped with the worker\'s pid, then held once the sandbox has adopted it', async (t) => {
        const f = await setup(t);
        f.onPause = async () => { await f.stop(230).catch(() => {}); };
        await f.pass(90);
        await held(f, true);
        assert.ok(f.lines.some(skipLine), f.lines.join('\n'));
        f.onPause = null;
        await fs.writeFile(statFile(f, 231), (await fs.readFile(statFile(f, 231), 'utf8')).replace(/^(\S+ \(.*\) \S) \d+ /u, '$1 101 '));
        await f.pass(1);
        await held(f, true);
        await f.stop(231);
        await f.pass();
        await held(f, false);
    });
    await t.test('A\'s id is reused by another process during the wait: the same skip', async (t) => {
        const f = await setup(t);
        f.onPause = async () => {
            const stat = await fs.readFile(statFile(f, 230), 'utf8');
            await fs.writeFile(statFile(f, 230), stat.replace(/ (\d+) 0 0\n$/u, (_, ticks) => ` ${Number(ticks) + 5000} 0 0\n`));
        };
        await f.pass(90);
        await held(f, true);
        assert.ok(f.lines.some(skipLine), f.lines.join('\n'));
    });
    await t.test('control: A alive throughout, T found by the second look, both stay', async (t) => {
        const f = await setup(t);
        f.onPause = async () => {
            await fs.writeFile(statFile(f, 230), (await fs.readFile(statFile(f, 230), 'utf8')).replace(/^(\S+ \(.*\) \S) \d+ /u, '$1 101 '));
        };
        await f.pass(90);
        await held(f, true);
        assert.equal(f.lines.some(skipLine), false);
    });
});

test('a later sandbox can load an old path even with its title changed, and the service parent alone holds nothing', async (t) => {
    const parents = {
        'a process of the service': { exe: '/usr/bin/node', cmdline: ['node', 'server/main.mjs'] },
        'the container monitor': { exe: '/usr/bin/conmon', cmdline: ['conmon', '--cid', 'abc'] },
    };
    for (const [label, parent] of Object.entries(parents)) {
        await t.test(label, async (t) => {
            const f = await movedView(t);
            await f.start(240, { ...parent, startedAt: f.clock - 600 * MINUTE });
            await afterUpdate(f);
            await tool(f, 241, 240, { startedAt: f.clock + 5 * MINUTE });
            const holds = await readToolCacheHolds({ root: f.root, procRoot: f.proc });
            assert.equal(holds.oldestViewUser, UPTIME_S * 1000 + f.clock - START + 5 * MINUTE - 1000, 'ancestry stops at the service');
            await f.pass(90);
            await held(f, true, 'a saved path may be invisible after the program changes its title');
            await f.stop(241);
            await f.pass();
            await held(f, false);
        });
    }
});

test('the default clock is the uptime: a value between two readings of os.uptime, and the start ticks of a new process agree with it', async (t) => {
    const cache = new ToolCache({ root: path.join(os.tmpdir(), 'rw-live-gc-clock-unused') });
    const before = os.uptime() * 1000;
    const value = cache.uptimeMs();
    const after = os.uptime() * 1000;
    assert.ok(value >= before - 1000 && value <= after + 1000, `${before} <= ${value} <= ${after}`);
    if (process.platform !== 'linux') return t.diagnostic('start ticks of /proc/<pid>/stat exist only on Linux; that part was skipped');
    const child = spawn('sleep', ['5']);
    t.after(() => child.kill());
    await new Promise(resolve => child.once('spawn', resolve));
    const now = cache.uptimeMs();
    const stat = await fs.readFile(`/proc/${child.pid}/stat`, 'utf8');
    const started = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]) * 10;
    assert.ok(started <= now + 1000 && now - started < 5000, `process started at ${started} ms of uptime, clock reads ${now}`);
});

test('a /proc that shows a new process at every listing stops the pass after the bound and removes nothing', async (t) => {
    const f = await superseded(t);
    await f.pass();
    const readdir = fs.readdir;
    let listings = 0;
    // The fixture ends by itself, so that a missing bound shows as a removal and not as a hang.
    t.mock.method(fs, 'readdir', async (directory, ...rest) => {
        if (directory !== f.proc || rest.length) return readdir(directory, ...rest);
        listings += 1;
        const names = await readdir(directory);
        return listings < 100 ? [...names, String(7000 + listings)] : names;
    });
    await f.pass(90);
    assert.equal(await exists(f.old), true);
    assert.ok(f.lines.some(line => line.includes('waits: processes keep changing')), f.lines.join('\n'));
    assert.ok(listings <= 22, `listed ${listings} times`);
});

// A process that refuses to be read is usually starting or exiting, so it is looked at again before the pass gives up.
test('a process that refuses to be read is looked at again, a bounded number of times', async (t) => {
    // One entry is refused until the pause hook says otherwise.
    function refusing(t, f, pid, entry, stillRefused) {
        const target = path.join(f.proc, String(pid), entry);
        const original = fs.readFile;
        t.mock.method(fs, 'readFile', async (file, ...rest) => {
            if (file === target && stillRefused()) throw Object.assign(new Error('refused'), { code: 'EACCES' });
            return original(file, ...rest);
        });
    }
    await t.test('readable on the second look, and then it holds', async (t) => {
        const f = await superseded(t);
        await f.pass();
        await f.start(140, { environ: { CODEX_BIN: path.join(f.old, 'bin/codex') } });
        let refused = true;
        refusing(t, f, 140, 'cmdline', () => refused);
        f.onPause = async () => { refused = false; };
        await f.pass(90);
        assert.equal(f.pauses, 1);
        assert.equal(await exists(f.old), true, 'fully inspected on the second look');
    });
    await t.test('gone on the second look', async (t) => {
        const f = await superseded(t);
        await f.pass();
        await f.start(141);
        refusing(t, f, 141, 'cmdline', () => true);
        f.onPause = async () => { await f.stop(141); };
        await f.pass(90);
        assert.equal(await exists(f.old), false, 'nothing blocked the pass');
    });
    await t.test('a zombie on the second look', async (t) => {
        const f = await superseded(t);
        await f.pass();
        await f.start(142);
        refusing(t, f, 142, 'cmdline', () => true);
        f.onPause = async () => { await fs.writeFile(path.join(f.proc, '142', 'stat'), (await fs.readFile(path.join(f.proc, '142', 'stat'), 'utf8')).replace(') S ', ') Z ')); };
        await f.pass(90);
        assert.equal(await exists(f.old), false);
    });
    await t.test('refused throughout: five looks, then the pass is skipped', async (t) => {
        const f = await superseded(t);
        await f.pass();
        await f.start(143);
        refusing(t, f, 143, 'cmdline', () => true);
        await f.pass(90);
        assert.equal(f.pauses, 4);
        assert.equal(await exists(f.old), true);
        assert.ok(f.lines.some(line => line.includes('waits: a process cannot be read (process 143)')));
    });
});

// Wrappers are recognised by their executable, and a generation they name exactly stays held.
const wrapperHolders = {
    'the terminal launcher, which can name the ALA generation': f => ({ cmdline: ['node', LAUNCHER, '--inner', JSON.stringify({ alaEntry: path.join(f.old, 'bin/ala.mjs') })] }),
    'bwrap, by its executable': f => ({ exe: path.join(f.old, 'bin/bwrap'), cmdline: ['bwrap'] }),
    'robowork-bwrap, by its executable': f => ({ exe: path.join(f.old, 'bin/robowork-bwrap'), cmdline: ['bwrap'] }),
    'the podman client of an environment terminal': f => ({ exe: '/usr/bin/podman', cmdline: ['podman', 'run', 'img', 'node', LAUNCHER, '--inner', JSON.stringify({ alaEntry: path.join(f.old, 'bin/ala.mjs') })] }),
    'a plain shell, by its environment': f => ({ exe: '/bin/bash', cmdline: ['bash', '-i'], environ: { CODEX_BIN: path.join(f.old, 'bin/codex') } }),
};
for (const [label, describe] of Object.entries(wrapperHolders)) {
    test(`a wrapper still holds the generation it names: ${label}`, async (t) => {
        const f = await superseded(t);
        await f.start(105, describe(f));
        await f.pass(); await f.pass(600);
        assert.equal(await exists(f.old), true);
        await f.stop(105);
        await f.pass();
        assert.equal(await exists(f.old), false);
    });
}

test('a process that merely looks like a wrapper still holds the view generations', async (t) => {
    const cases = {
        'a shell that runs a script from the view': { exe: '/bin/bash', cmdline: ['bash', 'run.sh'], withView: f => ['bash', path.join(f.view, 'run.sh')] },
        'a Node program that mentions the launcher in its arguments': { exe: '/usr/bin/node', cmdline: ['node', '/tmp/app.js', LAUNCHER, '--inner'] },
        'the launcher of a terminal that is not --inner': { exe: '/usr/bin/node', cmdline: ['node', LAUNCHER] },
        'a program named like a wrapper, with another executable': { exe: '/usr/bin/python3', cmdline: ['bwrap'], comm: 'bwrap' },
    };
    for (const [label, { exe, cmdline, comm, withView }] of Object.entries(cases)) {
        await t.test(label, async (t) => {
            const f = await movedView(t);
            await f.start(106, { exe, cmdline: withView?.(f) || cmdline, comm, environ: { PATH: `${f.view}:/usr/bin` } });
            f.clock += 5 * MINUTE;
            await select(f, gen(11));
            await f.pass(); await f.pass(90);
            for (const kept of [f.oldShell, f.old]) assert.equal(await exists(kept), true, kept);
        });
    }
});

test('a wrapper whose executable the kernel refuses is not known as a wrapper', async (t) => {
    for (const [label, mounts, waits] of [['without the cache in its mounts', () => '1 0 0:71 / / rw - tmpfs t rw\n', false], ['with the cache in its mounts', f => f.serviceMounts, true]]) {
        await t.test(label, async (t) => {
            const f = await movedView(t);
            await f.start(107, { exe: '/usr/bin/bwrap', cmdline: ['bwrap', '--setenv', 'PATH', f.view], mounts: mounts(f) });
            refuse(t, f, 107, ['exe']);
            f.clock += 5 * MINUTE;
            await select(f, gen(11));
            await f.pass(); await f.pass(90);
            for (const kept of [f.oldShell, f.old]) assert.equal(await exists(kept), true, waits ? 'the pass is skipped' : 'it counts as a process of the view');
            assert.equal(f.lines.some(line => line.includes('waits: a process cannot be read')), waits);
        });
    }
});

// The kernel answers mountinfo of a process that is exiting with EINVAL.
function invalid(t, f, pid, before = async () => {}) {
    const target = path.join(f.proc, String(pid), 'mountinfo');
    const original = fs.readFile;
    t.mock.method(fs, 'readFile', async (file, ...rest) => {
        if (file !== target) return original(file, ...rest);
        await before();
        throw Object.assign(new Error('invalid'), { code: 'EINVAL' });
    });
}

test('a process that is gone when the kernel rejects it is ignored; any other rejection waits', async (t) => {
    const cases = [
        { label: 'a zombie', start: { state: 'Z' }, gone: true },
        { label: 'a zombie that names a generation contributes nothing', start: { state: 'Z', cmdline: ['node', 'x'], exe: 'old' }, gone: true },
        { label: 'a process that becomes a zombie between the reads', start: { state: 'S' }, zombify: true, gone: true },
        { label: 'a process that has vanished by the second look', start: { state: 'S' }, vanish: true, gone: true },
        { label: 'a zombie leader whose threads still run', start: { state: 'Z', threads: 3 }, gone: false },
        { label: 'a live process', start: { state: 'S' }, gone: false },
        { label: 'a process of the dead state with a thread left', start: { state: 'X', threads: 2 }, gone: false },
    ];
    for (const { label, start, zombify, vanish, gone } of cases) {
        await t.test(label, async (t) => {
            const f = await superseded(t);
            await f.pass();
            await f.start(120, { ...start, exe: start.exe === 'old' ? path.join(f.old, 'bin/codex') : '/usr/bin/node' });
            const stat = path.join(f.proc, '120', 'stat');
            invalid(t, f, 120, async () => {
                if (zombify) await fs.writeFile(stat, (await fs.readFile(stat, 'utf8')).replace(') S ', ') Z '));
                if (vanish) await fs.rm(path.join(f.proc, '120'), { recursive: true });
            });
            await f.pass(90);
            assert.equal(await exists(f.old), !gone);
            assert.equal(f.lines.some(line => line.includes('waits: EINVAL (process 120)')), !gone);
        });
    }
});

const ago = (f, minutes) => new Date(f.clock + f.skew - minutes * MINUTE).toISOString();

test('a pass reports a change once, repeats a standing reason daily and names the generations and processes that hold', async (t) => {
    const f = await superseded(t);
    const label = `codex/${gen(1).slice(0, 12)}`;
    const waits = () => f.lines.filter(line => line.includes('live collection'));
    await f.pass();
    assert.deepEqual(waits(), [], 'nothing is overdue yet');
    await f.start(40, { cmdline: ['node', path.join(f.old, 'lib/cli.js')] });
    await f.pass(90);
    const first = `[tool-cache] live collection waits: 1 generation in use past the grace period: ${label} by process 40; 1 past the grace period; no removal since this service started`;
    assert.deepEqual(waits(), [first]);
    await f.pass(30);
    assert.deepEqual(waits(), [first], 'an unchanged state is not logged again');
    await f.start(41, { exe: path.join(f.old, 'bin/codex') });
    await f.pass(30);
    assert.deepEqual(waits(), [first], 'another process id is not a change');
    await f.stop(40); await f.stop(41);
    await f.start(42, { cmdline: ['node', path.join(f.old, 'lib/cli.js')] });
    await f.pass(60 * 24 - 61);
    assert.deepEqual(waits(), [first], 'a minute short of a day since the line');
    await f.pass(1);
    assert.deepEqual(waits().slice(1), [`[tool-cache] live collection waits: 1 generation in use past the grace period: ${label} by process 42; 1 past the grace period; no removal since this service started`],
        'the line is repeated after a day, with the current process id');
    await f.stop(42);
    await f.pass();
    assert.deepEqual(waits().slice(2), [`[tool-cache] live collection is free again; last removal ${ago(f, 0)}`]);
    assert.ok(f.lines.includes(`[tool-cache] removed codex generation ${gen(1).slice(0, 12)}`));
    await f.pass(60 * 25);
    assert.equal(waits().length, 3, 'a state without a problem is never repeated');
});

test('a blocked pass reports its reason with the number past the grace period, the unreadable process and never the daily repeat early', async (t) => {
    const f = await superseded(t);
    await f.pass();
    await f.start(60, { mounts: f.serviceMounts });
    refuse(t, f, 60, HIDDEN);
    await f.pass(90);
    const line = '[tool-cache] live collection waits: a process cannot be read (process 60); 1 past the grace period; no removal since this service started';
    assert.deepEqual(f.lines, [line]);
    await f.stop(60); await f.start(61, { mounts: f.serviceMounts });
    refuse(t, f, 61, HIDDEN);
    await f.pass(30);
    assert.deepEqual(f.lines, [line], 'a different process id with the same reason is not a change');
    await f.pass(60 * 24);
    assert.equal(f.lines.length, 2, 'repeated after a day');
    assert.ok(f.lines[1].includes('(process 61)'));
});

test('a report lists at most ten generations, then a count, and names nothing a process shows about itself', async (t) => {
    const f = await fixture(t);
    const olds = [];
    for (let n = 1; n <= 12; n += 1) olds.push(await makeGeneration(f, 'codex', gen(n)));
    await makeGeneration(f, 'codex', gen(99)); await setCurrent(f, 'codex', gen(99));
    await f.pass();
    const secret = 'SECRET-TOKEN-VALUE';
    await f.start(70, { cmdline: ['node', secret, ...olds.map(directory => path.join(directory, 'lib')), `/x/evil-bundle/generations/${gen(5)}`], environ: { TOKEN: secret }, comm: secret });
    await f.pass(90);
    const [line, ...rest] = f.lines;
    assert.deepEqual(rest, []);
    assert.ok(line.startsWith('[tool-cache] live collection waits: 12 generations in use past the grace period: '));
    assert.equal((line.match(/codex\/[0-9a-f]{12} by process 70/gu) || []).length, 10);
    assert.ok(line.includes('; 2 more; 12 past the grace period;'), line);
    assert.equal(line.includes(secret) || line.includes('evil-bundle'), false);
});

const nothingHeld = () => ({ generations: new Set(), holders: new Map(), viewUsers: [], oldestViewUser: Infinity });

test('a read of /proc that never returns ends the pass at the limit, and a second read does not start beside it', async (t) => {
    const f = await superseded(t, { readHoldsLimitMs: 20 });
    await f.pass();
    let reads = 0, settle;
    f.cache.readHolds = () => { reads += 1; return new Promise(resolve => { settle = resolve; }); };
    const order = [];
    const pass = f.pass(90).then(() => order.push('pass'));
    // A preparation that arrives during the pass waits for it, and runs when the limit has ended it.
    const preparing = f.cache._prepare('pi', plan(f, '1')).then(() => order.push('preparation'));
    await Promise.all([pass, preparing]);
    assert.deepEqual(order, ['pass', 'preparation']);
    assert.equal(await exists(f.old), true, 'nothing was renamed');
    const reason = 'reading the processes has not finished';
    const line = `[tool-cache] live collection waits: ${reason}; 1 past the grace period; no removal since this service started`;
    assert.deepEqual(f.lines.filter(entry => entry.includes('waits')), [line]);
    await f.pass(30);
    assert.equal(reads, 1, 'no second reading while the first is unsettled');
    assert.deepEqual(f.lines.filter(entry => entry.includes('waits')), [line], 'logged once');
    await f.pass(60 * 24);
    assert.equal(reads, 1);
    assert.deepEqual(f.lines.filter(entry => entry.includes('waits')), [line, line], 'and again after a day');
    // The late result is ignored: it names the old generation, which would hold it, and no pass was waiting for it.
    f.cache.readHolds = async () => { reads += 1; return nothingHeld(); };
    settle({ ...nothingHeld(), holders: new Map([[`codex/${gen(1)}`, new Set([1])]]), generations: new Set([`codex/${gen(1)}`]) });
    await new Promise(resolve => setTimeout(resolve, 5));
    await f.pass();
    assert.equal(reads, 2, 'the next pass reads again');
    assert.equal(await exists(f.old), false, 'recovered');
});

test('a tick that finds the previous pass still running says so once instead of returning silently', async (t) => {
    const f = await superseded(t);
    await f.pass();
    let release;
    f.cache.readHolds = () => new Promise(resolve => { release = () => resolve(nothingHeld()); });
    const first = f.pass(90);
    await new Promise(resolve => setTimeout(resolve, 5));
    await f.pass(30); await f.pass(30);
    assert.deepEqual(f.lines.filter(line => line.includes('waits')), ['[tool-cache] live collection waits: the previous pass is still running; 1 past the grace period; no removal since this service started']);
    release(); await first;
});

test('prepareShellTools waits for a pass: the view does not move until it ends', async (t) => {
    const f = await realView(t);
    await f.selectVersion(1); await f.selectVersion(2);
    await f.pass();
    let release;
    f.cache.readHolds = () => new Promise(resolve => { release = () => resolve(nothingHeld()); });
    // Only the agent preparation is replaced; the view is linked by the real code.
    f.cache.prepareCodingAgents = async () => f.versions[1].agents;
    const pass = f.pass(5);
    const preparing = f.cache.prepareShellTools();
    await new Promise(resolve => setTimeout(resolve, 30));
    const selection = path.join(f.root, 'shell-selections', 'shell');
    const target = async () => path.basename(await fs.readlink(selection));
    assert.equal(await target(), path.basename(f.versions[2].shell), 'the view stays while the pass reads');
    release(); await pass; await preparing;
    assert.equal(await target(), path.basename(f.versions[1].shell), 'it moves when the pass has ended');
});

// An npm global prefix as @opencode/cli 2.6.3 leaves it, with `launcher` as the file behind bin/opencode.
async function openCodeInstall(t, launcher) {
    const f = await fixture(t);
    const ELF = Buffer.from('\x7fELF-opencode', 'latin1');
    f.cache.freeBytes = async () => Infinity;
    f.cache.execFileImpl = async (command, args) => {
        if (args[0] === 'view') return { stdout: '"2.6.3"' };
        if (args[0] !== 'install') return { stdout: '2.6.3' };
        const prefix = args[args.indexOf('--prefix') + 1], cli = path.join(prefix, 'lib/node_modules/@opencode/cli');
        for (const build of ['cli-linux-x64', 'cli-linux-x64-musl', 'cli-linux-x64-baseline', 'cli-linux-x64-baseline-musl', 'sdk']) {
            await fs.mkdir(path.join(cli, 'node_modules/@opencode', build, 'bin'), { recursive: true });
            await fs.writeFile(path.join(cli, 'node_modules/@opencode', build, 'bin/opencode'), ELF, { mode: 0o755 });
        }
        await fs.mkdir(path.join(cli, 'bin')); await fs.mkdir(path.join(prefix, 'bin'));
        await fs.symlink(await launcher(cli, ELF), path.join(prefix, 'bin/opencode'));
        return { stdout: '' };
    };
    const { path: directory } = await f.cache.prepareCodingAgent('opencode');
    return { f, builds: (await names(path.join(directory, 'lib/node_modules/@opencode/cli/node_modules/@opencode'))).sort() };
}
const ALL_BUILDS = ['cli-linux-x64', 'cli-linux-x64-baseline', 'cli-linux-x64-baseline-musl', 'cli-linux-x64-musl', 'sdk'];

test('OpenCode keeps only the build its launcher is, and every build in a layout that may still need them', async (t) => {
    await t.test('a native launcher: the builds go, other packages stay', async (t) => {
        const { f, builds } = await openCodeInstall(t, async (cli, ELF) => {
            await fs.link(path.join(cli, 'node_modules/@opencode/cli-linux-x64/bin/opencode'), path.join(cli, 'bin/opencode.exe'));
            return '../lib/node_modules/@opencode/cli/bin/opencode.exe';
        });
        assert.deepEqual(builds, ['sdk']);
        assert.ok(f.lines.includes('[tool-cache] removed 4 unused OpenCode builds'));
    });
    await t.test('a script that chooses a build', async (t) => {
        const { builds } = await openCodeInstall(t, async (cli) => {
            await fs.writeFile(path.join(cli, 'bin/opencode'), '#!/usr/bin/env node\n', { mode: 0o755 });
            return '../lib/node_modules/@opencode/cli/bin/opencode';
        });
        assert.deepEqual(builds, ALL_BUILDS);
    });
    await t.test('a launcher inside a build', async (t) => {
        const { builds } = await openCodeInstall(t, async () => '../lib/node_modules/@opencode/cli/node_modules/@opencode/cli-linux-x64/bin/opencode');
        assert.deepEqual(builds, ALL_BUILDS);
    });
});

test('a process that disappears during its own parent retry may have left a new worker', async t => {
    for (const reused of [false, true]) {
        await t.test(reused ? 'its id is reused' : 'it exits', async t => {
            const f = await movedView(t);
            await openTerminal(f, t);
            await afterUpdate(f);
            // The original parent (999) vanished before inspection. The tool forks again after
            // the last listing, exits, and its child is adopted by the sandbox.
            await tool(f, 230, 999, { startedAt: f.clock + 5 * MINUTE, mounts: '1 0 0:71 / / rw - tmpfs t rw\n' });
            f.onPause = async () => {
                await f.stop(230);
                await tool(f, 231, 101);
                if (reused) await tool(f, 230, 0);
            };
            await f.pass(90);
            await held(f, true);
            assert.ok(f.lines.some(line => line.includes('the parent of a process cannot be determined (process 230)')), f.lines.join('\n'));
            f.onPause = null;
            if (reused) await f.stop(230);
            await f.pass(1);
            await held(f, true);
            await f.stop(231);
            await f.pass();
            await held(f, false);
        });
    }
});

test('a failed removal logs its wait and recovery', async t => {
    const f = await superseded(t);
    const rename = fs.rename;
    let fail = true;
    t.mock.method(fs, 'rename', (from, to) => from === f.old && fail
        ? Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' })) : rename(from, to));
    await f.pass();
    await f.pass(61);
    assert.equal(await exists(f.old), true);
    assert.ok(f.lines.some(line => line.includes('could not be removed')), f.lines.join('\n'));
    fail = false;
    await f.pass(30);
    assert.equal(await exists(f.old), false);
    assert.ok(f.lines.some(line => line.includes('is free again')), f.lines.join('\n'));
});

// Exercise the generated Bash profile and the kernel lock together. The fixture /proc
// tests above cover the separate tty, mount and namespace checks.
for (const arrayPrompt of [false, true]) {
    const label = 'managed Bash withdraws its prompt before a command and waits for collection';
    test(arrayPrompt ? label + ' with an indexed PROMPT_COMMAND' : label, {
        skip: process.platform !== 'linux' && 'requires Linux procfs and flock',
        timeout: 15000,
    }, t => checkManagedPrompt(t, arrayPrompt));
}

async function checkManagedPrompt(t, arrayPrompt) {
    const { prepareRobotShell } = await import('../server/robot-shell.mjs');
    const f = await superseded(t);
    const home = path.join(f.base, 'home');
    await fs.mkdir(home);
    await prepareRobotShell(home, { cacheRoot: f.root, codingAgents: ['codex'] });
    const shell = spawn('/bin/bash', ['--noprofile', '--norc', '-i'], {
        cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin', ROBOWORK_MANAGED_PROMPT: '1' },
    });
    t.after(() => { shell.stdin.end(); shell.kill('SIGKILL'); });
    let output = '';
    shell.stdout.on('data', data => { output += data; });
    shell.stderr.resume();
    async function waitFor(check, label) {
        for (let n = 0; n < 300; n++) {
            if (await check()) return;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.fail(label);
    }
    const position = async () => {
        const proc = path.join('/proc', String(shell.pid));
        for (const fd of await fs.readdir(path.join(proc, 'fd'))) {
            if (Number(fd) < 10) continue;
            const target = await fs.readlink(path.join(proc, 'fd', fd)).catch(() => null);
            if (target !== '/proc/' + shell.pid + '/fdinfo/0') continue;
            const info = await fs.readFile(path.join(proc, 'fdinfo', fd), 'utf8').catch(() => '');
            return Number(info.match(/^pos:\s+(\d+)$/mu)?.[1]);
        }
        return null;
    };
    if (arrayPrompt) shell.stdin.write('declare -a PROMPT_COMMAND=()\n');
    shell.stdin.write('. "$HOME/.roboteam-env.sh"\n');
    await waitFor(async () => await position() === 0, 'managed prompt was not advertised');
    await f.pass();
    const rename = fs.rename;
    let sawRename = false, blocked = false;
    t.mock.method(fs, 'rename', async (from, to) => {
        if (from === f.old) {
            sawRename = true;
            shell.stdin.write('(echo entered; read -r answer; echo resumed)\n');
            await waitFor(async () => await position() === 1, 'subshell did not withdraw idle marker');
            await new Promise(resolve => setTimeout(resolve, 100));
            blocked = !output.includes('entered');
        }
        return rename(from, to);
    });
    await f.pass(90);
    assert.ok(sawRename && blocked && !await exists(f.old), 'command must wait through the rename');
    await waitFor(() => output.includes('entered'), 'lock did not release');
    assert.equal(await position(), 1);
    shell.stdin.write('resume\n');
    await waitFor(async () => output.includes('resumed') && await position() === 0, 'prompt did not return');
    shell.stdin.write('trap : USR1; echo custom-handler\n');
    await waitFor(async () => output.includes('custom-handler') && await position() === null, 'custom trap advertised idle');
    shell.stdin.write('trap - USR1; false\n');
    await waitFor(async () => await position() === 0, 'normal prompt did not return');
    shell.stdin.write('echo command-status-$?\n');
    await waitFor(() => output.includes('command-status-1'), 'the hook changed the previous command status');
    for (const command of [
        "PROMPT_COMMAND='robowork_at_prompt; echo custom-string; read -r answer'",
        "PROMPT_COMMAND=(robowork_at_prompt 'echo custom-array; read -r answer')",
    ]) {
        shell.stdin.write(command + '\n');
        await waitFor(() => output.includes(command.includes('custom-array') ? 'custom-array' : 'custom-string'), 'custom hook did not start');
        assert.equal(await position(), null, 'an appended prompt hook must keep the tools');
        shell.stdin.write('resume\n');
    }
}
