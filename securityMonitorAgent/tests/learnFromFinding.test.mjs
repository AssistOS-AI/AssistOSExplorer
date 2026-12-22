// Learning from a finding (DS004 "Learning from a finding", DS005 Explorer page): the pure checks of lib/learn.mjs, the
// `learn` action of security_monitor_finding_update, scan-clean and related-High enforcement, and reopening on remove.
import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { normalizeFinding } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-contract.js';
import { actorForIpc } from '../lib/admin.mjs';
import * as baseline from '../lib/baseline.mjs';
import { LEARNABLE_RULES, LEARN_REASONS, SUGGESTABLE_RULES, aiLikelyBenign, createHighIndex, isAiSuggested, learnPlan } from '../lib/learn.mjs';
import { findingUpdate, publishedFinding } from '../lib/ops/findings.mjs';
import * as rules from '../lib/rules.mjs';
import { LIMITS } from '../lib/settings.mjs';
import { startCore } from '../server/core.mjs';
import { duplicateIdentities } from './acceptance/lib/checks.mjs';
import { createClock, grant, sharedInvocationAuth, tempDir } from './helpers.mjs';
import { asItems, createStream, program } from './streamRecords.mjs';

const { authInfoFromInvocation } = await import(pathToFileURL(sharedInvocationAuth).href);
const actorFor = (options) => actorForIpc(authInfoFromInvocation(grant({ tool: 'security_monitor_finding_update', ...options })));
const admin = actorFor({ sub: 'user:sso:42', actor: { kind: 'user', id: 'user:sso:42', roles: ['admin'] }, usr: { id: 'sso:42', username: 'ana', roles: ['admin'] } });
const nonAdmin = actorFor({ sub: 'user:local:admin', actor: { kind: 'user', id: 'user:local:admin', roles: ['user'] } });
const scannerActor = { kind: 'internal', name: 'scanner' };

const AGENT = 'AchillesIDE/dpuAgent';
const SHA = (letter) => letter.repeat(64);
const MiB = 1024 * 1024;

async function open(t, options = {}) {
    const directory = await tempDir(t);
    const clock = createClock();
    const core = await startCore({
        env: { SECURITY_MONITOR_DATA_ROOT: directory, PLOINKY_AGENT_ID: 'agent:AchillesIDE/securityMonitorAgent' },
        now: clock.now, rules, baseline, startStream: false, timers: false, ...options,
    });
    t.after(() => core.stop());
    const call = (op, args = {}, actor = admin) => core.dispatch({ op, args, actor });
    const stream = createStream({ at: clock.now() });
    const feed = (...records) => core.processor.processBatch(asItems(records));
    return { core, call, clock, stream, feed };
}

async function scanClean(core, { version = 'rules-v1', onlySha = null } = {}) {
    const beat = (available = true) => core.dispatch({
        op: 'scanner_next',
        args: { worker: 'w1', available, ruleSetVersion: version, yaraVersion: '1.25.0' },
        actor: scannerActor,
    });
    let reply = await beat(true);
    let count = 0;
    while (reply.job && count < 50) {
        const job = reply.job;
        if (onlySha && job.sha256 !== onlySha) {
            await core.dispatch({
                op: 'scanner_report',
                args: { jobId: job.jobId, outcome: 'fetch_failed', fetch: { outcome: 'refused', kind: 'refused', detail: 'skipped' } },
                actor: scannerActor,
            });
        } else {
            await core.dispatch({
                op: 'scanner_report',
                args: { jobId: job.jobId, outcome: 'scanned', rulesVersion: version, bytes: 10, matches: [] },
                actor: scannerActor,
            });
        }
        count += 1;
        reply = await beat(true);
    }
    return count;
}

