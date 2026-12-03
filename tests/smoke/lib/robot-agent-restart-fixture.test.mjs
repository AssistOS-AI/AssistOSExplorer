import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { requiresFreeCopilotSetup } from './copilot-free-model.mjs';
import { requiresCopilotSourceVerification } from './live-sessions.mjs';
import { robotAgentRestartLedger, validateAcceptanceProfile } from './acceptance-profile.mjs';
import {
    BASE_IMAGE, FIRST_VERSION, LIFECYCLE_ACTION, OWNER_MARKER, REFUSAL_CODE, ownerMarkerText, agentFiles, agentManifest, agentServerSource, conversationSessions, createFixtureFolders,
    createMarketplaceApi, fixtureLayout, identityOf, lifecycleLines, lifecycleRecordsOf, listedNames, loggedLineProblems, markerRoute,
    productionOf, readAgentMarker, readRouterLog, recordProblems, refusedLineProblems, removeFixtureFolders, roboTeamSource, sameIdentity,
    samplesInsideRestart, startPoller,
} from './robot-agent-restart-fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SPEC = 'specs/09-robot-agent-restart.spec.mjs';
const UUID_A = '11111111-2222-4333-8444-555555555555';
const layout = fixtureLayout('20261203-77');

function temp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'rar-fixture-')); }

// A stand-in for the Explorer filesystem tool: it acts on a temporary workspace.
function fakeExplorer(root, { deleteWorks = true } = {}) {
    const calls = [];
    return { calls, callTool: async (tool, args) => {
        calls.push({ tool, args });
        const target = path.join(root, args.path);
        if (tool === 'create_directory') { fs.mkdirSync(target, { recursive: true }); return { rawText: `Successfully created directory ${args.path}` }; }
        if (tool === 'write_file') { fs.writeFileSync(target, args.content); return { rawText: `Successfully wrote to ${args.path}` }; }
        if (tool === 'delete_directory') { if (deleteWorks) fs.rmSync(target, { recursive: true, force: true }); return { rawText: `Successfully deleted directory ${args.path}` }; }
        throw new Error(`unexpected tool ${tool}`);
    } };
}

test('registration: the profile, the free-model requirement and the source verification all name spec 09', () => {
    assert.equal(requiresFreeCopilotSetup(SPEC), true);
    assert.equal(requiresFreeCopilotSetup('09-robot-agent-restart.spec.mjs'), true);
    assert.equal(requiresFreeCopilotSetup('specs/09-robowork-features.spec.mjs'), false);
    assert.equal(requiresCopilotSourceVerification([SPEC]), true);
    assert.equal(requiresCopilotSourceVerification(['specs/01-webtty-core.spec.mjs']), false);
    assert.equal(robotAgentRestartLedger.coverage, 'robot-agent-restart');
    assert.equal(robotAgentRestartLedger.identities.length, 1);
    assert.deepEqual(robotAgentRestartLedger.identities[0].requiredFlags, { SMOKE_ROBOT_AGENT_RESTART: '1', SMOKE_ROBOWORK_MODEL_SETUP: '1' });
});

test('the ledger identity is the one test title of the spec, and nothing else skips', () => {
    const source = fs.readFileSync(path.join(here, '..', SPEC), 'utf8');
    const [identity] = robotAgentRestartLedger.identities;
    const titles = [...source.matchAll(/^\s*test\(\s*'([^']+)'/gmu)].map(match => match[1]);
    assert.deepEqual(titles, [identity.title]);
    assert.equal(identity.identity, `09-robot-agent-restart.spec.mjs::${identity.title}`);
    assert.equal(identity.selection.spec, SPEC);
    const skips = [...source.matchAll(/test\.skip\(([^)]*)\)/gu)].map(match => match[1]);
    assert.equal(skips.length, 1, 'only the profile gate may skip');
    assert.match(skips[0], /SMOKE_ROBOT_AGENT_RESTART !== '1'/u);
});

