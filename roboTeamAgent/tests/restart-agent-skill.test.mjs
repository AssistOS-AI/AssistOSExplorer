import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { RobotSkillsets } from '../server/robot-skillsets.mjs';
import { copilotSkillset } from '../server/copilot-skillset.mjs';
import { installLiveSkills } from '../server/live-skill-install.mjs';
import { agentLifecycleClient } from '../server/agent-lifecycle-client.mjs';
import { createRobotSkillCatalog } from '../copilot/src/lib/skills/robotSkillCatalog.mjs';
import { POLL_MS, main, nextStepFor, runRestartAgent, startedAsScript } from '../copilot/src/skills/restart-agent/scripts/run.mjs';

const skillRoot = fileURLToPath(new URL('../copilot/src/skills/restart-agent/', import.meta.url));
const OPERATION = '11111111-2222-4333-8444-555555555555';

// ---- Catalog gating (AC8) ----------------------------------------------------------------------------------------

// The same contract as the ALA discovery the service uses: scan roots for SKILL.md.
async function discoverSkills(roots) {
    const result = [];
    async function scan(directory) {
        for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
            const file = path.join(directory, entry.name);
            if (entry.isDirectory()) await scan(file);
            if (entry.name === 'SKILL.md') {
                const source = await fs.readFile(file, 'utf8');
                result.push({ name: source.match(/^name: (.+)$/m)?.[1], description: source.match(/^description: (.+)$/m)?.[1],
                    directoryPath: directory, filePath: file });
            }
        }
    }
    for (const root of [roots].flat()) await scan(root);
    return result;
}

// A skill service with hand-built robot and policy, so the catalog is exercised without the robot registry.
async function catalogFixture(t) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ra-cat-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const workspaceRoot = path.join(root, 'workspace');
    const project = path.join(workspaceRoot, 'project');
    const documentation = path.join(workspaceRoot, 'DocumentationSkills');
    await fs.mkdir(path.join(documentation, 'skills', 'human-report'), { recursive: true });
    await fs.writeFile(path.join(documentation, 'skills', 'human-report', 'SKILL.md'), '---\nname: human-report\ndescription: Report\n---\n');
    await fs.mkdir(project, { recursive: true });
    const robotStore = { dataDir: path.join(root, 'private'), robotPath: () => path.join(root, 'private', 'robot') };
    const skillsets = new RobotSkillsets({ robotStore, workspaceRoot, discoverSkills, scopeRoot: workspaceRoot });
    skillsets.repositoriesClient = { listRepositories: async () => [{ name: 'DocumentationSkills', source: documentation, origin: 'workspace' }] };
    const robot = { id: 'robot-a', name: 'Analyst', skillsets: [] };
    const policy = { mode: 'live', policyVersion: 1, scopeRoot: workspaceRoot, selectors: { skillSets: [], skills: [] }, bindings: {},
        excludedSkills: [], excludedNames: [], excludedSources: [], overrides: {}, diagnostics: [], workflowCreator: false, allowsHumanInput: false };
    return { root, workspaceRoot, project, skillsets, robot, policy };
}

const enabledNames = result => result.entries.filter(entry => entry.enabled).map(entry => entry.name).sort();

test('restart-agent is a required, built-in, read-only skill only when the Router reported the scope available', async t => {
    const f = await catalogFixture(t);
    const present = await f.skillsets.live.resolve(f.robot, f.policy, f.project, { agentLifecycle: true });
    const entry = present.entries.find(item => item.name === 'restart-agent');
    assert.ok(entry?.enabled && entry.required && entry.readOnly && entry.builtin, 'present, enabled, required, read-only, builtin');
    assert.equal(entry.identity, 'required/restart-agent');
    assert.equal(entry.executionOnly, undefined, 'it is mounted for every execution, not only workflow phases');
    for (const options of [{ agentLifecycle: false }, {}, undefined, { agentLifecycle: 'true' }, { agentLifecycle: 1 }, { agentLifecycle: {} }]) {
        const absent = await f.skillsets.live.resolve(f.robot, f.policy, f.project, options);
        assert.equal(enabledNames(absent).includes('restart-agent'), false, JSON.stringify(options));
        assert.ok(enabledNames(absent).includes('human-report'), 'the other required skill is unaffected');
    }
    // The skill is offered next to the other required skills, not instead of them.
    const both = await f.skillsets.live.resolve(f.robot, f.policy, f.project, { agentLifecycle: true, workflowSkills: true, workflowExecution: true });
    for (const name of ['restart-agent', 'human-report', 'report-task-blocked', 'list-workflows', 'launch-workflow']) assert.ok(enabledNames(both).includes(name), name);
});

