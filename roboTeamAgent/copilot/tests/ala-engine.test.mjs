import test from 'node:test';
import './helpers/isolated-ala-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveAlaCommand } from '../../server/ala-command.mjs';
import { createAlaEngine } from '../src/lib/execution/alaEngine.mjs';
import { ConversationSessionStore } from '../src/lib/storage/conversationSessionStore.mjs';
import { HUMAN_REPORT_INSTRUCTIONS, INITIAL_SKILL_INSTRUCTIONS } from '../src/lib/prompts.mjs';
import { createCopilotPublisher } from '../src/lib/liveSessions/publisher.mjs';
import { LiveSessionsIpcServer } from '../../server/live-sessions/ipc-server.mjs';
import { LiveSessionsRegistry } from '../../server/live-sessions/registry.mjs';
import { socketFixture } from '../../tests/helpers/live-sessions-ipc-client.mjs';
import { createHumanInputChannel } from '../../server/human-input-channel.mjs';
import { createRunManagerRoboWork } from './helpers/robowork-run-stand-in.mjs';

const childEntry = fileURLToPath(new URL('./fixtures/ala-engine-child.mjs', import.meta.url));

async function loadAlaConfigModule() {
    const root = path.dirname(path.dirname(await fs.realpath(resolveAlaCommand())));
    return import(pathToFileURL(path.join(root, 'src', 'config.mjs')).href);
}

test('queued native input permits another final event and returns the last execution result', async (t) => {
    const h = await harness(t);
    const events = [];
    const result = await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'QUEUED_FOLLOWUP',
        onEvent: (event) => events.push(event) });
    assert.equal(events.filter((event) => event.type === 'coding-agent-final').length, 2);
    assert.equal(JSON.parse(result.outputText).prompt.includes('QUEUED_FOLLOWUP'), true);
});

test('the workspace root itself is refused as a robot working directory', async (t) => {
    const h = await harness(t, {}, { workspaceAtRoot: true });
    await assert.rejects(h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'ROOT_WORKSPACE' }), /workspace root is not available to a robot/);
});
function deferred() {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
}

async function harness(t, interactions = {}, { workspaceAtRoot = false, permissionMode = 'ask-for-approval', execution = {}, webchatLogsBase = '', skillSnapshot = {}, livePublisher = null, backgroundTasks = undefined, roboWork = undefined,
    // The Router's lifecycle scope: by default nothing is available, so a turn neither adds restart-agent nor reaches a real client.
    lifecycleClient = { async scope() { return { status: 200, body: { lifecycleScope: { available: false } } }; } } } = {}) {
    const workingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'achilles-engine-'));
    const oldRoot = process.env.PLOINKY_WORKSPACE_ROOT;
    process.env.PLOINKY_WORKSPACE_ROOT = workspaceAtRoot ? workingDir : path.dirname(workingDir);
    t.after(() => { if (oldRoot === undefined) delete process.env.PLOINKY_WORKSPACE_ROOT; else process.env.PLOINKY_WORKSPACE_ROOT = oldRoot; });
    const store = new ConversationSessionStore({ workingDir });
    const session = await store.createSession();
    let records = [{ name: 'bash', description: 'Run commands', skillDir: workingDir, enabled: true }];
    // Each harness has its own robot home holding the ALA config.
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'achilles-engine-home-'));
    const oldHome = process.env.ACHILLES_ALA_HOME;
    process.env.ACHILLES_ALA_HOME = home;
    t.after(() => { if (oldHome === undefined) delete process.env.ACHILLES_ALA_HOME; else process.env.ACHILLES_ALA_HOME = oldHome; });
    const alaConfig = await loadAlaConfigModule();
    const configFile = path.join(home, '.ala', 'config.json');
    const setModels = (models) => alaConfig.saveConfig(configFile, { codingAgent: 'codex', models, efforts: {} });
    await setModels({ codex: 'native-first' });
    const refreshCalls = [];
    const catalog = { async refresh(_sessionId, options = {}) { refreshCalls.push(options); return { ...skillSnapshot, skills: records.map((record) => ({ ...record })),
        taskRepositories: records.filter((record) => record.enabled).map((record) => record.skillDir) }; } };
    const installation = {
        entryPath: childEntry, loadConfig: alaConfig.loadConfig,
        saveConfig() { throw new Error('Execution must not write an ALA config'); },
        async discoverCodingAgents() { return [{ name: 'codex', binary: process.execPath, available: true }]; },
    };
    const robotId = 'robot-a';
    // RoboWork runs the turn; its stand-in starts the fixture where ALA would start.
    const standIn = roboWork ? null : await createRunManagerRoboWork({ workspaceRoot: process.env.PLOINKY_WORKSPACE_ROOT, home, childEntry,
        robot: { config: () => installation.loadConfig(configFile), agents: () => installation.discoverCodingAgents({ env: process.env }) } });
    const engine = createAlaEngine({ workingDir, sessionStore: store, skillCatalog: catalog, installation,
        execution: { robotId, ...execution }, webchatLogsBase, livePublisher, backgroundTasks, roboWork: roboWork || standIn, lifecycleClient,
        settings: { readAchillesSettings: () => ({}), getPermissionMode: () => permissionMode },
        interactions: { cancelTurn() {}, resolve() {}, ...interactions } });
    t.after(async () => { await engine.close(); await standIn?.close(); await fs.rm(workingDir, { recursive: true, force: true }); await fs.rm(home, { recursive: true, force: true }); });
    return { workingDir, engine, store, installation, refreshCalls, roboWork: standIn, sessionId: session.sessionId, home, configFile,
        setSkills: (next) => { records = next; }, setModels };
}

// A resident RoboWork stand-in: the robot exists, no run is listed, and run_start fails as told.
function refusingRoboWork(code) {
    const calls = [];
    return { calls, async call(name, args) {
        calls.push(name);
        if (name === 'robot_config') return { homeTarget: '/home/robot-a', models: { codex: 'm' }, efforts: {}, codingAgent: 'codex', agents: [{ name: 'codex', available: true }] };
        if (name === 'run_list') return [];
        if (name === 'run_start') throw Object.assign(new Error(`Start failed: ${code}`), { code });
        return {};
    } };
}