test('the package script and the profile select exactly one identity without resident evidence', () => {
    const scripts = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8')).scripts;
    assert.match(scripts['test:robot-agent-restart'], /SMOKE_ROBOT_AGENT_RESTART=1 node \.\/scripts\/run-playwright\.mjs --project=chromium --workers=1 --retries=0 specs\/09-robot-agent-restart\.spec\.mjs$/u);
    const digest = `sha256:${'a'.repeat(64)}`;
    const env = { SMOKE_DEPLOYMENT_MODE: 'box', SMOKE_BASE_URL: 'http://127.0.0.1:8080', SMOKE_BOX_BASE_URL: 'http://127.0.0.1:8080',
        SMOKE_WORKSPACE_ROOT: '/fixture/workspace', SMOKE_PLOINKY_BOX_CONTAINER: 'fixture-box', SMOKE_EXPECT_BOX_IMAGE_ID: digest,
        SMOKE_EXPECT_BOX_IMAGE_REF: 'localhost/fixture:exact', SMOKE_RELEASE_MANIFEST: '/fixture/manifest.json',
        SMOKE_LOGIN_EMAIL: 'admin@example.test', SMOKE_SIGN_IN_METHOD: 'password', SMOKE_ACCOUNT_PASSWORD: 'fabricated-password',
        SMOKE_ROBOT_AGENT_RESTART: '1', SMOKE_ROBOWORK_MODEL_SETUP: '1' };
    const args = ['--project=chromium', '--workers=1', '--retries=0', SPEC];
    const profile = validateAcceptanceProfile(args, env);
    assert.equal(profile.coverage, 'robot-agent-restart');
    assert.equal(profile.cases.length, 1);
    assert.equal(profile.box, true);
    assert.equal(profile.accounts.secondary, false);
    assert.equal(profile.accounts.freeCopilotSetup, true);
    assert.throws(() => validateAcceptanceProfile(args, { ...env, SMOKE_ROBOWORK_MODEL_SETUP: '' }), /SMOKE_ROBOWORK_MODEL_SETUP=1/u);
    assert.throws(() => validateAcceptanceProfile(args, { ...env, SMOKE_ROBOT_AGENT_RESTART: '' }), /zero required/u);
    assert.throws(() => validateAcceptanceProfile([...args, '--grep=never-match'], env), /zero required/u);
    assert.throws(() => validateAcceptanceProfile([...args, 'specs/08-robowork-restart.spec.mjs'], env), /own explicit/u);
    assert.throws(() => validateAcceptanceProfile(args, { ...env, SMOKE_RELEASE_MANIFEST: '' }), /SMOKE_RELEASE_MANIFEST/u);
    assert.throws(() => validateAcceptanceProfile(args, { ...env, SMOKE_ROBOWORK_RESTART: '1' }), /separate invocations/u);
});

test('the layout owns two run-named folders and three agents, and refuses an unusable run id', () => {
    assert.equal(layout.inner, 'rarfix-20261203-77');
    assert.equal(layout.outer, 'rarout-20261203-77');
    assert.deepEqual(layout.agents.map(agent => agent.ref), ['rarfix-20261203-77/alpha', 'rarfix-20261203-77/beta', 'rarout-20261203-77/gamma']);
    assert.equal(layout.alpha.route, '/base-agent-additional-server/alpha/7000/marker');
    assert.equal(markerRoute('beta'), '/base-agent-additional-server/beta/7000/marker');
    for (const bad of ['', '../x', 'a b', 'a/b', '-lead']) assert.throws(() => fixtureLayout(bad));
});

