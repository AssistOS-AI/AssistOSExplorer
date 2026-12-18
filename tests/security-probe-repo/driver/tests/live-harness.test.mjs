import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { dedicatedManifest, PROBE_REF } from '../lib/fixturePackage.mjs';
import { operatorSessions, unwrapToolResult } from '../lib/liveHarness.mjs';
import { checkQuotaReceipts } from '../lib/liveFixture.mjs';

test('the installation artifact exposes only approved mounts in an isolated local fixture', t => {
    const parent = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'probe-package-'));
    t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
    const workspace = path.join(parent, 'secmon-acceptance-tt');
    fs.mkdirSync(workspace);
    const env = {
        SECMON_ACCEPTANCE_AUTHORIZED: '1', SECPROBE_LIVE_AUTHORIZED: '1', SECMON_ENVIRONMENT: 'disposable-test',
        SECMON_WORKSPACE: workspace, SECMON_BOX_NAME: 'ploinky-box-secmon-acceptance-tt-123456abcdef',
        SECMON_BASE_URL: 'http://localhost:19420',
    };
    const source = JSON.parse(fs.readFileSync(new URL('../../securityProbeAgent/manifest.json', import.meta.url)));
    const installed = dedicatedManifest(source, env);
    assert.deepEqual(installed.volumes, source.profiles['disposable-limited'].volumes);
    assert.equal(installed.volumeOptions['/etc/security-probe'].readOnly, true);
    assert.equal(source.volumes, undefined);
    for (const change of [{ SECMON_ENVIRONMENT: 'qa' }, { PROD: 'true' }, { SECPROBE_LIVE_AUTHORIZED: '' }]) {
        assert.throws(() => dedicatedManifest(source, { ...env, ...change }));
    }
    assert.throws(() => dedicatedManifest({ ...source, routerAccess: { workspaceProcesses: true } }, env));
    assert.throws(() => checkQuotaReceipts(workspace, 'x', []));
});

test('the real Router text error format preserves exact duplicate conflict codes', () => {
    assert.throws(() => unwrapToolResult({ rawText: 'MCP error -32603: request_id_conflict: different input' }), { code: 'request_id_conflict' });
    assert.throws(() => unwrapToolResult({ rawText: 'unrelated error' }), { code: 'unexpected_tool_failure' });
    assert.deepEqual(unwrapToolResult({ ok: true }), { ok: true });
});

test('an unrelated finding cannot authorize a Marketplace stop', async () => {
    const fixture = { origin: 'http://localhost:19420', agentContainerIds: { securityProbeAgent: 'x' } };
    let actions = 0;
    const admin = {
        page: { url: () => fixture.origin },
        tool: async () => ({ finding: { agent: PROBE_REF, rule: 'R2', owner: { container: 'other' } } }),
        marketplace: async () => { actions++; },
    };
    const sessions = operatorSessions({ admin, fixture });
    await assert.rejects(sessions.verifyMarketplaceStop({ finding: { id: '1' } }), /another agent/);
    assert.equal(actions, 0);
});

test('Stop requires the same target and a committed outcome even when the stream settles first', async () => {
    const { verifyStopAudit } = await import('../lib/liveHarness.mjs');
    const owner = { instance: 'i1', container: 'test-probe', enableGeneration: 'gen-1' };
    const stop = { requestId: 'req', outcome: 'disabled', target: owner, observed: 'no-programs', outcomeAt: 200 };
    const audit = (id, action, actor, detail) => ({
        id: String(id), at: id * 100, subject: '7', action: 'finding.stop_' + action,
        actor: { id: actor }, detail: { agent: PROBE_REF, requestId: 'req', ...detail },
    });
    const start = audit(1, 'requested', 'admin', { target: owner });
    const observation = audit(2, 'observed', 'internal:monitor', { observed: 'no-programs', outcome: 'disabled' });
    const report = audit(3, 'outcome', 'admin', { applied: false, outcome: 'disabled' });
    const input = {
        id: '7', requestId: 'req', outcome: 'disabled', owner,
        updated: { applied: false, finding: { stop } }, entries: [report, observation, start],
    };
    assert.equal(verifyStopAudit(input), true);
    for (const mismatch of [{ requestId: 'other' }, { owner: { ...owner, instance: 'old' } },
        { entries: [report, start] }, { entries: [report, { ...observation, at: 101 }, start] },
        { entries: [report, { ...observation, actor: { id: 'other' } }, start] },
        { entries: [report, { ...observation, id: '4' }, start] }]) {
        assert.equal(verifyStopAudit({ ...input, ...mismatch }), false);
    }
    assert.equal(verifyStopAudit({ ...input, updated: { ...input.updated, applied: true },
        entries: [start, audit(2, 'outcome', 'admin', { applied: true, outcome: 'disabled' })] }), true);
});