test('a refused run start drops the saved run, so a later turn is not blamed on run ownership', { timeout: 15000 }, async (t) => {
    for (const code of ['CWD_REFUSED', 'FOLDER_REFUSED']) {
        const roboWork = refusingRoboWork(code);
        const h = await harness(t, {}, { roboWork, execution: { robotId: 'robot-a' } });
        await assert.rejects(h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Refused' }), new RegExp(`Start failed: ${code}`));
        assert.equal(h.store.loadSession(h.sessionId).remoteRun, undefined);
        assert.deepEqual(roboWork.calls.filter(name => name === 'run_start'), ['run_start']);
        await assert.rejects(h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Again' }), error => !/not owned/u.test(error.message));
    }
});

test('a transient RoboWork failure keeps the saved run so it can reattach', { timeout: 15000 }, async (t) => {
    const roboWork = refusingRoboWork('ROBOWORK_UNAVAILABLE');
    const h = await harness(t, {}, { roboWork, execution: { robotId: 'robot-a' } });
    await assert.rejects(h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Unavailable' }), /Start failed: ROBOWORK_UNAVAILABLE/);
    assert.ok(h.store.loadSession(h.sessionId).remoteRun?.runId);
});

test('a competing turn is rejected before placeholders, while native approval is waiting', { timeout: 15000 }, async (t) => {
    const requested = deferred();
    const answer = deferred();
    const h = await harness(t, { request() { requested.resolve(); return answer.promise; } });
    const first = h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'APPROVAL' });
    await requested.promise;
    const before = h.store.loadSession(h.sessionId);
    await assert.rejects(h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Competing prompt' }), /busy|running|lease|held/i);
    assert.deepEqual(h.store.loadSession(h.sessionId), before);
    answer.resolve('deny');
    const result = await first;
    assert.equal(JSON.parse(result.outputText).choice, 'deny');
    assert.equal(result.session.messages.filter((message) => message.role === 'assistant').length, 1);
    assert.equal(result.session.messages.at(-1).status, 'completed');
});

test('stderr final and stdout produce one persisted answer; live selection is prepared for the next turn', async (t) => {
    const originalSecret = process.env.PLOINKY_AGENT_SECRET;
    process.env.PLOINKY_AGENT_SECRET = 'parent-only-credential';
    t.after(() => {
        if (originalSecret === undefined) delete process.env.PLOINKY_AGENT_SECRET;
        else process.env.PLOINKY_AGENT_SECRET = originalSecret;
    });
    const h = await harness(t);
    const events = [];
    const result = await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'PRIVATE_USER_PROMPT',
        context: { invocationToken: 'secret-token-for-test', rawText: 'Original UI request' }, onEvent: (event) => events.push(event) });
    const output = JSON.parse(result.outputText);
    assert.equal(output.privatePrompt, true);
    assert.equal(output.credential, null);
    assert.equal(output.model, 'native-first');
    assert.equal(output.modelOverride, null);
    // RoboTeam resolves the robot's agent and names it to RoboWork.
    assert.equal(output.ca, 'codex');
    assert.equal(result.session.messages[0].text, 'Original UI request');
    assert.equal(result.session.messages[1].text, result.outputText);
    // Progress is transient: it is emitted as events but never persisted on the message.
    assert.deepEqual(result.session.messages[1].progress, []);
    assert.ok(events.some((event) => event.type === 'progress' && /Connecting to robot/.test(event.reason || '')));
    assert.ok(events.some((event) => event.type === 'progress' && event.reason === 'Starting ALA'));
    assert.ok(events.some((event) => event.type === 'coding-agent-message' && event.message === 'Visible progress'));
    assert.equal(events.filter((event) => event.type === 'coding-agent-final').length, 1);
    assert.equal(JSON.stringify(events).includes('secret-token-for-test'), false);
    assert.equal(JSON.stringify(result.session).includes('secret-token-for-test'), false);
    h.setSkills([{ name: 'bash', skillDir: h.workingDir, enabled: false }]);
    await h.setModels({});
    const next = JSON.parse((await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Second' })).outputText);
    assert.equal(next.resumed, true);
    assert.equal(next.model, null);
    // RoboWork starts ALA with no task repositories at all.
    assert.equal(next.repositories, undefined);
    assert.deepEqual(next.config.models, {});
    assert.equal(next.prompt.includes('PRIVATE_USER_PROMPT'), false);
});

test('native metadata mismatch and missing continuation preserve the conversation byte-for-byte', async (t) => {
    const h = await harness(t);
    await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'First' });
    const transcript = path.join(h.workingDir, '.roboteam', '.ala', 'sessions', `${h.sessionId}.jsonl`);
    const original = await fs.readFile(transcript, 'utf8');
    const before = await fs.readFile(h.store.sessionPath(h.sessionId), 'utf8');
    await fs.appendFile(transcript, `${JSON.stringify({ seq: 999, type: 'continuation', agent: 'opencode', continuation: { sessionId: 'other' } })}\n`);
    await assert.rejects(h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Do not append' }), /mismatch/);
    assert.equal(await fs.readFile(h.store.sessionPath(h.sessionId), 'utf8'), before);
    await fs.writeFile(transcript, original);
    await fs.rm(transcript);
    await assert.rejects(h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Do not replace' }), /transcript is missing/);
    assert.equal(await fs.readFile(h.store.sessionPath(h.sessionId), 'utf8'), before);
});

test('UI history is never replayed and subsequent turns resume the native conversation', async (t) => {
    const h = await harness(t);
    const command = await h.store.beginCommand({ sessionId: h.sessionId, text: '/history' });
    await h.store.completeCommand(h.sessionId, command.assistantMessageId, 'EXCLUDED_COMMAND_RESULT');
    const previous = await h.store.beginTurn({ sessionId: h.sessionId, text: 'LEGACY_MARKER' });
    await h.store.completeTurn(h.sessionId, previous.assistantMessageId, 'Legacy reply');
    const first = JSON.parse((await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Now' })).outputText);
    assert.ok(first.prompt.includes(INITIAL_SKILL_INSTRUCTIONS));
    assert.ok(first.prompt.includes(HUMAN_REPORT_INSTRUCTIONS));
    assert.ok(first.prompt.endsWith('\n\nNow'));
    assert.equal(first.prompt.includes('EXCLUDED_COMMAND_RESULT'), false);
    const second = JSON.parse((await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Again' })).outputText);
    // The resumed native session already holds the system instructions.
    assert.equal(second.prompt, 'Again');
    assert.equal(second.resumed, true);
});

test('cancelling one owned child interrupts only its turn and releases its execution lease', { timeout: 15000 }, async (t) => {
    const requested = deferred();
    const h = await harness(t, { request(_event, { signal }) {
        requested.resolve();
        return new Promise((resolve) => signal.addEventListener('abort', () => resolve(null), { once: true }));
    } });
    const other = await h.store.createSession();
    const controller = new AbortController();
    const first = h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'APPROVAL', signal: controller.signal });
    const rejected = assert.rejects(first, (error) => error.exitCode === 130 && error.systemInterruption !== true);
    await requested.promise;
    const second = h.engine.executeTurn({ sessionId: other.sessionId, prompt: 'Unaffected session' });
    controller.abort();
    await rejected;
    assert.equal(h.store.loadSession(h.sessionId).messages.at(-1).status, 'interrupted');
    assert.equal((await second).session.messages.at(-1).status, 'completed');
    assert.equal((await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Resume after interruption' })).session.messages.at(-1).status, 'completed');
});

test('RoboWork shutdown carries a typed system interruption through the native engine', { timeout: 15000 }, async t => {
    const requested = deferred();
    const h = await harness(t, { request() { requested.resolve(); return new Promise(() => {}); } }, { execution: { workflowExecution: true } });
    const turn = h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'APPROVAL' });
    const rejected = assert.rejects(turn, error => error.exitCode === 130 && error.systemInterruption === true);
    await requested.promise;
    await h.roboWork.manager.close();
    await rejected;
});

for (const [prompt, expected] of [['MALFORMED', /Malformed mandatory ALA event JSON/], ['NONZERO', /ALA execution failed \(7\)/]]) {
    test(`${prompt} native failure is not a successful assistant answer`, { timeout: 15000 }, async (t) => {
        const h = await harness(t);
        await assert.rejects(h.engine.executeTurn({ sessionId: h.sessionId, prompt }), expected);
        assert.equal(h.store.loadSession(h.sessionId).messages.at(-1).status, 'failed');
    });
}

test('coding provider names remain ordinary prompts without removed launcher routing', async (t) => {
    const h = await harness(t);
    h.setSkills([
        { name: 'bash', skillDir: h.workingDir, enabled: true },
    ]);
    const delegated = JSON.parse((await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Ask codex to review this project' })).outputText);
    assert.ok(delegated.prompt.endsWith('\n\nAsk codex to review this project'));
    const mentioned = JSON.parse((await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'What is Codex?' })).outputText);
    assert.equal(mentioned.prompt, 'What is Codex?');
});


test('the prompt carries no workflow catalog; robots list workflows through a skill', async t => {
    const h = await harness(t);
    const result = await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Review the report' });
    const output = JSON.parse(result.outputText);
    assert.match(output.prompt, /Review the report/);
    assert.doesNotMatch(output.prompt, /Available workflow types|catalog data/);
    assert.doesNotMatch(output.prompt, /You cannot run tasks yourself/);
});

test('explicit skill selection stays in the caller prompt without ALA skill options', async t => {
    const h = await harness(t);
    const output = JSON.parse((await h.engine.executeTurn({ sessionId: h.sessionId,
        prompt: 'Inspect the project', skillName: 'bash' })).outputText);
    assert.match(output.prompt, /Inspect the project/);
    assert.match(output.prompt, /Use the selected skill at \.agents\/skills\/bash\/SKILL\.md/);
    assert.equal(output.skill, null);
    await assert.rejects(h.engine.executeTurn({ sessionId: h.sessionId,
        prompt: 'Inspect', skillName: 'missing' }), /missing or disabled/);
});

test('model and effort persist only in session metadata and survive continuation and reset', async (t) => {
    const api = await loadAlaConfigModule();
    const h = await harness(t);
    await h.engine.setModel({ sessionId: h.sessionId, backend: 'codex', model: 'native-new', effort: 'high' });
    const events = [];
    const first = await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'First', onEvent: (event) => events.push(event) });
    assert.equal(events.find((event) => event.type === 'coding-agent-selected').effort, 'high');
    const file = path.join(first.session.engine.home, '.ala/config.json');
    assert.equal((await api.loadConfig(file)).efforts.codex, undefined);
    assert.equal((await api.loadConfig(file)).models.codex, 'native-first');
    const metadata = JSON.parse(await fs.readFile(h.store.sessionPath(h.sessionId), 'utf8'));
    assert.deepEqual(metadata.modelOverride, { backend: 'codex', model: 'native-new', effort: 'high' });
    const reloaded = new ConversationSessionStore({ workingDir: h.workingDir });
    assert.deepEqual(reloaded.loadSession(h.sessionId).modelOverride, metadata.modelOverride);
    const output = JSON.parse(first.outputText);
    assert.equal(output.modelOverride, 'native-new');
    assert.equal(output.effortOverride, 'high');
    assert.equal(output.config.models.codex, 'native-new');
    assert.equal(output.config.efforts.codex, 'high');
    const next = JSON.parse((await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Second' })).outputText);
    assert.equal(next.resumed, true);
    assert.equal(next.config.efforts.codex, 'high');
    await h.engine.setModel({ sessionId: h.sessionId, backend: 'codex', model: null });
    const reset = JSON.parse((await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Third' })).outputText);
    assert.equal(reset.config.models.codex, 'native-first');
    assert.equal(h.store.loadSession(h.sessionId).modelOverride, undefined);
    assert.equal(reset.config.efforts.codex, undefined);
    assert.equal(reset.modelOverride, null);
    assert.equal(reset.effortOverride, null);
});


test('caller system instructions open the session once; resumed turns carry only the user message', async t => {
    const h = await harness(t, {}, { execution: { systemPrompt: 'Generate a directed task graph.' } });
    const first = JSON.parse((await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'First request' })).outputText);
    assert.ok(first.prompt.startsWith('Generate a directed task graph.'));
    assert.ok(first.prompt.endsWith('First request'));
    const second = JSON.parse((await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Second request' })).outputText);
    assert.equal(second.prompt, 'Second request');
    const transcript = h.store.loadSession(h.sessionId).messages.filter((message) => message.role === 'user').map((message) => message.text);
    assert.deepEqual(transcript, ['First request', 'Second request']);
    await assert.rejects(fs.stat(path.join(h.workingDir, '.roboteam', 'turns')), { code: 'ENOENT' });
});

test('a webchat turn links the coding-agent output ALA recorded for it', async (t) => {
    const h = await harness(t, {}, { webchatLogsBase: '/base-agent-additional-server/roboTeamAgent/3001/webchat-logs' });
    const result = await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Thinking', context: { sourceTabId: 'tab-a' } });
    const answer = result.session.messages.at(-1);
    assert.match(answer.text,
        /\[View Thinking\]\(\/base-agent-additional-server\/roboTeamAgent\/3001\/webchat-logs\/[a-f0-9-]{36}\/[a-f0-9-]{36}\)/);
    const { turn, ala } = h.store.turnForMessage(h.sessionId, answer.id);
    assert.equal(turn.turnId, result.turnId);
    assert.deepEqual(ala.messages.map((entry) => entry.text), ['Visible progress']);
    assert.equal(ala.user, 'Thinking');
    // No per-turn log is stored; only the copilot diagnostics file may exist in the private logs directory.
    const logs = await fs.readdir(path.join(h.workingDir, '.roboteam', 'logs')).catch((error) => { if (error.code === 'ENOENT') return []; throw error; });
    assert.deepEqual(logs.filter((name) => name !== 'copilot-diagnostics.jsonl'), []);
});

test('a non-webchat turn keeps only the answer without a log link', async (t) => {
    const h = await harness(t, {}, { webchatLogsBase: '/base-agent-additional-server/roboTeamAgent/3001/webchat-logs' });
    const result = await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'No tab' });
    assert.equal(result.session.messages.at(-1).text.includes('View Thinking'), false);
    assert.equal(result.session.messages.at(-1).text, result.outputText);
});

test('workflow human-input channel is mounted explicitly into the native sandbox', async t => {
    const h = await harness(t);
    const previous = process.env.ROBOTEAM_HUMAN_INPUT_DIRECTORY;
    process.env.ROBOTEAM_HUMAN_INPUT_DIRECTORY = h.workingDir;
    t.after(() => {
        if (previous === undefined) delete process.env.ROBOTEAM_HUMAN_INPUT_DIRECTORY;
        else process.env.ROBOTEAM_HUMAN_INPUT_DIRECTORY = previous;
    });
    const result = await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Check workflow callback mount' });
    // RoboWork mounts the channel; the callbacks it carries are relayed to the directory named by the environment.
    assert.ok(h.roboWork.starts[0].channels.some(channel => channel.name === 'human-input'));
    assert.ok(JSON.parse(result.outputText).folders.some(folder => folder.alias === 'roboflow-human-input'));
});

test('a human-input callback from the run reaches the workflow channel named by the environment', async t => {
    const received = [];
    const channel = await createHumanInputChannel({ request: async (input) => { received.push(input); return { id: 'question-1' }; },
        stop: async () => {}, graceMs: 600000 });
    const previous = process.env.ROBOTEAM_HUMAN_INPUT_DIRECTORY;
    process.env.ROBOTEAM_HUMAN_INPUT_DIRECTORY = channel.directory;
    t.after(async () => {
        if (previous === undefined) delete process.env.ROBOTEAM_HUMAN_INPUT_DIRECTORY;
        else process.env.ROBOTEAM_HUMAN_INPUT_DIRECTORY = previous;
        await channel.close();
    });
    const h = await harness(t);
    const output = JSON.parse((await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'HUMAN_INPUT_CALLBACK' })).outputText);
    assert.equal(output.humanInput.status, 200);
    assert.equal(output.humanInput.body.id, 'question-1');
    assert.deepEqual(received, [{ question: 'Which one?' }]);
});

test('an explicit task agent and model are passed to ALA; otherwise ALA reads them from the robot config', async t => {
    const plain = await harness(t);
    const fromConfig = JSON.parse((await plain.engine.executeTurn({ sessionId: plain.sessionId, prompt: 'Config' })).outputText);
    assert.deepEqual([fromConfig.ca, fromConfig.modelOverride, fromConfig.model], ['codex', null, 'native-first']);
    const task = await harness(t, {}, { execution: { backend: 'codex', model: 'task-model' } });
    const explicit = JSON.parse((await task.engine.executeTurn({ sessionId: task.sessionId, prompt: 'Task' })).outputText);
    assert.deepEqual([explicit.ca, explicit.modelOverride, explicit.model], ['codex', 'task-model', 'task-model']);
    assert.deepEqual(await task.engine.getModel({ sessionId: task.sessionId }), { backend: 'codex', model: 'task-model', effort: null });
});

test('a conversation whose agent the robot no longer enables asks for a new session', async (t) => {
    const h = await harness(t);
    await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Now' });
    h.installation.discoverCodingAgents = async () => [{ name: 'claude', binary: process.execPath, available: true }];
    const expected = { message: 'This conversation used Codex, which is unavailable on this robot. Create a new session.' };
    await assert.rejects(h.engine.getModel({ sessionId: h.sessionId }), expected);
    await assert.rejects(h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Again' }), expected);
});


test('concurrent sessions keep independent model and effort choices while default sessions follow the robot', async t => {
    const h = await harness(t);
    const api = await loadAlaConfigModule();
    await api.saveConfig(h.configFile, { codingAgent: 'codex', models: { codex: 'robot-model' }, efforts: { codex: 'low' } });
    const second = await h.store.createSession({ select: false });
    const inherited = await h.store.createSession({ select: false });
    await Promise.all([
        h.engine.setModel({ sessionId: h.sessionId, backend: 'codex', model: 'robot-model', effort: null }),
        h.engine.setModel({ sessionId: second.sessionId, backend: 'codex', model: 'other-model', effort: 'high' }),
    ]);
    const results = await Promise.all([h.sessionId, second.sessionId, inherited.sessionId].map(sessionId =>
        h.engine.executeTurn({ sessionId, prompt: 'Inspect' }).then(result => JSON.parse(result.outputText))));
    assert.deepEqual(results.map(result => [result.config.models.codex, result.config.efforts.codex]),
        [['robot-model', undefined], ['other-model', 'high'], ['robot-model', 'low']]);
    assert.deepEqual(results.map(result => [result.modelOverride, result.effortOverride]),
        [['robot-model', 'default'], ['other-model', 'high'], [null, null]]);
    assert.deepEqual(await api.loadConfig(h.configFile), { codingAgent: 'codex', models: { codex: 'robot-model' }, efforts: { codex: 'low' } });
    await h.setModels({ codex: 'new-default' });
    assert.equal((await h.engine.getModel({ sessionId: inherited.sessionId })).model, 'new-default');
    assert.equal((await h.engine.getModel({ sessionId: second.sessionId })).model, 'other-model');
    const reset = await h.engine.setModel({ sessionId: second.sessionId, backend: 'codex', model: null });
    assert.deepEqual(reset, { backend: 'codex', model: 'new-default', effort: null });
    await assert.rejects(h.engine.setModel({ sessionId: h.sessionId, backend: 'codex', model: '', effort: null }), /invalid_session_model/);
});


test('reported failure terminates ALA and persists a failed turn with the exact error', { timeout: 15000 }, async t => {
    const h = await harness(t, {}, { execution: { workflowExecution: true } });
    h.setSkills([{ name: 'report-task-blocked', description: 'Report inability to complete', skillDir: h.workingDir, enabled: true }]);
    const events = [];
    await assert.rejects(h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'FORCED_FAILURE', onEvent: event => events.push(event) }),
        error => error.message === 'Stopped at deployment: required access is unavailable.' && error.exitCode !== 130);
    assert.equal(events.filter(event => event.type === 'task-failed').length, 1);
    const session = h.store.loadSession(h.sessionId);
    const answer = session.messages.find(message => message.role === 'assistant');
    assert.equal(answer.status, 'failed');
    assert.equal(answer.text, 'Stopped at deployment: required access is unavailable.');
    h.setSkills([]);
    await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Continue after restoring access' });
});


test('the required report-task-blocked skill is exported, so a masked .ploinky cannot empty it', async t => {
    const h = await harness(t, {}, { execution: { workflowExecution: true } });
    h.setSkills([{ name: 'report-task-blocked', description: 'Report inability to complete', skillDir: h.workingDir, enabled: true }]);
    const result = await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Normal chat' });
    const folder = JSON.parse(result.outputText).folders.find(entry => entry.alias === 'report-task-blocked');
    assert.equal(folder.expose, true);
});

test('ordinary chat cannot use forced failure even if a stale catalog contains the skill', async t => {
    const h = await harness(t);
    h.setSkills([{ name: 'report-task-blocked', description: 'Stale skill', skillDir: h.workingDir, enabled: true }]);
    const result = await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Normal chat' });
    const output = JSON.parse(result.outputText);
    assert.equal(output.folders.some(folder => folder.alias === 'roboteam-task-failure'), false);
    assert.equal(output.folders.some(folder => folder.alias === 'report-task-blocked'), false);
    assert.equal(output.prompt.includes('/workspace/report-task-blocked'), false);
});

test('first and resumed turns export only session skills while preserving the private mask and Claude alias', async t => {
    const snapshot = {};
    const h = await harness(t, {}, { skillSnapshot: snapshot });
    snapshot.skillsDirectory = path.join(h.workingDir, '.roboteam/sessions', h.sessionId, 'skills');
    await fs.mkdir(snapshot.skillsDirectory);
    await fs.mkdir(path.join(h.workingDir, '.agents/skills'), { recursive: true });
    await fs.symlink('.agents', path.join(h.workingDir, '.claude'));
    const target = path.join(h.workingDir, '.agents/skills');
    for (const resumed of [false, true]) {
        const response = JSON.parse((await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'SESSION_SKILLS' })).outputText);
        assert.equal(response.resumed, resumed);
        assert.ok(response.folders.some(folder => folder.source === snapshot.skillsDirectory && folder.target === target && folder.expose));
        assert.equal(response.folders.some(folder => folder.target === path.join(h.workingDir, '.claude/skills')), false);
    }
    await assert.rejects(fs.stat(path.join(path.dirname(snapshot.skillsDirectory), 'ala-config.json')), { code: 'ENOENT' });
});

