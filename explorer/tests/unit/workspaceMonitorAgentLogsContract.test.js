// Cross-repository contract: the real Workspace Monitor agent-log library calls
// the real Ploinky `workspace-logs` operation in-process. The Router handler is
// emulated exactly as RoutingServer.js answers that endpoint (200 with the
// result, 400 with a fixed error body on any throw). No network, containers or
// filesystem writes are involved.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import test from 'node:test';

import { importFromSibling, siblingPath } from '../../../tests/helpers/sibling-roots.mjs';
import { getPloinkyAgentLog, listPloinkyAgentLogs } from '../../../workspaceMonitorAgent/lib/ploinkyAgentLogs.mjs';

const { executeWorkspaceLogOperation } = await importFromSibling('ploinky', 'cli/server/workspaceLogFiles.js');
const { createAgentLogState } = await importFromSibling('ploinky', 'cli/server/workspaceAgentLogs.js');
const { NETWORK_LABELS } = await importFromSibling('ploinky', 'cli/sandbox/networkLifecycle.js');
const { NETWORK_SCHEMA_VERSION } = await importFromSibling('ploinky', 'cli/sandbox/networkContract.js');

const fixture = (name) => fs.readFileSync(siblingPath('ploinky', 'tests/unit/fixtures/agent-logs', name));

const ID = 'ploinky_basic_explorer_ws_ab12cd34';
const CANARY_ID = 'ploinky_bizanso_bizanso_ws_ab12cd34__canary';
const CONTAINER_ID = 'c628f0e1ee8c' + 'a'.repeat(52);
const CONTRACT_HASH = 'b'.repeat(64);
const WORKSPACE_HASH = 'c1d2e3f40506';
const INSTANCE_A = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const GENERATION_A = '11111111-aaaa-4bbb-8ccc-dddddddddddd';
const INSTANCE_B = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const GENERATION_B = '22222222-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const RUN_A = '11111111-2222-4333-8444-555555555555';
const ROUTER_URL = 'http://router.invalid';

// The contract's Item field set (summary only for state "failed").
const ITEM_KEYS = [
    'capabilities', 'kind', 'lines', 'masking', 'reason', 'retryable', 'running', 'sourceId', 'state', 'truncated',
];
const AGENT_KEYS = ['agentName', 'alias', 'canaryOf', 'id', 'repoName', 'runtime', 'status'];

function record(overrides = {}) {
    return {
        type: 'agent',
        runtime: 'podman',
        containerId: CONTAINER_ID,
        instanceId: INSTANCE_A,
        enableGeneration: GENERATION_A,
        agentName: 'explorer',
        repoName: 'AssistOSExplorer',
        ...overrides,
    };
}

function inspected({ name = ID, running = true, instanceId = INSTANCE_A, enableGeneration = GENERATION_A } = {}) {
    return {
        Id: CONTAINER_ID,
        Name: name,
        State: { Running: running },
        HostConfig: { Init: true },
        Config: {
            Labels: {
                [NETWORK_LABELS.managed]: '1',
                [NETWORK_LABELS.resource]: 'agent',
                [NETWORK_LABELS.schema]: NETWORK_SCHEMA_VERSION,
                [NETWORK_LABELS.workspace]: WORKSPACE_HASH,
                [NETWORK_LABELS.contract]: CONTRACT_HASH,
                [NETWORK_LABELS.instanceId]: instanceId,
                [NETWORK_LABELS.enableGeneration]: enableGeneration,
            },
        },
    };
}

// Shaped like child_process.execFile.
function inspectExec(value) {
    return (file, args, options, callback) => {
        setImmediate(() => callback(null, JSON.stringify([value]), ''));
    };
}

// Engine child fake for the real runRuntimeLogs.
function engineSpawn({ stdout = [], stderr = [], code = 0 } = {}) {
    return () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {
            setImmediate(() => child.emit('close', null, 'SIGTERM'));
            return true;
        };
        setImmediate(() => {
            for (const chunk of stdout) child.stdout.emit('data', Buffer.from(chunk));
            for (const chunk of stderr) child.stderr.emit('data', Buffer.from(chunk));
            child.emit('close', code, null);
        });
        return child;
    };
}

// Every I/O dependency fails loudly unless a test configures it, so a missed
// injection never reaches the real engine or the real workspace.
function dependencies(t, overrides = {}) {
    const unexpected = [];
    const refuse = (name) => () => {
        unexpected.push(name);
        throw new Error(`${name} was not configured`);
    };
    const deps = {
        state: createAgentLogState(),
        readRegistrySnapshot: refuse('readRegistrySnapshot'),
        execFileImpl: refuse('execFileImpl'),
        spawnImpl: refuse('spawnImpl'),
        isSandboxRunning: refuse('isSandboxRunning'),
        workspaceIdentity: () => ({ hash: WORKSPACE_HASH, canonical: '/workspace' }),
        metricsSnapshot: async () => null,
        readNoWaitRunMarker: () => null,
        logsDir: '/nonexistent/agent-logs-contract/logs',
        runningDir: '/nonexistent/agent-logs-contract/running',
        nowMs: () => 10_500,
        ...overrides,
    };
    t.after(() => assert.deepEqual(unexpected, [], 'an unconfigured dependency was used'));
    return deps;
}