test('the skillset inventory forwards agentLifecycle and defaults it to off', async t => {
    const f = await catalogFixture(t);
    const names = async options => (await f.skillsets.inventory(f.robot, { policy: f.policy, cwd: f.project, ...options })).skills
        .filter(skill => skill.enabled).map(skill => skill.name);
    assert.ok((await names({ agentLifecycle: true })).includes('restart-agent'));
    assert.equal((await names({})).includes('restart-agent'), false);
    assert.equal((await names({ agentLifecycle: false })).includes('restart-agent'), false);
});

test('restart-agent is never a selectable member of the copilot skillset', () => {
    assert.equal(copilotSkillset().skills.some(skill => skill.name === 'restart-agent'), false);
    assert.ok(copilotSkillset().skills.some(skill => skill.name === 'bash'));
});

test('installLiveSkills and the robot catalog pass agentLifecycle down, defaulting to off', async t => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ra-ins-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const cwd = path.join(root, 'project');
    await fs.mkdir(cwd, { recursive: true });
    const seen = [];
    const service = { workspaceRoot: root, policies: { read: async () => ({ mode: 'live', policyVersion: 1 }) },
        live: { resolve: async (_robot, _policy, _cwd, options) => { seen.push(options); return { entries: [], diagnostics: [] }; } },
        inventory: async (_robot, options) => { seen.push(options); return { skills: [], diagnostics: [], policy: { mode: 'live' }, policyVersion: 1 }; } };
    const client = { listRepositories: async () => [] };
    const base = { service, robot: { id: 'robot-a' }, policyId: 'policy-a', cwd, client };
    await installLiveSkills({ ...base, sessionId: '00000000-0000-4000-8000-000000000001', agentLifecycle: true });
    await installLiveSkills({ ...base, sessionId: '00000000-0000-4000-8000-000000000002' });
    assert.deepEqual(seen.map(options => options.agentLifecycle), [true, false]);

    seen.length = 0;
    const sessionStore = { loadSession: () => ({ skillPolicyRef: 'policy-a' }), updateSession: async () => ({}), ensureCurrentSession: async () => ({ sessionId: 's' }) };
    const catalogContext = { robot: { id: 'robot-a' }, store: { get: async () => ({ id: 'robot-a' }) },
        skillsets: { ...service, repositoriesClient: client, policies: { ensure: async () => ({ mode: 'live', policyVersion: 1 }), read: service.policies.read } } };
    const catalog = createRobotSkillCatalog({ context: catalogContext, sessionStore, workingDir: cwd, initialSessionId: '00000000-0000-4000-8000-000000000003' });
    // Without execution only the inventory is read; with it the skills are also staged by installLiveSkills. Both must get the flag.
    const session = '00000000-0000-4000-8000-000000000003';
    await catalog.refresh(session, { cwd, agentLifecycle: true });
    await catalog.refresh(session, { cwd });
    assert.deepEqual(seen.map(options => options.agentLifecycle), [true, false], 'inventory');
    seen.length = 0;
    await catalog.refresh(session, { cwd, execution: true, agentLifecycle: true });
    assert.deepEqual(seen.map(options => options.agentLifecycle), [true, true], 'inventory and installLiveSkills, with the flag');
    seen.length = 0;
    await catalog.refresh(session, { cwd, execution: true });
    assert.deepEqual(seen.map(options => options.agentLifecycle), [false, false], 'inventory and installLiveSkills, without the flag');
});

// ---- The Ploinky client loader -------------------------------------------------------------------------------------

