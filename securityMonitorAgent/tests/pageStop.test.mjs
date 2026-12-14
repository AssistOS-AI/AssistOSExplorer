import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeFinding } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-contract.js';
import { MarketplaceSendError, postMarketplaceDisable, runStop } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-stop.js';
import { STOP_MESSAGES } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-model.js';
import { finding } from './pageFakeDom.mjs';

const current = () => normalizeFinding(finding());
const BODY = {
    action: 'disable_agent',
    agentRef: 'AchillesIDE/roboWorkAgent',
    instance: 'ploinky_AchillesIDE_roboWorkAgent_ws_ab12',
    expectedInstanceId: 'inst-1',
    expectedEnableGeneration: 'gen-1',
};

function response(status, data) {
    return { status, ok: status >= 200 && status < 300, json: async () => data };
}

// Marketplace side: a proof source and a fetch that answer from a script, both recording what they were asked.
function marketplace(answers) {
    const calls = { proofs: 0, requests: [] };
    return {
        calls,
        fetchProof: async () => {
            calls.proofs += 1;
            return { origin: 'https://x', csrfToken: `token-${calls.proofs}`, header: 'x-ploinky-csrf-token' };
        },
        fetchImpl: async (url, options) => {
            calls.requests.push({ url, options });
            const answer = answers.shift();
            if (answer instanceof Error) throw answer;
            return answer;
        },
    };
}

test('the disable call is a plain POST of the exact body with Explorer\'s proof header', async () => {
    const market = marketplace([response(200, { ok: true })]);
    const result = await postMarketplaceDisable(BODY, market);
    assert.equal(result.ok, true);
    assert.equal(market.calls.requests.length, 1);
    const { url, options } = market.calls.requests[0];
    assert.equal(url, '/api/marketplace/agents');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers['x-ploinky-csrf-token'], 'token-1');
    assert.equal(options.headers.Prefer, undefined, 'no respond-async: disable answers at once');
    assert.deepEqual(JSON.parse(options.body), BODY);
});

test('a proof rejected as stale is retried once with a fresh proof, for both stale codes', async () => {
    for (const code of ['csrf_invalid', 'browser_csrf_invalid']) {
        const market = marketplace([response(403, { ok: false, error: code }), response(200, { ok: true })]);
        const result = await postMarketplaceDisable(BODY, market);
        assert.equal(result.ok, true, code);
        assert.equal(market.calls.proofs, 2, code);
        assert.equal(market.calls.requests.length, 2, code);
        assert.equal(market.calls.requests[1].options.headers['x-ploinky-csrf-token'], 'token-2', code);
    }
});

test('a second stale answer is not retried again, and other refusals are never retried', async () => {
    const twice = marketplace([response(403, { error: 'csrf_invalid' }), response(403, { error: 'csrf_invalid' }), response(200, { ok: true })]);
    const result = await postMarketplaceDisable(BODY, twice);
    assert.equal(result.status, 403);
    assert.equal(twice.calls.requests.length, 2);
    for (const answer of [response(403, { error: 'forbidden' }), response(409, { error: 'stale_target' }), response(400, { error: 'invalid_expected_instance_id' })]) {
        const once = marketplace([answer]);
        await postMarketplaceDisable(BODY, once);
        assert.equal(once.calls.requests.length, 1);
    }
});

test('no proof means nothing is sent; a transport failure after sending is reported as sent', async () => {
    const calls = [];
    await assert.rejects(
        postMarketplaceDisable(BODY, { fetchProof: async () => { throw new Error('no proof'); }, fetchImpl: async () => calls.push('fetch') }),
        (error) => error instanceof MarketplaceSendError && error.sent === false,
    );
    assert.deepEqual(calls, []);
    await assert.rejects(
        postMarketplaceDisable(BODY, marketplace([new TypeError('Failed to fetch')])),
        (error) => error instanceof MarketplaceSendError && error.sent === true,
    );
});

// The flow around the call.
function harness({ answer, auditFails = false, outcomeFails = false } = {}) {
    const events = [];
    return {
        events,
        callMonitor: async (name, args) => {
            events.push(['monitor', name, args]);
            if (auditFails && args.action === 'stop_requested') throw new Error('monitor down');
            if (outcomeFails && args.action === 'stop_outcome') throw new Error('monitor down');
            return args.action === 'stop_requested' ? { requestId: 'request-1', finding: { agent: finding().agent, stop: { requestId: 'request-1', target: finding().owner } } } : { applied: true };
        },
        disable: async (body) => {
            events.push(['marketplace', body]);
            if (answer instanceof Error) throw answer;
            return answer;
        },
    };
}

const labels = (events) => events.map(([kind, a, b]) => (kind === 'monitor' ? `monitor:${b.action}` : `marketplace:${a.action}`));