// An agent that learned its shell, then ends its learning window: a program it never ran is a Medium `new-program` finding.
async function withNewProgram(t, options = {}) {
    const opened = await open(t, options);
    const { core, stream, feed } = opened;
    feed(stream.snapshot([program(5, { agent: AGENT, name: 'sh', exe: '/usr/bin/sh', fingerprint: SHA('5') })]));
    core.processor.agents.update(AGENT, { learningUntil: 0 });
    feed(stream.started({ ...program(6, { agent: AGENT, name: 'cron-job', exe: '/usr/bin/cron-job', fingerprint: SHA('c') }), ppid: 5 }));
    const [finding] = core.store.listFindings({ rule: 'new-program' });
    assert.ok(finding, 'the new program raised a finding');
    return { ...opened, finding };
}

// A stored finding as lib/store.mjs answers it, for the pure check.
function stored(overrides = {}) {
    const prog = program(6, { agent: AGENT, name: 'cron-job', exe: '/usr/bin/cron-job', fingerprint: SHA('c') });
    const { owner, ...rest } = prog;
    return {
        id: '1', agent: AGENT, rule: 'new-program', severity: 'medium', status: 'open', ai: null,
        program: rest, owner: { kind: 'agent', agent: AGENT, canary: false }, dedupeKey: baseline.programKey(prog), ...overrides,
    };
}

function usageSample(prog, ms, { cpu = 0, rss = 0 } = {}) {
    return [prog.pid, prog.start, prog.gen, cpu, rss, {
        v: 1, bootId: '1234567890abcdef', sampledBootMs: ms, ageSeconds: 10,
        io: { readBytes: '0', writeBytes: '0', sampledBootMs: ms, status: 'ok' },
        openFiles: { allocatedBytes: '0', sampledBootMs: ms, status: 'ok', examinedFds: 0, uniqueFiles: 0 },
    }];
}

test('learnPlan accepts only fingerprinted programs of the normal-list rules, under the finding\'s own key', () => {
    const plan = learnPlan(stored(), baseline.programKey);
    assert.equal(plan.eligible, true);
    assert.equal(plan.key, `${AGENT}|exe=sha256:${SHA('c')}|script=none`);
    assert.deepEqual([plan.agent, plan.exeSha256, plan.scriptSha256], [AGENT, SHA('c'), null]);
    for (const rule of LEARNABLE_RULES) assert.equal(learnPlan(stored({ rule }), baseline.programKey).eligible, true, rule);

    const base = stored();
    const script = (value) => ({ ...base.program, script: value });
    const withScript = stored({ program: script({ status: 'found', path: '/code/job.sh', location: 'code', fingerprint: { sha256: SHA('d'), bytes: 4 } }) });
    withScript.dedupeKey = baseline.programKey({ ...withScript.program, owner: withScript.owner });
    assert.deepEqual([learnPlan(withScript, baseline.programKey).eligible, learnPlan(withScript, baseline.programKey).scriptSha256], [true, SHA('d')]);

    const refusals = [
        ['a fixed rule', stored({ rule: 'R4' }), LEARN_REASONS.RULE],
        ['a YARA match', stored({ rule: 'R8' }), LEARN_REASONS.RULE],
        ['a scan entry', stored({ rule: 'scan-refused' }), LEARN_REASONS.RULE],
        ['an unverifiable program', stored({ rule: 'program-unverifiable' }), LEARN_REASONS.RULE],
        ['an unknown owner', stored({ rule: 'new-program', agent: 'unknown', owner: { kind: 'unknown' } }), LEARN_REASONS.OWNER],
        ['an owner of another agent', stored({ owner: { kind: 'agent', agent: 'AchillesIDE/gitAgent' } }), LEARN_REASONS.OWNER],
        ['no program', stored({ program: null }), LEARN_REASONS.PROGRAM],
        ['no executable fingerprint', stored({ program: { ...base.program, exe: { path: '/usr/bin/cron-job' } } }), LEARN_REASONS.EXECUTABLE],
        ['an unavailable fingerprint', stored({ program: { ...base.program, exe: { path: '/usr/bin/cron-job', fingerprint: { unavailable: 'too-large' } } } }), LEARN_REASONS.EXECUTABLE],
        ['an uppercase digest', stored({ program: { ...base.program, exe: { ...base.program.exe, fingerprint: { sha256: SHA('C') } } } }), LEARN_REASONS.EXECUTABLE],
        ['a deleted executable', stored({ program: { ...base.program, exe: { ...base.program.exe, deleted: true } } }), LEARN_REASONS.EXECUTABLE_STATE],
        ['a memory executable', stored({ program: { ...base.program, exe: { ...base.program.exe, memory: true } } }), LEARN_REASONS.EXECUTABLE_STATE],
        ['a script without fingerprint', stored({ program: script({ status: 'found', path: '/tmp/x.sh' }) }), LEARN_REASONS.SCRIPT],
        ['a script that exited before it was read', stored({ program: script({ status: 'exited-before-read', path: '/code/x.sh' }) }), LEARN_REASONS.SCRIPT],
        ['a key that differs', stored({ dedupeKey: `${AGENT}|exe=sha256:${SHA('e')}|script=none` }), LEARN_REASONS.KEY],
        ['no key', stored({ dedupeKey: null }), LEARN_REASONS.KEY],
    ];
    for (const [label, finding, reason] of refusals) assert.deepEqual(learnPlan(finding, baseline.programKey), { eligible: false, reason }, label);
});