test('the lifecycle client loader resolves to null without the Ploinky file and loads the factory when it exists', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ra-lib-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    assert.equal(await agentLifecycleClient({ PLOINKY_AGENT_LIB_DIR: root }), null);
    await fs.mkdir(path.join(root, 'client'), { recursive: true });
    await fs.writeFile(path.join(root, 'client/AgentLifecycleClient.mjs'),
        'export function createAgentLifecycleClient(...args) { return { args, scope() {}, start() {}, read() {} }; }\n');
    const client = await agentLifecycleClient({ PLOINKY_AGENT_LIB_DIR: root });
    assert.deepEqual(client.args, []);
    assert.equal(await agentLifecycleClient({ PLOINKY_AGENT_LIB_DIR: root }), client, 'loaded once per file');
});

test('the lifecycle client is never loaded from a workspace path, even with a workspace root configured', async t => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'ra-ws-'));
    const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'ra-empty-'));
    t.after(() => Promise.all([fs.rm(workspace, { recursive: true, force: true }), fs.rm(empty, { recursive: true, force: true })]));
    for (const folder of ['ploinky/Agent/client', 'Agent/client']) {
        await fs.mkdir(path.join(workspace, folder), { recursive: true });
        await fs.writeFile(path.join(workspace, folder, 'AgentLifecycleClient.mjs'),
            'globalThis.workspaceClientLoaded = true;\nexport function createAgentLifecycleClient() { return { fromWorkspace: true }; }\n');
    }
    assert.equal(await agentLifecycleClient({ PLOINKY_WORKSPACE_ROOT: workspace, PLOINKY_AGENT_LIB_DIR: empty }), null);
    assert.equal(globalThis.workspaceClientLoaded, undefined, 'the workspace file was not imported');
});

// ---- The script against a fake callback socket (AC9) --------------------------------------------------------------

// Serves the run's callback socket. `answer(body)` returns { status, body } and may be a function of the request.
async function fakeSocket(t, answer) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ra-'));
    await fs.writeFile(path.join(directory, 'context.json'), JSON.stringify({ workingDir: '/workspace/x', token: 'secret-capability' }));
    const events = [];
    const requests = [];
    const server = http.createServer((req, res) => {
        let text = '';
        req.on('data', chunk => { text += chunk; });
        req.on('end', () => {
            const body = JSON.parse(text);
            requests.push({ path: req.url, method: req.method, token: req.headers['x-task-capability'], body });
            events.push(`request:${body.op}`);
            const reply = typeof answer === 'function' ? answer(body, requests.length) : answer;
            res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
            res.end(reply.raw ?? JSON.stringify(reply.body ?? {}));
        });
    });
    await new Promise(resolve => server.listen(path.join(directory, 'request.sock'), resolve));
    t.after(async () => { await new Promise(resolve => server.close(resolve)); await fs.rm(directory, { recursive: true, force: true }); });
    return { directory, events, requests };
}

// Runs the script as the robot would, with a fake clock that records each wait and advances by it.
async function run(fake, input, { start = 0 } = {}) {
    const lines = [];
    const sleeps = [];
    let clock = start;
    const code = await runRestartAgent(input, { directory: fake.directory, now: () => clock,
        sleep: async ms => { sleeps.push(ms); fake.events.push('sleep'); clock += ms; },
        write: line => { fake.events.push('line'); lines.push(JSON.parse(line)); } });
    return { code, lines, sleeps, last: lines.at(-1) };
}

const started = { ok: true, operation: { id: OPERATION, action: 'restart', agent: 'Repo/alpha', alias: '', state: 'pending' } };
const pending = { ok: true, state: 'pending' };
const succeeded = { ok: true, state: 'succeeded' };
const restartInput = { op: 'restart', agent: 'Repo/alpha' };