test('stop flow order: the audit write comes before the Marketplace call, the outcome after it', async () => {
    const run = harness({ answer: { status: 200, ok: true, data: { ok: true } } });
    const result = await runStop(current(), run);
    assert.deepEqual(labels(run.events), ['monitor:stop_requested', 'marketplace:disable_agent', 'monitor:stop_outcome']);
    assert.deepEqual(run.events[0], ['monitor', 'security_monitor_finding_update', { id: 'f-1', action: 'stop_requested' }]);
    assert.deepEqual(run.events[1], ['marketplace', BODY]);
    assert.deepEqual(run.events[2][2], { id: 'f-1', action: 'stop_outcome', requestId: 'request-1', outcome: 'disabled' });
    assert.deepEqual([result.phase, result.outcome, result.recorded], ['done', 'disabled', true]);
});

test('an audit write that fails ends the flow before any Marketplace call', async () => {
    const run = harness({ answer: { status: 200, ok: true, data: {} }, auditFails: true });
    const result = await runStop(current(), run);
    assert.deepEqual(labels(run.events), ['monitor:stop_requested']);
    assert.equal(result.phase, 'audit');
    assert.equal(result.message, STOP_MESSAGES.auditFailed);
});

test('a changed server target is never sent after the administrator confirmed a different target', async () => {
    const calls = [];
    const result = await runStop(current(), {
        callMonitor: async (name, args) => {
            calls.push(args);
            if (args.action === 'stop_requested') return { requestId: 'request-1', finding: { agent: finding().agent, stop: { requestId: 'request-1', target: { ...finding().owner, instance: 'new-instance' } } } };
            return { applied: true };
        },
        disable: async () => { throw new Error('must not disable'); },
    });
    assert.equal(result.phase, 'refused');
    assert.deepEqual(calls.map((args) => args.action), ['stop_requested', 'stop_outcome']);
    assert.equal(calls[1].outcome, 'not_sent');
});

test('a missing correlation response never reaches the Marketplace', async () => {
    const result = await runStop(current(), { callMonitor: async () => ({ ok: true }), disable: async () => { throw new Error('must not disable'); } });
    assert.equal(result.phase, 'audit');
});

test('a finding without a button reaches neither the monitor nor the Marketplace', async () => {
    for (const overrides of [{ agent: 'AchillesIDE/explorer', owner: { ...finding().owner, agent: 'AchillesIDE/explorer' } }, { owner: { ...finding().owner, canary: true } }]) {
        const run = harness({ answer: { status: 200, ok: true, data: {} } });
        const result = await runStop(normalizeFinding(finding(overrides)), run);
        assert.deepEqual(run.events, []);
        assert.equal(result.phase, 'refused');
    }
});

test('stale_target (409): the finding is about an earlier instance; the outcome is recorded; nothing else is sent', async () => {
    const run = harness({ answer: { status: 409, ok: false, data: { ok: false, error: 'stale_target', message: 'A different instance of this agent is running now.' } } });
    const result = await runStop(current(), run);
    assert.deepEqual(labels(run.events), ['monitor:stop_requested', 'marketplace:disable_agent', 'monitor:stop_outcome']);
    assert.deepEqual(run.events[2][2], { id: 'f-1', action: 'stop_outcome', requestId: 'request-1', outcome: 'stale_target', code: 'stale_target' });
    assert.equal(result.outcome, 'stale_target');
});

test('agent_instance_not_found (409) is its own outcome, and the code is read from `error`', async () => {
    const run = harness({ answer: { status: 409, ok: false, data: { ok: false, error: 'agent_instance_not_found' } } });
    const result = await runStop(current(), run);
    assert.equal(result.outcome, 'instance_not_found');
    assert.deepEqual(run.events[2][2], { id: 'f-1', action: 'stop_outcome', requestId: 'request-1', outcome: 'instance_not_found', code: 'agent_instance_not_found' });
});

test('a 409 with another code, a 400 and a 403 are "refused" and keep their code', async () => {
    for (const [status, error, code] of [[409, 'agent_disable_blocked', 'agent_disable_blocked'], [400, 'invalid_expected_enable_generation', 'invalid_expected_enable_generation'], [403, 'forbidden', 'forbidden'], [500, undefined, 'http_500']]) {
        const run = harness({ answer: { status, ok: false, data: error ? { ok: false, error } : {} } });
        const result = await runStop(current(), run);
        assert.deepEqual([result.outcome, result.code], ['refused', code]);
    }
});

test('no answer after sending is recorded as "no_answer", never as a failure or a success; an unsendable request as "not_sent"', async () => {
    const lost = harness({ answer: new MarketplaceSendError('Failed to fetch', { sent: true }) });
    assert.equal((await runStop(current(), lost)).outcome, 'no_answer');
    assert.equal(lost.events.at(-1)[2].outcome, 'no_answer');
    const unsent = harness({ answer: new MarketplaceSendError('no proof', { sent: false }) });
    assert.equal((await runStop(current(), unsent)).outcome, 'not_sent');
});

test('a failed outcome write leaves the result known to the admin and the audit entry without an outcome', async () => {
    const run = harness({ answer: { status: 200, ok: true, data: { ok: true } }, outcomeFails: true });
    const result = await runStop(current(), run);
    assert.deepEqual([result.phase, result.outcome, result.recorded], ['done', 'disabled', false]);
    assert.equal(labels(run.events).filter((label) => label === 'monitor:stop_outcome').length, 1, 'the outcome write is attempted once');
});
