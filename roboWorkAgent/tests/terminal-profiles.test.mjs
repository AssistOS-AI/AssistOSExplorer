import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { resolveAlaInstallation } from '../server/ala-installation.mjs';
import { RobotPaths } from '../server/robot-paths.mjs';
import { CODING_AGENT_NAMES } from '../server/coding-agents.mjs';
import { codingSessionInput, createTerminalProfiles, ensureTerminalStub, parseTerminalProfile, terminalProfileAccess } from '../server/terminal-profiles.mjs';
import { buildShellSandbox, buildTerminalLaunch, readTerminalDescriptor, shellArguments } from '../scripts/robot-shell.mjs';
import { prepareRobotShell } from '../server/robot-shell.mjs';
import { codingSessionInstructions } from '../server/coding-session-instructions.mjs';

const { buildInteractiveCommand } = await import(pathToFileURL(path.join(
    (await resolveAlaInstallation()).packageRoot, 'src/coding-agents/native-interactive.mjs')).href);

async function prepareReady(api, profile) {
    for (let attempt = 0; attempt < 100; attempt++) {
        try { return await api.prepare(profile); } catch (error) { if (error.code !== 'TERMINAL_PREPARING') throw error; }
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error('Terminal preparation did not finish');
}

const ADMIN = { ok: true, internal: false, canAdmin: true, principal: 'user:owner' };
const PROFILE = 'robot-a.default';

async function fixture(t, options = {}) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rw-terminal-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const paths = new RobotPaths({ robotsDir: path.join(root, 'robots'), dataDir: path.join(root, 'data'), workspaceRoot: path.join(root, 'workspace') });
    for (const directory of [path.join(paths.workspaceRoot, '.data'), path.join(paths.workspaceRoot, '.ploinky'),
        path.join(paths.robotsDir, 'robot-a', 'home'), paths.soul('robot-a'), path.join(paths.dataDir, 'tool-cache')]) {
        await fs.mkdir(directory, { recursive: true });
    }
    await fs.writeFile(path.join(paths.workspaceRoot, '.env'), 'test fixture only');
    await fs.writeFile(path.join(paths.robotsDir, 'robot-a', 'label'), '{}');
    const stub = await ensureTerminalStub(paths, 'robot-a');
    const calls = { tools: 0, runtime: 0, ala: 0, home: [], pulls: 0 };
    const robot = { id: 'robot-a', name: 'Robot A', codingAgents: ['opencode'] };
    const environment = { list: async () => [{ ref: 'repo/agent', key: 'YWdlbnQ', name: 'Agent', available: true, reason: '' }],
        require: async ref => ({ ref, image: 'image:fixture' }), prepare: async () => ({}) };
    const toolCache = { root: path.join(paths.dataDir, 'tool-cache'), prepareShellTools: async () => {
        calls.tools++; return { binPath: path.join(paths.dataDir, 'tool-cache/shell-selections/shell/bin') };
    } };
    const runtimeBundle = { prepare: async () => { calls.runtime++; return { ala: { entry: '/opt/ala/bin/ala.mjs' }, bwrap: { bin: '/opt/bwrap' } }; },
        prepareAla: async () => { calls.ala++; return { entry: '/opt/ala/bin/ala.mjs' }; } };
    const homeSessions = [], homeBindings = [];
    const sessionCatalogs = {
        capabilitiesFor: async () => ({ simultaneousViews: false }),
        presetsSessionId: async (alaRoot, agent) => { calls.catalog = alaRoot; return agent === 'claude'; },
        argumentsFor: async (_alaRoot, agent, { resume, sessionId }) => resume ? [`resume-${agent}`, resume] : ['--session-id', sessionId],
    };
    const api = createTerminalProfiles({ ...options, paths, toolCache, runtimeBundle, environment, sessionCatalogs,
        robots: { require: async id => { if (id !== robot.id) throw new Error('Unknown robot'); return robot; },
            status: async ({ robotIds }) => ({ robots: robotIds.map(id => ({ id, activeAgent: robot.activeAgent })) }) },
        homeOperation: async (...args) => args[1] === 'coding_sessions' ? (calls.home.push(args), calls.historyError ? Promise.reject(calls.historyError) : { sessions: homeSessions, bindings: homeBindings })
            : args[1] === 'coding_observation' ? (calls.home.push(args), { cursor: 0 })
            : args[1] === 'coding_agent_skill' ? (calls.home.push(args), { installed: args[2].codingAgent === 'claude' })
                : calls.home.push(args) });
    return { root, paths, stub, calls, api, environment, runtimeBundle, robot, homeSessions, homeBindings };
}

test('catalog and resolve are readonly, even before first preparation; compound environment identity is required', async t => {
    const f = await fixture(t);
    assert.deepEqual(await f.api.catalog(), { ok: true, profiles: [{ id: 'robot-a', label: 'Robot A' }], environments: [
        { key: 'default', label: 'RoboWork (default)', available: true, reason: '' },
        { key: 'YWdlbnQ', label: 'Agent', available: true, reason: '' },
    ] });
    assert.deepEqual(await f.api.resolve(PROFILE), { allowed: true, profile: { id: PROFILE, label: 'Robot A', home: { root: 'robots', path: 'robot-a/terminal' } } });
    assert.equal((await f.api.resolve('robot-a.YWdlbnQ')).allowed, true);
    for (const value of ['robot-a', 'robot-a.unknown', '../bad.default', 'robot-b.default', '', null, {}, 'robot-a.default.extra']) {
        assert.deepEqual(await f.api.resolve(value), { allowed: false });
    }
    assert.deepEqual(f.calls, { tools: 0, runtime: 0, ala: 0, home: [], pulls: 0 });
    assert.deepEqual(await fs.readdir(f.stub), []);
    await assert.rejects(fs.access(path.join(f.paths.dataDir, 'server-state')), { code: 'ENOENT' });
});

test('live resolution uses the real home without preparing images and refuses substituted homes', async t => {
    const f = await fixture(t);
    f.environment.list = f.environment.require = async () => { throw new Error('image access is forbidden'); };
    const request = async (body, access = ADMIN) => {
        const res = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
        await f.api.handle({ method: 'POST' }, res, new URL('/api/terminal-profiles/resolve', 'http://fixture'),
            { ...access, body: Buffer.from(JSON.stringify(body)) });
        return res;
    };
    const body = { version: 2, action: 'resolve', id: PROFILE, mode: 'live-agent' };
    assert.deepEqual((await request(body)).body, { allowed: true, profile: { id: PROFILE, label: 'Robot A',
        home: { root: 'robots', path: 'robot-a/home' } } });
    assert.equal((await request(body, { ...ADMIN, internal: true })).status, 403);
    assert.equal((await request(body, { ...ADMIN, canAdmin: false })).status, 403);
    assert.equal((await request({ ...body, extra: true })).status, 400);
    for (const id of ['robot-a.YWdlbnQ', 'robot-b.default', '../bad.default']) assert.deepEqual((await request({ ...body, id })).body, { allowed: false });
    await fs.rename(f.paths.home('robot-a'), f.paths.home('robot-a') + '-saved');
    await fs.symlink(f.paths.home('robot-a') + '-saved', f.paths.home('robot-a'));
    assert.deepEqual((await request(body)).body, { allowed: false });
    assert.deepEqual(f.calls, { tools: 0, runtime: 0, ala: 0, home: [], pulls: 0 });
    assert.deepEqual(await fs.readdir(f.stub), []);
});

test('prepare confines home writes, records only protected metadata and deduplicates simultaneous requests', async t => {
    const f = await fixture(t);
    const answers = await Promise.all([f.api.prepare(PROFILE), f.api.prepare(PROFILE)]);
    assert.deepEqual(answers[0], { ok: true, id: PROFILE, label: 'Robot A', root: '.data/robots/robot-a/terminal' });
    assert.deepEqual(answers[0], answers[1]);
    assert.equal(f.calls.tools, 1); assert.equal(f.calls.runtime, 0); assert.equal(f.calls.ala, 1);
    assert.equal(f.calls.home.length, 1); assert.deepEqual(f.calls.home[0].slice(0, 2), ['robot-a', 'shell']);
    assert.deepEqual(await fs.readdir(f.stub), []);
    const file = path.join(f.paths.dataDir, 'server-state/terminal', PROFILE + '.json');
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    const descriptor = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.doesNotMatch(JSON.stringify(descriptor), /PLOINKY_|TOKEN|SECRET/u);
    const loaded = await readTerminalDescriptor(f.paths, PROFILE, f.stub, f.stub);
    assert.equal(loaded.descriptor.cwd, null);
    assert.equal((await readTerminalDescriptor(f.paths, PROFILE, f.stub, f.paths.workspaceRoot)).descriptor.cwd, f.paths.workspaceRoot);
    await assert.rejects(readTerminalDescriptor(f.paths, PROFILE, f.root, f.root));
    const saved = f.stub + '-saved';
    await fs.rename(f.stub, saved); await fs.mkdir(f.stub);
    await assert.rejects(readTerminalDescriptor(f.paths, PROFILE, f.stub, f.stub), { code: 'PROFILE_REFUSED' });
});