test('aiLikelyBenign and isAiSuggested accept only never-seen rules with low risk, clean scans, and no related High', () => {
    const ai = (fields) => ({ status: 'ok', risk: 'low', explanation: 'Routine.', ...fields });
    for (const rule of SUGGESTABLE_RULES) {
        assert.equal(aiLikelyBenign(stored({ rule, ai: ai() })), true, rule);
        assert.equal(isAiSuggested(stored({ rule, ai: ai() }), { scanClean: true, hasHigh: false }), true, rule);
    }
    for (const rule of ['program-changed', 'code-script-low', 'R4']) {
        assert.equal(aiLikelyBenign(stored({ rule, ai: ai() })), false, `${rule} is never labelled benign`);
        assert.equal(isAiSuggested(stored({ rule, ai: ai() }), { scanClean: true, hasHigh: false }), false, `${rule} is never suggested`);
    }
    assert.equal(aiLikelyBenign(stored({ severity: 'low', ai: ai() })), true);
    assert.equal(aiLikelyBenign(stored({ severity: 'high', ai: ai() })), false, 'a High finding is never labelled benign');
    assert.equal(aiLikelyBenign(stored({ ai: ai({ risk: 'medium' }) })), false);
    assert.equal(aiLikelyBenign(stored({ ai: { status: 'unavailable', reason: 'timeout' } })), false);
    assert.equal(aiLikelyBenign(stored({ ai: null })), false);
    assert.equal(isAiSuggested(stored({ ai: ai() }), { scanClean: false, hasHigh: false }), false, 'clean scan required');
    assert.equal(isAiSuggested(stored({ ai: ai() }), { scanClean: true, hasHigh: true }), false, 'related High blocks suggestion');
    assert.equal(isAiSuggested(stored({ status: 'acknowledged', ai: ai() }), { scanClean: true, hasHigh: false }), false);
});

test('the tools answer `learn` with suggestable, scanClean and relatedHigh, and preserve dedupeKey', async (t) => {
    const { core, call, finding } = await withNewProgram(t);
    const listed = (await call('security_monitor_findings_list', {})).findings.find((item) => item.id === finding.id);
    assert.deepEqual(listed.learn, { eligible: true, suggestable: true, scanClean: false, relatedHigh: false });
    assert.equal(listed.dedupeKey, finding.dedupeKey);
    assert.equal(duplicateIdentities([listed]), null, 'acceptance duplicate check still receives dedupeKey');
    const got = (await call('security_monitor_finding_get', { id: finding.id })).finding;
    assert.deepEqual([got.learn, got.dedupeKey], [{ eligible: true, suggestable: true, scanClean: false, relatedHigh: false }, finding.dedupeKey]);
    assert.deepEqual(normalizeFinding(got).learn, { eligible: true, reason: '', suggestable: true, scanClean: false, relatedHigh: false }, 'the page reads the real answer');
    assert.deepEqual(publishedFinding({ ...finding, rule: 'R3' }).learn, { eligible: false, reason: LEARN_REASONS.RULE, relatedHigh: false });
    await scanClean(core);
    const afterScan = (await call('security_monitor_finding_get', { id: finding.id })).finding;
    assert.equal(afterScan.learn.scanClean, true);
});

