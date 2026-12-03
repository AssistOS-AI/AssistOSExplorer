import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { getPloinkyAgentLog, listPloinkyAgentLogs } from '../lib/ploinkyAgentLogs.mjs';

const libPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'ploinkyAgentLogs.mjs');

function fakeRouter(respond) {
    const calls = { bodies: [], signed: [] };
    const options = {
        env: { PLOINKY_INTERNAL_ROUTER_URL: 'http://router.internal' },
        signImpl(input) { calls.signed.push(input); return 'assertion'; },
        async fetchImpl(_url, request) {
            assert.equal(Buffer.compare(calls.signed.at(-1).body, request.body), 0);
            calls.bodies.push(JSON.parse(request.body.toString('utf8')));
            return respond(request);
        },
    };
    return { calls, options };
}

function okReply(payload) {
    return { ok: true, status: 200, json: async () => payload };
}

function errorReply(message) {
    return { ok: false, status: 400, json: async () => ({ ok: false, error: 'workspace_log_operation_failed', message }) };
}

const agent = {
    id: 'ploinky_basic_explorer_ws_ab12cd34',
    agentName: 'explorer',
    repoName: 'AssistOSExplorer',
    alias: null,
    runtime: 'podman',
    canaryOf: null,
    status: { status: 'running', running: true, ready: true },
};

const item = {
    state: 'available',
    reason: null,
    retryable: false,
    kind: 'runtime',
    sourceId: 'oci:c628f0e1ee8c',
    lines: [{ text: 'out line 1', stream: 'stdout', time: '2026-12-03T11:49:43.108629000+02:00' }],
    truncated: false,
    running: true,
    capabilities: { streams: true, timestamps: true },
    masking: 'basic',
};

test('list signs the contract body and returns the allowlisted agents', async () => {
    const { calls, options } = fakeRouter(() => okReply({
        ok: true,
        source: 'agent',
        workspaceRoot: '/private/path',
        agents: [{ ...agent, containerId: 'secret', status: { ...agent.status, pid: 7 } }],
    }));
    const result = await listPloinkyAgentLogs(options);
    assert.deepEqual(calls.bodies, [{ action: 'list', source: 'agent' }]);
    assert.equal(calls.signed[0].path, '/api/edge/workspace-logs');
    assert.deepEqual(result, { ok: true, supported: true, agents: [agent] });
});

test('get omits lines and maxBytes when the caller did not pass them', async () => {
    const { calls, options } = fakeRouter(() => okReply({ ok: true, source: 'agent', agent, item }));
    const result = await getPloinkyAgentLog({ agent: agent.id }, options);
    assert.deepEqual(calls.bodies, [{ action: 'get', source: 'agent', agent: agent.id }]);
    assert.deepEqual(result, { ok: true, supported: true, agent, item });
});

test('get sends lines and maxBytes when valid and signs the exact body', async () => {
    const { calls, options } = fakeRouter(() => okReply({ ok: true, source: 'agent', agent, item }));
    await getPloinkyAgentLog({ agent: 'a.b-c_d', lines: 5000, maxBytes: 65536 }, options);
    await getPloinkyAgentLog({ agent: 'x', lines: 1, maxBytes: 2097152 }, options);
    assert.deepEqual(calls.bodies, [
        { action: 'get', source: 'agent', agent: 'a.b-c_d', lines: 5000, maxBytes: 65536 },
        { action: 'get', source: 'agent', agent: 'x', lines: 1, maxBytes: 2097152 },
    ]);
    assert.equal(calls.signed.length, 2);
});

test('get drops unknown fields, keeps item.running and the summary, and passes unknown states through', async () => {
    const { options } = fakeRouter(() => okReply({
        ok: true,
        source: 'agent',
        extra: 'dropped',
        agent: { ...agent, containerId: 'secret' },
        item: {
            ...item,
            state: 'future_state',
            reason: 'future_reason',
            running: false,
            summary: 'The agent did not become ready.',
            enginePath: '/var/lib/x',
            lines: [{ text: 'hello', stream: 'stderr', time: 't', file: '/x' }, { text: 'plain' }],
            capabilities: { streams: true, timestamps: false, other: true },
        },
    }));
    const result = await getPloinkyAgentLog({ agent: agent.id }, options);
    assert.deepEqual(Object.keys(result).sort(), ['agent', 'item', 'ok', 'supported']);
    assert.deepEqual(result.agent, agent);
    assert.equal(result.item.running, false);
    assert.equal(result.item.state, 'future_state');
    assert.equal(result.item.reason, 'future_reason');
    assert.equal(result.item.summary, 'The agent did not become ready.');
    assert.equal(Object.hasOwn(result.item, 'enginePath'), false);
    assert.deepEqual(result.item.lines, [{ text: 'hello', stream: 'stderr', time: 't' }, { text: 'plain' }]);
    assert.deepEqual(result.item.capabilities, { streams: true, timestamps: false });
    assert.equal(result.item.masking, 'basic');
});