test('descriptor accepts only an exact owned stub identity through a canonical Router mount alias', async t => {
    const f = await fixture(t);
    await f.api.prepare(PROFILE);
    const alias = path.join(f.root, 'router-home');
    await fs.mkdir(alias);
    const selectedStat = await fs.lstat(f.stub);
    const originalLstat = fs.lstat.bind(fs);
    let aliasedStat = selectedStat;
    t.mock.method(fs, 'lstat', async (...args) => args[0] === alias ? aliasedStat : originalLstat(...args));
    // A bind mount preserves dev/ino while realpath retains its own canonical path.
    assert.notEqual(await fs.realpath(alias), f.stub);
    const loaded = await readTerminalDescriptor(f.paths, PROFILE, alias, alias);
    assert.equal(loaded.descriptor.cwd, null);
    assert.equal((await readTerminalDescriptor(f.paths, PROFILE, alias, f.paths.workspaceRoot)).descriptor.cwd, f.paths.workspaceRoot);
    const project = path.join(f.paths.workspaceRoot, 'project');
    await fs.mkdir(project);
    const clicked = await readTerminalDescriptor(f.paths, PROFILE, alias, project);
    assert.equal(clicked.descriptor.cwd, project);
    for (const mismatch of [{ dev: selectedStat.dev + 1 }, { ino: selectedStat.ino + 1 }, { uid: selectedStat.uid + 1 },
        { isDirectory: () => false }, { isSymbolicLink: () => true }]) {
        aliasedStat = Object.assign(Object.create(selectedStat), mismatch);
        await assert.rejects(readTerminalDescriptor(f.paths, PROFILE, alias, alias));
    }
    aliasedStat = selectedStat;
    const link = path.join(f.root, 'linked-home');
    await fs.symlink(f.stub, link);
    await assert.rejects(readTerminalDescriptor(f.paths, PROFILE, link, link));
    const otherDirectory = path.join(f.root, 'other-home');
    await fs.mkdir(otherDirectory);
    await assert.rejects(readTerminalDescriptor(f.paths, PROFILE, otherDirectory, otherDirectory));
});

test('default terminal preparation never builds static Bubblewrap while selected Environments still require it', async t => {
    const f = await fixture(t);
    let staticCalls = 0;
    f.runtimeBundle.prepare = async () => { staticCalls++; throw new Error('Static preparation unavailable'); };
    await f.api.prepare(PROFILE);
    const { descriptor } = await readTerminalDescriptor(f.paths, PROFILE, f.stub, f.stub);
    assert.equal(descriptor.bwrap, '/usr/bin/bwrap');
    assert.equal(descriptor.alaEntry, '/opt/ala/bin/ala.mjs');
    assert.equal(f.calls.ala, 1); assert.equal(staticCalls, 0);
    await assert.rejects(prepareReady(f.api, 'robot-a.YWdlbnQ'), /Static preparation unavailable/u);
    assert.equal(staticCalls, 1);
    await assert.rejects(fs.access(path.join(f.paths.dataDir, 'server-state', 'terminal', 'robot-a.YWdlbnQ.json')), { code: 'ENOENT' });
});

test('resolve and prepare refuse substituted stub paths and unexpected files', async t => {
    const f = await fixture(t);
    await f.api.prepare(PROFILE);
    await fs.writeFile(path.join(f.stub, 'not-empty'), 'fixture');
    assert.deepEqual(await f.api.resolve(PROFILE), { allowed: false });
    await assert.rejects(f.api.prepare(PROFILE), { code: 'UNSAFE_STORAGE' });
    await assert.rejects(readTerminalDescriptor(f.paths, PROFILE, f.stub, f.stub), { code: 'UNSAFE_STORAGE' });
    await fs.rm(path.join(f.stub, 'not-empty'));
    await fs.rename(f.stub, f.stub + '-saved');
    await fs.symlink(f.stub + '-saved', f.stub);
    assert.deepEqual(await f.api.resolve(PROFILE), { allowed: false });
    await assert.rejects(f.api.prepare(PROFILE), { code: 'UNSAFE_STORAGE' });
});

test('terminal routes refuse every non-administrator context before any effect', async t => {
    const f = await fixture(t);
    for (const access of [undefined, {}, { ...ADMIN, internal: true }, { ...ADMIN, canAdmin: false },
        { ...ADMIN, principal: 'agent:controller' }, { ...ADMIN, principal: 'user:' }, { ...ADMIN, canAdmin: 'true' }]) {
        assert.equal(terminalProfileAccess(access).ok, false);
        for (const [method, pathname] of [['GET', '/api/terminal-profiles'], ['POST', '/api/terminal-profiles/resolve'], ['POST', `/api/terminal-profiles/${PROFILE}/prepare`]]) {
            const res = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
            await f.api.handle({ method }, res, new URL(pathname, 'http://fixture'), access);
            assert.equal(res.status, 403); assert.equal(res.body.ok, false);
        }
    }
    assert.equal(f.calls.tools, 0);
    const res = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
    await f.api.handle({ method: 'POST' }, res, new URL('/api/terminal-profiles/resolve', 'http://fixture'),
        { ...ADMIN, body: Buffer.from(JSON.stringify({ version: 1, id: PROFILE })) });
    assert.equal(res.status, 200); assert.equal(res.body.allowed, true);
    await f.api.handle({ method: 'POST' }, res, new URL(`/api/terminal-profiles/${PROFILE}/prepare`, 'http://fixture'),
        { ...ADMIN, body: Buffer.from('{"unexpected":true}') });
    assert.equal(res.status, 400); assert.equal(f.calls.tools, 0);
});

test('default launch uses private pasta with no forwarding, inherited TTY and no service credentials', async t => {
    const f = await fixture(t);
    await f.api.prepare(PROFILE);
    const { descriptor } = await readTerminalDescriptor(f.paths, PROFILE, f.stub, f.stub);
    const launch = await buildTerminalLaunch(descriptor, f.paths);
    assert.equal(launch.command, 'pasta'); assert.equal(launch.options.detached, false); assert.equal(launch.options.stdio, 'inherit');
    assert.deepEqual(launch.args.slice(0, 14), ['--netns-only', '--runas', '0:0', '--config-net', '--no-map-gw', '-t', 'none', '-u', 'none', '-T', 'none', '-U', 'none', '--']);
    assert.ok(!Object.keys(launch.options.env).some(key => /PLOINKY_|TOKEN|SECRET|NODE_OPTIONS/u.test(key)));
    const wrapper = await fs.readFile(path.join(launch.directory, 'launch.sh'), 'utf8');
    assert.match(wrapper, /exec unshare|exec .*robot-shell.mjs/u);
    assert.doesNotMatch(wrapper, /PROMPT_COMMAND/u);
    await fs.rm(launch.directory, { recursive: true, force: true });
});

test('shell sandbox requires private proc, one layer, own home, service mounts only and newSession false before profile evaluation', async t => {
    const f = await fixture(t);
    await f.api.prepare(PROFILE);
    const { descriptor } = await readTerminalDescriptor(f.paths, PROFILE, f.stub, f.stub);
    let options;
    const previous = process.env.ALA_SANDBOX_HOME;
    t.after(() => { if (previous === undefined) delete process.env.ALA_SANDBOX_HOME; else process.env.ALA_SANDBOX_HOME = previous; });
    const launch = await buildShellSandbox(descriptor, { loadSandbox: async () => {
        assert.equal(process.env.ALA_SANDBOX_HOME, '/home/robot-a');
        return { canMountPrivateProc: () => true, buildSandboxArgs: input => { options = input; return ['--clearenv', '--', '/bin/bash', '--login', '-i']; } };
    } });
    assert.equal(options.newSession, false); assert.equal(options.privateProc, true);
    assert.equal(options.home, f.paths.home('robot-a')); assert.equal(options.chdir, '/home/robot-a');
    // The workspace is shown read-only at its canonical path with its private entries masked; the home has no `.roboteam` to mask.
    assert.deepEqual(options.ignoredPaths, ['.data', '.env', '.ploinky'].map(name => path.join(f.paths.workspaceRoot, name)));
    assert.deepEqual(options.folders, [{ source: f.paths.workspaceRoot },
        { source: descriptor.cacheRoot, target: descriptor.cacheRoot },
        { source: f.paths.soul('robot-a'), target: '/workspace/roboteam-soul' }]);
    assert.ok(launch.args.indexOf('--setenv') < launch.args.indexOf('--'));
    assert.ok(launch.args.includes('ROBOWORK_MANAGED_PROMPT'));
    await assert.rejects(buildShellSandbox(descriptor, { loadSandbox: async () => ({ canMountPrivateProc: () => false }) }), { code: 'SANDBOX_UNAVAILABLE' });
});