test('workflow execution reads current model and effort from robot home without argument overrides', async t => {
    const h = await harness(t, {}, { execution: { workflowExecution: true } });
    const api = await loadAlaConfigModule();
    for (const [model, effort] of [['workflow-first', 'low'], ['workflow-next', 'high']]) {
        await api.saveConfig(h.configFile, { codingAgent: 'codex', models: { codex: model }, efforts: { codex: effort } });
        const output = JSON.parse((await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Run workflow phase' })).outputText);
        assert.equal(output.config.models.codex, model);
        assert.equal(output.config.efforts.codex, effort);
        assert.equal(output.modelOverride, null);
        assert.equal(output.effortOverride, null);
        assert.equal(output.resumed, model === 'workflow-next');
    }
    await assert.rejects(fs.stat(path.join(path.dirname(h.store.sessionPath(h.sessionId)), 'ala-config.json')), { code: 'ENOENT' });
});

test('a lease release failure inside executeTurn is logged as an error record, not swallowed silently', { timeout: 15000, skip: existsSync('/proc/self/stat') ? false : 'workspace locks require Linux /proc' }, async (t) => {
    const lines = [];
    const oldMode = process.env.ROBOTEAM_COPILOT_DIAGNOSTICS;
    process.env.ROBOTEAM_COPILOT_DIAGNOSTICS = 'stderr';
    t.after(() => { if (oldMode === undefined) delete process.env.ROBOTEAM_COPILOT_DIAGNOSTICS; else process.env.ROBOTEAM_COPILOT_DIAGNOSTICS = oldMode; });
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk) => { lines.push(String(chunk)); return true; };
    t.after(() => { process.stderr.write = originalWrite; });
    let workingDir;
    // The catalog release runs just before the lease release; replace the lease owner there.
    const release = async () => {
        const locks = path.join(workingDir, '.roboteam', 'locks');
        const name = (await fs.readdir(locks)).find((entry) => entry.startsWith('execution-'));
        const file = path.join(locks, name);
        const owner = JSON.parse(await fs.readFile(file, 'utf8'));
        await fs.writeFile(file, `${JSON.stringify({ ...owner, token: '00000000-0000-4000-8000-000000000000' })}\n`);
    };
    const h = await harness(t, {}, { skillSnapshot: { release } });
    workingDir = h.workingDir;
    await assert.rejects(h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'RELEASE_FAILS' }),
        { code: 'WORKSPACE_STATE_LOCK_RECOVERY' });
    const file = path.join(h.workingDir, '.roboteam', 'logs', 'copilot-diagnostics.jsonl');
    const records = (await fs.readFile(file, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    const events = records.map((record) => record.event);
    for (const expected of ['turn.start', 'turn.lease.acquired', 'turn.turn.begun', 'turn.child.spawned',
        'turn.childDone.resolved', 'turn.completeTurn.done', 'turn.finally.entered']) {
        assert.ok(events.includes(expected), `missing ${expected}`);
    }
    const stepError = records.find((record) => record.event === 'turn.finally.step.error' && record.step === 'release');
    assert.equal(stepError.code, 'WORKSPACE_STATE_LOCK_RECOVERY');
    assert.match(stepError.stack, /removeOwned/);
    assert.ok(records.some((record) => record.event === 'turn.finally.step.end' && record.step === 'active.delete/finish'));
    assert.ok(lines.some((line) => line.includes('"turn.finally.step.error"')), 'the error also reaches stderr');
    await fs.rm(path.join(h.workingDir, '.roboteam', 'locks'), { recursive: true, force: true });
});

test('a session lease whose lock file inode changed mid-turn is released and the next turn runs', { timeout: 15000, skip: existsSync('/proc/self/stat') ? false : 'workspace locks require Linux /proc' }, async (t) => {
    let workingDir;
    let replaced = false;
    // The catalog release runs just before the lease release. Rewrite the lease
    // with identical bytes and a new inode, as a virtiofs guest can observe.
    const release = async () => {
        if (replaced) return;
        replaced = true;
        const locks = path.join(workingDir, '.roboteam', 'locks');
        const file = path.join(locks, (await fs.readdir(locks)).find((entry) => entry.startsWith('execution-')));
        const before = (await fs.stat(file)).ino;
        await fs.writeFile(`${file}.copy`, await fs.readFile(file));
        await fs.rename(`${file}.copy`, file);
        assert.notEqual((await fs.stat(file)).ino, before);
    };
    const h = await harness(t, {}, { skillSnapshot: { release } });
    workingDir = h.workingDir;
    const first = await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'First turn' });
    assert.equal(replaced, true);
    assert.equal(first.session.messages.at(-1).status, 'completed');
    const second = await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Second turn' });
    assert.equal(second.session.messages.at(-1).status, 'completed');
    const file = path.join(h.workingDir, '.roboteam', 'logs', 'copilot-diagnostics.jsonl');
    const records = (await fs.readFile(file, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(records.some((record) => record.event === 'lock.remove' && record.result === 'identity-changed-token-match'));
    assert.equal(records.some((record) => record.event === 'lock.release.error'), false);
});

// Live Sessions publishing (P3.3). A recording publisher stands in for the
// IPC client, except where the real publisher and IPC server are named.
function recordingPublisher() {
    const record = { starts: [], output: [], ends: [], order: [], ready: deferred() };
    return {
        record,
        startRun(options) {
            record.starts.push(options);
            record.order.push(['start', options.kind]);
            return {
                output(text, style) {
                    record.output.push([style, text]);
                    if (text.includes('READY')) record.ready.resolve();
                },
                status() {},
                end(result) { record.ends.push(result); record.order.push(['end', options.kind]); },
            };
        },
    };
}

const LOGS_BASE = '/base-agent-additional-server/roboTeamAgent/3001/webchat-logs';

test('publishing disabled makes no socket connection; enabled, the turn is listed and ends finished', { timeout: 15000 }, async (t) => {
    const { socketPath, cleanup } = await socketFixture();
    const registry = new LiveSessionsRegistry({ log: () => {} });
    let accepted = 0;
    const server = new LiveSessionsIpcServer({ registry, log: () => {} });
    server.server.on('connection', () => { accepted += 1; });
    await server.listen(socketPath);
    t.after(async () => { await server.close(); registry.close(); await cleanup(); });
    const disabled = createCopilotPublisher({}, { socketPath });
    assert.equal(disabled, null);
    const off = await harness(t, {}, { livePublisher: disabled, webchatLogsBase: LOGS_BASE });
    await off.engine.executeTurn({ sessionId: off.sessionId, prompt: 'Not published' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(accepted, 0, 'zero socket connections and writes');
    const publisher = createCopilotPublisher({ ROBOTEAM_LIVE_PUBLISH: 'copilot' }, { socketPath });
    t.after(() => publisher.close({ flushMs: 0 }));
    const on = await harness(t, {}, { livePublisher: publisher, webchatLogsBase: LOGS_BASE });
    const result = await on.engine.executeTurn({ sessionId: on.sessionId, prompt: 'Published turn', context: { rawText: 'Published turn' } });
    await publisher.close();
    for (let waited = 0; registry.list({ principal: 'user:root', canAdmin: true })[0]?.status !== 'finished' && waited < 3000; waited += 10) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const [row] = registry.list({ principal: 'user:root', canAdmin: true });
    assert.equal(accepted, 1);
    assert.equal(row.kind, 'copilot-turn');
    assert.equal(row.title, 'Copilot · Published turn');
    assert.equal(row.ownerState, 'unverified', 'a turn without a WebChat claim proves no owner');
    assert.equal(row.status, 'finished');
    assert.deepEqual(row.exit, { reason: 'finished', code: 0 });
    assert.equal(registry.runs.get(row.id).transcript, null, 'this IPC server has no transcript reader');
    assert.ok(result.assistantMessageId);
});

test('run-start carries the owner claim and the transcript link known before ALA starts', { timeout: 15000 }, async (t) => {
    const publisher = recordingPublisher();
    const h = await harness(t, {}, { livePublisher: publisher, webchatLogsBase: LOGS_BASE });
    const owner = Object.freeze({ claimId: 'c_owner' });
    const result = await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Linked', context: { rawText: 'Linked\nsecond line', liveOwner: owner } });
    const [start] = publisher.record.starts;
    assert.equal(start.kind, 'copilot-turn');
    assert.equal(start.owner, owner);
    assert.equal(start.title, 'Copilot · Linked');
    assert.equal(start.transcriptUrl, `${LOGS_BASE}/${h.sessionId}/${result.assistantMessageId}`);
    assert.match(start.transcriptUrl, /^\/base-agent-additional-server\/roboTeamAgent\/3001\/webchat-logs\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/);
    assert.deepEqual(publisher.record.ends, [{ status: 'finished', code: 0 }]);
    assert.ok(publisher.record.output.some(([style, text]) => style === 'output' && text === 'Visible progress'));
    assert.ok(publisher.record.output.some(([style, text]) => style === 'status' && /Coding agent: Codex/.test(text)));
});

test('a message control is written to ALA stdin with its id and resolves only on the matching receipt', { timeout: 15000 }, async (t) => {
    const publisher = recordingPublisher();
    const h = await harness(t, {}, { livePublisher: publisher });
    const turn = h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'LIVE_CONTROL' });
    await publisher.record.ready.promise;
    const control = publisher.record.starts[0].onControl;
    assert.equal(await control({ action: 'message', requestId: 'live-req-accept', message: 'accept' }), 'delivered');
    assert.deepEqual(await control({ action: 'message', requestId: 'live-req-reject', message: 'reject' }),
        { outcome: 'rejected', detail: 'Fixture rejected the message.' });
    // The child exits without answering: the message is run_ended, not unknown.
    assert.equal(await control({ action: 'message', requestId: 'live-req-exit', message: 'exit' }), 'run_ended');
    const { records } = JSON.parse((await turn).outputText);
    assert.deepEqual(records.map(({ type, id, displayText }) => ({ type, id, displayText })), [
        { type: 'message', id: 'live-req-accept', displayText: 'accept' },
        { type: 'message', id: 'live-req-reject', displayText: 'reject' },
        { type: 'message', id: 'live-req-exit', displayText: 'exit' },
    ]);
    assert.ok(records.every((record) => typeof record.message === 'string' && record.message.includes(record.displayText)));
    assert.equal(await control({ action: 'message', requestId: 'live-req-late', message: 'late' }), 'run_ended');
    assert.deepEqual(publisher.record.ends, [{ status: 'finished', code: 0 }]);
});

test('a Live Sessions stop interrupts the turn and ends its run as stopped', { timeout: 15000 }, async (t) => {
    const publisher = recordingPublisher();
    const h = await harness(t, {}, { livePublisher: publisher });
    const turn = h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'LIVE_CONTROL' });
    const rejected = assert.rejects(turn, (error) => error.exitCode === 130);
    await publisher.record.ready.promise;
    assert.equal(await publisher.record.starts[0].onControl({ action: 'stop', requestId: 'live-stop' }), 'delivered');
    await rejected;
    assert.equal(h.store.loadSession(h.sessionId).messages.at(-1).status, 'interrupted');
    assert.deepEqual(publisher.record.ends, [{ status: 'stopped', reason: 'stopped' }]);
});

