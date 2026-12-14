import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyError, createCsvMailClient, loadCreateAgentClient } from '../lib/notifier/csvMailClient.mjs';

const input = (over = {}) => ({ deliveryId: 'secmon-x-alert-1', kind: 'alert', recipients: ['a@example.org'], subject: 'Subject', body: 'Body', ...over });
const okAnswer = (over = {}) => ({ ok: true, deliveryId: 'secmon-x-alert-1', replayed: false, state: 'sent', recipients: [{ address: 'a@example.org', result: 'accepted' }], ...over });

function fakeFactory(handler) {
    const log = { created: [], calls: [], closed: 0 };
    const create = async (agentName) => {
        log.created.push(agentName);
        return {
            async callTool(name, args, options) { log.calls.push({ name, args, options }); return handler(name, args); },
            async close() { log.closed += 1; },
        };
    };
    return { create, log };
}

test('send calls csvmail_alert_send on csvMailAgent with { input }, a timeout, and closes the client', async () => {
    const { create, log } = fakeFactory(() => okAnswer());
    const client = createCsvMailClient({ createAgentClient: create, sendTimeoutMs: 1234 });
    const result = await client.send(input());
    assert.deepEqual(log.created, ['csvMailAgent']);
    assert.equal(log.calls[0].name, 'csvmail_alert_send');
    assert.deepEqual(log.calls[0].args, { input: input() });
    assert.deepEqual(log.calls[0].options, { timeoutMs: 1234 });
    assert.equal(log.closed, 1);
    assert.deepEqual(result, okAnswer());
});

test('status calls csvmail_alert_status, with the delivery id only when given', async () => {
    const { create, log } = fakeFactory(() => ({ ok: true, connected: true, reason: null, allowance: { limit: 50 }, delivery: null }));
    const client = createCsvMailClient({ createAgentClient: create });
    assert.equal((await client.status()).connected, true);
    await client.status({ deliveryId: 'secmon-x-alert-1' });
    assert.deepEqual(log.calls.map((call) => call.args), [{ input: {} }, { input: { deliveryId: 'secmon-x-alert-1' } }]);
    assert.equal(log.calls[0].name, 'csvmail_alert_status');
});

test('the answer may arrive as MCP text content; replayed and deferredUntil are kept', async () => {
    const answer = okAnswer({ replayed: true, state: 'deferred', recipients: [{ address: 'a@example.org', result: 'deferred' }], deferredUntil: '2026-12-12T10:00:00.000Z' });
    const { create } = fakeFactory(() => ({ content: [{ type: 'text', text: JSON.stringify(answer) }] }));
    assert.deepEqual(await createCsvMailClient({ createAgentClient: create }).send(input()), answer);
});

test('refusals come back as values: busy, stopping, not_connected', async () => {
    for (const code of ['busy', 'stopping', 'not_connected']) {
        const { create } = fakeFactory(() => ({ ok: false, code, reason: 'text' }));
        assert.deepEqual(await createCsvMailClient({ createAgentClient: create }).send(input()), { ok: false, code, reason: 'text' });
    }
});

test('errors are classified: no route / inactive target -> not_connected; router or tool refusal -> denied; the rest -> error', async () => {
    assert.equal(classifyError(Object.assign(new Error('agent-to-agent call failed (status 404)'), { statusCode: 404 })).code, 'not_connected');
    assert.equal(classifyError(Object.assign(new Error('agent-to-agent target is inactive'), { code: 'TARGET_INACTIVE', statusCode: 503 })).code, 'not_connected');
    // A Router policy refusal (-32003, data.code AGENT_POLICY_DENIED; ploinky cli/server/mcp-proxy/index.js:873) used to be
    // "denied". It means there is no e-mail path for this caller, so it is "not connected" now (review follow-up 2); the bare 401
    // and 403 below, which carry no Router answer, stay "denied".
    const refusal = Object.assign(new Error('Access denied'), { code: -32003, data: { code: 'AGENT_POLICY_DENIED' }, statusCode: 200 });
    assert.equal(classifyError(refusal).code, 'not_connected');
    assert.equal(classifyError(Object.assign(new Error('Access denied'), { code: -32003, statusCode: 403 })).code, 'not_connected');
    assert.equal(classifyError(Object.assign(new Error('x'), { statusCode: 403 })).code, 'denied');
    assert.equal(classifyError(Object.assign(new Error('agent-to-agent call failed'), { statusCode: 503 })).code, 'error', 'a draining route is temporary');
    assert.equal(classifyError(Object.assign(new Error('AgentMcpClient: tool call timed out after 90000ms'), { code: 'PLOINKY_AGENT_MCP_TIMEOUT' })).code, 'error');
    assert.equal(classifyError(new Error('ECONNREFUSED')).code, 'error');
    const { create, log } = fakeFactory(() => { throw Object.assign(new Error('x'), { statusCode: 404 }); });
    assert.equal((await createCsvMailClient({ createAgentClient: create }).send(input())).code, 'not_connected');
    assert.equal(log.closed, 1, 'closed after a failed call as well');
});