test('shell sandbox in a project folder grants that folder writable and the workspace read-only with its masks, never a sibling by name', async t => {
    const f = await fixture(t);
    await f.api.prepare(PROFILE);
    const project = path.join(f.paths.workspaceRoot, 'project'), sibling = path.join(f.paths.workspaceRoot, 'sibling');
    await fs.mkdir(project); await fs.mkdir(sibling);
    const { descriptor } = await readTerminalDescriptor(f.paths, PROFILE, f.stub, project);
    assert.equal(descriptor.cwd, project);
    const previous = process.env.ALA_SANDBOX_HOME;
    t.after(() => { if (previous === undefined) delete process.env.ALA_SANDBOX_HOME; else process.env.ALA_SANDBOX_HOME = previous; });
    let options;
    let pinned;
    const launch = await buildShellSandbox(descriptor, { loadSandbox: async () => ({ canMountPrivateProc: () => true,
        pinDirectory: (source, identity) => { pinned = { source, identity }; return { fd: 42 }; },
        buildSandboxArgs: input => { options = input; return ['--', '/bin/bash']; } }) });
    assert.equal(options.workspace, project); assert.equal(options.chdir, project);
    assert.deepEqual(options.folders.map(folder => folder.target ?? folder.source), [f.paths.workspaceRoot, descriptor.cacheRoot, '/workspace/roboteam-soul']);
    assert.equal(options.folders.some(folder => folder.source === sibling), false);
    // The root is a plain read-only folder: only an export may overlay it, and the workspace itself never is one.
    assert.deepEqual(options.folders[0], { source: f.paths.workspaceRoot });
    // Private project data is hidden as in a run, and the mask target exists before ALA is asked to mask it.
    assert.deepEqual(options.ignoredPaths, [path.join(project, '.roboteam'), ...['.data', '.env', '.ploinky'].map(name => path.join(f.paths.workspaceRoot, name))]);
    assert.equal((await fs.stat(path.join(project, '.roboteam'))).isDirectory(), true);
    // The folder is bound through a descriptor opened against the identity checked by the outer process.
    const stat = await fs.lstat(project, { bigint: true });
    assert.deepEqual(pinned, { source: project, identity: `${stat.dev}:${stat.ino}` });
    assert.equal(descriptor.cwdIdentity, pinned.identity);
    assert.equal(options.workspaceFd, 42);
    assert.deepEqual(launch.options.stdio, ['inherit', 'inherit', 'inherit', 42]);
});

test('inside a container the terminal sandbox receives the root and .roboteam only, from the view the outer process computed', async t => {
    const f = await fixture(t);
    await prepareReady(f.api, 'robot-a.YWdlbnQ');
    const project = path.join(f.paths.workspaceRoot, 'project');
    await fs.mkdir(project);
    const { descriptor } = await readTerminalDescriptor(f.paths, 'robot-a.YWdlbnQ', f.stub, project);
    // The view is carried in the descriptor, and the container receives it from the outer process.
    assert.deepEqual(descriptor.workspaceView, await f.paths.workspaceView('robot-a'));
    const previous = process.env.ALA_SANDBOX_HOME;
    t.after(() => { if (previous === undefined) delete process.env.ALA_SANDBOX_HOME; else process.env.ALA_SANDBOX_HOME = previous; });
    let options;
    // In the container `.env` is already a character device, so the view is taken as given and never computed again.
    const inner = { ...descriptor, innerEnvironment: true, alaEntry: '/opt/robowork-ala/bin/ala.mjs', bwrap: '/opt/robowork-bwrap',
        workspaceView: { ...descriptor.workspaceView, masks: [...descriptor.workspaceView.masks, { path: '/dev/null/device', directory: false }] } };
    await buildShellSandbox(inner, { loadSandbox: async () => ({ canMountPrivateProc: () => true, pinDirectory: () => ({ fd: 42 }),
        buildSandboxArgs: input => { options = input; return ['--', '/bin/bash']; } }) });
    assert.deepEqual(options.ignoredPaths, [path.join(project, '.roboteam')]);
    assert.deepEqual(options.folders[0], { source: f.paths.workspaceRoot });
    let launchOptions;
    await buildTerminalLaunch(descriptor, f.paths, { environment: { require: f.environment.require, buildLaunch: async input => { launchOptions = input; return { command: 'podman', args: ['run', '-it'], options: {} }; } } });
    assert.deepEqual(launchOptions.workspace, descriptor.workspaceView);
    assert.deepEqual(JSON.parse(launchOptions.args[1]).workspaceView, descriptor.workspaceView);
    assert.equal(JSON.parse(launchOptions.args[1]).innerEnvironment, true);
});

test('a terminal without a workspace view does not start, and a view that cannot be shown refuses the descriptor', async t => {
    const f = await fixture(t);
    await f.api.prepare(PROFILE);
    const { descriptor } = await readTerminalDescriptor(f.paths, PROFILE, f.stub, f.stub);
    const previous = process.env.ALA_SANDBOX_HOME;
    t.after(() => { if (previous === undefined) delete process.env.ALA_SANDBOX_HOME; else process.env.ALA_SANDBOX_HOME = previous; });
    const sandbox = { loadSandbox: async () => ({ canMountPrivateProc: () => true, buildSandboxArgs: () => { throw new Error('unreachable'); } }) };
    for (const workspaceView of [undefined, null, {}, { root: '/x', masks: [] }]) {
        await assert.rejects(buildShellSandbox({ ...descriptor, workspaceView }, sandbox), { code: 'WORKSPACE_UNAVAILABLE' });
    }
    await assert.rejects(buildTerminalLaunch({ ...descriptor, environment: 'repo/agent', workspaceView: undefined }, f.paths,
        { environment: new (await import('../server/environment.mjs')).EnvironmentManager({ loadMarketplace: async () => ({ agents: [] }) }) }), { code: 'ENVIRONMENT_UNAVAILABLE' });
    await fs.rm(path.join(f.paths.workspaceRoot, '.env'));
    assert.equal(spawnSync('mkfifo', [path.join(f.paths.workspaceRoot, '.env')]).status, 0);
    await assert.rejects(readTerminalDescriptor(f.paths, PROFILE, f.stub, f.stub), { code: 'WORKSPACE_UNAVAILABLE' });
});

test('terminal in a real ALA sandbox module refuses a swapped folder and masks through the descriptor', async t => {
    const f = await fixture(t);
    await f.api.prepare(PROFILE);
    const project = path.join(f.paths.workspaceRoot, 'project'), sibling = path.join(f.paths.workspaceRoot, 'sibling');
    await fs.mkdir(project); await fs.mkdir(sibling);
    const { descriptor } = await readTerminalDescriptor(f.paths, PROFILE, f.stub, project);
    const { packageRoot } = await resolveAlaInstallation();
    const sandbox = { ...await import(pathToFileURL(path.join(packageRoot, 'src/coding-agents/sandbox.mjs')).href),
        ...await import(pathToFileURL(path.join(packageRoot, 'src/coding-agents/native-session.mjs')).href) };
    await fs.rename(project, `${project}-moved`); await fs.symlink(sibling, project);
    await assert.rejects(buildShellSandbox(descriptor, { loadSandbox: async () => ({ ...sandbox, canMountPrivateProc: () => true }) }), { exitCode: 78 });
    await assert.rejects(fs.lstat(path.join(sibling, '.roboteam')), { code: 'ENOENT' });
});

test('a terminal cannot start inside private project data', async t => {
    const f = await fixture(t);
    await f.api.prepare(PROFILE);
    const inside = path.join(f.paths.workspaceRoot, 'project', '.roboteam', 'sessions');
    await fs.mkdir(inside, { recursive: true });
    for (const directory of [inside, path.dirname(inside)]) await assert.rejects(readTerminalDescriptor(f.paths, PROFILE, f.stub, directory), { code: 'CWD_REFUSED', message: /private project data/u });
});

test('an environment terminal in a project folder starts with the identity recorded for that folder', async t => {
    const f = await fixture(t);
    await prepareReady(f.api, 'robot-a.YWdlbnQ');
    const project = path.join(f.paths.workspaceRoot, 'project');
    await fs.mkdir(project);
    const { descriptor } = await readTerminalDescriptor(f.paths, 'robot-a.YWdlbnQ', f.stub, project);
    let options;
    await buildTerminalLaunch(descriptor, f.paths, { environment: { require: f.environment.require, buildLaunch: async input => { options = input; return { command: 'podman', args: ['run', '-it'], options: {} }; } } });
    const stat = await fs.lstat(project, { bigint: true });
    assert.equal(options.cwdIdentity, `${stat.dev}:${stat.ino}`);
    assert.equal(JSON.parse(options.args[1]).cwdIdentity, `${stat.dev}:${stat.ino}`);
});

test('environment terminal creates an interactive new image launch and never executes in a live agent', async t => {
    const f = await fixture(t);
    await prepareReady(f.api, 'robot-a.YWdlbnQ');
    const { descriptor } = await readTerminalDescriptor(f.paths, 'robot-a.YWdlbnQ', f.stub, f.stub);
    let options;
    const environment = { require: f.environment.require, buildLaunch: async input => { options = input; return { command: 'podman', args: ['run', '-it'], options: {} }; } };
    const launch = await buildTerminalLaunch(descriptor, f.paths, { environment });
    assert.equal(options.environment, 'repo/agent'); assert.equal(options.tty, true); assert.equal(options.home, f.paths.home('robot-a'));
    assert.equal(options.cwd, null); assert.deepEqual(options.env, {});
    assert.equal(options.args[0], '--inner'); assert.equal(JSON.parse(options.args[1]).cwd, null);
    assert.equal(launch.options.stdio, 'inherit'); assert.equal(launch.options.detached, false);
    assert.ok(!launch.args.includes('exec'));
});