test('learn adds the exact program to the normal list, marks false_positive, and remove reopens it (P3)', async (t) => {
    const { core, call, stream, feed, finding } = await withNewProgram(t);
    const before = core.processor.known.count(AGENT);
    await assert.rejects(call('security_monitor_finding_update', { id: finding.id, action: 'learn' }, nonAdmin), { code: 'access_denied' });
    assert.equal(core.processor.known.count(AGENT), before, 'a refused caller changes nothing');

    const answer = await call('security_monitor_finding_update', { id: finding.id, action: 'learn' });
    assert.equal(answer.finding.status, 'false_positive');
    assert.equal((await call('security_monitor_status_get')).status.openFindings.medium, 0);
    assert.equal(core.processor.known.count(AGENT), before + 1, 'the in-memory list follows the commit');
    const key = `${AGENT}|exe=sha256:${SHA('c')}|script=none`;
    const entry = (await call('security_monitor_programs_list', { agent: AGENT })).programs.find((item) => item.key === key);
    assert.deepEqual([entry.name, entry.exePath, entry.exeSha256, entry.scriptSha256], ['cron-job', '/usr/bin/cron-job', SHA('c'), null]);
    const [row] = core.store.listAudit({ action: 'finding.learn' });
    assert.deepEqual([row.actor.id, row.subject, row.detail.key, row.detail.exeSha256, row.detail.alreadyKnown, row.detail.aiSuggested, row.detail.overrideHigh], ['sso:42', finding.id, key, SHA('c'), false, false, false]);

    // The same program again is known: no new finding and no new count.
    feed(stream.started({ ...program(7, { agent: AGENT, name: 'cron-job', exe: '/usr/bin/cron-job', fingerprint: SHA('c') }), ppid: 5 }));
    assert.equal(core.store.getFinding(finding.id).count, 1);
    assert.equal(core.store.listFindings({ agent: AGENT }).length, 1);
    // Other bytes at the same path are not covered: the entry is bound to the fingerprint.
    feed(stream.started({ ...program(8, { agent: AGENT, name: 'cron-job', exe: '/usr/bin/cron-job', fingerprint: SHA('e') }), ppid: 5 }));
    assert.deepEqual(core.store.listFindings({ rule: 'program-changed' }).map((item) => [item.agent, item.severity, item.status]), [[AGENT, 'medium', 'open']]);

    // Removing the entry from the normal list reopens the false-positive normal-list finding and audits it (P3).
    const removed = await call('security_monitor_program_remove', { agent: AGENT, key });
    assert.deepEqual(removed.reopenedFindings, [finding.id]);
    assert.equal(core.store.getFinding(finding.id).status, 'open');
    assert.deepEqual(core.store.listAudit({ action: 'program.remove' })[0].detail.reopenedFindings, [finding.id]);
    feed(stream.started({ ...program(9, { agent: AGENT, name: 'cron-job', exe: '/usr/bin/cron-job', fingerprint: SHA('c') }), ppid: 5 }));
    assert.deepEqual([core.store.getFinding(finding.id).status, core.store.getFinding(finding.id).count], ['open', 2]);
    assert.ok((await call('security_monitor_status_get')).status.openFindings.medium >= 1);

    // Learning again is idempotent; reopening directly preserves the normal-list entry.
    await call('security_monitor_finding_update', { id: finding.id, action: 'learn' });
    await call('security_monitor_finding_update', { id: finding.id, action: 'learn' });
    assert.equal(core.store.listAudit({ action: 'finding.learn' })[0].detail.alreadyKnown, true);
    assert.equal(core.processor.known.count(AGENT), before + 1);
    await call('security_monitor_finding_update', { id: finding.id, action: 'reopen' });
    assert.ok(core.store.getKnown(AGENT, key));
});