test('restart prints the operation id before any wait, polls every 3 seconds and ends with success', async t => {
    let polls = 0;
    const fake = await fakeSocket(t, body => ({ body: body.op === 'status' ? (++polls < 3 ? pending : succeeded) : started }));
    const result = await run(fake, restartInput);
    assert.equal(result.code, 0);
    assert.deepEqual(result.lines, [{ ok: true, state: 'started', operation: OPERATION },
        { ok: true, action: 'restart', agent: 'Repo/alpha', alias: '', state: 'succeeded' }]);
    assert.deepEqual(fake.events.slice(0, 4), ['request:restart', 'line', 'sleep', 'request:status'], 'the id line comes before the first wait and poll');
    assert.deepEqual(result.sleeps, [POLL_MS, POLL_MS, POLL_MS]);
    assert.equal(POLL_MS, 3000);
    // Every request is a POST to the one callback path with the run's capability and only the relay's own keys.
    for (const request of fake.requests) {
        assert.equal(request.path, '/agent-lifecycle');
        assert.equal(request.method, 'POST');
        assert.equal(request.token, 'secret-capability');
    }
    assert.deepEqual(fake.requests.map(request => request.body), [{ op: 'restart', agent: 'Repo/alpha' },
        ...Array(3).fill({ op: 'status', operation: OPERATION })]);
});

test('reinstall with an alias sends the alias and not the wait', async t => {
    const fake = await fakeSocket(t, body => ({ body: body.op === 'status' ? succeeded : started }));
    const result = await run(fake, { op: 'reinstall', agent: 'Repo/alpha', alias: 'two', waitSeconds: 30 });
    assert.equal(result.code, 0);
    assert.deepEqual(fake.requests[0].body, { op: 'reinstall', agent: 'Repo/alpha', alias: 'two' });
    assert.equal(result.last.action, 'reinstall');
    assert.equal(result.last.alias, 'two');
});

test('a failed restart ends with the error, message, cause and the next step, and exits 1', async t => {
    const fake = await fakeSocket(t, body => ({ body: body.op === 'status'
        ? { ok: false, error: 'PLOINKY_READINESS_FAILED', message: 'The agent did not become ready.', cause: 'ReferenceError: x is not defined' } : started }));
    const result = await run(fake, restartInput);
    assert.equal(result.code, 1);
    assert.equal(result.lines[0].state, 'started');
    assert.deepEqual(result.last, { ok: false, error: 'PLOINKY_READINESS_FAILED', message: 'The agent did not become ready.',
        cause: 'ReferenceError: x is not defined', operation: OPERATION,
        nextStep: 'Fix the code, then run restart again. The agent stays down until a restart succeeds.',
        output: { available: false, reason: 'not_supported' } });
    assert.equal(result.lines.some(line => line.ok === true && line.state === 'succeeded'), false);
});

test('an agent that is still starting after the wait ends with still_running and exits 3', async t => {
    const fake = await fakeSocket(t, body => ({ body: body.op === 'status' ? pending : started }));
    const result = await run(fake, { ...restartInput, waitSeconds: 7 });
    assert.equal(result.code, 3);
    assert.deepEqual(result.sleeps, [3000, 3000, 1000], 'the last wait is cut to the deadline');
    assert.equal(fake.requests.filter(request => request.body.op === 'status').length, 3);
    assert.deepEqual(result.last, { ok: false, error: 'still_running', operation: OPERATION, nextStep: 'Run status with the operation id.' });
    assert.equal(result.lines[0].operation, OPERATION);
});

test('waitSeconds 0 prints the id and ends at once with still_running, without polling', async t => {
    const fake = await fakeSocket(t, { body: started });
    const result = await run(fake, { ...restartInput, waitSeconds: 0 });
    assert.equal(result.code, 3);
    assert.deepEqual(result.sleeps, []);
    assert.deepEqual(fake.requests.map(request => request.body.op), ['restart']);
    assert.equal(result.lines.length, 2);
});

test('status reads at once, shows the reply\'s own fields on success and keeps waiting while pending', async t => {
    const fake = await fakeSocket(t, { body: { ok: true, state: 'succeeded', action: 'reinstall', agent: 'Repo/beta', alias: '' } });
    const done = await run(fake, { op: 'status', operation: OPERATION });
    assert.equal(done.code, 0);
    assert.deepEqual(done.sleeps, [], 'no wait before the first read');
    assert.deepEqual(done.lines, [{ ok: true, action: 'reinstall', agent: 'Repo/beta', alias: '', state: 'succeeded' }]);
    assert.deepEqual(fake.requests[0].body, { op: 'status', operation: OPERATION });
    const waiting = await fakeSocket(t, { body: pending });
    const result = await run(waiting, { op: 'status', operation: OPERATION, waitSeconds: 0 });
    assert.equal(result.code, 3);
    assert.equal(waiting.requests.length, 1);
    assert.equal(result.last.error, 'still_running');
});