test('hook no-ops in plain shells and gate cannot leave an outer prompt', async () => {
    const hook = new URL('../scripts/webtty-env.sh', import.meta.url).pathname;
    const gate = await fs.readFile(new URL('../scripts/robot-shell-gate.sh', import.meta.url), 'utf8');
    for (const provider of ['', 'roboWorkAgent', 'otherAgent']) {
        assert.equal(execFileSync('/bin/sh', ['-c', '. "$1"; printf plain', 'test', hook], {
            env: { PATH: '/usr/bin:/bin', PLOINKY_WEBTTY_PROFILE_PROVIDER: provider }, encoding: 'utf8',
        }), 'plain');
    }
    assert.match(gate, /exec \/usr\/bin\/env node/u); assert.doesNotMatch(gate, /PROMPT_COMMAND/u);
    for (const value of ['abc.default', 'abc.YWdlbnQ']) assert.doesNotThrow(() => parseTerminalProfile(value));
    for (const value of ['ab.default', 'abc', 'abc.default.extra', 'abc.$(bad)', '../abc.default']) assert.throws(() => parseTerminalProfile(value));
});

test('robot login profiles restore identity after the image system profile resets USER and LOGNAME', async t => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rw-terminal-identity-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const home = path.join(root, 'robot-a');
    const project = path.join(root, 'project');
    const binPath = path.join(root, 'tools', 'bin');
    for (const directory of [home, project, binPath]) await fs.mkdir(directory, { recursive: true });
    for (const name of ['codex', 'opencode', 'pi', 'claude']) {
        await fs.writeFile(path.join(binPath, name), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    }
    await prepareRobotShell(home, { binPath, cacheRoot: path.join(root, 'tools') });
    // The runtime image's /etc/profile derives these from id -un, which is root.
    const systemProfile = path.join(root, 'system-profile');
    await fs.writeFile(systemProfile, 'USER=root\nLOGNAME=$USER\nexport USER LOGNAME\n');
    const previousHome = path.join(root, 'previous-home');
    await fs.mkdir(previousHome);
    for (const { directory, selectedHome, shellHome, expectedDirectory } of [
        { directory: home, selectedHome: home, expectedDirectory: home },
        { directory: project, selectedHome: home, expectedDirectory: project },
        { directory: previousHome, selectedHome: previousHome, shellHome: home, expectedDirectory: home },
    ]) {
        const result = spawnSync('/bin/bash', ['--noprofile', '--norc', '-c',
            '. "$1"; printf "%s:%s\\n" "$USER" "$LOGNAME"; . "$2"; '
            + 'printf "%s\\n" "$USER" "$LOGNAME" "$HOME" "$PWD"; '
            + 'for cli in codex opencode pi claude; do command -v "$cli" || exit 1; done',
            'login-fixture', systemProfile, path.join(home, shellHome ? '.roboteam-env.sh' : '.bash_profile')], {
            cwd: directory, env: { PATH: '/usr/bin:/bin', HOME: selectedHome, USER: 'robot-a', LOGNAME: 'robot-a',
                ...(shellHome ? { ROBOTEAM_SHELL_HOME: shellHome } : {}) }, encoding: 'utf8',
        });
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(result.stdout.trim().split('\n'), ['root:root', 'robot-a', 'robot-a', home, expectedDirectory,
            ...['codex', 'opencode', 'pi', 'claude'].map(name => path.join(binPath, name))]);
    }
});

test('outer profile Bash leaves its empty stub unchanged on exit and failed gate while plain shells retain history', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rw-terminal-history-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const hook = new URL('../scripts/webtty-env.sh', import.meta.url).pathname;
    const cases = [
        { provider: 'roboWorkAgent', id: PROFILE, command: 'exit 0', status: 0, history: false },
        { provider: 'roboWorkAgent', id: PROFILE, command: "exec /bin/sh -c 'exit 124'", status: 124, history: false },
        { provider: '', id: '', command: 'exit 0', status: 0, history: true },
        { provider: 'otherAgent', id: PROFILE, command: 'exit 0', status: 0, history: true },
        { provider: 'roboWorkAgent', id: '', command: 'exit 0', status: 0, history: true },
    ];
    for (const [index, entry] of cases.entries()) {
        const home = path.join(root, String(index));
        await fs.mkdir(home);
        const result = spawnSync('/bin/bash', ['--noprofile', '--norc', '-p', '-c',
            '. "$1"; /bin/bash --noprofile --norc -i', 'wrapper', hook], {
            env: { PATH: '/usr/bin:/bin', HOME: home, PLOINKY_WEBTTY_PROFILE_PROVIDER: entry.provider,
                PLOINKY_WEBTTY_PROFILE_ID: entry.id },
            input: `printf history-probe\\n\n${entry.command}\n`, encoding: 'utf8',
        });
        assert.ifError(result.error);
        assert.equal(result.status, entry.status, result.stderr);
        const files = await fs.readdir(home);
        assert.deepEqual(files, entry.history ? ['.bash_history'] : []);
        if (entry.history) assert.match(await fs.readFile(path.join(home, '.bash_history'), 'utf8'), /history-probe/u);
    }
});

test('cached download failures can resolve and launch a selected terminal while other reasons stay refused', async t => {
    const f = await fixture(t);
    const { EnvironmentManager } = await import('../server/environment.mjs');
    let failing = true, pulls = 0;
    let manifest = { container: 'image:terminal' };
    const environment = new EnvironmentManager({
        loadMarketplace: async () => ({ agents: [{ repo: 'repo', name: 'agent', active: true, enableMode: 'global', manifestPath: '/manifest.json' }] }),
        readManifest: async () => manifest, imageExists: async () => false,
        ensureImage: async () => { pulls++; if (failing) throw new Error('download failed'); return {}; },
    });
    for (const name of ['list', 'require', 'prepare', 'buildLaunch']) f.environment[name] = environment[name].bind(environment);
    await assert.rejects(environment.prepare('repo/agent'));
    const entry = (await environment.list())[0];
    const profile = `robot-a.${entry.key}`;
    assert.equal((await f.api.catalog()).environments.find(item => item.key === entry.key).available, false);
    assert.equal((await f.api.resolve(profile)).allowed, true);
    failing = false;
    await prepareReady(f.api, profile);
    assert.equal(pulls, 2, 'only selected terminal preparation retries the download');
    const { descriptor } = await readTerminalDescriptor(f.paths, profile, f.stub, f.stub);
    failing = false;
    assert.equal((await buildTerminalLaunch(descriptor, f.paths, { environment })).command, 'podman');
    assert.equal(pulls, 3, 'the selected terminal launch revalidates its image');
    for (const value of [{ container: 'image:{{VERSION}}' }, {}, null]) {
        manifest = value;
        environment.cached = null;
        assert.equal((await f.api.resolve(profile)).allowed, false);
        await assert.rejects(f.api.prepare(profile));
    }
    assert.equal(pulls, 3, 'nonretryable choices never download');
});

test('chosen terminal preparation returns retry immediately and default preparation remains usable', async t => {
    const f = await fixture(t); let release;
    f.runtimeBundle.prepare = () => new Promise(resolve => { release = resolve; });
    const started = performance.now();
    await assert.rejects(f.api.prepare('robot-a.YWdlbnQ'), { code: 'TERMINAL_PREPARING', statusCode: 409 });
    assert.ok(performance.now() - started < 500);
    await f.api.prepare(PROFILE);
    await assert.rejects(fs.access(path.join(f.paths.dataDir, 'server-state', 'terminal', 'robot-a.YWdlbnQ.json')), { code: 'ENOENT' });
    release({ ala: { entry: '/opt/ala/bin/ala.mjs' }, bwrap: { bin: '/opt/bwrap' } });
    const ready = await prepareReady(f.api, 'robot-a.YWdlbnQ');
    assert.equal(ready.ok, true); assert.equal(ready.id, 'robot-a.YWdlbnQ');
});

test('the real shell sandbox arguments bind robot-a home and never another robot home or the robots directory', async t => {
    const f = await fixture(t);
    const other = path.join(f.paths.robotsDir, 'robot-b', 'home');
    await fs.mkdir(other, { recursive: true });
    await f.api.prepare(PROFILE);
    const { descriptor } = await readTerminalDescriptor(f.paths, PROFILE, f.stub, f.stub);
    const previous = process.env.ALA_SANDBOX_HOME;
    t.after(() => { if (previous === undefined) delete process.env.ALA_SANDBOX_HOME; else process.env.ALA_SANDBOX_HOME = previous; });
    const { packageRoot } = await resolveAlaInstallation();
    const sandbox = { ...await import(pathToFileURL(path.join(packageRoot, 'src/coding-agents/sandbox.mjs')).href),
        ...await import(pathToFileURL(path.join(packageRoot, 'src/coding-agents/native-session.mjs')).href) };
    const launch = await buildShellSandbox(descriptor, { loadSandbox: async () => ({ ...sandbox, canMountPrivateProc: () => true }) });
    assert.ok(launch.args.includes(f.paths.home('robot-a')), 'the robot own home is bound');
    const sources = launch.args.flatMap((value, index) => ['--bind', '--ro-bind'].includes(value) ? [launch.args[index + 1]] : []);
    assert.deepEqual(sources.filter(source => source.startsWith(f.paths.dataDir) || source.startsWith(f.paths.robotsDir)).sort(),
        [f.paths.home('robot-a'), f.paths.home('robot-a'), f.paths.soul('robot-a'), path.join(f.paths.dataDir, 'tool-cache')].sort());
    assert.ok(!launch.args.some(value => value.includes('robot-b')), 'no argument names another robot');
});