test('a replaced script (`program-changed`) and `code-script-low` are learnable manually, never AI-suggestable (P2b)', async (t) => {
    const { core, call, stream, feed } = await open(t);
    const script1 = { status: 'found', path: '/code/server.js', location: 'code', fingerprint: { sha256: SHA('1'), bytes: 10 } };
    feed(stream.snapshot([program(5, { agent: AGENT, name: 'node', exe: '/usr/bin/node', fingerprint: SHA('a'), script: script1 })]));
    core.processor.agents.update(AGENT, { learningUntil: 0 });
    const script2 = { status: 'found', path: '/code/server.js', location: 'code', fingerprint: { sha256: SHA('2'), bytes: 12 } };
    feed(stream.started(program(6, { agent: AGENT, name: 'node', exe: '/usr/bin/node', fingerprint: SHA('a'), script: script2 })));
    const [changed] = core.store.listFindings({ rule: 'program-changed' });
    assert.ok(changed);
    core.store.setFindingField(changed.id, 'ai', { status: 'ok', risk: 'low', explanation: 'Routine node server.', raised: false, previousSeverity: null, at: 1 });
    await scanClean(core);

    const got = (await call('security_monitor_finding_get', { id: changed.id })).finding;
    assert.deepEqual(got.learn, { eligible: true, suggestable: false, scanClean: true, relatedHigh: false });
    assert.equal(aiLikelyBenign(got), false);
    await call('security_monitor_finding_update', { id: changed.id, action: 'learn' });
    assert.equal(core.store.listAudit({ action: 'finding.learn' })[0].detail.aiSuggested, false);

    // Writable code mount script (`code-script-low`): also learnable manually, never suggestable.
    const script3 = { status: 'found', path: '/code/extra.js', location: 'code', fingerprint: { sha256: SHA('3'), bytes: 12 } };
    feed(stream.started(program(7, { agent: AGENT, name: 'node', exe: '/usr/bin/node', fingerprint: SHA('a'), script: script3, ownerExtra: { codeWritableByAgents: true } })));
    const [codeLow] = core.store.listFindings({ rule: 'code-script-low' });
    assert.ok(codeLow);
    core.store.setFindingField(codeLow.id, 'ai', { status: 'ok', risk: 'low', explanation: 'Looks like a helper.', raised: false, previousSeverity: null, at: 1 });
    await scanClean(core);
    const gotLow = (await call('security_monitor_finding_get', { id: codeLow.id })).finding;
    assert.deepEqual(gotLow.learn, { eligible: true, suggestable: false, scanClean: true, relatedHigh: false });
});

test('scanClean requires clean YARA scans of every fingerprinted file under the active confirmed rule set', async (t) => {
    const { core, call, stream, feed } = await open(t);
    feed(stream.snapshot([program(5, { agent: AGENT, name: 'sh', exe: '/usr/bin/sh', fingerprint: SHA('5') })]));
    core.processor.agents.update(AGENT, { learningUntil: 0 });
    const script = { status: 'found', path: '/opt/job.sh', location: 'agent-root', fingerprint: { sha256: SHA('b'), bytes: 10 } };
    feed(stream.started({ ...program(6, { agent: AGENT, name: 'job', exe: '/opt/job', fingerprint: SHA('a'), script }), ppid: 5 }));
    const [finding] = core.store.listFindings({ rule: 'new-program' });
    core.store.setFindingField(finding.id, 'ai', { status: 'ok', risk: 'low', explanation: 'Routine job.', raised: false, previousSeverity: null, at: 1 });

    // No heartbeat yet: scanClean is false.
    assert.equal((await call('security_monitor_finding_get', { id: finding.id })).finding.learn.scanClean, false);

    // Scan only the executable clean, leaving script failed: scanClean remains false.
    await scanClean(core, { version: 'rules-v1', onlySha: SHA('a') });
    assert.equal((await call('security_monitor_finding_get', { id: finding.id })).finding.learn.scanClean, false);

    // Now scan the script cleanly too (queue a new process with the same files so script is scanned under rules-v1).
    feed(stream.started({ ...program(7, { agent: AGENT, name: 'job', exe: '/opt/job', fingerprint: SHA('a'), script }), ppid: 5 }));
    await scanClean(core, { version: 'rules-v1' });
    assert.equal((await call('security_monitor_finding_get', { id: finding.id })).finding.learn.scanClean, true);

    // Scanner becomes unavailable, then reports a new ruleSetVersion: scanClean drops to false.
    await core.dispatch({ op: 'scanner_next', args: { worker: 'w1', available: false, reason: 'restarting' }, actor: scannerActor });
    assert.equal((await call('security_monitor_finding_get', { id: finding.id })).finding.learn.scanClean, false);
    await core.dispatch({ op: 'scanner_next', args: { worker: 'w1', available: true, ruleSetVersion: 'rules-v2', yaraVersion: '1.25.0' }, actor: scannerActor });
    assert.equal((await call('security_monitor_finding_get', { id: finding.id })).finding.learn.scanClean, false);
});

