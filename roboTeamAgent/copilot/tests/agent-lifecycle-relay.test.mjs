import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createPloinkyTaskContext, probeAgentLifecycle } from '../src/lib/ploinky/ploinkyTaskContext.mjs';

const SESSION = '0d1f2c3a-4b5c-4d6e-8f70-123456789abc';
const OPERATION = '11111111-2222-4333-8444-555555555555';
const WORKSPACE = path.join(path.sep, 'workspace-root');
const WORKING_DIR = path.join(WORKSPACE, 'rarfix', 'nested');

// A fake of the Ploinky client: each call is recorded and answered by the handler for that method.
function fakeClient(handlers = {}) {
    const calls = [];
    const answer = (method, fallback) => async input => {
        calls.push({ method, input });
        const handler = handlers[method] ?? fallback;
        return typeof handler === 'function' ? handler(input) : handler;
    };
    return { calls, scope: answer('scope', { status: 200, body: { lifecycleScope: { available: true, agents: [] } } }),
        start: answer('start', { status: 202, body: { ok: true, operation: { id: OPERATION, state: 'pending' } } }),
        read: answer('read', { status: 200, body: { ok: true, operation: { id: OPERATION, state: 'pending' } } }) };
}

const relay = (client, options = {}) => createPloinkyTaskContext({
    context: { workingDir: WORKING_DIR, sessionId: SESSION, ...(options.context || {}) },
    robotId: 'robot-a', robotName: 'Builder', workspaceRoot: WORKSPACE, lifecycleClient: client,
    env: {}, createClient: async () => { throw new Error('no agent call expected'); }, ...options.params });
const lifecycle = (context, body) => context.dispatch({ path: '/agent-lifecycle', body });
const refusedWith = async (context, body) => assert.rejects(lifecycle(context, body), { statusCode: 403, message: 'Task callback is not permitted' });

test('restart and reinstall reach the client with the run\'s own folder, conversation and robot', async () => {
    const client = fakeClient();
    const context = await relay(client);
    const reply = await lifecycle(context, { op: 'restart', agent: 'Repo/alpha', alias: 'one' });
    assert.deepEqual(reply, { ok: true, operation: { id: OPERATION, action: 'restart', agent: 'Repo/alpha', alias: 'one', state: 'pending' } });
    assert.deepEqual(client.calls, [{ method: 'start', input: { action: 'restart_agent', agentRef: 'Repo/alpha', alias: 'one',
        workingFolder: path.join('rarfix', 'nested'), session: SESSION, actor: { id: 'robot-a', label: 'Builder' } } }]);
    await lifecycle(context, { op: 'reinstall', agent: 'Repo/alpha' });
    assert.equal(client.calls[1].input.action, 'reinstall_agent');
    assert.equal(client.calls[1].input.alias, '');
});

test('a robot cannot set the working folder, the session or the actor, or add any other key', async () => {
    const client = fakeClient();
    const context = await relay(client);
    const extras = [{ workingFolder: 'x' }, { workingFolder: '' }, { session: SESSION }, { actor: { id: 'someone' } }, { agentRef: 'a/b' }, { waitSeconds: 5 }, { extra: 1 }];
    for (const extra of extras) {
        await refusedWith(context, { op: 'restart', agent: 'Repo/alpha', ...extra });
        await refusedWith(context, { op: 'reinstall', agent: 'Repo/alpha', ...extra });
        await refusedWith(context, { op: 'status', operation: OPERATION, ...extra });
        await refusedWith(context, { op: 'list', ...extra });
    }
    assert.deepEqual(client.calls, [], 'nothing reached the client');
    // Negative control: the same bodies without the extra key do reach it.
    await lifecycle(context, { op: 'restart', agent: 'Repo/alpha' });
    await lifecycle(context, { op: 'status', operation: OPERATION });
    await lifecycle(context, { op: 'list' });
    assert.deepEqual(client.calls.map(call => call.method), ['start', 'read', 'scope']);
});