test('selected Environment terminal overrides the image storage config before Podman discovery and launch', async t => {
    const f = await fixture(t);
    const previous = process.env.CONTAINERS_STORAGE_CONF;
    t.after(() => { if (previous === undefined) delete process.env.CONTAINERS_STORAGE_CONF; else process.env.CONTAINERS_STORAGE_CONF = previous; });
    process.env.CONTAINERS_STORAGE_CONF = '/opt/roboteam-runtime/storage.conf';
    const expected = path.join(f.paths.dataDir, 'server-state', 'podman-storage.conf');
    let required = false;
    const environment = {
        require: async ref => { assert.equal(process.env.CONTAINERS_STORAGE_CONF, expected); required = true; return { ref }; },
        buildLaunch: async () => { assert.equal(required, true); assert.equal(process.env.CONTAINERS_STORAGE_CONF, expected); return { command: 'podman', args: [], options: {} }; },
    };
    const launch = await buildTerminalLaunch({ id: 'robot-a', environment: 'repo/agent', cacheRoot: f.paths.dataDir,
        alaEntry: '/opt/ala/bin/ala.mjs', bwrap: '/usr/bin/bwrap' }, f.paths, { environment });
    assert.equal(launch.command, 'podman');
});

test('a coding agent profile names an agent of the robot, optionally a conversation, and keeps the shell profile unchanged', async t => {
    const f = await fixture(t);
    assert.deepEqual(parseTerminalProfile('robot-a.default.codex'), { id: 'robot-a', key: 'default', codingAgent: 'codex', resume: null, sessionId: null });
    assert.deepEqual(parseTerminalProfile(PROFILE), { id: 'robot-a', key: 'default', codingAgent: null, resume: null, sessionId: null });
    assert.deepEqual(parseTerminalProfile('robot-a.default.opencode.r-ses_1'), { id: 'robot-a', key: 'default', codingAgent: 'opencode', resume: 'ses_1', sessionId: null });
    assert.deepEqual(parseTerminalProfile('robot-a.default.claude.n-abc-1'), { id: 'robot-a', key: 'default', codingAgent: 'claude', resume: null, sessionId: 'abc-1' });
    for (const value of ['robot-a.default.bash', 'robot-a.default.codex.extra', 'robot-a.default.', 'robot-a.default.codex.r-',
        'robot-a.default.codex.x-1', 'robot-a.default.codex.r-1.more', 'robot-a.default.codex.r-a/b']) {
        assert.throws(() => parseTerminalProfile(value), { code: 'INVALID_INPUT' });
    }
    assert.equal((await f.api.resolve('robot-a.default.opencode')).allowed, true);
    assert.equal((await f.api.resolve('robot-a.default.opencode.r-ses_1')).allowed, true);
    // Every supported coding agent opens, even one the robot's own runs do not use.
    assert.equal((await f.api.resolve('robot-a.default.codex')).allowed, true);
    assert.deepEqual(await f.api.resolveLive('robot-a.default.opencode'), { allowed: false });
    assert.equal(f.calls.tools, 0);
});

test('a launch remains available when the optional history baseline is unavailable or too large', async t => {
    const f = await fixture(t);
    f.calls.historyError = new Error('History unavailable');
    const input = { robot: 'robot-a', codingAgent: 'opencode', directory: '', resume: null };
    assert.equal((await f.api.launch(input)).historyBefore, null);
    delete f.calls.historyError;
    f.homeSessions.push(...Array.from({ length: 1001 }, (_, index) => ({ id: `session-${index}` })));
    assert.equal((await f.api.launch(input)).historyBefore, null);
});

test('a coding session launch prepares a new or resumed conversation of an enabled agent of the robot', async t => {
    const f = await fixture(t);
    await fs.mkdir(path.join(f.paths.workspaceRoot, 'project'));
    f.robot.codingAgents = ['codex', 'claude'];
    const state = name => path.join(f.paths.dataDir, 'server-state/terminal', `${name}.json`);
    const fresh = await f.api.launch({ robot: 'robot a', codingAgent: 'codex', directory: 'project', resume: null });
    assert.deepEqual(fresh, { ok: true, profile: fresh.profile, robot: { id: 'robot-a', name: 'Robot A' }, codingAgent: 'codex', nativeSessionId: null, skill: false, historyBefore: [] });
    // A launch that names a role and ships its skill asks the home helper to install it.
    const skilled = await f.api.launch({ robot: 'robot-a', codingAgent: 'claude', directory: 'project', resume: null,
        skill: { name: 'supervised-session', text: '# Supervisor\n' } });
    assert.equal(skilled.skill, true);
    assert.deepEqual(f.calls.home.find(call => call[1] === 'coding_agent_skill'), ['robot-a', 'coding_agent_skill',
        { codingAgent: 'claude', name: 'supervised-session', text: '# Supervisor\n' }]);
    // An agent with no skill directory reports that the skill was not installed.
    const unskilled = await f.api.launch({ robot: 'robot-a', codingAgent: 'codex', directory: 'project', resume: null,
        skill: { name: 'supervised-session', text: '# Worker\n' } });
    assert.equal(unskilled.skill, false);
    const descriptor = JSON.parse(await fs.readFile(state(fresh.profile), 'utf8'));
    assert.equal(descriptor.codingAgent, 'codex'); assert.deepEqual(descriptor.codingAgentArgs, []);
    assert.equal(f.calls.catalog, '/opt/ala');
    const resumed = await f.api.launch({ robot: 'robot-a', codingAgent: 'codex', directory: 'project', resume: 'thread-1' });
    assert.match(resumed.profile, /^robot-a\.default\.codex\.p-[a-f0-9-]{36}$/u); assert.equal(resumed.nativeSessionId, 'thread-1');
    assert.deepEqual(JSON.parse(await fs.readFile(state(resumed.profile), 'utf8')).codingAgentArgs, ['resume-codex', 'thread-1']);
    // An agent that accepts an identifier chosen in advance gets one, so the caller knows its native session.
    const preset = await f.api.launch({ robot: 'robot-a', codingAgent: 'claude', directory: 'project', resume: null });
    assert.match(preset.nativeSessionId, /^[0-9a-f-]{36}$/u);
    assert.match(preset.profile, /^robot-a\.default\.claude\.p-[a-f0-9-]{36}$/u);
    assert.deepEqual(JSON.parse(await fs.readFile(state(preset.profile), 'utf8')).codingAgentArgs, ['--session-id', preset.nativeSessionId]);
    assert.match((await f.api.launch({ robot: 'robot-a', codingAgent: 'opencode', directory: 'project', resume: null })).profile, /^robot-a\.default\.opencode\.p-/u);
    await assert.rejects(f.api.launch({ robot: 'robot-a', codingAgent: 'vim', directory: 'project', resume: null }), { code: 'UNKNOWN_CODING_AGENT', statusCode: 404 });
    await assert.rejects(f.api.launch({ robot: 'nobody', codingAgent: 'codex', directory: 'project', resume: null }), { code: 'UNKNOWN_ROBOT', statusCode: 404 });
    // The root is admitted, while private state and missing folders remain refused.
    assert.match((await f.api.launch({ robot: 'robot-a', codingAgent: 'codex', directory: '', resume: null })).profile, /^robot-a\.default\.codex\.p-/u);
    await f.api.sessionHistory({ robot: 'robot-a', codingAgent: 'codex', directory: '' });
    for (const directory of [ '.data', 'missing']) {
        await assert.rejects(f.api.launch({ robot: 'robot-a', codingAgent: 'codex', directory, resume: null }), { code: 'CWD_REFUSED', statusCode: 409 });
    }
    // Without a robot name the robot named default is used.
    await assert.rejects(f.api.launch({ robot: null, codingAgent: 'codex', directory: 'project', resume: null }), error => error.code === 'UNKNOWN_ROBOT' && /default robot/u.test(error.message));
    f.robot.name = 'default';
    assert.match((await f.api.launch({ robot: null, codingAgent: 'codex', directory: 'project', resume: null })).profile, /^robot-a\.default\.codex\.p-/u);
    // Conversation descriptors older than a day are pruned on the next preparation; agent profiles stay.
    const old = Date.now() / 1000 - 2 * 24 * 3600;
    await fs.utimes(state(resumed.profile), old, old);
    await fs.utimes(state(fresh.profile), old, old);
    await f.api.launch({ robot: null, codingAgent: 'codex', directory: 'project', resume: null });
    await assert.rejects(fs.access(state(resumed.profile)), { code: 'ENOENT' });
    await assert.rejects(fs.access(state(fresh.profile)), { code: 'ENOENT' });
});