test('a failed turn ends its run as failed with its exit code', { timeout: 15000 }, async (t) => {
    const publisher = recordingPublisher();
    const h = await harness(t, {}, { livePublisher: publisher });
    await assert.rejects(h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'NONZERO' }), /ALA execution failed \(7\)/);
    assert.equal(publisher.record.ends.length, 1);
    assert.equal(publisher.record.ends[0].status, 'failed');
    assert.equal(publisher.record.ends[0].code, 7);
    assert.match(publisher.record.ends[0].reason, /^ALA execution failed \(7\)/);
});

test('a same-session overlap is still rejected before a run is published', { timeout: 15000 }, async (t) => {
    const requested = deferred();
    const answer = deferred();
    const publisher = recordingPublisher();
    const h = await harness(t, { request() { requested.resolve(); return answer.promise; } }, { livePublisher: publisher });
    const first = h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'APPROVAL' });
    await requested.promise;
    await assert.rejects(h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Competing prompt', context: { liveOwner: { claimId: 'c_2' } } }), /busy|running|lease|held/i);
    assert.equal(publisher.record.starts.length, 1, 'only the running turn was published');
    assert.ok(publisher.record.output.some(([style, text]) => style === 'status' && text === 'permission requested — answer in WebChat\n'));
    answer.resolve('deny');
    await first;
    assert.deepEqual(publisher.record.ends, [{ status: 'finished', code: 0 }]);
});