test('any High finding not marked false_positive blocks automatic learn and marks relatedHigh (P1 + override)', async (t) => {
    const { core, call, stream, feed } = await open(t);
    feed(stream.snapshot([program(5, { agent: AGENT, name: 'sh', exe: '/usr/bin/sh', fingerprint: SHA('5') })]));
    core.processor.agents.update(AGENT, { learningUntil: 0 });
    feed(stream.started({ ...program(6, { agent: AGENT, name: 'xmrig', exe: '/usr/bin/xmrig', fingerprint: SHA('f') }), ppid: 5 }));
    const [miner] = core.store.listFindings({ rule: 'R3' });
    const [minerNew] = core.store.listFindings({ rule: 'new-program' });
    assert.ok(miner && minerNew);
    core.store.setFindingField(minerNew.id, 'ai', { status: 'ok', risk: 'low', explanation: 'Looks fine.', raised: false, previousSeverity: null, at: 1 });
    await scanClean(core);

    // Same program on another agent does not contaminate this one.
    const otherAgentHigh = core.store.upsertFinding({
        agent: 'AchillesIDE/gitAgent', rule: 'R3', key: `AchillesIDE/gitAgent|exe=sha256:${SHA('f')}|script=none`,
        severity: 'high', title: 'Other agent', at: 1,
    });
    assert.ok(otherAgentHigh.id);

    // Open, acknowledged, and dismissed High findings all set relatedHigh and refuse `learn` without `allowHigh: true`.
    for (const statusAction of [null, 'acknowledge', 'dismiss']) {
        if (statusAction) await call('security_monitor_finding_update', { id: miner.id, action: statusAction });
        const listed = (await call('security_monitor_findings_list', { status: 'open' })).findings.find((item) => item.id === minerNew.id);
        const got = (await call('security_monitor_finding_get', { id: minerNew.id })).finding;
        assert.deepEqual(listed.learn, { eligible: true, suggestable: true, scanClean: true, relatedHigh: true }, `list ${statusAction || 'open'}`);
        assert.deepEqual(got.learn, { eligible: true, suggestable: true, scanClean: true, relatedHigh: true }, `get ${statusAction || 'open'}`);
        await assert.rejects(call('security_monitor_finding_update', { id: minerNew.id, action: 'learn' }), { code: 'high_finding_present' });
        assert.equal(core.store.getFinding(minerNew.id).status, 'open');
    }

    // Marking the High finding as false_positive clears relatedHigh and permits normal `learn` with aiSuggested: true.
    await call('security_monitor_finding_update', { id: miner.id, action: 'false_positive' });
    assert.equal((await call('security_monitor_finding_get', { id: minerNew.id })).finding.learn.relatedHigh, false);

    // Reopening the High finding enforces override; allowHigh: 'yes' fails bad_request, allowHigh: true succeeds and audits.
    await call('security_monitor_finding_update', { id: miner.id, action: 'reopen' });
    await assert.rejects(call('security_monitor_finding_update', { id: minerNew.id, action: 'learn', allowHigh: 'yes' }), { code: 'bad_request' });
    const learned = await call('security_monitor_finding_update', { id: minerNew.id, action: 'learn', allowHigh: true });
    assert.equal(learned.finding.status, 'false_positive');
    assert.equal(learned.finding.learn.relatedHigh, true);
    const [auditRow] = core.store.listAudit({ action: 'finding.learn' });
    assert.deepEqual([auditRow.detail.aiSuggested, auditRow.detail.overrideHigh], [false, true]);

    // Fixed rule keeps firing for learned program, and removing the normal-list entry never reopens R3.
    feed(stream.started({ ...program(10, { agent: AGENT, name: 'xmrig', exe: '/usr/bin/xmrig', fingerprint: SHA('f') }), ppid: 5 }));
    assert.equal(core.store.getFinding(miner.id).count, 2);
    await call('security_monitor_finding_update', { id: miner.id, action: 'false_positive' });
    const removed = await call('security_monitor_program_remove', { agent: AGENT, key: `${AGENT}|exe=sha256:${SHA('f')}|script=none` });
    assert.deepEqual(removed.reopenedFindings, [minerNew.id]);
    assert.equal(core.store.getFinding(miner.id).status, 'false_positive');
});