test('the coding session routes admit administrators with exact bodies and list robots, agents and history', async t => {
    const f = await fixture(t);
    const request = async (route, body, access = ADMIN) => {
        const res = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
        await f.api.handle({ method: 'POST' }, res, new URL(`/base-agent-additional-server/roboWorkAgent/3001/api/coding-sessions/${route}`, 'http://fixture'),
            { ...access, body: Buffer.from(JSON.stringify(body)) });
        return res;
    };
    assert.equal((await request('robots', {}, { ...ADMIN, canAdmin: false })).status, 403);
    assert.deepEqual((await request('robots', {})).body, { ok: true, robots: [{ id: 'robot-a', name: 'Robot A', default: false }], codingAgents: [...CODING_AGENT_NAMES] });
    f.robot.codingAgents = ['codex', 'opencode'];
    f.robot.activeAgent = 'opencode';
    assert.deepEqual((await request('agents', { robot: 'robot-a' })).body,
        { ok: true, robot: { id: 'robot-a', name: 'Robot A' }, active: 'opencode', codingAgents: [...CODING_AGENT_NAMES] });
    await fs.mkdir(path.join(f.paths.workspaceRoot, 'project'));
    f.homeSessions.push({ id: 'ses_1', title: 'Chat', createdAt: 1, updatedAt: 2 });
    const history = await request('history', { robot: 'robot-a', codingAgent: 'opencode', directory: 'project' });
    assert.deepEqual(history.body, { ok: true, robot: { id: 'robot-a', name: 'Robot A' }, codingAgent: 'opencode', sessions: f.homeSessions });
    // The robot home is read only by the confined home helper, for exactly that robot and folder.
    assert.deepEqual(f.calls.home.at(-1), ['robot-a', 'coding_sessions', { codingAgent: 'opencode', cwd: path.join(f.paths.workspaceRoot, 'project') }]);
    assert.equal((await request('history', { robot: 'robot-a', codingAgent: 'claude', directory: 'project' })).status, 200);
    assert.equal((await request('history', { robot: 'robot-a', codingAgent: 'vim', directory: 'project' })).status, 404);
    const launched = await request('launch', { robot: 'robot-a', codingAgent: 'opencode', directory: 'project', resume: 'ses_1' });
    assert.equal(launched.status, 200); assert.match(launched.body.profile, /^robot-a\.default\.opencode\.p-/u);
    for (const [route, body] of [['robots', { extra: 1 }], ['agents', {}], ['agents', { robot: 7 }],
        ['history', { robot: null, codingAgent: 'Codex!', directory: 'project' }], ['history', { robot: null, codingAgent: 'codex', directory: '../x' }],
        ['launch', { robot: null, codingAgent: 'codex', directory: 'project' }], ['launch', { robot: null, codingAgent: 'codex', directory: 'project', resume: '../x' }],
        ['launch', { robot: null, codingAgent: 'codex', directory: '/abs', resume: null }]]) {
        assert.equal((await request(route, body)).status, 400, `${route} ${JSON.stringify(body)}`);
    }
    assert.equal((await request('unknown', {})).status, 404);
});

test('a coding agent sandbox runs the agent through a login shell instead of an interactive shell', async t => {
    const f = await fixture(t);
    await f.api.prepare('robot-a.default.opencode');
    const { descriptor } = await readTerminalDescriptor(f.paths, 'robot-a.default.opencode', f.stub, f.stub);
    descriptor.systemPrompt = 'Additional instructions with a newline.\nNo initial turn.';
    const previous = process.env.ALA_SANDBOX_HOME;
    t.after(() => { if (previous === undefined) delete process.env.ALA_SANDBOX_HOME; else process.env.ALA_SANDBOX_HOME = previous; });
    let options;
    const launch = await buildShellSandbox(descriptor, { loadSandbox: async () => ({ buildInteractiveCommand, canMountPrivateProc: () => true,
        buildNativeSessionLaunch: input => { options = input; return { command: '/usr/bin/bwrap', args: ['--', input.binary], options: {} }; } }) });
    assert.equal(launch.args.includes('ROBOWORK_MANAGED_PROMPT'), false);
    const binary = path.join(descriptor.binPath, 'opencode');
    assert.equal(options.agent, 'opencode');
    assert.equal(options.binary, path.join(descriptor.binPath, 'opencode'));
    assert.match(options.loginShell, /\/bin\/(ba)?sh$/u);
    assert.throws(() => shellArguments('/bin/sh', descriptor), { code: 'PROFILE_REFUSED' });
    assert.deepEqual(options.nativeArgs, []);
    assert.equal(options.systemPrompt, descriptor.systemPrompt);
    assert.equal(options.nativeMcp, null);
    descriptor.controlDirectory = '/private/supervisor-channel';
    await buildShellSandbox(descriptor, { loadSandbox: async () => ({ canMountPrivateProc: () => true,
        buildNativeSessionLaunch: input => { options = input; return { command: '/usr/bin/bwrap', args: [], options: {} }; } }) });
    assert.equal(options.nativeMcp.name, 'robowork_worker');
    assert.deepEqual(options.nativeMcp.args, ['/run/robowork-worker/mcp.mjs']);
    assert.ok(options.folders.some(folder => folder.source === descriptor.controlDirectory && folder.target === '/run/robowork-worker'));

    assert.deepEqual(shellArguments('/bin/sh', descriptor, buildInteractiveCommand), ['-l', '-c', 'exec "$0" "$@"', ...buildInteractiveCommand({ agent: 'opencode', binary })]);
    assert.deepEqual(shellArguments('/bin/sh', { ...descriptor, codingAgentArgs: ['--resume', 'abc-1'] }, buildInteractiveCommand),
        ['-l', '-c', 'exec "$0" "$@"', ...buildInteractiveCommand({ agent: 'opencode', binary, args: ['--resume', 'abc-1'] })]);
    for (const codingAgentArgs of [['$(id)'], ['a b'], 'resume', Array(9).fill('x')]) {
        assert.throws(() => shellArguments('/bin/sh', { ...descriptor, codingAgentArgs }), { code: 'PROFILE_REFUSED' });
    }
    assert.deepEqual(shellArguments('/bin/bash', { ...descriptor, codingAgent: undefined }), ['--login', '-i']);
    assert.throws(() => shellArguments('/bin/bash', { ...descriptor, codingAgent: 'rm' }), { code: 'PROFILE_REFUSED' });
});