test('the copilot publishing switch never reaches ALA or anything it starts', { timeout: 15000 }, async (t) => {
    const previous = process.env.ROBOTEAM_LIVE_PUBLISH;
    process.env.ROBOTEAM_LIVE_PUBLISH = 'copilot';
    t.after(() => { if (previous === undefined) delete process.env.ROBOTEAM_LIVE_PUBLISH; else process.env.ROBOTEAM_LIVE_PUBLISH = previous; });
    const h = await harness(t, {}, { livePublisher: recordingPublisher() });
    const output = JSON.parse((await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Environment' })).outputText);
    assert.equal(output.livePublish, null);
});

test('LSR-12: a webchat turn without visible messages or a tools list completes, and its run ends finished', { timeout: 15000 }, async (t) => {
    const publisher = recordingPublisher();
    const h = await harness(t, {}, { livePublisher: publisher, webchatLogsBase: LOGS_BASE });
    const result = await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'NO_VISIBLE_MESSAGES', context: { sourceTabId: 'tab-1', rawText: 'Quiet turn' } });
    // ALA 0ef0a85 turns carry no tools array; this one recorded no messages either.
    assert.equal(result.outputText.includes('[View Thinking]'), false);
    assert.equal(result.session.messages.at(-1).status, 'completed');
    assert.deepEqual(publisher.record.ends, [{ status: 'finished', code: 0 }]);
});