test('malformed bodies are refused before any client call', async () => {
    const client = fakeClient();
    const context = await relay(client);
    const bad = [{}, { op: 'enable' }, { op: 'constructor' }, { op: 7 }, { op: 'restart' }, { op: 'restart', agent: 7 }, { op: 'restart', agent: 'alpha' },
        { op: 'restart', agent: 'a/b/c' }, { op: 'restart', agent: 'a/' }, { op: 'restart', agent: '/a' }, { op: 'restart', agent: 'a/b ' },
        { op: 'restart', agent: ' a/b' }, { op: 'restart', agent: '../b' }, { op: 'restart', agent: 'a/..' }, { op: 'restart', agent: './b' },
        { op: 'restart', agent: `a/${'b'.repeat(300)}` }, { op: 'restart', agent: 'a/b', alias: 3 }, { op: 'restart', agent: 'a/b', alias: '-x' },
        { op: 'restart', agent: 'a/b', alias: 'x'.repeat(129) }, { op: 'status' }, { op: 'status', operation: 7 }, { op: 'status', operation: 'not-a-uuid' },
        { op: 'status', operation: `${OPERATION}\n` },
        // A value that is not a string must not match an operation through coercion, nor fall through to any client call.
        { op: ['status'] }, { op: ['status'], operation: 'not-a-uuid' }, { op: ['status'], operation: OPERATION }, { op: ['list'] },
        { op: ['restart'] }, { op: ['restart'], agent: 'a/b' }, { op: {} }, { op: null }, { op: undefined }, { op: true }, { op: { toString: () => 'status' } }];
    for (const body of bad) await refusedWith(context, body);
    for (const body of [null, 'restart', 7, []]) await assert.rejects(context.dispatch({ path: '/agent-lifecycle', body }), { statusCode: 403 });
    assert.deepEqual(client.calls, []);
});

test('RoboTeam and RoboWork are refused before any Router call, whatever the spelling', async () => {
    const client = fakeClient();
    const context = await relay(client);
    for (const agent of ['AchillesIDE/roboTeamAgent', 'x/roboWorkAgent', 'x/ROBOWORKAGENT', 'x/RoboTeamAgent']) {
        for (const op of ['restart', 'reinstall']) {
            assert.deepEqual(await lifecycle(context, { op, agent }), { ok: false, error: 'agent_lifecycle_refused', message: 'This agent cannot be restarted from a robot run.' });
        }
    }
    // Spellings the Router would normalize to RoboWork are malformed here, not matched by name.
    for (const agent of ['AchillesIDE/roboWorkAgent/', 'x/roboWorkAgent ', 'x//roboWorkAgent', 'x/roboWorkAgent\n']) await refusedWith(context, { op: 'restart', agent });
    assert.deepEqual(client.calls, []);
    // Negative control: any other agent name reaches the client.
    await lifecycle(context, { op: 'restart', agent: 'x/roboWorkAgentTwo' });
    assert.equal(client.calls.length, 1);
});

test('restart and reinstall need the robot id, a conversation and a folder from the server side', async () => {
    const client = fakeClient();
    await refusedWith(await relay(client, { params: { robotId: null } }), { op: 'restart', agent: 'a/b' });
    const noSession = await relay(client, { context: { sessionId: undefined } });
    assert.equal((await lifecycle(noSession, { op: 'restart', agent: 'a/b' })).error, 'agent_lifecycle_unavailable');
    assert.equal((await lifecycle(noSession, { op: 'status', operation: OPERATION })).error, 'agent_lifecycle_unavailable');
    const noRoot = await relay(client, { params: { workspaceRoot: null } });
    assert.equal((await lifecycle(noRoot, { op: 'list' })).error, 'agent_lifecycle_unavailable');
    assert.deepEqual(client.calls, []);
});

test('the actor label is the robot name, cleaned and cut to 64 characters, with the id as fallback', async () => {
    const client = fakeClient();
    await lifecycle(await relay(client, { params: { robotName: `Bu\u0007il\nder${'x'.repeat(100)}` } }), { op: 'restart', agent: 'a/b' });
    assert.equal(client.calls[0].input.actor.label.length, 64);
    assert.ok(client.calls[0].input.actor.label.startsWith('Builderxxx'));
    await lifecycle(await relay(client, { params: { robotName: '  ' } }), { op: 'restart', agent: 'a/b' });
    assert.deepEqual(client.calls[1].input.actor, { id: 'robot-a', label: 'robot-a' });
});

test('the actor label is cut by code point and never leaves a lone surrogate', async () => {
    const client = fakeClient();
    await lifecycle(await relay(client, { params: { robotName: '\u{1F600}'.repeat(70) } }), { op: 'restart', agent: 'a/b' });
    const { label } = client.calls[0].input.actor;
    assert.equal([...label].length, 64);
    assert.equal(label.isWellFormed(), true);
});

