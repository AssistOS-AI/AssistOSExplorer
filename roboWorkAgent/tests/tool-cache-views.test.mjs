import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ToolCache } from '../server/tool-cache.mjs';

const MINUTE = 60 * 1000;
const exists = target => fs.lstat(target).then(() => true, () => false);

// A cache whose coding agents come from a fake npm registry: `f.release(name, version)` publishes a version. Links, descriptors and
// removals are the real ones. `f.clock` moves the wall clock and the uptime together.
async function fixture(t) {
    const root = path.join(await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rw-views-'))), 'tool-cache');
    t.after(() => fs.rm(path.dirname(root), { recursive: true, force: true }));
    const packages = { '@openai/codex': 'codex', '@earendil-works/pi-coding-agent': 'pi', '@anthropic-ai/claude-code': 'claude' };
    const f = { root, lines: [], clock: Date.UTC(2026, 11, 20), latest: { codex: '1.0.0', pi: '1.0.0', claude: '1.0.0' }, installs: 0,
        holds: () => ({ holders: new Map(), viewUsers: [] }), onLookup: null };
    f.release = (name, version) => { f.latest[name] = version; };
    f.start = (options = {}) => {
        f.cache = new ToolCache({ root, log: line => f.lines.push(line), now: () => f.clock, uptimeMs: () => f.clock, versionPins: {},
            freeBytes: async () => Infinity, collectionGraceMs: 60 * MINUTE, readHolds: async () => f.holds(),
            execFileImpl: async (command, args) => {
                const nameOf = specification => packages[specification.slice(0, specification.lastIndexOf('@'))];
                if (args[0] === 'view') {
                    await f.onLookup?.(nameOf(args[1]));
                    return { stdout: JSON.stringify(f.latest[nameOf(args[1])]) };
                }
                if (args[0] !== 'install') return { stdout: 'ok' };
                f.installs += 1;
                const name = nameOf(args.at(-1));
                const bin = path.join(args[args.indexOf('--prefix') + 1], 'bin');
                await fs.mkdir(bin, { recursive: true });
                await fs.writeFile(path.join(bin, name), '#!/bin/sh\n', { mode: 0o755 });
                return { stdout: '' };
            }, ...options });
        return f.cache;
    };
    f.start();
    // What a robot run does: it prepares its agents and no view.
    f.run = async (...names) => { f.clock += 7 * 60 * MINUTE; return f.cache.prepareCodingAgents(names); };
    f.pass = async (minutes = 0) => { f.clock += minutes * MINUTE; await f.cache.collectSuperseded(); };
    f.selected = async (view, name) => fs.realpath(path.join(root, 'shell-selections', view, 'bin', name));
    f.links = async view => [await fs.realpath(path.join(root, view)), await fs.realpath(path.join(root, 'shell-selections', view))];
    f.generations = name => fs.readdir(path.join(root, name, 'generations'));
    return f;
}

test('a view follows a version that only a run installed, and the version it linked before is removed', async (t) => {
    const f = await fixture(t);
    const before = await f.cache.prepareShellTools(['codex']);
    f.release('codex', '2.0.0');
    const { codex } = await f.run('codex');
    assert.equal(await f.selected('shell-codex', 'codex'), path.join(before.agents.codex.path, 'bin/codex'), 'the run moves no view');
    await f.pass();
    assert.equal(await f.selected('shell-codex', 'codex'), path.join(codex.path, 'bin/codex'));
    const [view, selection] = await f.links('shell-codex');
    assert.equal(view, selection, 'both links of the view move');
    assert.equal(await exists(before.agents.codex.path), true, 'superseded only now');
    await f.pass(59);
    assert.equal(await exists(before.agents.codex.path), true);
    await f.pass(1);
    for (const gone of [before.agents.codex.path, before.path]) assert.equal(await exists(gone), false, gone);
    for (const kept of [codex.path, view]) assert.equal(await exists(kept), true, kept);
    assert.deepEqual(f.lines.filter(line => line.includes('shell view')), ['[tool-cache] shell view shell-codex moved to the current versions']);
});

test('every view moves, each with exactly its own agents', async (t) => {
    const f = await fixture(t);
    await f.cache.prepareShellTools(['codex']);
    await f.cache.prepareShellTools(['codex', 'pi']);
    await f.cache.prepareShellTools(['claude']);
    f.release('codex', '2.0.0'); f.release('pi', '3.0.0');
    const agents = await f.run('codex', 'pi');
    const untouched = await f.links('shell-claude');
    await f.pass(); await f.pass(60);
    assert.equal(await f.selected('shell-codex', 'codex'), path.join(agents.codex.path, 'bin/codex'));
    for (const name of ['codex', 'pi']) assert.equal(await f.selected('shell-codex-pi', name), path.join(agents[name].path, 'bin', name));
    assert.deepEqual((await fs.readdir((await f.links('shell-codex'))[0] + '/bin')).sort(), ['codex']);
    assert.deepEqual((await fs.readdir((await f.links('shell-codex-pi'))[0] + '/bin')).sort(), ['codex', 'pi']);
    assert.deepEqual(await f.links('shell-claude'), untouched, 'a view at the current versions is not linked again');
    for (const name of ['codex', 'pi', 'claude']) assert.equal((await f.generations(name)).length, 1, name);
});

test('a session that starts after the old version is removed gets versions that exist, without another installation', async (t) => {
    const f = await fixture(t);
    const before = await f.cache.prepareShellTools(['codex']);
    f.release('codex', '2.0.0');
    // Within the freshness window of the view, so its earlier result is still remembered when the version goes.
    f.clock += 60 * MINUTE;
    await f.cache.prepareCodingAgent('codex', { maxAgeMs: 5 * MINUTE });
    await f.pass(); await f.pass(60);
    assert.equal(await exists(before.path), false);
    const installs = f.installs;
    const tools = await f.cache.prepareShellTools(['codex']);
    for (const mounted of [tools.path, tools.agents.codex.path]) assert.equal(await exists(mounted), true, mounted);
    assert.equal(tools.agents.codex.versions.codex, '2.0.0');
    assert.equal(f.installs, installs);
});

test('a move that fails after both links were renamed leaves no remembered result with removed versions', async (t) => {
    const f = await fixture(t);
    const before = await f.cache.prepareShellTools(['codex']);
    f.release('codex', '2.0.0');
    f.clock += 60 * MINUTE;
    await f.cache.prepareCodingAgent('codex', { maxAgeMs: 5 * MINUTE });
    const link = f.cache._linkShellView;
    f.cache._linkShellView = async (...args) => { await link.apply(f.cache, args); throw Object.assign(new Error('late'), { code: 'EIO' }); };
    await f.pass();
    f.cache._linkShellView = link;
    await f.pass(60);
    assert.equal(await exists(before.path), false);
    const tools = await f.cache.prepareShellTools(['codex']);
    for (const mounted of [tools.path, tools.agents.codex.path]) assert.equal(await exists(mounted), true, mounted);
});

test('a move that fails before the links are renamed keeps the remembered result, whose versions stay', async (t) => {
    const f = await fixture(t);
    const before = await f.cache.prepareShellTools(['codex']);
    f.release('codex', '2.0.0');
    f.clock += 60 * MINUTE;
    await f.cache.prepareCodingAgent('codex', { maxAgeMs: 5 * MINUTE });
    f.cache._linkShellView = async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
    await f.pass(); await f.pass(60);
    assert.equal(await f.cache.prepareShellTools(['codex']), before);
    for (const kept of [before.path, before.agents.codex.path]) assert.equal(await exists(kept), true, kept);
});

test('both links of a view end at the current versions when only one of them exists or is behind', async (t) => {
    const damage = {
        'no link in the cache root': (f) => fs.rm(path.join(f.root, 'shell-codex')),
        'no link in shell-selections': (f) => fs.rm(path.join(f.root, 'shell-selections/shell-codex')),
        'only the cache root link moved': async (f, agents) => {
            const selection = path.join(f.root, 'shell-selections/shell-codex'), old = await fs.readlink(selection);
            await f.cache._linkShellView('shell-codex', agents);
            await fs.rm(selection); await fs.symlink(old, selection);
        },
        'only the selection moved': async (f, agents) => {
            const view = path.join(f.root, 'shell-codex'), old = await fs.readlink(view);
            await f.cache._linkShellView('shell-codex', agents);
            await fs.rm(view); await fs.symlink(old, view);
        },
    };
    for (const [label, change] of Object.entries(damage)) {
        await t.test(label, async (t) => {
            const f = await fixture(t);
            const before = await f.cache.prepareShellTools(['codex']);
            f.release('codex', '2.0.0');
            const agents = await f.run('codex');
            await change(f, agents);
            await f.pass(); await f.pass(60);
            const [view, selection] = await f.links('shell-codex');
            assert.equal(view, selection);
            assert.equal(await f.selected('shell-codex', 'codex'), path.join(agents.codex.path, 'bin/codex'));
            assert.equal(await exists(before.agents.codex.path), false);
        });
    }
});

test('startup moves the views before it removes versions', async (t) => {
    const f = await fixture(t);
    const before = await f.cache.prepareShellTools(['codex']);
    f.release('codex', '2.0.0');
    const { codex } = await f.run('codex');
    await (await f.start().collectGarbage()).cleanup();
    assert.equal(await exists(before.agents.codex.path), false);
    assert.equal(await f.selected('shell-codex', 'codex'), path.join(codex.path, 'bin/codex'));
});

test('a process that started through a view just before it moved keeps the versions it saw', async (t) => {
    const f = await fixture(t);
    const before = await f.cache.prepareShellTools(['codex']);
    f.release('codex', '2.0.0');
    await f.run('codex');
    // Moving the views takes time, and a process starts through the old link meanwhile.
    const link = f.cache._linkShellView.bind(f.cache);
    let started;
    f.cache._linkShellView = async (...args) => { f.clock += 5000; started = f.clock; f.clock += 5000; return link(...args); };
    f.holds = () => ({ holders: new Map(), viewUsers: [{ pid: 50, started }] });
    await f.pass(); await f.pass(120);
    for (const kept of [before.path, before.agents.codex.path]) assert.equal(await exists(kept), true, kept);
    f.holds = () => ({ holders: new Map(), viewUsers: [] });
    await f.pass();
    for (const gone of [before.path, before.agents.codex.path]) assert.equal(await exists(gone), false, gone);
});

test('a slow session that links an older version after an update is corrected by the next pass', async (t) => {
    const f = await fixture(t);
    await f.cache.prepareShellTools(['codex']);
    f.clock += 7 * 60 * MINUTE;
    // The session already has codex 1.0.0 and still waits for pi while a run installs codex 2.0.0, so it links the older one last.
    let finish;
    const waiting = new Promise(resolve => { finish = resolve; });
    f.onLookup = name => (name === 'pi' ? waiting : null);
    const session = f.cache.prepareShellTools(['codex', 'pi']);
    await new Promise(setImmediate);
    await f.cache.prepareCodingAgent('codex');
    f.release('codex', '2.0.0');
    f.clock += 10 * MINUTE;
    const codex = await f.cache.prepareCodingAgent('codex', { maxAgeMs: 5 * MINUTE });
    assert.equal(codex.versions.codex, '2.0.0');
    finish();
    const stale = await session;
    assert.equal(stale.agents.codex.versions.codex, '1.0.0');
    assert.equal(await f.selected('shell-codex-pi', 'codex'), path.join(stale.agents.codex.path, 'bin/codex'));
    await f.pass(); await f.pass(60);
    assert.equal(await f.selected('shell-codex-pi', 'codex'), path.join(codex.path, 'bin/codex'));
    assert.equal(await exists(stale.agents.codex.path), false);
    assert.equal((await f.cache.prepareShellTools(['codex', 'pi'])).agents.codex.path, codex.path);
});

test('a view stays as it is when a current version cannot be used, is reported once, and does not stop the pass or other views', async (t) => {
    const broken = {
        'a missing descriptor': f => fs.rm(path.join(f.root, 'codex', 'current.json')),
        'an unparseable descriptor': f => fs.writeFile(path.join(f.root, 'codex', 'current.json'), '{'),
        'a missing executable': async (f, codex) => fs.rm(path.join(codex.path, 'bin/codex')),
        'a missing stamp': async (f, codex) => fs.rm(path.join(codex.path, 'stamp.json')),
    };
    for (const [label, damage] of Object.entries(broken)) {
        await t.test(label, async (t) => {
            const f = await fixture(t);
            const before = await f.cache.prepareShellTools(['codex']);
            const pi = await f.cache.prepareShellTools(['pi']);
            f.release('codex', '2.0.0'); f.release('pi', '2.0.0');
            const agents = await f.run('codex', 'pi');
            await damage(f, agents.codex);
            await f.pass(); await f.pass(60);
            assert.equal(await f.selected('shell-codex', 'codex'), path.join(before.agents.codex.path, 'bin/codex'), 'the working version stays selected');
            assert.equal(await f.selected('shell-pi', 'pi'), path.join(agents.pi.path, 'bin/pi'));
            assert.equal(await exists(pi.agents.pi.path), false, 'the pass still removes what nothing selects');
            assert.equal(f.lines.filter(line => line.includes('shell view shell-codex stays')).length, 1, f.lines.join('\n'));
        });
    }
});

test('a view stays on its version while the operator pins another one that is not current', async (t) => {
    const f = await fixture(t);
    const before = await f.cache.prepareShellTools(['codex']);
    f.release('codex', '2.0.0');
    await f.run('codex');
    f.start({ versionPins: { codex: '1.0.0' } });
    await f.pass();
    assert.equal(await f.selected('shell-codex', 'codex'), path.join(before.agents.codex.path, 'bin/codex'));
});

test('a pass that cannot run moves no view', async (t) => {
    const f = await fixture(t);
    const before = await f.links((await f.cache.prepareShellTools(['codex']), 'shell-codex'));
    f.release('codex', '2.0.0');
    await f.run('codex');
    await f.cache.collectSuperseded({ busy: () => 'a run is starting' });
    assert.deepEqual(await f.links('shell-codex'), before);
});

test('an empty cache and links that are no views are left alone', async (t) => {
    const f = await fixture(t);
    await f.pass();
    assert.equal(await exists(f.root), false, 'nothing is created');
    await fs.mkdir(path.join(f.root, 'shell-selections'), { recursive: true });
    await fs.symlink('../elsewhere', path.join(f.root, 'shell-selections', '.shell-staged'));
    await fs.symlink('elsewhere', path.join(f.root, 'other'));
    await f.pass();
    assert.deepEqual((await fs.readdir(f.root)).sort(), ['other', 'shell-selections']);
    assert.deepEqual(f.lines.filter(line => line.includes('shell view')), []);
});