test('a coding terminal at the workspace root writes ordinary files while private state stays masked', async t => {
    const f = await fixture(t);
    const { packageRoot } = await resolveAlaInstallation();
    const sandbox = { ...await import(pathToFileURL(path.join(packageRoot, 'src/coding-agents/sandbox.mjs')).href),
        ...await import(pathToFileURL(path.join(packageRoot, 'src/coding-agents/native-session.mjs')).href) };
    const bwrap = sandbox.findBubblewrap();
    if (!sandbox.canMountPrivateProc(bwrap)) { t.skip('Bubblewrap private proc is unavailable'); return; }
    for (const name of ['.data', '.ploinky', '.ploinky-box', '.ploinky-box.old', '.roboteam']) {
        await fs.mkdir(path.join(f.paths.workspaceRoot, name), { recursive: true });
        await fs.writeFile(path.join(f.paths.workspaceRoot, name, 'private'), 'hidden');
    }
    await f.api.prepare('robot-a.default.pi');
    const { descriptor } = await readTerminalDescriptor(f.paths, 'robot-a.default.pi', f.stub, f.paths.workspaceRoot);
    descriptor.bwrap = bwrap;
    await fs.mkdir(descriptor.binPath, { recursive: true });
    await fs.writeFile(path.join(descriptor.binPath, 'pi'), `#!/bin/sh
set -eu
[ "$1" = --approve ]
printf written > root-result
for private in .data .ploinky .ploinky-box .ploinky-box.old .roboteam; do
    [ ! -e "$private/private" ]
    if touch "$private/new" 2>/dev/null; then exit 21; fi
done
[ ! -s .env ]
`, { mode: 0o700 });
    const previous = process.env.ALA_SANDBOX_HOME;
    t.after(() => { if (previous === undefined) delete process.env.ALA_SANDBOX_HOME; else process.env.ALA_SANDBOX_HOME = previous; });
    const launch = await buildShellSandbox(descriptor, { loadSandbox: async () => sandbox });
    const child = spawnSync(launch.command, launch.args, { ...launch.options, encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe', ...launch.options.stdio.slice(3)] });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(await fs.readFile(path.join(f.paths.workspaceRoot, 'root-result'), 'utf8'), 'written');
    assert.equal(await fs.readFile(path.join(f.paths.workspaceRoot, '.data/private'), 'utf8'), 'hidden');
    await assert.rejects(buildShellSandbox({ ...descriptor, workspaceView: { root: null, masks: [], writableSubmounts: [] } },
        { loadSandbox: async () => sandbox }), { code: 'WORKSPACE_UNAVAILABLE' });
});

test('an Environment root terminal has one pinned writable root mount and retains the private masks', async t => {
    const f = await fixture(t);
    const { EnvironmentManager } = await import('../server/environment.mjs');
    const environment = new EnvironmentManager();
    environment.prepare = async () => ({ image: 'fixture-image', imagePath: '/usr/bin:/bin' });
    const root = f.paths.workspaceRoot;
    const input = { environment: 'repo/agent', runId: 'root-terminal', robotId: 'robot-a', home: f.paths.home('robot-a'),
        cwd: root, cwdIdentity: await f.paths.identity(root, 'cwd'), workspace: await f.paths.workspaceView('robot-a'),
        toolCache: path.join(f.paths.dataDir, 'tool-cache'), ala: { source: '/fixture/ala', target: '/opt/ala', entry: '/opt/ala/bin/ala.mjs' },
        bwrap: { source: '/fixture/bwrap', target: '/opt/bwrap' }, tty: true };
    const launch = await environment.buildLaunch(input);
    t.after(() => launch.release());
    const volumes = launch.args.flatMap((value, i) => value === '--volume' ? [launch.args[i + 1]] : []);
    const roots = volumes.filter(value => value.split(':')[1] === root);
    assert.equal(roots.length, 1);
    assert.ok(roots[0].startsWith(`/proc/${process.pid}/fd/`));
    assert.ok(roots[0].endsWith(':rw'));
    assert.ok(launch.args.includes(`${root}/.data:ro,size=64k,mode=0555,nosuid,nodev,noexec,notmpcopyup`));
    assert.ok(volumes.includes(`/dev/null:${root}/.env:ro`));
    await assert.rejects(environment.buildLaunch({ ...input, tty: false }), /mask overlaps/);
});


test('systemPrompt is bounded text and the session API has no role field', () => {
    const body = { robot: null, codingAgent: 'pi', directory: '', resume: null };
    for (const systemPrompt of [null, '', 'Use the project skill.\nDo not start a turn.']) {
        assert.ok(codingSessionInput('launch', { ...body, systemPrompt }));
    }
    for (const systemPrompt of [{}, 1, 'a\0b', 'é'.repeat(8193)]) {
        assert.equal(codingSessionInput('launch', { ...body, systemPrompt }), null);
    }
    assert.equal(codingSessionInput('launch', { ...body, role: 'supervisor' }), null);
});

test('same-robot instruction launches have separate immutable descriptors, including resume', async t => {
    const f = await fixture(t);
    const launch = systemPrompt => f.api.launch({ robot: 'robot-a', codingAgent: 'codex', directory: '',
        resume: 'native-session-1', systemPrompt });
    const [a, b] = await Promise.all([launch('Review the work.'), launch('Implement the work.')]);
    assert.notEqual(a.profile, b.profile);
    assert.match(a.profile, /\.p-/u);
    const read = async profile => JSON.parse(await fs.readFile(path.join(f.paths.dataDir,
        'server-state/terminal', profile + '.json'), 'utf8'));
    for (const [record, prompt] of [[a, 'Review the work.'], [b, 'Implement the work.']]) {
        const before = await read(record.profile);
        assert.equal(before.systemPrompt, codingSessionInstructions({ workspaceRoot: f.paths.workspaceRoot, directory: '', systemPrompt: prompt }));
        assert.deepEqual(before.codingAgentArgs, ['resume-codex', 'native-session-1']);
        await f.api.prepare(record.profile);
        assert.deepEqual(await read(record.profile), before);
        assert.equal('systemPrompt' in record, false, 'launch response does not expose instructions');
    }
    const normal = await f.api.launch({ robot: 'robot-a', codingAgent: 'codex', directory: '', resume: null });
    assert.equal((await read(normal.profile)).systemPrompt, codingSessionInstructions({ workspaceRoot: f.paths.workspaceRoot, directory: '' }));
    assert.match((await read(normal.profile)).observationId, /^[a-f0-9-]{36}$/u);
});

test('all coding agents receive workspace link instructions on both new and resumed launches', async t => {
    const f = await fixture(t);
    await fs.mkdir(path.join(f.paths.workspaceRoot, 'My Project'));
    for (const codingAgent of CODING_AGENT_NAMES) {
        for (const resume of [null, 'saved-session']) {
            const result = await f.api.launch({ robot: 'robot-a', codingAgent, directory: 'My Project', resume,
                systemPrompt: 'Keep the supervisor role and its worker tools.' });
            const record = JSON.parse(await fs.readFile(path.join(f.paths.dataDir, 'server-state/terminal', result.profile + '.json'), 'utf8'));
            assert.ok(record.systemPrompt.startsWith('Keep the supervisor role and its worker tools.\n\n'));
            assert.match(record.systemPrompt, /Session working folder .*"My Project"/);
            assert.match(record.systemPrompt, /\[path\/to\/file.ext\]\(\/workspace-files\/path\/to\/file.ext\)/);
            assert.match(record.systemPrompt, /\[path\/to\/folder\/\]\(\/#file-exp\/path\/to\/folder\)/);
            if (resume) assert.deepEqual(record.codingAgentArgs, [`resume-${codingAgent}`, resume]);
        }
    }
});

test('persistent index routes are administrator-only and reuse history associations', async t => {
    const f = await fixture(t);
    f.homeSessions.push({ id: 'ses_index', title: 'Indexed conversation' });
    await fs.mkdir(path.join(f.paths.workspaceRoot, 'project'));
    const request = async (route, body, access = ADMIN) => {
        const res = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
        await f.api.handle({ method: 'POST' }, res, new URL(`/base-agent-additional-server/roboWorkAgent/3001/api/coding-sessions/${route}`, 'http://fixture'),
            { ...access, body: Buffer.from(JSON.stringify(body)) });
        return res;
    };
    assert.equal((await request('sync-history', { robot: 'robot-a', codingAgent: 'opencode', directory: 'project' })).status, 200);
    assert.equal(f.calls.home.at(-1)[2].all, true);
    assert.equal((await request('sync-history', { robot: 'robot-a', codingAgent: 'opencode', directory: 'project' }, { ...ADMIN, canAdmin: false })).status, 403);
    await f.api.sessionHistory({ robot: 'robot-a', codingAgent: 'opencode', directory: 'project' });
    const listed = await request('index', { directory: 'project' });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.sessions[0].robotId, 'robot-a');
    assert.equal(listed.body.sessions[0].codingAgent, 'opencode');
    await f.api.sessionIndex.idle();
    const calls = f.calls.home.length;
    const cached = await request('index', { directory: 'project' });
    assert.equal(cached.body.refreshing, false);
    assert.equal(f.calls.home.length, calls);
    assert.equal((await request('index', { directory: '../escape' })).status, 400);
    assert.equal((await request('index', { directory: 'project', robot: 'robot-a' })).status, 400);
    assert.equal((await request('index', { directory: 'project' }, { ok: true, canAdmin: false })).status, 403);
    assert.equal((await request('index-rebuild', { directory: 'project' })).status, 404);
    await f.api.sessionIndex.idle();
});


test('native observation route requires administrator access and delegates only to the selected home', async t => {
    const f = await fixture(t);
    const request = async (body, access = ADMIN) => {
        const res = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
        await f.api.handle({ method: 'POST' }, res,
            new URL('/api/coding-sessions/observe', 'http://fixture'),
            { ...access, body: Buffer.from(JSON.stringify(body)) });
        return res;
    };
    const body = { robot: 'robot-a', codingAgent: 'codex', directory: '',
        observationId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', cursor: 0, prompt: 'Question' };
    assert.equal((await request(body, { ...ADMIN, canAdmin: false })).status, 403);
    assert.equal((await request({ ...body, home: '/another/home' })).status, 400);
    assert.equal((await request({ ...body, observationId: '../other' })).status, 400);
    assert.equal((await request({ ...body, cursor: -1 })).status, 400);
    const response = await request(body);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { ok: true, cursor: 0 }, 'Ploinky control responses require ok: true');
    assert.deepEqual(f.calls.home.at(-1), ['robot-a', 'coding_observation', {
        id: body.observationId, cursor: 0, prompt: 'Question', agent: 'codex',
    }]);
});

test('model effort stays a bounded optional selection field', () => {
    const body = { robot: 'robot-a', codingAgent: 'vibe', directory: '', observationId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' };
    for (const effort of [null, 'high']) assert.ok(codingSessionInput('models', { ...body, request: { action: 'set', model: 'one', effort } }));
    for (const effort of ['', {}, 'a b', 'x'.repeat(33)]) assert.equal(codingSessionInput('models', { ...body,
        request: { action: 'set', model: 'one', effort } }), null);
});

test('session control accepts only bounded send and interrupt requests with a fixed launch identity', () => {
    const body = { robot: 'robot-a', codingAgent: 'codex', directory: '',
        observationId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', request: { action: 'send', text: 'List files\nplease' } };
    assert.ok(codingSessionInput('control', body));
    for (const request of [{ action: 'send', text: '/login' }, { action: 'send', text: '\x1b' },
        { action: 'send', text: 'é'.repeat(6001) }, { action: 'send', text: 'hello', threadId: 'foreign' },
        { action: 'interrupt', signal: 'SIGKILL' }, { action: 'exec', command: 'pwd' }]) {
        assert.equal(codingSessionInput('control', { ...body, request }), null);
    }
});

for (const route of ['chat', 'models', 'control']) test(`${route} admits only signed administrators and selects one confined robot home`, async t => {
    const f = await fixture(t);
    const body = { robot: 'robot-a', codingAgent: 'vibe', directory: '',
        observationId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        ...(route === 'chat' ? { cursor: 0, pending: null }
            : { request: route === 'control' ? { action: 'interrupt' } : { action: 'list', query: '', offset: 0 } }) };
    const request = async (input, access = ADMIN) => {
        const res = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
        await f.api.handle({ method: 'POST' }, res, new URL(`/api/coding-sessions/${route}`, 'http://fixture'),
            { ...access, body: Buffer.from(JSON.stringify(input)) });
        return res;
    };
    const before = f.calls.home.length;
    for (const access of [{ ...ADMIN, canAdmin: false }, { ...ADMIN, internal: true }, { ...ADMIN, principal: 'agent:foreign/robot' }]) {
        assert.equal((await request(body, access)).status, 403);
    }
    assert.equal((await request({ ...body, home: '/other' })).status, 400);
    assert.equal(f.calls.home.length, before);
    assert.equal((await request(body)).status, 200);
    assert.deepEqual(f.calls.home.at(-1), ['robot-a', `coding_${route}`, body]);
});


test('coding readiness reports preparation state only to signed administrators without starting work', async t => {
    let ready = false, reads = 0;
    const f = await fixture(t, { codingReadiness: { read: () => { reads++; return { ok: true, ready, phase: ready ? 'ready' : 'preparing' }; } } });
    const request = async (body = {}, access = ADMIN) => {
        const res = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
        await f.api.handle({ method: 'POST' }, res, new URL('/api/coding-sessions/readiness', 'http://fixture'),
            { ...access, body: Buffer.from(JSON.stringify(body)) });
        return res;
    };
    assert.equal((await request()).body.ready, false);
    ready = true;
    assert.deepEqual((await request()).body, { ok: true, ready: true, phase: 'ready' });
    assert.equal((await request({ extra: true })).status, 400);
    assert.equal((await request({}, { ...ADMIN, internal: true })).status, 403);
    assert.equal((await request({}, { ...ADMIN, canAdmin: false })).status, 403);
    assert.equal(reads, 2);
    assert.deepEqual(f.calls, { tools: 0, runtime: 0, ala: 0, home: [], pulls: 0 });
});

test('chat history derives resumption arguments and cutoff only from its immutable launch descriptor', async t => {
    const f = await fixture(t);
    const observationId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const profile = `robot-a.default.vibe.p-${observationId}`;
    const root = path.join(f.paths.dataDir, 'server-state', 'terminal');
    await fs.mkdir(root, { recursive: true });
    const file = path.join(root, `${profile}.json`);
    await fs.writeFile(file, JSON.stringify({ profile, codingAgentArgs: ['--resume', 'saved'] }));
    await fs.utimes(file, 1000, 1000);
    const input = { robot: 'robot-a', codingAgent: 'vibe', directory: '', observationId, cursor: 0, pending: null, history: true };
    const res = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
    await f.api.handle({ method: 'POST' }, res, new URL('/api/coding-sessions/chat', 'http://fixture'),
        { ...ADMIN, body: Buffer.from(JSON.stringify(input)) });
    assert.equal(res.status, 200);
    assert.deepEqual(f.calls.home.at(-1), ['robot-a', 'coding_chat', { ...input,
        launchHistory: { args: ['--resume', 'saved'], before: 1000000, cwd: f.paths.workspaceRoot } }]);
});

test('login prepares the same plain coding-agent profile as RoboTeam, without observation or session history', async t => {
    const f = await fixture(t);
    const input = { robot: 'robot-a', codingAgent: 'omp', directory: '' };
    const request = async (body, access = ADMIN) => {
        const res = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
        await f.api.handle({ method: 'POST' }, res, new URL('/api/coding-sessions/login', 'http://fixture'),
            { ...access, body: Buffer.from(JSON.stringify(body)) });
        return res;
    };
    assert.equal((await request(input, { ...ADMIN, canAdmin: false })).status, 403);
    assert.equal((await request({ ...input, root: '/other' })).status, 400);
    const response = await request(input);
    assert.equal(response.status, 200);
    assert.equal(response.body.id, 'robot-a.default.omp');
    assert.equal(response.body.root, '.data/robots/robot-a/terminal');
    assert.equal(f.calls.home.some(([, operation]) => operation === 'coding_sessions'), false);
    const descriptor = JSON.parse(await fs.readFile(path.join(f.paths.dataDir, 'server-state', 'terminal', response.body.id + '.json'), 'utf8'));
    assert.equal(descriptor.observationId, undefined);
    assert.deepEqual(descriptor.codingAgentArgs, []);
});

test('new empty sessions of all seven agents are saved immediately and reopen before native history exists', async t => {
    const f = await fixture(t);
    await f.api.indexedSessions({ directory: '' }); await f.api.sessionIndex.idle();
    for (const codingAgent of CODING_AGENT_NAMES) {
        const input = { robot: f.robot.id, codingAgent, directory: '', resume: null };
        const first = await f.api.launch(input);
        const listed = (await f.api.indexedSessions({ directory: '' })).sessions.filter(row => row.codingAgent === codingAgent);
        assert.equal(listed.length, 1, codingAgent);
        assert.equal(listed[0].nativePending, true, codingAgent);
        const reopened = await f.api.launch({ ...input, resume: listed[0].id });
        assert.notEqual(reopened.profile, first.profile);
        const descriptor = JSON.parse(await fs.readFile(path.join(f.paths.dataDir, 'server-state/terminal', reopened.profile + '.json'), 'utf8'));
        assert.deepEqual(descriptor.codingAgentArgs, codingAgent === 'claude' ? ['--session-id', first.nativeSessionId] : [], codingAgent);
        assert.equal((await f.api.indexedSessions({ directory: '' })).sessions.filter(row => row.codingAgent === codingAgent).length, 1);
    }
    const pending = (await f.api.indexedSessions({ directory: '' })).sessions.find(row => row.codingAgent === 'omp');
    f.homeSessions.push({ id: 'omp-native', title: 'Actual task' });
    f.homeBindings.push({ observationId: pending.launchIds.at(-1), nativeSessionId: 'omp-native' });
    const resumed = await f.api.launch({ robot: f.robot.id, codingAgent: 'omp', directory: '', resume: pending.id });
    assert.equal(resumed.nativeSessionId, 'omp-native');
    const descriptor = JSON.parse(await fs.readFile(path.join(f.paths.dataDir, 'server-state/terminal', resumed.profile + '.json'), 'utf8'));
    assert.deepEqual(descriptor.codingAgentArgs, ['resume-omp', 'omp-native']);
    assert.equal((await f.api.indexedSessions({ directory: '' })).sessions.filter(row => row.codingAgent === 'omp').length, 1);
});

test('launch presentation is immutable, directory scoped and validated for both interfaces', async t => {
    const f = await fixture(t);
    f.robot.codingAgents = ['kiro'];
    const base = { robot: f.robot.id, codingAgent: 'kiro', directory: '', resume: null };
    for (const surface of ['terminal', 'webchat']) {
        assert.equal(codingSessionInput('launch', { ...base, surface }).surface, surface);
        const launched = await f.api.launch({ ...base, surface });
        const descriptorFile = path.join(f.paths.dataDir, 'server-state/terminal', launched.profile + '.json');
        const descriptor = JSON.parse(await fs.readFile(descriptorFile, 'utf8'));
        assert.equal(descriptor.surface, surface);
        assert.equal(descriptor.directory, '');
        assert.equal((await readTerminalDescriptor(f.paths, launched.profile, f.stub, f.paths.workspaceRoot)).descriptor.surface, surface);
        const other = path.join(f.paths.workspaceRoot, 'other');
        await fs.mkdir(other, { recursive: true });
        await assert.rejects(readTerminalDescriptor(f.paths, launched.profile, f.stub, other), { code: 'PROFILE_REFUSED' });
        await prepareReady(f.api, launched.profile);
        assert.equal(JSON.parse(await fs.readFile(descriptorFile, 'utf8')).surface, surface);
        const res = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
        const body = { robot: f.robot.id, codingAgent: 'kiro', directory: '', observationId: descriptor.observationId };
        assert.deepEqual(codingSessionInput('presentation', body), body);
        assert.equal(codingSessionInput('presentation', { ...body, surface: 'terminal' }), null);
        await f.api.handle({ method: 'POST' }, res, new URL('/api/coding-sessions/presentation', 'http://fixture'),
            { ...ADMIN, body: Buffer.from(JSON.stringify(body)) });
        assert.equal(res.status, 200);
        assert.deepEqual(res.body, { ok: true, surface, simultaneousViews: false });
    }
    assert.equal(codingSessionInput('launch', { ...base, surface: 'anything' }), null);
});

test('cleanup sees a large instruction descriptor that the launcher accepts', async t => {
    const f = await fixture(t);
    const { terminalDescriptorPaths } = await import('../server/tool-cache-gc.mjs');
    const entry = path.join(f.paths.dataDir, 'tool-cache', 'ala', 'generations', '1'.repeat(64), 'bin', 'ala.mjs');
    f.runtimeBundle.prepareAla = async () => ({ entry });
    const body = { robot: 'robot-a', codingAgent: 'codex', directory: '', resume: null, systemPrompt: '\u0001'.repeat(12000) };
    const request = codingSessionInput('launch', body);
    assert.ok(request);
    const { profile } = await f.api.launch(request);
    const { descriptor } = await readTerminalDescriptor(f.paths, profile, f.stub, f.paths.workspaceRoot);
    assert.equal(descriptor.alaEntry, entry);
    const state = path.join(f.paths.dataDir, 'server-state', 'terminal');
    const bytes = (await fs.stat(path.join(state, profile + '.json'))).size;
    assert.ok(bytes > 64 * 1024 && bytes < 128 * 1024);
    assert.ok((await terminalDescriptorPaths(state)).includes(entry), 'GC ignored a valid ' + bytes + ' byte terminal descriptor');
});