// The monitor-side transport: the real Router handler body for
// /api/edge/workspace-logs, minus HTTP. `handler` defaults to the real Ploinky
// operation; the version-skew case swaps in an older Router's answer.
function router(deps, handler = (input) => executeWorkspaceLogOperation(input, deps)) {
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push({ url, init, body: JSON.parse(init.body.toString('utf8') || '{}') });
        try {
            const result = await handler(calls.at(-1).body);
            return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(result)) };
        } catch (error) {
            const reply = { error: 'workspace_log_operation_failed', message: error?.message || String(error) };
            return { ok: false, status: 400, json: async () => reply };
        }
    };
    const options = {
        env: { PLOINKY_INTERNAL_ROUTER_URL: ROUTER_URL },
        fetchImpl,
        signImpl: () => 'test-assertion',
    };
    return { calls, options };
}

test('list returns the contract Agent shape, canary included with a null status', async (t) => {
    const registry = {
        _config: { type: 'agent', agentName: 'config' },
        repoEntry: { type: 'repo' },
        [CANARY_ID]: { type: 'agent', agentName: 'bizanso', repoName: 'bizanso', runtime: 'podman', canaryOf: 'bizanso' },
        [ID]: record(),
    };
    const metrics = {
        runtimes: [
            { containerName: ID, state: { status: 'running', running: true, ready: true } },
            { containerName: CANARY_ID, state: { status: 'running', running: true, ready: true } },
        ],
    };
    const deps = dependencies(t, { readRegistrySnapshot: () => registry, metricsSnapshot: async () => metrics });
    const { calls, options } = router(deps);

    const result = await listPloinkyAgentLogs(options);

    assert.deepEqual(calls.map(({ url, body }) => [url, body]), [
        [`${ROUTER_URL}/api/edge/workspace-logs`, { action: 'list', source: 'agent' }],
    ]);
    assert.deepEqual(result, {
        ok: true,
        supported: true,
        agents: [
            { id: ID, agentName: 'explorer', repoName: 'AssistOSExplorer', alias: null, runtime: 'podman', canaryOf: null,
                status: { status: 'running', running: true, ready: true } },
            { id: CANARY_ID, agentName: 'bizanso', repoName: 'bizanso', alias: null, runtime: 'podman', canaryOf: 'bizanso',
                status: null },
        ],
    });
    for (const agent of result.agents) assert.deepEqual(Object.keys(agent).sort(), AGENT_KEYS);
});

test('get for an OCI agent returns the full Item with five time-ordered lines', async (t) => {
    const deps = dependencies(t, {
        readRegistrySnapshot: () => ({ [ID]: record() }),
        execFileImpl: inspectExec(inspected()),
        spawnImpl: engineSpawn({
            stdout: [fixture('podman-timestamps.stdout.txt')],
            stderr: [fixture('podman-timestamps.stderr.txt')],
        }),
        metricsSnapshot: async () => ({
            runtimes: [{ containerName: ID, state: { status: 'running', running: true, ready: true } }],
        }),
    });
    const { calls, options } = router(deps);

    const result = await getPloinkyAgentLog({ agent: ID }, options);

    // lines and maxBytes were not passed, so they are omitted from the body.
    assert.deepEqual(calls.map(({ body }) => body), [{ action: 'get', source: 'agent', agent: ID }]);
    assert.equal(result.ok, true);
    assert.equal(result.supported, true);
    assert.deepEqual(result.agent, {
        id: ID, agentName: 'explorer', repoName: 'AssistOSExplorer', alias: null, runtime: 'podman', canaryOf: null,
        status: { status: 'running', running: true, ready: true },
    });
    const { item } = result;
    assert.deepEqual(Object.keys(item).sort(), ITEM_KEYS);
    assert.equal(item.state, 'available');
    assert.equal(item.reason, null);
    assert.equal(item.retryable, false);
    assert.equal(item.kind, 'runtime');
    assert.equal(item.sourceId, `oci:${CONTAINER_ID.slice(0, 12)}`);
    assert.equal(typeof item.running, 'boolean');
    assert.equal(item.running, true);
    assert.equal(item.truncated, false);
    assert.equal(item.masking, 'basic');
    assert.deepEqual(item.capabilities, { streams: true, timestamps: true });
    assert.equal(item.lines.length, 5);
    for (const line of item.lines) {
        assert.deepEqual(Object.keys(line).sort(), ['stream', 'text', 'time']);
        assert.match(line.time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{9}(Z|[+-]\d{2}:\d{2})$/);
        assert.ok(line.stream === 'stdout' || line.stream === 'stderr');
    }
    assert.deepEqual(item.lines.map(({ text, stream, time }) => [text, stream, time]), [
        ['out line 1', 'stdout', '2026-12-03T11:49:43.108629000+02:00'],
        ['err line 1', 'stderr', '2026-12-03T11:49:43.210213000+02:00'],
        ['out line 2 unicode: é ✓ 日本', 'stdout', '2026-12-03T11:49:43.310973000+02:00'],
        ['err line 2', 'stderr', '2026-12-03T11:49:43.412158000+02:00'],
        ['out line 3 no trailing newline', 'stdout', '2026-12-03T11:49:43.514972000+02:00'],
    ]);
});