// CSV Mail throws exactly three fixed texts (csvMailAgent/src/mcp-service.mjs: `Access denied.`, `Invalid tool arguments.`;
// src/alerts.mjs: `Invalid alert input: <field>.`). Every other `isError` text comes from the runtime and is temporary.
// This replaces the test "a thrown tool error: Access denied is denied, any other (invalid input) is rejected": its
// "any other is rejected" half made a CSV Mail restart or drain end an alert as failed for good (review N1). Its first two
// assertions are kept below (Access denied. is denied, Invalid tool arguments. is rejected); the third, a thrown JSON-RPC
// -32602 is rejected, changes with it and has its own test further down.
const toolError = (text) => createCsvMailClient({ createAgentClient: fakeFactory(() => ({ isError: true, content: [{ type: 'text', text }] })).create });

test('a thrown tool error: "Access denied." is denied, the two invalid-input texts are rejected', async () => {
    assert.equal((await toolError('Access denied.').send(input())).code, 'denied');
    assert.equal((await toolError('Invalid tool arguments.').send(input())).code, 'rejected');
    for (const field of ['input', 'deliveryId', 'kind', 'recipients', 'subject', 'body']) {
        const answer = await toolError(`Invalid alert input: ${field}.`).send(input());
        assert.equal(answer.code, 'rejected', field);
    }
});

// The assertion that a thrown JSON-RPC -32602 is `rejected` (final) was in the replaced test. The MCP SDK throws -32602 for
// `Tool <name> not found`, `Tool <name> disabled` and a schema mismatch (mcp-sdk index.mjs, CallTool handler), and
// AgentMcpClient rethrows it with `code` set from the response (AgentMcpClient.mjs:731-738). Where CSV Mail does not have
// the alert tools yet, or has not finished starting, that would have ended every alert as failed for good. It is temporary now.
test('N1: a thrown JSON-RPC error that is not "alert tool not found/disabled" (schema mismatch, other codes) is temporary, not rejected', async () => {
    for (const [code, message] of [[-32602, 'MCP error -32602: Invalid arguments for tool csvmail_alert_send: x'], [-32602, 'Invalid params'], [-32600, 'Invalid Request'], [-32601, 'Method not found'],
        [-32602, 'MCP error -32602: Tool other_tool not found'], [-32603, 'MCP error -32602: Tool csvmail_alert_send not found']]) {
        const client = createCsvMailClient({ createAgentClient: fakeFactory(() => { throw Object.assign(new Error(message), { code }); }).create });
        const answer = await client.send(input());
        assert.deepEqual([answer.ok, answer.code], [false, 'error'], message);
    }
});

test('N1: any other thrown tool error is temporary (error), so the entry is retried under the same delivery id', async () => {
    const infrastructure = [
        'connect ECONNREFUSED /dev/shm/csvmail-runtime-x/control.sock',
        "tool worker pool 'csvMailAgent' is shutting down",
        'CSV Mail is stopping. Try again after it restarts.',
        'Unknown CSV Mail tool.',
        'Administrator access required.',
        'Error: Cannot read properties of undefined (reading \'alerts\')',
        'MCP error -32603: internal error',
        '',
    ];
    for (const text of infrastructure) {
        const answer = await toolError(text).send(input());
        assert.deepEqual([answer.ok, answer.code], [false, 'error'], JSON.stringify(text));
    }
    // Look-alikes of the fixed texts are not the fixed texts.
    for (const text of ['Error: Access denied.', 'Access denied. Try later.', 'access denied', 'Invalid alert input: recipients. And more.',
        'Invalid alert input: .', 'Invalid alert input', 'Invalid tool arguments', 'Invalid tool arguments. (worker 3)']) {
        assert.equal((await toolError(text).send(input())).code, 'error', JSON.stringify(text));
    }
});

test('N1: through Ploinky the fixed texts arrive as "MCP error -32603: <text>" (McpError message in an isError result), and are matched so', async () => {
    const wrapped = (text) => toolError(`MCP error -32603: ${text}`);
    assert.equal((await wrapped('Access denied.').send(input())).code, 'denied');
    assert.equal((await wrapped('Invalid tool arguments.').send(input())).code, 'rejected');
    const invalid = await wrapped('Invalid alert input: recipients.').send(input());
    assert.deepEqual([invalid.code, invalid.reason], ['rejected', 'Invalid alert input: recipients.']);
    for (const text of ['CSV Mail is stopping. Try again after it restarts.', 'Unknown CSV Mail tool.', 'Invocation rejected: expired', 'Runtime access denied.']) {
        assert.equal((await wrapped(text).send(input())).code, 'error', text);
    }
    for (const text of ['MCP error -32602: Access denied.', 'MCP error -32603: Tool failed: Access denied.', 'MCP error -32603:  Access denied. extra']) {
        assert.equal((await toolError(text).send(input())).code, 'error', text);
    }
});

