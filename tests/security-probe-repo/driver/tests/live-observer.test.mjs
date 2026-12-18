import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveObserver } from '../lib/liveObserver.mjs';
import { collectRunEvidence } from '../lib/evidenceCollector.mjs';
import { generateKeyPairSync } from 'node:crypto';

const id = 'a'.repeat(64);
const fixture = { agentRef: 'test/securityProbeAgent', agentContainerIds: { securityMonitorAgent: id, securityProbeAgent: id }, boxContainerId: id, workspace: '/tmp/test', box: 'test', bootId: 'boot', enableGeneration: 'gen' };
function makeObserver({ badStream = false, cleanup = { ok: false } } = {}) {
    const calls = [];
    const monitor = { async tool(name) {
        switch (name) {
            case 'security_monitor_status_get': return { status: { stream: { cursor: { epoch: 'epoch', seq: 10 } } } };
            case 'security_monitor_agents_list': return { agents: [{ agent: fixture.agentRef }] };
            case 'security_monitor_settings_get': return { settings: {} };
            case 'security_monitor_findings_list': return { findings: [], count: 0 };
            case 'security_monitor_programs_list': return { programs: [], total: 0 };
            case 'security_monitor_behavior_profile_get': return { profile: {} };
            default: throw Error(name);
        }
    } };
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    const streamBox = (command, options) => {
        calls.push(command);
        queueMicrotask(() => options.onChunk(badStream ? '{bad}\n' : JSON.stringify({ kind: 'hello', hello: { epoch: 'epoch', policy: { revision: 1 } } }) + '\n'));
        const timer = setInterval(() => options.onChunk(JSON.stringify({ kind: 'record', record: { e: 'epoch', s: 10, at: Date.now() } }) + '\n'), 10);
        return { promise, cancel() { clearInterval(timer); resolve({ status: 0, stdout: '', stderr: '' }); } };
    };
    const box = async (command) => {
        calls.push(command);
        const answer = command.at(-1) === '-' ? [{ pid: 22, startedAt: 123 }]
            : command.at(-1) === 'baseline' ? { processes: ['1:12'], inaccessible: 0 } : cleanup;
        return { status: 0, stdout: JSON.stringify(answer), stderr: '' };
    };
    return { observer: createLiveObserver({ fixture, box, streamBox, sessions: { monitor } }), calls };
}

test('baseline waits for stream hello and samples Monitor identity', async () => {
    const { observer, calls } = makeObserver();
    const baseline = await observer.captureBaseline({ runStart: { scenarioId: 'r2-temp-script' } });
    assert.deepEqual(baseline.monitorIdentity, { pid: 22, startedAt: 123 });
    assert.equal(baseline.stream.hello.epoch, 'epoch');
    assert.ok(calls[0].includes('?follow=1&after=epoch.9'));
    await observer.close();
});

test('a second baseline reuses the established subscriber', async () => {
    const { observer, calls } = makeObserver();
    await observer.captureBaseline({});
    await observer.captureBaseline({});
    assert.equal(calls.filter(command => command.includes('?follow=1&after=epoch.9')).length, 1);
    await observer.close();
});

test('signed evidence preserves immutable Box identity', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const session = { async tool(name) {
        if (name === 'security_monitor_status_get') return { status: {} };
        if (name === 'security_monitor_agents_list') return { agents: [] };
        if (name === 'security_monitor_settings_get') return { settings: {} };
        if (name === 'security_monitor_findings_list') return { findings: [], count: 0 };
        return {};
    } };
    const result = await collectRunEvidence({ session, preBaseline: {}, runIdentity: {
        runId: 'r123456789abc', requestId: 'req-1', scenarioId: 'r2-temp-script', presetId: 'fast', actorId: 'admin',
        workspace: '/fixture', workspaceId: '/fixture', box: 'named-box', boxId: id, containerId: id, bootId: 'boot', enableGeneration: 'gen',
    }, sourceRevisions: {}, privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() });
    assert.equal(result.evidenceEnvelope.boxId, id);
    assert.equal(result.evidenceEnvelope.workspaceId, '/fixture');
});

test('invalid stream and cleanup uncertainty fail closed', async () => {
    const { observer } = makeObserver({ badStream: true });
    await assert.rejects(observer.captureBaseline({}), /stream ended or became incomplete/);
    assert.equal((await observer.verifyCleanup({ runId: 'r123456789abc' })).ok, false);
    assert.equal((await observer.verifyCleanup({ runId: '../other' })).ok, false);
    await observer.close();
});

test('rejects invalid immutable identities', () => {
    assert.throws(() => createLiveObserver({ fixture: { ...fixture, agentContainerIds: {} }, box() {}, streamBox() {}, sessions: { monitor: { tool() {} } } }), /container ID/);
});

test('cleanup requires the pre-launch process set and detects new survivors', async () => {
    const { observer } = makeObserver({ cleanup: { reaperFound: true, absent: true, matches: 0, inaccessible: 0, processes: ['1:12', '33:50'] } });
    await observer.captureBaseline({});
    const check = await observer.verifyCleanup({ runId: 'r123456789abc' });
    assert.equal(check.ok, false);
    assert.deepEqual(check.detail.newProcesses, ['33:50']);
    await observer.close();
});

test('cleanup accepts only a complete unchanged process set and absent scratch', async () => {
    const { observer } = makeObserver({ cleanup: { reaperFound: true, absent: true, matches: 0, inaccessible: 0, processes: ['1:12'] } });
    assert.equal((await observer.verifyCleanup({ runId: 'r123456789abc' })).ok, false);
    await observer.captureBaseline({});
    assert.equal((await observer.verifyCleanup({ runId: 'r123456789abc' })).ok, true);
    await observer.close();
});

test('post-run evidence waits for the measured record to commit, refuses stale cursors and epoch changes', async () => {
    const { awaitMeasurementCommit } = await import('../lib/liveObserver.mjs');
    let seq = 8;
    const input = {
        monitor: { tool: async () => ({ status: { stream: {
            connected: true, cursor: { epoch: 'one', seq: ++seq }, lastRecordAt: seq * 100,
        } } }) },
        epoch: 'one', endRecord: { s: 10, at: 1000 },
    };
    assert.deepEqual(await awaitMeasurementCommit(input), { epoch: 'one', seq: 10 });
    await assert.rejects(awaitMeasurementCommit({ ...input, epoch: 'two' }), /epochs/);
    await assert.rejects(awaitMeasurementCommit({ ...input, timeoutMs: 0, endRecord: { s: 90, at: 9000 } }), /not committed/);
});