test('a High resource alert on a process resolves to its program key and guards `learn`', async (t) => {
    const { core, call, stream, feed } = await open(t);
    await call('security_monitor_settings_update', {
        resourceAlerts: { memory: { enabled: true, threshold: 1, severity: 'high', sustainSeconds: 0 } },
    });
    feed(stream.snapshot([program(5, { agent: AGENT, name: 'sh', exe: '/usr/bin/sh', fingerprint: SHA('5') })]));
    core.processor.agents.update(AGENT, { learningUntil: 0 });
    const heavy = { ...program(6, { agent: AGENT, name: 'heavy', exe: '/usr/bin/heavy', fingerprint: SHA('e') }), ppid: 5 };
    feed(stream.started(heavy));
    feed(stream.advance(1000).usage([usageSample(heavy, 1000, { rss: MiB })]));
    const [memFinding] = core.store.listFindings({ rule: 'resource-memory' });
    const [newFinding] = core.store.listFindings({ rule: 'new-program' });
    assert.ok(memFinding && newFinding);
    assert.equal(memFinding.severity, 'high');
    assert.equal(memFinding.dedupeKey, `${AGENT}|exe=path:/usr/bin/heavy|script=none`, 'one finding per program, by its paths');
    core.store.setFindingField(newFinding.id, 'ai', { status: 'ok', risk: 'low', explanation: 'Memory worker.', raised: false, previousSeverity: null, at: 1 });
    await scanClean(core);

    // Blocks both while live and after the process exits.
    assert.equal((await call('security_monitor_finding_get', { id: newFinding.id })).finding.learn.relatedHigh, true);
    await assert.rejects(call('security_monitor_finding_update', { id: newFinding.id, action: 'learn' }), { code: 'high_finding_present' });
    feed(stream.advance(1000).exited(heavy));
    assert.equal((await call('security_monitor_finding_get', { id: newFinding.id })).finding.learn.relatedHigh, true);
    await assert.rejects(call('security_monitor_finding_update', { id: newFinding.id, action: 'learn' }), { code: 'high_finding_present' });

    // Marking the High resource alert as false_positive clears relatedHigh.
    await call('security_monitor_finding_update', { id: memFinding.id, action: 'false_positive' });
    assert.equal((await call('security_monitor_finding_get', { id: newFinding.id })).finding.learn.relatedHigh, false);
    await call('security_monitor_finding_update', { id: newFinding.id, action: 'learn' });
    assert.equal(core.store.listAudit({ action: 'finding.learn' })[0].detail.aiSuggested, true);
});