test('N1: the fixed texts are matched whether the answer arrives as MCP content or as already-parsed text', async () => {
    const asString = (text) => createCsvMailClient({ createAgentClient: fakeFactory(() => ({ isError: true, text })).create });
    assert.equal((await asString('Access denied.').send(input())).code, 'denied');
    assert.equal((await asString('Invalid tool arguments.').send(input())).code, 'rejected');
    assert.equal((await asString('worker pool shutting down').send(input())).code, 'error');
    assert.equal((await toolError('  Access denied.\n').send(input())).code, 'denied', 'surrounding blanks do not matter');
});

test('nit: the send timeout covers CSV Mail\'s worst case of 100 s (115 s), the status timeout stays 10 s', async () => {
    const { create, log } = fakeFactory(() => okAnswer());
    const client = createCsvMailClient({ createAgentClient: create });
    await client.send(input());
    await client.status();
    assert.equal(log.calls[0].options.timeoutMs, 115_000);
    assert.equal(log.calls[1].options.timeoutMs, 10_000);
});

test('an answer of the wrong shape is an error, never a success', async () => {
    const bad = [
        okAnswer({ state: 'weird' }),
        okAnswer({ deliveryId: 'someone-else' }),
        okAnswer({ recipients: [] }),
        okAnswer({ recipients: [{ address: 'a@example.org', result: 'maybe' }] }),
        { ok: true },
        'plain text',
        null,
    ];
    for (const answer of bad) {
        const { create } = fakeFactory(() => answer);
        const result = await createCsvMailClient({ createAgentClient: create }).send(input());
        assert.equal(result.ok, false, JSON.stringify(answer));
        assert.equal(result.code, 'error');
    }
});

test('input outside the contract limits is refused before any call', async () => {
    const { create, log } = fakeFactory(() => okAnswer());
    const client = createCsvMailClient({ createAgentClient: create });
    const cases = [
        input({ subject: 'two\nlines' }), input({ subject: '' }), input({ subject: 's'.repeat(201) }), input({ body: '' }), input({ body: 'b'.repeat(20_001) }),
        input({ recipients: [] }), input({ recipients: Array.from({ length: 11 }, (_, i) => `a${i}@example.org`) }), input({ deliveryId: 'bad id' }),
        input({ deliveryId: 'x'.repeat(129) }), input({ kind: 'other' }),
    ];
    for (const item of cases) assert.equal((await client.send(item)).code, 'error');
    assert.equal(log.calls.length, 0);
    assert.equal((await client.send(input({ subject: 's'.repeat(200), body: 'b'.repeat(20_000) }))).ok, true, 'the limits themselves are allowed');
});

test('the client loader reads Ploinky\'s AgentMcpClient from PLOINKY_AGENT_LIB_DIR, default /Agent', async () => {
    const seen = [];
    const importer = async (specifier) => { seen.push(specifier); return { createAgentClient: async () => ({}) }; };
    await loadCreateAgentClient({ env: {}, importer });
    await loadCreateAgentClient({ env: { PLOINKY_AGENT_LIB_DIR: '/custom/agent/' }, importer });
    assert.deepEqual(seen, ['/Agent/client/AgentMcpClient.mjs', '/custom/agent/client/AgentMcpClient.mjs']);
    await assert.rejects(loadCreateAgentClient({ env: {}, importer: async () => ({}) }), /unable to load/);
});

test('a loader failure is "error" and a failed load is tried again on the next call', async () => {
    let loads = 0;
    const client = createCsvMailClient({ loadCreate: async () => { loads += 1; throw new Error('no client library'); } });
    assert.equal((await client.send(input())).code, 'error');
    assert.equal((await client.status()).code, 'error');
    assert.equal(loads, 2, 'a failed load is tried again on the next call');
});

test('follow-up 2: the SDK\'s "Tool csvmail_alert_send not found" / "disabled" (-32602) means CSV Mail has no alert tools: not_connected', async () => {
    for (const message of ['MCP error -32602: Tool csvmail_alert_send not found', 'MCP error -32602: Tool csvmail_alert_send disabled',
        'MCP error -32602: Tool csvmail_alert_status not found', 'Tool csvmail_alert_send not found']) {
        assert.equal(classifyError(Object.assign(new Error(message), { code: -32602 })).code, 'not_connected', message);
    }
    const { create } = fakeFactory(() => { throw Object.assign(new Error('MCP error -32602: Tool csvmail_alert_send not found'), { code: -32602 }); });
    assert.equal((await createCsvMailClient({ createAgentClient: create }).send(input())).code, 'not_connected');
    assert.equal((await createCsvMailClient({ createAgentClient: create }).status()).code, 'not_connected');
});