test('every fixture manifest uses the existing Box image and declares no hook, privilege or Router capability', () => {
    const existing = JSON.parse(fs.readFileSync(path.join(here, '..', '..', '..', 'workspaceMonitorAgent', 'manifest.json'), 'utf8'));
    assert.equal(BASE_IMAGE, existing.container);
    for (const agent of layout.agents) {
        const manifest = JSON.parse(agentFiles(agent, layout.runId)['manifest.json']);
        assert.deepEqual(manifest, agentManifest(agent, layout.runId));
        assert.equal(manifest.container, existing.container);
        assert.equal(Object.hasOwn(manifest, 'routerAccess'), false, 'no Router access of any kind by default');
        const declared = agentManifest(agent, layout.runId, { declareRoute: true });
        assert.deepEqual(declared.routerAccess, { httpRoutes: [{ path: agent.route, access: 'authenticated' }] });
        assert.deepEqual({ ...declared, routerAccess: undefined }, { ...manifest, routerAccess: undefined });
        assert.deepEqual(manifest.readiness, { protocol: 'tcp', port: 7000 });
        const text = JSON.stringify(manifest);
        for (const forbidden of ['hosthook', 'preinstall', 'postinstall', 'install', 'containerSecurity', 'nestedPodman', 'privileged',
            'devices', 'gpu', 'volumes', 'openPorts', 'secrets', 'link-install', 'routerAccess', 'agentLifecycle', 'agentExec', 'workspaceLogs',
            'network']) {
            assert.equal(text.includes(forbidden), false, `${forbidden} must not appear in a fixture manifest`);
        }
        for (const profile of Object.values(manifest.profiles)) assert.deepEqual(profile, {});
        assert.equal(agentFiles(agent, layout.runId)['marker.txt'], FIRST_VERSION);
    }
});