test('status asks only for its operation within the conversation, and 404 means operation_expired', async () => {
    const client = fakeClient({ read: { status: 404, body: { ok: false, error: 'operation_not_found' } } });
    const context = await relay(client);
    assert.deepEqual(await lifecycle(context, { op: 'status', operation: OPERATION }),
        { ok: false, error: 'operation_expired', message: 'The result of this operation is no longer kept.' });
    assert.deepEqual(client.calls, [{ method: 'read', input: { operation: OPERATION, session: SESSION } }]);
});

test('status reports pending and succeeded operations, and a failed one in the single error shape', async () => {
    const operation = state => ({ status: 200, body: { ok: true, action: 'restart_agent', operation: { id: OPERATION, state, agentRef: 'Repo/alpha', alias: '' } } });
    const states = { value: operation('pending') };
    const client = fakeClient({ read: () => states.value });
    const context = await relay(client);
    assert.deepEqual(await lifecycle(context, { op: 'status', operation: OPERATION }), { ok: true, state: 'pending', action: 'restart', agent: 'Repo/alpha', alias: '' });
    states.value = operation('succeeded');
    assert.equal((await lifecycle(context, { op: 'status', operation: OPERATION })).state, 'succeeded');
    states.value = { status: 200, body: { ok: true, operation: { id: OPERATION, state: 'failed', error: { code: 'PLOINKY_READINESS_FAILED',
        message: 'Not ready', cause: 'port 3000 closed', recoveryRequired: true } } } };
    assert.deepEqual(await lifecycle(context, { op: 'status', operation: OPERATION }),
        { ok: false, error: 'PLOINKY_READINESS_FAILED', message: 'Not ready', cause: 'port 3000 closed', recoveryRequired: true });
    states.value = { status: 200, body: { ok: true, operation: { id: OPERATION, state: 'weird' } } };
    assert.equal((await lifecycle(context, { op: 'status', operation: OPERATION })).error, 'agent_lifecycle_failed');
});

test('the agent shown by status is the validated, truncated reference', async () => {
    const client = fakeClient({ read: { status: 200, body: { ok: true, operation: { id: OPERATION, state: 'pending', agentRef: 'a'.repeat(300), alias: '' } } } });
    const reply = await lifecycle(await relay(client), { op: 'status', operation: OPERATION });
    assert.equal(reply.agent, 'a'.repeat(256));
});

test('start and status share one error shape, and a null body or a thrown request does not throw', async () => {
    const router = { code: 'agent_operation_in_progress', message: 'Busy', cause: 'another restart', recoveryRequired: true };
    const { code, ...rest } = router;
    const expected = { ok: false, error: code, ...rest };
    const failing = { status: 409, body: { ok: false, error: code, ...rest } };
    const client = fakeClient({ start: failing,
        read: { status: 200, body: { ok: true, operation: { id: OPERATION, state: 'failed', error: router } } } });
    const context = await relay(client);
    assert.deepEqual(await lifecycle(context, { op: 'restart', agent: 'a/b' }), expected);
    assert.deepEqual(await lifecycle(context, { op: 'status', operation: OPERATION }), expected);

    const nullBody = fakeClient({ start: { status: 502, body: null }, read: { status: 500, body: null }, scope: { status: 200, body: null } });
    const nullContext = await relay(nullBody);
    assert.deepEqual(await lifecycle(nullContext, { op: 'restart', agent: 'a/b' }),
        { ok: false, error: 'agent_lifecycle_failed', message: 'The Router answered HTTP 502 without a usable body.' });
    assert.equal((await lifecycle(nullContext, { op: 'status', operation: OPERATION })).error, 'agent_lifecycle_failed');
    assert.equal((await lifecycle(nullContext, { op: 'list' })).error, 'agent_lifecycle_unavailable');

    const broken = fakeClient({ start: () => { throw new Error('socket hang up'); }, read: () => Promise.reject(new Error('timeout')),
        scope: () => Promise.reject(new Error('timeout')) });
    const brokenContext = await relay(broken);
    for (const body of [{ op: 'restart', agent: 'a/b' }, { op: 'status', operation: OPERATION }, { op: 'list' }]) {
        const reply = await lifecycle(brokenContext, body);
        assert.equal(reply.ok, false);
        assert.equal(reply.error, 'agent_lifecycle_request_failed');
        assert.equal(JSON.stringify(reply).includes('socket hang up'), false, 'the transport error text is not relayed');
    }
});

test('a start that is accepted without an operation id is unavailable, not a success', async () => {
    const context = await relay(fakeClient({ start: { status: 202, body: { ok: true } } }));
    assert.equal((await lifecycle(context, { op: 'restart', agent: 'a/b' })).error, 'agent_lifecycle_unavailable');
});