test('a task delegated during the turn starts its run before the turn\'s run ends', { timeout: 15000 }, async (t) => {
    const publisher = recordingPublisher();
    const observed = [];
    // The task observation outlasts the ALA child; the turn waits for it before ending.
    const backgroundTasks = { async observeScriptTask(task, origin) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        observed.push(task.taskId);
        publisher.startRun({ kind: 'copilot-task', title: 'Delegated', owner: origin.liveOwner }).end({ status: 'finished' });
        return { id: 'task_local' };
    } };
    // The turn relays the run's task callback; the delegated agent confirms the task through the Ploinky agent client.
    const library = await fs.mkdtemp(path.join(os.tmpdir(), 'achilles-agent-lib-'));
    await fs.mkdir(path.join(library, 'client'));
    await fs.writeFile(path.join(library, 'client/AgentMcpClient.mjs'),
        'export const createAgentClient = async () => ({ getTaskStatus: async id => ({ id, status: \'queued\' }) });\n');
    const previousLibrary = process.env.PLOINKY_AGENT_LIB_DIR;
    process.env.PLOINKY_AGENT_LIB_DIR = library;
    t.after(async () => {
        if (previousLibrary === undefined) delete process.env.PLOINKY_AGENT_LIB_DIR; else process.env.PLOINKY_AGENT_LIB_DIR = previousLibrary;
        await fs.rm(library, { recursive: true, force: true });
    });
    const h = await harness(t, {}, { livePublisher: publisher, backgroundTasks });
    const owner = Object.freeze({ claimId: 'c_turn' });
    await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'LIVE_TASK', context: { liveOwner: owner } });
    assert.deepEqual(observed, ['remote-live-task']);
    assert.deepEqual(publisher.record.order, [['start', 'copilot-turn'], ['start', 'copilot-task'], ['end', 'copilot-task'], ['end', 'copilot-turn']]);
    assert.equal(publisher.record.starts[1].owner, owner, 'the task carries the turn\'s claim');
});