test('the agent server is valid, dependency free and reads its marker once, at startup', () => {
    const source = agentServerSource('alpha');
    assert.deepEqual([...source.matchAll(/from '([^']+)'/gu)].map(match => match[1]), ['node:http', 'node:fs', 'node:path', 'node:url']);
    assert.equal(source.match(/readFileSync/gu).length, 1);
    assert.ok(source.indexOf('readFileSync') < source.indexOf('createServer'), 'the marker is read before any request is served');
    const root = temp();
    try {
        const file = path.join(root, 'server.mjs');
        fs.writeFileSync(file, source);
        const checked = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
        assert.equal(checked.status, 0, checked.stderr);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('fixture folders are created through the Explorer tool, marked first, verified on disk and removed only when owned', async () => {
    const root = temp();
    try {
        const explorer = fakeExplorer(root);
        const owned = new Set();
        await createFixtureFolders({ callTool: explorer.callTool, layout, workspaceRoot: root, owned });
        assert.deepEqual([...owned].sort(), [layout.inner, layout.outer]);
        assert.deepEqual(explorer.calls.slice(0, 2).map(call => `${call.tool} ${call.args.path}`),
            [`create_directory ${layout.inner}`, `write_file ${layout.inner}/${OWNER_MARKER}`], 'the marker is the first file written');
        for (const folder of layout.folders) assert.equal(fs.readFileSync(path.join(root, folder, OWNER_MARKER), 'utf8'), ownerMarkerText(layout.runId));
        for (const agent of layout.agents) {
            assert.equal(fs.readFileSync(path.join(root, agent.markerFile), 'utf8'), FIRST_VERSION);
            assert.deepEqual(fs.readdirSync(path.join(root, agent.directory)).sort(), ['manifest.json', 'marker.txt', 'server.mjs']);
        }
        await assert.rejects(createFixtureFolders({ callTool: explorer.callTool, layout, workspaceRoot: root, owned: new Set() }), /already exists/u);
        fs.mkdirSync(path.join(root, layout.inner, '.agents', 'skills'), { recursive: true });
        await removeFixtureFolders({ callTool: explorer.callTool, layout, workspaceRoot: root, owned });
        for (const folder of layout.folders) assert.equal(fs.existsSync(path.join(root, folder)), false);
        await removeFixtureFolders({ callTool: explorer.callTool, layout, workspaceRoot: root, owned });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a pre-existing folder with no manifests is refused, never owned and never deleted', async () => {
    const root = temp();
    try {
        fs.mkdirSync(path.join(root, layout.inner));
        fs.writeFileSync(path.join(root, layout.inner, 'precious.txt'), 'keep');
        const explorer = fakeExplorer(root);
        const owned = new Set();
        await assert.rejects(createFixtureFolders({ callTool: explorer.callTool, layout, workspaceRoot: root, owned }), /already exists/u);
        assert.equal(owned.size, 0, 'nothing was created, so nothing is owned');
        assert.equal(explorer.calls.length, 0, 'the refusal comes before any write');
        // Even a cleanup that is asked to remove it deletes nothing and says why.
        await assert.rejects(removeFixtureFolders({ callTool: explorer.callTool, layout, workspaceRoot: root, owned }), /did not create it/u);
        assert.equal(explorer.calls.length, 0);
        assert.equal(fs.readFileSync(path.join(root, layout.inner, 'precious.txt'), 'utf8'), 'keep');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a folder is deleted only with this run\'s marker, and every refusal is reported', async () => {
    const root = temp();
    try {
        const explorer = fakeExplorer(root);
        const owned = new Set();
        await createFixtureFolders({ callTool: explorer.callTool, layout, workspaceRoot: root, owned });
        explorer.calls.length = 0;
        // Marker removed or rewritten by someone else: the folder is owned by the set but not provably by this run.
        fs.rmSync(path.join(root, layout.inner, OWNER_MARKER));
        fs.writeFileSync(path.join(root, layout.outer, OWNER_MARKER), 'rar-owner run another-run\n');
        await assert.rejects(removeFixtureFolders({ callTool: explorer.callTool, layout, workspaceRoot: root, owned }),
            error => /rarfix-20261203-77 has no owner marker/u.test(error.message) && /rarout-20261203-77 has no owner marker/u.test(error.message));
        assert.equal(explorer.calls.length, 0);
        for (const folder of layout.folders) assert.equal(fs.existsSync(path.join(root, folder)), true);
        // A marker alone is not enough either: the folder must also be in this run's owned set.
        fs.writeFileSync(path.join(root, layout.inner, OWNER_MARKER), ownerMarkerText(layout.runId));
        await assert.rejects(removeFixtureFolders({ callTool: explorer.callTool, layout, workspaceRoot: root, owned: new Set([layout.outer]) }), /did not create it/u);
        assert.equal(explorer.calls.length, 0);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a cleanup that leaves a folder behind, or meets a manifest this run does not own, fails', async () => {
    const root = temp();
    try {
        const owned = new Set();
        await createFixtureFolders({ callTool: fakeExplorer(root).callTool, layout, workspaceRoot: root, owned });
        await assert.rejects(removeFixtureFolders({ callTool: fakeExplorer(root, { deleteWorks: false }).callTool, layout, workspaceRoot: root, owned }),
            /still on disk/u);
        const manifest = path.join(root, layout.alpha.directory, 'manifest.json');
        fs.writeFileSync(manifest, JSON.stringify({ about: 'somebody else' }));
        const explorer = fakeExplorer(root);
        await assert.rejects(removeFixtureFolders({ callTool: explorer.callTool, layout, workspaceRoot: root, owned }), /not owned by this run/u);
        assert.equal(explorer.calls.length, 1, 'only the other, provably owned folder is deleted');
        assert.equal(explorer.calls[0].args.path, layout.outer);
        assert.equal(fs.existsSync(path.join(root, layout.inner)), true);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function fakeRequest(routes) {
    const calls = [];
    const answer = (status, body) => ({ status: () => status, text: async () => JSON.stringify(body) });
    return { calls, get: async (target, options) => {
        calls.push({ method: 'GET', target, options });
        return routes.get(target, calls.length) ?? answer(404, {});
    }, post: async (target, options) => {
        calls.push({ method: 'POST', target, options, body: JSON.parse(options.data) });
        return routes.post(options, calls.filter(call => call.method === 'POST').length) ?? answer(404, {});
    }, answer };
}
const proofBody = { ok: true, adminControl: { origin: 'http://127.0.0.1:8080', csrfToken: 'synthetic-proof' } };
const never = () => Promise.resolve();

test('enable sends the proof, asks for an asynchronous receipt and waits for it to succeed', async () => {
    const reads = [];
    const request = fakeRequest({
        get: target => {
            if (target === '/auth/token') return request.answer(200, proofBody);
            reads.push(target);
            return request.answer(200, { ok: true, operation: { state: reads.length < 2 ? 'pending' : 'succeeded' } });
        },
        post: () => request.answer(202, { ok: true, operation: { id: UUID_A, state: 'pending' } }),
    });
    const api = createMarketplaceApi({ request, wait: never });
    await api.enable(layout.alpha.ref);
    const post = request.calls.find(call => call.method === 'POST');
    assert.equal(post.target, '/api/marketplace/agents');
    assert.deepEqual(post.body, { action: 'enable_agent', agentRef: layout.alpha.ref });
    assert.equal(post.options.headers.prefer, 'respond-async');
    assert.equal(post.options.headers.origin, 'http://127.0.0.1:8080');
    assert.equal(post.options.headers['x-ploinky-csrf-token'], 'synthetic-proof');
    assert.deepEqual(reads, [`/api/marketplace/agents?operation=${UUID_A}`, `/api/marketplace/agents?operation=${UUID_A}`]);
});

test('enable fails on a failed receipt, a refusal and a receipt that never ends; a stale proof is renewed once', async () => {
    const failing = fakeRequest({ get: target => (target === '/auth/token' ? failing.answer(200, proofBody)
        : failing.answer(200, { ok: true, operation: { state: 'failed', error: { code: 'PLOINKY_READINESS_FAILED' } } })),
    post: () => failing.answer(202, { ok: true, operation: { id: UUID_A } }) });
    await assert.rejects(createMarketplaceApi({ request: failing, wait: never }).enable(layout.beta.ref), /PLOINKY_READINESS_FAILED/u);
    const refusing = fakeRequest({ get: () => refusing.answer(200, proofBody), post: () => refusing.answer(403, { error: 'admin_required' }) });
    await assert.rejects(createMarketplaceApi({ request: refusing, wait: never }).enable(layout.beta.ref), /403/u);
    let clock = 0;
    const stuck = fakeRequest({ get: target => (target === '/auth/token' ? stuck.answer(200, proofBody)
        : stuck.answer(200, { ok: true, operation: { state: 'pending' } })), post: () => stuck.answer(202, { ok: true, operation: { id: UUID_A } }) });
    await assert.rejects(createMarketplaceApi({ request: stuck, wait: async () => { clock += 100_000; }, now: () => clock }).enable(layout.beta.ref, { timeoutMs: 250_000 }),
        /did not finish/u);
    const stale = fakeRequest({ get: () => stale.answer(200, proofBody),
        post: (options, count) => (count === 1 ? stale.answer(403, { error: 'csrf_invalid' }) : stale.answer(202, { ok: true, operation: { id: UUID_A } })) });
    const api = createMarketplaceApi({ request: stale, wait: never });
    await assert.rejects(api.enable(layout.beta.ref, { timeoutMs: 1 }), /Enable receipt|did not finish|404/u);
    assert.equal(stale.calls.filter(call => call.method === 'POST').length, 2, 'the proof is renewed exactly once');
});

test('disable skips an agent that is not enabled, and fails when the listing still shows it enabled', async () => {
    const listing = active => ({ ok: true, marketplace: { agents: [{ ref: layout.alpha.ref, active }] } });
    const idle = fakeRequest({ get: () => idle.answer(200, listing(false)), post: () => idle.answer(500, {}) });
    assert.equal(await createMarketplaceApi({ request: idle, wait: never }).disableIfActive(layout.alpha.ref), false);
    assert.equal(idle.calls.filter(call => call.method === 'POST').length, 0);
    let clock = 0;
    const stuck = fakeRequest({ get: target => (target === '/auth/token' ? stuck.answer(200, proofBody) : stuck.answer(200, listing(true))),
        post: () => stuck.answer(200, { ok: true }) });
    await assert.rejects(createMarketplaceApi({ request: stuck, wait: async () => { clock += 50_000; }, now: () => clock })
        .disableIfActive(layout.alpha.ref, { timeoutMs: 120_000 }), /still enabled/u);
    const post = stuck.calls.find(call => call.method === 'POST');
    assert.deepEqual(post.body, { action: 'disable_agent', agentRef: layout.alpha.ref });
});

test('listing readers find names, production and every lifecycle record of one agent', () => {
    const listing = { status: 200, body: { marketplace: { permissions: { production: false }, agents: [
        { ref: 'other/alpha' }, { ref: layout.alpha.ref, active: true, instances: [{ alias: '', lastLifecycle: { action: LIFECYCLE_ACTION } }] },
        { ref: layout.beta.ref, active: true, instances: [{ alias: '' }] }] } } };
    assert.equal(productionOf(listing), false);
    assert.deepEqual(listedNames(listing, ['alpha', 'beta', 'gamma']), ['other/alpha', layout.alpha.ref, layout.beta.ref]);
    assert.deepEqual(lifecycleRecordsOf(listing, layout.alpha.ref), [{ action: LIFECYCLE_ACTION }]);
    assert.deepEqual(lifecycleRecordsOf(listing, layout.beta.ref), []);
    assert.deepEqual(lifecycleRecordsOf({ status: 500, body: {} }, layout.alpha.ref), []);
    assert.equal(productionOf({ status: 200, body: {} }), undefined);
});

test('a record must be an agent action by the named robot, with a time inside the run', () => {
    const at = '2026-12-03T10:42:00.000Z';
    const good = { action: LIFECYCLE_ACTION, result: 'succeeded', at, actor: { kind: 'agent', label: 'default' } };
    const window = { robotName: 'default', since: Date.parse(at) - 1000, until: Date.parse(at) + 1000 };
    assert.deepEqual(recordProblems(good, window), []);
    for (const [change, text] of [[{ result: 'failed' }, /result/u], [{ action: 'reinstall_agent' }, /action/u], [{ at: 'soon' }, /not a time/u],
        [{ at: '2020-01-01T00:00:00Z' }, /outside/u], [{ actor: { kind: 'admin', label: 'default' } }, /actor.kind/u],
        [{ actor: { kind: 'agent', label: 'other' } }, /actor.label/u]]) {
        assert.match(recordProblems({ ...good, ...change }, window).join('\n'), text);
    }
    assert.notEqual(recordProblems(undefined, window).length, 0);
});

test('agent answers are read through the Router and a transport failure is a sample, not a throw', async () => {
    const request = fakeRequest({ get: target => (target === layout.alpha.route ? request.answer(200, { agent: 'alpha', marker: 'v1' })
        : target === layout.beta.route ? request.answer(503, {}) : request.answer(200, { agent: 'someone-else', marker: 'v1' })) });
    assert.deepEqual(await readAgentMarker(request, layout.alpha), { status: 200, agent: 'alpha', marker: 'v1', ok: true });
    assert.equal((await readAgentMarker(request, layout.beta)).ok, false);
    assert.equal((await readAgentMarker(request, layout.gamma)).ok, false, 'another agent answering the route is not gamma');
    const broken = { get: async () => { throw new Error('socket hang up'); } };
    assert.deepEqual(await readAgentMarker(broken, layout.alpha), { status: 0, ok: false, error: 'socket hang up' });
});

test('the poller samples until stopped and the restart window holds the peer samples between two versions', async () => {
    let tick = 0;
    const poller = startPoller(async () => ({ ok: true, value: ++tick }), { intervalMs: 1, wait: ms => new Promise(resolve => setTimeout(resolve, ms)) });
    while (tick < 3) await new Promise(resolve => setTimeout(resolve, 2));
    const samples = await poller.stop();
    assert.ok(samples.length >= 3 && samples.every(sample => sample.ok && typeof sample.at === 'number'));
    const failing = startPoller(async () => { throw new Error('boom'); }, { intervalMs: 1 });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok((await failing.stop()).every(sample => sample.ok === false && sample.error === 'boom'));

    const alpha = [{ at: 1, ok: true, marker: 'v1' }, { at: 3, ok: false }, { at: 5, ok: true, marker: 'v1' }, { at: 9, ok: true, marker: 'v2-x' }];
    const beta = [{ at: 0 }, { at: 2 }, { at: 4 }, { at: 6 }, { at: 8 }, { at: 10 }];
    assert.deepEqual(samplesInsideRestart(beta, alpha, { before: 'v1', after: 'v2-x' }).map(sample => sample.at), [6, 8]);
    assert.equal(samplesInsideRestart(beta, alpha.slice(0, 3), { before: 'v1', after: 'v2-x' }), null);
    assert.equal(samplesInsideRestart(beta, [{ at: 4, ok: true, marker: 'v2-x' }, { at: 5, ok: true, marker: 'v1' }], { before: 'v1', after: 'v2-x' }), null);
    assert.deepEqual(samplesInsideRestart([{ at: 1 }], [{ at: 2, ok: true, marker: 'v1' }, { at: 3, ok: true, marker: 'v2-x' }], { before: 'v1', after: 'v2-x' }), []);
});

const agentRecord = (repoName, agentName, suffix, extra = {}) => ({ repoName, agentName, containerId: suffix.repeat(64).slice(0, 64),
    instanceId: `instance-${suffix}`, enableGeneration: `generation-${suffix}`, ...extra });

test('identities come from exactly one live runtime per agent and compare on all three fields', () => {
    const evidence = { outerContainerId: 'o'.repeat(64), agents: [agentRecord(layout.inner, 'alpha', 'a'), agentRecord(layout.inner, 'beta', 'b'),
        agentRecord('other', 'alpha', 'c')] };
    const alpha = identityOf(evidence, layout.alpha);
    assert.deepEqual(alpha, { containerId: 'a'.repeat(64), instanceId: 'instance-a', enableGeneration: 'generation-a' });
    assert.throws(() => identityOf(evidence, layout.gamma), /found 0/u);
    assert.throws(() => identityOf({ agents: [...evidence.agents, agentRecord(layout.inner, 'alpha', 'd')] }, layout.alpha), /found 2/u);
    assert.equal(sameIdentity(alpha, { ...alpha }), true);
    for (const field of ['containerId', 'instanceId', 'enableGeneration']) assert.equal(sameIdentity(alpha, { ...alpha, [field]: 'changed' }), false);
    assert.equal(sameIdentity(alpha, undefined), false);
});

test('RoboTeam must run from a managed checkout inside .ploinky/repos', () => {
    const root = fs.realpathSync(temp());
    try {
        const managed = path.join(root, '.ploinky', 'repos', 'AchillesIDE', 'roboTeamAgent');
        const workspace = path.join(root, 'AchillesIDE', 'roboTeamAgent');
        fs.mkdirSync(managed, { recursive: true });
        fs.mkdirSync(workspace, { recursive: true });
        const evidence = { outerContainerId: 'o'.repeat(64), agents: [agentRecord('AchillesIDE', 'roboTeamAgent', 'r')] };
        const inspectWith = source => () => ({ Mounts: [{ Destination: '/Agent', Source: '/elsewhere' }, { Destination: '/code', Source: source }] });
        assert.deepEqual(roboTeamSource({ evidence, workspaceRoot: root, inspect: inspectWith(managed) }),
            { source: managed, repos: path.join(root, '.ploinky', 'repos') });
        assert.throws(() => roboTeamSource({ evidence, workspaceRoot: root, inspect: inspectWith(workspace) }), /new local deployment/u);
        assert.throws(() => roboTeamSource({ evidence, workspaceRoot: root, inspect: inspectWith(path.join(root, '.ploinky', 'repos')) }), /not inside/u);
        assert.throws(() => roboTeamSource({ evidence, workspaceRoot: root, inspect: () => ({ Mounts: [] }) }), /0 mounts/u);
        assert.throws(() => roboTeamSource({ evidence, workspaceRoot: root, inspect: () => null }), /not present/u);
        assert.throws(() => roboTeamSource({ evidence: { agents: [] }, workspaceRoot: root, inspect: inspectWith(managed) }), /found 0/u);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the Router log is read tolerantly and its two lines are checked field by field', () => {
    const root = temp();
    try {
        assert.deepEqual(readRouterLog(root), []);
        const logged = { type: 'marketplace_lifecycle', agentRef: layout.alpha.ref, action: LIFECYCLE_ACTION, result: 'succeeded', actorKind: 'agent',
            actorLabel: 'default', workingFolder: layout.inner, session: UUID_A };
        const refused = { type: 'marketplace_lifecycle_refused', agentRef: layout.gamma.ref, actorKind: 'agent', code: REFUSAL_CODE,
            workingFolder: layout.inner, session: UUID_A };
        fs.mkdirSync(path.join(root, '.ploinky', 'logs'), { recursive: true });
        fs.writeFileSync(path.join(root, '.ploinky', 'logs', 'router.log'), [JSON.stringify({ type: 'http_request' }), 'not json', '',
            '{"truncated":', JSON.stringify(logged), JSON.stringify(refused), JSON.stringify([1])].join('\n'));
        const entries = readRouterLog(root);
        assert.equal(entries.length, 3);
        assert.deepEqual(lifecycleLines(entries, layout.alpha.ref, 'marketplace_lifecycle'), [logged]);
        assert.deepEqual(lifecycleLines(entries, layout.gamma.ref, 'marketplace_lifecycle_refused'), [refused]);
        assert.deepEqual(lifecycleLines(entries, layout.gamma.ref, 'marketplace_lifecycle'), []);
        const expectedLogged = { agent: layout.alpha, robotName: 'default', workingFolder: layout.inner };
        const expectedRefused = { agent: layout.gamma, workingFolder: layout.inner };
        assert.deepEqual(loggedLineProblems(logged, expectedLogged), []);
        assert.deepEqual(refusedLineProblems(refused, expectedRefused), []);
        for (const [change, text] of [[{ result: 'failed' }, /result/u], [{ actorLabel: 'x' }, /actorLabel/u], [{ workingFolder: 'x' }, /workingFolder/u],
            [{ session: 'nope' }, /session/u], [{ actorKind: 'admin' }, /actorKind/u], [{ agentRef: 'other' }, /agentRef/u]]) {
            assert.match(loggedLineProblems({ ...logged, ...change }, expectedLogged).join('\n'), text);
        }
        for (const [change, text] of [[{ code: 'agent_not_enabled' }, /code/u], [{ session: 1 }, /session/u], [{ workingFolder: 'x' }, /workingFolder/u]]) {
            assert.match(refusedLineProblems({ ...refused, ...change }, expectedRefused).join('\n'), text);
        }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('conversations are the session folders of the working folder, and only a staged restart-agent link counts as the skill being offered', () => {
    const root = temp();
    try {
        assert.deepEqual(conversationSessions(root, layout.inner), []);
        const sessions = path.join(root, layout.inner, '.roboteam', 'sessions');
        const offered = path.join(sessions, UUID_A, 'skills');
        const bare = path.join(sessions, '22222222-3333-4444-8555-666666666666', 'skills');
        fs.mkdirSync(offered, { recursive: true });
        fs.mkdirSync(bare, { recursive: true });
        fs.mkdirSync(path.join(sessions, 'not-a-session'));
        fs.writeFileSync(path.join(sessions, 'stray.txt'), '');
        // The link target only exists inside the robot's sandbox, so it dangles on the host and is still a link.
        fs.symlinkSync('/workspace/roboteam-skill-0', path.join(offered, 'restart-agent'), 'dir');
        fs.symlinkSync('/workspace/roboteam-skill-1', path.join(bare, 'other-skill'), 'dir');
        assert.deepEqual(conversationSessions(root, layout.inner), [
            { id: UUID_A, skillLink: true }, { id: '22222222-3333-4444-8555-666666666666', skillLink: false }]);
        fs.rmSync(path.join(offered, 'restart-agent'));
        fs.mkdirSync(path.join(offered, 'restart-agent'));
        assert.equal(conversationSessions(root, layout.inner)[0].skillLink, false, 'a plain folder is not a staged link');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the spec has one way to start the skill, the documented command, and one environment switch, the profile flag', () => {
    const source = fs.readFileSync(path.join(here, '..', SPEC), 'utf8');
    assert.deepEqual([...new Set([...source.matchAll(/process\.env\.([A-Z0-9_]+)/gu)].map(match => match[1]))].sort(),
        ['SMOKE_BOX_BASE_URL', 'SMOKE_COPILOT_RELEASE_EVIDENCE', 'SMOKE_ROBOT_AGENT_RESTART']);
    assert.equal(source.match(/const SCRIPT = /gu).length, 1);
    assert.match(source, /const SCRIPT = 'node \.agents\/skills\/restart-agent\/scripts\/run\.mjs';/u);
    assert.doesNotMatch(source, /readlink|realpath\(.*skills/u);
});