test('without a client every operation answers agent_lifecycle_unavailable, and the guard still comes first', async () => {
    const context = await relay(null);
    for (const body of [{ op: 'list' }, { op: 'restart', agent: 'a/b' }, { op: 'reinstall', agent: 'a/b' }, { op: 'status', operation: OPERATION }]) {
        assert.equal((await lifecycle(context, body)).error, 'agent_lifecycle_unavailable');
    }
    assert.equal((await lifecycle(context, { op: 'restart', agent: 'a/roboWorkAgent' })).error, 'agent_lifecycle_refused');
});

test('list returns the Router scope and nothing else from the body', async () => {
    const agents = [{ ref: 'Repo/alpha', alias: '', restart: { available: true }, reinstall: { available: true } }];
    const client = fakeClient({ scope: { status: 200, body: { lifecycleScope: { available: true, agents }, other: 'x' } } });
    const context = await relay(client);
    assert.deepEqual(await lifecycle(context, { op: 'list' }), { ok: true, available: true, agents });
    assert.deepEqual(client.calls, [{ method: 'scope', input: { workingFolder: path.join('rarfix', 'nested') } }]);
    const long = await relay(fakeClient({ scope: { status: 200, body: { lifecycleScope: { available: false, reason: 'r'.repeat(300) } } } }));
    assert.equal((await lifecycle(long, { op: 'list' })).reason, 'r'.repeat(100), 'the validated, truncated reason is returned');
    const off = await relay(fakeClient({ scope: { status: 200, body: { lifecycleScope: { available: false, reason: 'production' } } } }));
    assert.deepEqual(await lifecycle(off, { op: 'list' }), { ok: true, available: false, reason: 'production', agents: [] });
    const forbidden = await relay(fakeClient({ scope: { status: 403, body: { ok: false, error: 'disabled_in_production', message: 'No' } } }));
    assert.deepEqual(await lifecycle(forbidden, { op: 'list' }), { ok: false, error: 'disabled_in_production', message: 'No' });
});

test('the other callback paths still work and an unknown path is still refused', async () => {
    const calls = [];
    const context = await createPloinkyTaskContext({ context: { workingDir: WORKING_DIR }, robotId: 'robot-a', env: {},
        createClient: async agent => ({ ensureAgentRunning: async ref => { calls.push([agent, ref]); return { ok: true }; } }) });
    assert.deepEqual(await context.dispatch({ path: '/ensure-agent', body: { ref: 'Repo/alpha' } }), { ok: true });
    assert.deepEqual(calls, [['alpha', 'Repo/alpha']]);
    await assert.rejects(context.dispatch({ path: '/agent-lifecycles', body: {} }), { statusCode: 403 });
});

test('the scope probe is true only for an available scope and says why otherwise', async () => {
    const diagnostics = [];
    const probe = async client => probeAgentLifecycle({ client, workingFolder: 'rarfix', onDiagnostic: message => diagnostics.push(message), timeoutMs: 20 });
    const ok = fakeClient();
    assert.equal(await probe(ok), true);
    assert.deepEqual(ok.calls, [{ method: 'scope', input: { workingFolder: 'rarfix' } }], 'one scope read');
    // An answer that says "not available" is normal: false without a diagnostic.
    assert.equal(await probe(fakeClient({ scope: { status: 200, body: { lifecycleScope: { available: false, reason: 'production' } } } })), false);
    assert.equal(await probe(fakeClient({ scope: { status: 200, body: { lifecycleScope: { available: 'true' } } } })), false);
    assert.deepEqual(diagnostics, []);
    // Anomalies: missing client, throw, non-200, an old Router's body, no answer in time. Each is false with one diagnostic.
    const anomalies = [null, fakeClient({ scope: () => { throw new Error('boom'); } }), fakeClient({ scope: { status: 500, body: null } }),
        fakeClient({ scope: { status: 200, body: { agents: [] } } }), fakeClient({ scope: { status: 200, body: null } }),
        fakeClient({ scope: () => new Promise(() => {}) })];
    for (const client of anomalies) assert.equal(await probe(client), false);
    assert.equal(diagnostics.length, anomalies.length);
    assert.ok(diagnostics.every(message => message.includes('restart-agent is omitted')));
    // A diagnostic handler that fails never stops the turn.
    assert.equal(await probeAgentLifecycle({ client: null, workingFolder: 'x', onDiagnostic: () => { throw new Error('no'); } }), false);
});