// The Router's lifecycle scope for a robot run. Every call is recorded; `available` is what the scope read answers.
function lifecycleClientStandIn(available, calls) {
    return {
        async scope(input) { calls.push(['scope', input]); return { status: 200, body: { lifecycleScope: { available, agents: [] } } }; },
        async start(input) { calls.push(['start', input]); return { status: 500, body: null }; },
        async read(input) { calls.push(['read', input]); return { status: 500, body: null }; },
    };
}

const workingFolderOf = async h => path.relative(await fs.realpath(path.dirname(h.workingDir)), await fs.realpath(h.workingDir));

test('one lifecycle scope probe per execution with the working folder; the catalog is asked for restart-agent only when it is available', { timeout: 30000 }, async (t) => {
    const calls = [];
    const h = await harness(t, {}, { lifecycleClient: lifecycleClientStandIn(true, calls) });
    const folder = await workingFolderOf(h);
    assert.notEqual(folder, '');
    await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'First turn' });
    assert.deepEqual(calls, [['scope', { workingFolder: folder }]], 'one scope read, for this working folder');
    assert.equal(h.refreshCalls.length, 1);
    assert.equal(h.refreshCalls[0].execution, true);
    assert.equal(h.refreshCalls[0].agentLifecycle, true);
    await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Second turn' });
    assert.equal(calls.filter(([method]) => method === 'scope').length, 2, 'one more per execution, nothing kept between them');
    assert.deepEqual(calls.filter(([method]) => method !== 'scope'), []);
});