test('get keeps a null agent and omits the summary when the Router sends none', async () => {
    const { options } = fakeRouter(() => okReply({
        ok: true,
        source: 'agent',
        agent: null,
        item: { ...item, state: 'unavailable', reason: 'agent_not_found', kind: null, sourceId: null, lines: [], running: null, capabilities: { streams: false, timestamps: false } },
    }));
    const result = await getPloinkyAgentLog({ agent: 'missing' }, options);
    assert.equal(result.agent, null);
    assert.equal(result.item.running, null);
    assert.equal(Object.hasOwn(result.item, 'summary'), false);
    assert.deepEqual(result.item.lines, []);
});

test('caps are enforced on agents, lines and strings', async () => {
    const manyAgents = Array.from({ length: 1005 }, (_, index) => ({ ...agent, id: `agent-${index}` }));
    const listing = fakeRouter(() => okReply({ ok: true, agents: manyAgents }));
    const listed = await listPloinkyAgentLogs(listing.options);
    assert.equal(listed.agents.length, 1000);

    const long = 'x'.repeat(5000);
    const lines = Array.from({ length: 5003 }, () => ({ text: long }));
    const reading = fakeRouter(() => okReply({
        ok: true,
        agent: { ...agent, agentName: long, alias: long, canaryOf: long, status: { status: long, running: true, ready: false } },
        item: { ...item, state: long, reason: long, kind: long, sourceId: long, summary: long, lines },
    }));
    const result = await getPloinkyAgentLog({ agent: agent.id }, reading.options);
    assert.equal(result.agent.agentName.length, 255);
    assert.equal(result.agent.alias.length, 255);
    assert.equal(result.agent.canaryOf.length, 255);
    assert.equal(result.agent.status.status.length, 255);
    assert.equal(result.item.state.length, 64);
    assert.equal(result.item.reason.length, 64);
    assert.equal(result.item.kind.length, 255);
    assert.equal(result.item.sourceId.length, 255);
    assert.equal(result.item.summary.length, 2000);
    assert.equal(result.item.lines.length, 5000);
    assert.equal(result.item.lines[0].text.length, 5000);

    const huge = fakeRouter(() => okReply({ ok: true, agent, item: { ...item, lines: [{ text: 'y'.repeat(20000) }] } }));
    const clipped = await getPloinkyAgentLog({ agent: agent.id }, huge.options);
    assert.equal(clipped.item.lines[0].text.length, 16384);
});

test('an older Router reply gives supported false for list and get', async () => {
    const { calls, options } = fakeRouter(() => errorReply('Unsupported workspace log source: agent'));
    assert.deepEqual(await listPloinkyAgentLogs(options), { ok: true, supported: false, agents: [] });
    assert.deepEqual(await getPloinkyAgentLog({ agent: 'explorer' }, options), { ok: true, supported: false });
    assert.equal(calls.bodies.length, 2);
});

test('other Router errors are rethrown unchanged', async () => {
    const { options } = fakeRouter(() => errorReply('Agents registry is unreadable.'));
    await assert.rejects(listPloinkyAgentLogs(options), { message: 'Agents registry is unreadable.' });
    await assert.rejects(getPloinkyAgentLog({ agent: 'explorer' }, options), { message: 'Agents registry is unreadable.' });
    const failing = fakeRouter(() => ({ ok: false, status: 502, json: async () => { throw new Error('not json'); } }));
    await assert.rejects(listPloinkyAgentLogs(failing.options), { message: 'Ploinky log operation failed with HTTP 502.' });
});

test('invalid input throws before any Router call', async () => {
    const invalid = [
        undefined,
        null,
        'explorer',
        {},
        { agent: '' },
        { agent: '../x' },
        { agent: '--follow' },
        { agent: '-x' },
        { agent: '.x' },
        { agent: 'a b' },
        { agent: '_config' },
        { agent: 'a'.repeat(256) },
        { agent: 42 },
        { agent: 'ok', lines: 0 },
        { agent: 'ok', lines: 5001 },
        { agent: 'ok', lines: 1.5 },
        { agent: 'ok', lines: '500' },
        { agent: 'ok', lines: null },
        { agent: 'ok', lines: Number.NaN },
        { agent: 'ok', lines: Number.MAX_SAFE_INTEGER + 1 },
        { agent: 'ok', maxBytes: 65535 },
        { agent: 'ok', maxBytes: 2097153 },
        { agent: 'ok', maxBytes: 70000.5 },
        { agent: 'ok', maxBytes: '1048576' },
    ];
    const { calls, options } = fakeRouter(() => okReply({ ok: true }));
    for (const input of invalid) {
        await assert.rejects(getPloinkyAgentLog(input, options), { message: 'Invalid agent log request.' }, JSON.stringify(input));
    }
    assert.equal(calls.bodies.length, 0);
    assert.equal(calls.signed.length, 0);
    assert.equal((await getPloinkyAgentLog({ agent: 'a'.repeat(255) }, fakeRouter(() => okReply({ ok: true })).options)).supported, true);
});

test('the library source holds no file writes, file system import or console output', async () => {
    const source = await fs.readFile(libPath, 'utf8');
    assert.doesNotMatch(source, /node:fs|writeFile|appendFile|console\./);
    assert.doesNotMatch(source, /from 'fs'|require\(/);
});
