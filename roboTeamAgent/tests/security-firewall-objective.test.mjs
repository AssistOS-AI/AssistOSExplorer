import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { WorkflowSecurityFirewall } from '../server/roboflow/securityFirewall.mjs';

const id = '98daa770-d21a-403c-ad1d-96336c9d2649';
const objective = 'An objective';
const digest = createHash('sha256').update(JSON.stringify({ fields: { objective }, files: [] })).digest('hex');

test('incompatible objective results hold without discarding the scan', async () => {
    for (const result of [
        { state: 'passed', findings: [{ state: 'review', field: 'objective', reason: 'prompt_injection' }], pendingChecks: [] },
        { state: 'passed', findings: [], pendingChecks: ['classifier'] },
        { state: 'rejected', findings: [{ state: 'rejected', field: 'objective', reason: 'unknown' }], pendingChecks: [] },
        { state: 'passed', findings: [], pendingChecks: [], contractVersion: 2 },
    ]) {
        const calls = [];
        const firewall = new WorkflowSecurityFirewall({ file: '/tmp/test.db' }, async (_agent, _tool, input) => {
            calls.push(input.action);
            return input.action === 'prepare' ? { id, digest, ...result } : {};
        });
        firewall.objective = async () => objective;
        assert.equal((await firewall.inspectObjective({ id })).state, 'unavailable');
        assert.deepEqual(calls, ['prepare']);
    }
});

test('valid legacy objective results preserve decisions and ignore observations', async () => {
    for (const [result, expected] of [
        [{ state: 'passed', findings: [], pendingChecks: [], observations: { arbitrary: true } }, 'passed'],
        [{ state: 'passed', findings: [] }, 'passed'],
        [{ state: 'review', findings: [{ state: 'review', field: 'objective', reason: 'self_harm' }], pendingChecks: [] }, 'review'],
        [{ state: 'rejected', findings: [{ state: 'rejected', field: 'objective', reason: 'control-characters' }], pendingChecks: [] }, 'rejected'],
    ]) {
        const calls = [];
        const firewall = new WorkflowSecurityFirewall({ file: '/tmp/test.db' }, async (_agent, _tool, input) => {
            calls.push(input.action);
            return input.action === 'prepare' ? { id, digest, ...result } : {};
        });
        firewall.objective = async () => objective;
        const actual = await firewall.inspectObjective({ id });
        assert.equal(actual.state, expected);
        assert.equal(actual.observations, undefined);
        assert.deepEqual(calls, ['prepare', 'discard']);
    }
});

test('identity mismatch and mixed unknown findings retain the scan', async () => {
    for (const overrides of [
        { id: '00000000-0000-0000-0000-000000000000' },
        { digest: 'wrong' },
        { findings: [{ field: 'objective', state: 'rejected', reason: 'control-characters' },
            { field: 'objective', state: 'review', reason: 'unknown' }], state: 'rejected' },
        { findings: undefined },
    ]) {
        const calls = [];
        const firewall = new WorkflowSecurityFirewall({ file: '/tmp/test.db' }, async (_agent, _tool, input) => {
            calls.push(input.action);
            return { id, digest, state: 'passed', findings: [], pendingChecks: [], ...overrides };
        });
        firewall.objective = async () => objective;
        assert.equal((await firewall.inspectObjective({ id })).state, 'unavailable');
        assert.deepEqual(calls, ['prepare']);
    }
});

test('v2 objective negotiates policy and verifies sealed core while ignoring observations', async t => {
    const { describeScanPolicy, sealScanResult } = await import('../server/roboflow/scan-contract.mjs');
    const analysisId = 'a'.repeat(64);
    const prior = process.env.SECURITY_FIREWALL_ANALYSIS_ID;
    process.env.SECURITY_FIREWALL_ANALYSIS_ID = analysisId;
    t.after(() => prior === undefined ? delete process.env.SECURITY_FIREWALL_ANALYSIS_ID : process.env.SECURITY_FIREWALL_ANALYSIS_ID = prior);
    const policy = describeScanPolicy({ revision: 'technical-editorial-v1', analysisId });
    let mode = 'valid';
    const calls = [];
    const firewall = new WorkflowSecurityFirewall({ file: '/tmp/test.db' }, async (_agent, _tool, input) => {
        calls.push(input.action);
        if (input.action === 'describe') return mode === 'descriptor' ? { ...policy, extra: true } : policy;
        if (input.action === 'prepare') {
            const result = sealScanResult(input.identity, { state: 'review', findings: [{ field: 'objective', state: 'review', reason: 'self_harm' }], pendingChecks: [] });
            return { ...result, ...(mode === 'mismatch' ? { contextDigest: 'b'.repeat(64) } : {}), observations: { arbitrary: true } };
        }
        return { ok: true };
    });
    firewall.objective = async () => objective;
    const result = await firewall.inspectObjective({ id });
    assert.equal(result.state, 'review');
    assert.equal(result.version, 2);
    assert.equal(result.observations, undefined);
    assert.deepEqual(calls, ['describe', 'prepare', 'discard']);
    assert.equal(await firewall.reviewMatches({ id }, result), true);
    mode = 'mismatch'; calls.length = 0;
    assert.equal((await firewall.inspectObjective({ id })).state, 'unavailable');
    assert.deepEqual(calls, ['describe', 'prepare']);
    mode = 'descriptor'; calls.length = 0;
    await assert.rejects(() => firewall.inspectObjective({ id }));
    assert.deepEqual(calls, ['describe']);
});