test('an unavailable lifecycle scope leaves the skill out and gives the relay no client', { timeout: 30000 }, async (t) => {
    const calls = [];
    const events = [];
    const h = await harness(t, {}, { lifecycleClient: lifecycleClientStandIn(false, calls) });
    const result = await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'AGENT_LIFECYCLE_LIST', onEvent: event => events.push(event) });
    assert.equal(h.refreshCalls[0].agentLifecycle, false);
    // The robot's own list callback reaches a relay without a client, so the scope is not read a second time.
    assert.deepEqual(JSON.parse(result.outputText).lifecycle, { status: 200, body: { ok: false, error: 'agent_lifecycle_unavailable',
        message: 'Agent restart is not available for this execution.' } });
    assert.equal(calls.length, 1, 'only the probe read the scope');
    assert.equal(events.some(event => event.type === 'diagnostic' && /restart-agent is omitted/.test(event.message)), false, 'an answer of "not available" is not an anomaly');
});

test('an available lifecycle scope gives the relay the client, which receives the run\'s own working folder', { timeout: 30000 }, async (t) => {
    const calls = [];
    const h = await harness(t, {}, { lifecycleClient: lifecycleClientStandIn(true, calls) });
    const result = await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'AGENT_LIFECYCLE_LIST' });
    const folder = await workingFolderOf(h);
    assert.deepEqual(JSON.parse(result.outputText).lifecycle.body, { ok: true, available: true, agents: [] });
    assert.deepEqual(calls, [['scope', { workingFolder: folder }], ['scope', { workingFolder: folder }]], 'the probe, then the robot\'s list');
});

test('a lifecycle probe that throws or answers without a scope omits the skill, emits one diagnostic and the turn proceeds', { timeout: 30000 }, async (t) => {
    // The last case has no injected client, so the loader looks in an Agent library that does not hold the lifecycle client.
    const library = await fs.mkdtemp(path.join(os.tmpdir(), 'achilles-agent-lib-'));
    const previousLibrary = process.env.PLOINKY_AGENT_LIB_DIR;
    process.env.PLOINKY_AGENT_LIB_DIR = library;
    t.after(async () => {
        if (previousLibrary === undefined) delete process.env.PLOINKY_AGENT_LIB_DIR; else process.env.PLOINKY_AGENT_LIB_DIR = previousLibrary;
        await fs.rm(library, { recursive: true, force: true });
    });
    for (const client of [{ async scope() { throw new Error('router unreachable'); } }, { async scope() { return { status: 200, body: { agents: [] } }; } }, null]) {
        const events = [];
        const h = await harness(t, {}, { lifecycleClient: client });
        const result = await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Proceed', onEvent: event => events.push(event) });
        assert.equal(result.session.messages.at(-1).status, 'completed');
        assert.equal(h.refreshCalls[0].agentLifecycle, false);
        assert.equal(events.filter(event => event.type === 'diagnostic' && event.category === 'skill-catalog' && /restart-agent is omitted/.test(event.message)).length, 1);
    }
});


test('Kiro turns use full access and resume their session ID through RoboWork', async t => {
    const h = await harness(t, {}, { permissionMode: 'full-access' });
    h.installation.discoverCodingAgents = async () => [{ name: 'kiro', binary: process.execPath, available: true }];
    const config = await loadAlaConfigModule();
    await config.saveConfig(h.configFile, { codingAgent: 'kiro', models: {}, efforts: {} });
    const events = [];
    await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'First Kiro task', onEvent: event => events.push(event) });
    assert.ok(events.some(event => event.type === 'coding-agent-selected' && event.agent === 'kiro' && event.permissionMode === 'full-access'));
    assert.equal(h.store.loadSession(h.sessionId).engine.backend, 'kiro');
    const resumed = await h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Continue Kiro task' });
    assert.equal(JSON.parse(resumed.outputText).resumed, true);
});

test('Kiro approval mode fails before a RoboWork run is started', async t => {
    const h = await harness(t);
    h.installation.discoverCodingAgents = async () => [{ name: 'kiro', binary: process.execPath, available: true }];
    const config = await loadAlaConfigModule();
    await config.saveConfig(h.configFile, { codingAgent: 'kiro', models: {}, efforts: {} });
    await assert.rejects(h.engine.executeTurn({ sessionId: h.sessionId, prompt: 'Task' }), /Kiro CLI does not support ask-for-approval/);
    assert.equal(h.roboWork.starts.length, 0);
});