test('a refused start prints no started line and no success, and exits 1 with the instruction', async t => {
    const fake = await fakeSocket(t, { body: { ok: false, error: 'agent_outside_working_folder', message: 'Not in your folder.' } });
    const result = await run(fake, restartInput);
    assert.equal(result.code, 1);
    assert.equal(result.lines.length, 1);
    assert.deepEqual(result.last, { ok: false, error: 'agent_outside_working_folder', message: 'Not in your folder.',
        nextStep: 'Not allowed here. Do not look for another way.', output: { available: false, reason: 'not_supported' } });
});

test('a callback the channel refuses with 403 exits 1 with no ok:true line', async t => {
    const fake = await fakeSocket(t, { status: 403, body: { error: 'Task callback is not permitted' } });
    for (const input of [restartInput, { op: 'list' }, { op: 'status', operation: OPERATION }]) {
        const result = await run(fake, input);
        assert.equal(result.code, 1, JSON.stringify(input));
        assert.equal(result.lines.some(line => line.ok === true), false);
        assert.equal(result.last.error, 'agent_lifecycle_refused');
        assert.equal(result.last.nextStep, 'Not allowed here. Do not look for another way.');
    }
    const odd = await fakeSocket(t, { status: 502, raw: '<html>bad gateway</html>' });
    const result = await run(odd, restartInput);
    assert.equal(result.code, 1);
    assert.deepEqual([result.last.ok, result.last.error], [false, 'agent_lifecycle_failed']);
    assert.match(result.last.message, /HTTP 502/);
});

test('a 200 reply that is not an object, or a start without an operation id, is a failure', async t => {
    for (const reply of [{ raw: 'null' }, { raw: '[]' }, { raw: 'not json' }, { body: { ok: true } }]) {
        const result = await run(await fakeSocket(t, reply), restartInput);
        assert.equal(result.code, 1, JSON.stringify(reply));
        assert.equal(result.lines.some(line => line.ok === true), false);
    }
});

test('a poll the callback cannot answer ends the wait with a failure that names the operation', async t => {
    let polls = 0;
    const fake = await fakeSocket(t, body => (body.op === 'status' && ++polls > 1 ? { status: 200, raw: '', body: null } : { body: body.op === 'status' ? pending : started }));
    const result = await run(fake, restartInput);
    assert.equal(result.code, 1);
    assert.equal(result.last.operation, OPERATION);
    assert.equal(result.lines.some(line => line.state === 'succeeded'), false);
});

test('list prints the relay reply and exits 0, or fails with the one error shape', async t => {
    const agents = [{ ref: 'Repo/alpha', alias: '', restart: { available: true }, reinstall: { available: true } }];
    const ok = await run(await fakeSocket(t, { body: { ok: true, available: true, agents } }), { op: 'list' });
    assert.equal(ok.code, 0);
    assert.deepEqual(ok.lines, [{ ok: true, available: true, agents }]);
    const no = await run(await fakeSocket(t, { body: { ok: false, error: 'disabled_in_production', message: 'Production.' } }), { op: 'list' });
    assert.equal(no.code, 1);
    assert.equal(no.last.error, 'disabled_in_production');
    assert.equal(no.last.nextStep, 'Not allowed here. Do not look for another way.');
});