test('get forwards valid lines and maxBytes to the operation unchanged', async (t) => {
    const spawned = [];
    const deps = dependencies(t, {
        readRegistrySnapshot: () => ({ [ID]: record() }),
        execFileImpl: inspectExec(inspected({ running: false })),
        spawnImpl: (command, args, spawnOptions) => {
            spawned.push(args);
            return engineSpawn({ stdout: [fixture('podman-timestamps.stdout.txt')], stderr: [] })(command, args, spawnOptions);
        },
    });
    const { calls, options } = router(deps);

    const result = await getPloinkyAgentLog({ agent: ID, lines: 2, maxBytes: 65536 }, options);

    assert.deepEqual(calls.map(({ body }) => body), [{ action: 'get', source: 'agent', agent: ID, lines: 2, maxBytes: 65536 }]);
    assert.deepEqual(spawned.map((args) => args.slice(0, 4)), [['logs', '--timestamps', '--tail', '2']]);
    assert.equal(result.item.state, 'available');
    assert.equal(result.item.running, false);
});

test('get for an unknown well-formed id gives a null agent and agent_not_found', async (t) => {
    const deps = dependencies(t, { readRegistrySnapshot: () => ({ [ID]: record() }) });
    const { options } = router(deps);

    const result = await getPloinkyAgentLog({ agent: 'does_not_exist' }, options);

    assert.deepEqual(result, {
        ok: true,
        supported: true,
        agent: null,
        item: {
            state: 'unavailable', reason: 'agent_not_found', retryable: false, kind: null, sourceId: null,
            lines: [], truncated: false, running: null,
            capabilities: { streams: false, timestamps: false }, masking: 'basic',
        },
    });
    assert.deepEqual(Object.keys(result.item).sort(), ITEM_KEYS);
});

test('a pending startup run with no log file is kind startup, state starting', async (t) => {
    // A staged predecessor: the record carries the new run's tuple while its
    // container still carries the old one, so the runtime proof fails closed
    // and the startup observer answers instead.
    const marker = { runId: RUN_A };
    const deps = dependencies(t, {
        readRegistrySnapshot: () => ({ [ID]: record({ instanceId: INSTANCE_B, enableGeneration: GENERATION_B }) }),
        execFileImpl: inspectExec(inspected()),
        readNoWaitRunMarker: () => marker,
        createNoWaitRunBinding: () => ({ marker }),
        observeBoundNoWaitRun: () => ({ state: 'starting', status: null }),
    });
    const { options } = router(deps);

    const result = await getPloinkyAgentLog({ agent: ID }, options);

    assert.equal(result.agent.id, ID);
    assert.deepEqual(result.item, {
        state: 'starting', reason: null, retryable: true, kind: 'startup', sourceId: `startup:${RUN_A}`,
        lines: [], truncated: false, running: null,
        capabilities: { streams: false, timestamps: false }, masking: 'basic',
    });
    assert.deepEqual(Object.keys(result.item).sort(), ITEM_KEYS);
});

test('an older Router rejecting the agent source makes both calls supported false', async (t) => {
    const deps = dependencies(t);
    const { calls, options } = router(deps, () => {
        throw new Error('Unsupported workspace log source: agent');
    });

    assert.deepEqual(await listPloinkyAgentLogs(options), { ok: true, supported: false, agents: [] });
    assert.deepEqual(await getPloinkyAgentLog({ agent: ID }, options), { ok: true, supported: false });
    assert.equal(calls.length, 2);
});

test('the real dispatch keeps the unsupported-source message for an unknown source', async () => {
    await assert.rejects(
        executeWorkspaceLogOperation({ action: 'list', source: 'bogus' }, {}),
        (error) => error.message.startsWith('Unsupported workspace log source'),
    );
});

test('an invalid id is rejected by the monitor before any fetch and by Ploinky with the same fixed message', async (t) => {
    const deps = dependencies(t);
    const { calls, options } = router(deps);

    await assert.rejects(getPloinkyAgentLog({ agent: '../x' }, options), { message: 'Invalid agent log request.' });
    assert.equal(calls.length, 0);

    await assert.rejects(
        executeWorkspaceLogOperation({ action: 'get', source: 'agent', agent: '../x' }, deps),
        { message: 'Invalid agent log request.' },
    );
});

test('an operation failure reaches the monitor as the Router fixed message, unchanged', async (t) => {
    const deps = dependencies(t, { readRegistrySnapshot: () => null });
    const { options } = router(deps);

    await assert.rejects(listPloinkyAgentLogs(options), { message: 'Agents registry is unreadable.' });
});