test('a full normal list refuses learn, and a failed audit leaves neither the entry nor the in-memory list', async (t) => {
    const full = await withNewProgram(t, { limits: { ...LIMITS, maxKnownProgramsPerAgent: 1 } });
    await assert.rejects(full.call('security_monitor_finding_update', { id: full.finding.id, action: 'learn' }), { code: 'normal_list_full' });
    assert.deepEqual([full.core.store.getFinding(full.finding.id).status, full.core.store.countKnown(AGENT)], ['open', 1]);

    const { core, clock, finding } = await withNewProgram(t);
    const count = core.processor.known.count(AGENT);
    const ctx = {
        store: core.store, processor: core.processor, scans: core.scans, actor: admin, now: clock.now, identity: () => ({ id: 'sso:42', name: 'ana' }),
        audit: () => { throw new Error('audit failed'); },
    };
    assert.throws(() => findingUpdate({ id: finding.id, action: 'learn' }, ctx), /audit failed/);
    assert.deepEqual([core.store.getFinding(finding.id).status, core.store.countKnown(AGENT), core.processor.known.count(AGENT)], ['open', count, count]);
});

test('learning on the AI\'s suggestion is audited only with a clean scan; the stored answer alone changes nothing', async (t) => {
    const { core, call, finding } = await withNewProgram(t);
    core.store.setFindingField(finding.id, 'ai', { status: 'ok', risk: 'low', explanation: 'Routine cron housekeeping.', raised: false, previousSeverity: null, at: 1 });
    await scanClean(core);
    const listed = (await call('security_monitor_findings_list', { status: 'open' })).findings.find((item) => item.id === finding.id);
    assert.deepEqual([listed.severity, listed.status, listed.learn], ['medium', 'open', { eligible: true, suggestable: true, scanClean: true, relatedHigh: false }], 'a low answer neither lowers nor closes');
    assert.equal(core.store.countKnown(AGENT), 1, 'nor does it add an entry');
    await call('security_monitor_finding_update', { id: finding.id, action: 'learn' });
    assert.deepEqual([core.store.listAudit({ action: 'finding.learn' })[0].detail.aiSuggested, core.store.listAudit({ action: 'finding.learn' })[0].detail.overrideHigh], [true, false]);
});

test('Ploinky\'s own new program can be learned under its own key', async (t) => {
    const { core, call, stream, feed } = await open(t);
    feed(stream.snapshot([program(2, { agent: 'ploinky', name: 'router', exe: '/usr/bin/node', fingerprint: SHA('a') })]));
    core.processor.agents.update('ploinky', { learningUntil: 0 });
    feed(stream.started(program(3, { agent: 'ploinky', name: 'helper', exe: '/usr/bin/helper', fingerprint: SHA('b') })));
    const [finding] = core.store.listFindings({ rule: 'ploinky-new-program' });
    assert.ok(finding);
    await call('security_monitor_finding_update', { id: finding.id, action: 'learn' });
    assert.ok(core.store.getKnown('ploinky', `ploinky|exe=sha256:${SHA('b')}|script=none`));
});

test('the High index resolves process-keyed alerts of the earlier version from stored programs and live keys', () => {
    const prog = program(9, { agent: AGENT, name: 'worker', exe: '/usr/bin/worker', fingerprint: SHA('9') });
    const { owner, ...storedProg } = prog;
    const index = createHighIndex(
        [{ agent: AGENT, dedupeKey: 'process:boot:9:90', program: storedProg, owner }],
        baseline.programKey,
        () => [`${AGENT}|exe=sha256:${SHA('8')}|script=none`],
    );
    const has = (letter) => index.has({ agent: AGENT, dedupeKey: `${AGENT}|exe=sha256:${SHA(letter)}|script=none`, owner, program: { ...storedProg, pid: 1, exe: { path: '/usr/bin/x', fingerprint: { sha256: SHA(letter) } } } });
    assert.deepEqual([has('9'), has('8'), has('7')], [true, true, false]);
});