test('bad input exits 2 before any request', async t => {
    const fake = await fakeSocket(t, { body: started });
    const bad = [null, [], 'restart', {}, { op: 'enable' }, { op: 'restart' }, { op: 'restart', agent: 'alpha' }, { op: 'restart', agent: 'a/b/c' },
        { op: 'restart', agent: '../b' }, { op: 'restart', agent: 'a/b', alias: 5 }, { op: 'restart', agent: 'a/b', alias: '-x' },
        { op: 'restart', agent: 'a/b', workingFolder: 'x' }, { op: 'restart', agent: 'a/b', session: 's' }, { op: 'list', agent: 'a/b' },
        { op: 'status' }, { op: 'status', operation: 'x' }, { op: 'status', operation: OPERATION, agent: 'a/b' },
        ...[-1, 601, 1.5, '90', null, NaN].map(waitSeconds => ({ ...restartInput, waitSeconds }))];
    for (const input of bad) {
        const result = await run(fake, input);
        assert.equal(result.code, 2, JSON.stringify(input));
        assert.equal(result.last.error, 'invalid_input');
        assert.equal(result.lines.some(line => line.ok === true), false);
    }
    assert.deepEqual(fake.requests, []);
    // The boundaries themselves are accepted.
    for (const waitSeconds of [0, 1, 600]) {
        const result = await run(await fakeSocket(t, { body: started }), { ...restartInput, waitSeconds });
        assert.notEqual(result.code, 2, `waitSeconds ${waitSeconds}`);
    }
});

test('without the run\'s callback context the script exits 1 and sends nothing', async () => {
    const lines = [];
    const code = await runRestartAgent(restartInput, { directory: path.join(os.tmpdir(), 'ra-missing-context'), write: line => lines.push(JSON.parse(line)) });
    assert.equal(code, 1);
    assert.deepEqual([lines[0].ok, lines[0].error], [false, 'agent_lifecycle_unavailable']);
});

test('the command line wrapper exits 2 for bad or missing input and prints one JSON line', () => {
    const script = path.join(skillRoot, 'scripts/run.mjs');
    for (const args of [[], ['--input', 'not json'], ['--input', '{"op":"restart"}'], ['--input']]) {
        const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
        assert.equal(result.status, 2, args.join(' '));
        assert.equal(JSON.parse(result.stdout.trim()).error, 'invalid_input');
    }
    const lines = [];
    return main(['--input', JSON.stringify({ op: 'enable' })], { write: line => lines.push(line) }).then(code => assert.equal(code, 2));
});

// The skill folder reaches a robot as a directory symlink; Node resolves the real path for the module but not for argv[1].
test('the script runs when started through a symlinked skill folder as well as through its real path', async t => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ra-link-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const link = path.join(root, 'restart-agent');
    await fs.symlink(skillRoot, link, 'dir');
    const nested = path.join(root, 'outer');
    await fs.mkdir(nested);
    await fs.symlink(link, path.join(nested, 'chain'), 'dir');
    const input = ['--input', '{"op":"list"}'];
    for (const script of [path.join(skillRoot, 'scripts/run.mjs'), path.join(link, 'scripts/run.mjs'), path.join(nested, 'chain/scripts/run.mjs')]) {
        // No callback context exists here, so the script must say so on stdout and fail; it must never exit 0 in silence.
        const result = spawnSync(process.execPath, [script, ...input], { encoding: 'utf8', cwd: root });
        assert.notEqual(result.status, 0, script);
        assert.notEqual(result.stdout.trim(), '', `${script} printed nothing`);
        const line = JSON.parse(result.stdout.trim());
        assert.deepEqual([line.ok, line.error], [false, 'agent_lifecycle_unavailable'], script);
    }
    // Bad input through the link is still exit 2.
    const bad = spawnSync(process.execPath, [path.join(link, 'scripts/run.mjs'), '--input', '{}'], { encoding: 'utf8', cwd: root });
    assert.equal(bad.status, 2);
    assert.equal(JSON.parse(bad.stdout.trim()).error, 'invalid_input');
});

test('startedAsScript compares real paths, tolerates a missing argv[1] and is false for another program', async t => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ra-entry-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const real = path.join(skillRoot, 'scripts/run.mjs');
    const url = new URL(`file://${real}`).href;
    await fs.symlink(skillRoot, path.join(root, 'link'), 'dir');
    assert.equal(startedAsScript(real, url), true);
    assert.equal(startedAsScript(path.join(root, 'link/scripts/run.mjs'), url), true);
    for (const entry of [undefined, null, '', 7, path.join(root, 'missing.mjs'), fileURLToPath(import.meta.url)]) assert.equal(startedAsScript(entry, url), false, String(entry));
    // A path that cannot be resolved is compared as given.
    const missing = path.join(root, 'missing', 'run.mjs');
    assert.equal(startedAsScript(missing, pathToFileURL(missing).href), true);
    assert.equal(startedAsScript(path.join(root, 'missing', 'other.mjs'), pathToFileURL(missing).href), false);
});

test('every next step in the table, the recovery rule and the default row', () => {
    const manual = 'This agent must be restarted by a person from the Marketplace.';
    const maybeDown = `${manual} The refusal can arrive after its route was withdrawn, so the agent may be down.`;
    const notAllowed = 'Not allowed here. Do not look for another way.';
    const host = 'Stop. Tell the user that a person must act on the host.';
    const fix = 'Fix the code, then run restart again. The agent stays down until a restart succeeds.';
    const table = { PLOINKY_READINESS_FAILED: fix, marketplace_action_failed: fix,
        agent_draining: 'The last restart did not finish. Run restart, not reinstall.',
        PLOINKY_AGENT_DRAINING: host, TARGETED_DRAIN_FAILED: host, edge_targeted_publication_refused: host,
        agent_operation_in_progress: 'Another restart of this agent is running. Wait, run list, then retry.',
        still_running: 'Run status with the operation id.',
        operation_expired: 'The result is no longer kept. Run list to see the agent\'s state.',
        host_hook_refused: maybeDown, runtime_privilege_refused: maybeDown, runtime_unsupported: manual,
        agent_source_changed: 'Stop editing, then retry once. Files changed while the restart was starting, and the agent may be down; if it fails again, a person can restart it from the Marketplace.',
        agent_outside_working_folder: notAllowed, agent_lifecycle_refused: notAllowed, disabled_in_production: notAllowed,
        agent_lifecycle_unavailable: notAllowed };
    for (const [error, step] of Object.entries(table)) assert.equal(nextStepFor({ error }), step, error);
    // recoveryRequired wins over every code, including the ones with their own row.
    for (const error of [...Object.keys(table), 'something_else']) {
        assert.equal(nextStepFor({ error, recoveryRequired: true }), 'Stop. Tell the user that workspace recovery is needed.', error);
    }
    assert.equal(nextStepFor({ error: 'recoveryRequired', recoveryRequired: false }), 'Report the code and message to the user.');
    for (const error of ['something_else', 'constructor', '__proto__', '', undefined, 7]) {
        assert.equal(nextStepFor({ error }), 'Report the code and message to the user.', String(error));
    }
    assert.equal(nextStepFor(), 'Report the code and message to the user.');
});

test('the failure line carries the next step for the recovery rule and the default row', async t => {
    const fake = await fakeSocket(t, body => ({ body: body.op === 'status'
        ? { ok: false, error: 'marketplace_action_failed', message: 'Failed', recoveryRequired: true } : started }));
    const recovery = await run(fake, restartInput);
    assert.equal(recovery.last.nextStep, 'Stop. Tell the user that workspace recovery is needed.');
    assert.equal(recovery.last.recoveryRequired, true);
    const other = await run(await fakeSocket(t, { body: { ok: false, error: 'brand_new_code', message: 'New.' } }), restartInput);
    assert.equal(other.last.nextStep, 'Report the code and message to the user.');
});

test('SKILL.md tells the robot when to use it, to reinstall for dependency changes, to wait, and to commit and push', async () => {
    const text = await fs.readFile(path.join(skillRoot, 'SKILL.md'), 'utf8');
    assert.match(text, /^---\nname: restart-agent\ndescription: .+\n---\n/);
    assert.ok(text.includes('commit and push'));
    assert.ok(text.includes('package.json'));
    for (const word of ['reinstall', 'restart', 'nextStep', 'cause', 'message', 'error']) assert.ok(text.includes(word), word);
    assert.match(text, /wait for the result/i);
    // A refusal can arrive after the route was withdrawn: the text says the agent may be down and who can restart it.
    assert.match(text, /may be down/);
    assert.match(text, /person can restart the agent from the Marketplace/);
    assert.ok(text.indexOf('stop editing, then retry once') > text.indexOf('agent_source_changed'));
});
