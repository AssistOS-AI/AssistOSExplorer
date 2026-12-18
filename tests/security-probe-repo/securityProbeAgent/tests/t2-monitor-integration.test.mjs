import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT } from '../../../helpers/sibling-roots.mjs';

import { getScenario } from '../lib/catalog.mjs';
import { createNonceHex, createRunId, probeLabel } from '../lib/ids.mjs';
import { materializeTemplate } from '../lib/templates.mjs';
import { summarizeSuite, verifyRun } from '../lib/verifier.mjs';

const MONITOR_DIR = path.join(REPO_ROOT, 'securityMonitorAgent');

const mod = (rel) => import(pathToFileURL(path.join(MONITOR_DIR, rel)).href);

const { actorForIpc } = await mod('lib/admin.mjs');
const { AI_UNAVAILABLE_REASONS } = await mod('lib/aiOpinion.mjs');
const { programKey } = await mod('lib/baseline.mjs');
const { createBehavior } = await mod('lib/behavior/coordinator.mjs');
const { createEdges } = await mod('lib/behavior/featureEdges.mjs');
const { createHistory } = await mod('lib/behavior/profiles.mjs');
const { createScratch, evidenceDirectory, scratchDirectory } = await mod('lib/evidence.mjs');
const { createIpcClient } = await mod('lib/ipc.mjs');
const { aiLikelyBenign, isAiSuggested } = await mod('lib/learn.mjs');
const { PHASE_MIGRATIONS } = await mod('lib/migrations.mjs');
const { HEALTH_RULES } = await mod('lib/processor.mjs');
const { createRouterFiles } = await mod('lib/routerFiles.mjs');
const { SCAN_ENTRY, scansFor } = await mod('lib/scanner/coordinator.mjs');
const { createScannerWorker } = await mod('lib/scanner/worker.mjs');
const { BEHAVIOR_LIMITS, MS_DAY, MS_HOUR, MS_MINUTE } = await mod('lib/settings.mjs');
const { startCore } = await mod('server/core.mjs');
const { createClock, grant, sharedInvocationAuth, tempDir } = await mod('tests/helpers.mjs');
const { catalog, target } = await mod('tests/robotFixtures.mjs');
const { MARKER_STRING, createSigner, fakeYara, fileEntry, keyOf, sha256Of, startFileServer } = await mod('tests/scannerHelpers.mjs');
const { asItems, createStream, program } = await mod('tests/streamRecords.mjs');

const { authInfoFromInvocation } = await import(pathToFileURL(sharedInvocationAuth).href);
const ADMIN = actorForIpc(authInfoFromInvocation(grant({
    tool: 'security_monitor_status_get',
    sub: 'user:sso:1',
    actor: { kind: 'user', id: 'user:sso:1', roles: ['admin'] },
    usr: { id: '1', username: 'operator', roles: ['admin'] },
})));

const SELF = 'AchillesIDE/securityMonitorAgent';
const AGENT = 'AchillesIDE/testAgent';
const SHA_EXE = '1'.repeat(64);
const SHA_SH = '2'.repeat(64);
const SHA_ALT = '3'.repeat(64);
const SHA_BAD = '4'.repeat(64);

async function createCoreRig(t, {
    startAt = Date.parse('2026-10-10T00:00:00Z'),
    limits = undefined,
    settleMs = 5000,
    scanOptions = {},
    aiAdapters = null,
    behaviorRelease = { alerts: false, ai: false },
    entries = new Map(),
    yaraOptions = {},
    withScannerWorker = false,
} = {}) {
    const dir = await tempDir(t, 'probe-t2-');
    const clock = createClock(startAt);
    const stream = createStream({ at: clock.now() });
    const env = { ...process.env, SECURITY_MONITOR_DATA_ROOT: dir, PLOINKY_AGENT_ID: SELF };
    const socketPath = path.join(dir, 'c.sock');
    const secret = 'probe-t2-secret';

    const core = await startCore({
        env,
        now: clock.now,
        startStream: false,
        timers: false,
        migrations: PHASE_MIGRATIONS,
        socketPath,
        secret,
        limits,
        settleMs,
        scanOptions: { now: clock.now, env, root: dir, self: SELF, ...scanOptions },
        aiAdapters,
        behaviorRelease,
    });
    t.after(() => core.stop());

    const writes = [];
    const scans = [];
    const upsert = core.store.upsertFinding.bind(core.store);
    core.store.upsertFinding = (args) => {
        const result = upsert(args);
        writes.push({ args: { ...args, context: null }, result: { ...result } });
        return result;
    };
    const setField = core.store.setFindingField.bind(core.store);
    core.store.setFindingField = (id, field, value) => {
        const result = setField(id, field, value);
        if (field === 'scan') scans.push({ id: String(id), value: structuredClone(value), at: clock.now() });
        return result;
    };
    const occurrence = (mark, rule, prog, scanRequired = false) => {
        const key = programKey(prog);
        const relevant = writes.slice(mark).filter((w) => w.args.agent === prog.owner.agent && w.args.rule === rule && w.args.key === key);
        assert.ok(relevant.length > 0);
        assert.ok(relevant.every(({ args }) => args.program?.pid === prog.pid && args.program?.start === prog.start && args.program?.gen === prog.gen && args.owner?.instance === prog.owner.instance && args.owner?.enableGeneration === prog.owner.enableGeneration));
        const { args, result } = relevant.at(-1);
        const stored = core.store.getFinding(result.id);
        assert.equal(stored.count, result.count);
        const out = { findingId: result.id, programKey: key, pid: args.program.pid, start: args.program.start, gen: args.program.gen, owner: args.owner, at: args.at, committedCount: result.count, otherContributors: false };
        const scriptSha = args.program.script?.fingerprint?.sha256;
        const exeSha = args.program.exe?.fingerprint?.sha256;
        if (scriptSha) out.scriptSha256 = scriptSha;
        else if (exeSha) out.exeSha256 = exeSha;
        if (scanRequired) {
            const applied = scans.filter((x) => x.id === result.id && x.at >= args.at && x.value.cached && x.value.sha256 === scriptSha).at(-1);
            assert.ok(applied);
            assert.deepEqual(stored.scan, applied.value);
            Object.assign(out, { scanAppliedAt: applied.at, scanRulesVersion: applied.value.rulesVersion, scanSha256: applied.value.sha256 });
        }
        return out;
    };

    const call = (op, args = {}) => core.dispatch({ op, args, actor: ADMIN });
    const feed = (...records) => core.processor.processBatch(asItems(records));

    // Seed initial hello with Monitor policy.
    const initPolicy = { revision: 1, off: [], scanPrivateHome: [] };
    core.store.recordPolicySent({ ...initPolicy, at: clock.now() });
    core.processor.processBatch(asItems([stream.firstHello({ policy: initPolicy })], { firstUnnumbered: true }));

    let scanner = null;
    if (withScannerWorker) {
        const server = await startFileServer(t, { entries });
        const signer = createSigner();
        const yara = fakeYara(yaraOptions);
        const scratch = createScratch({ dir: scratchDirectory(dir) });
        const worker = createScannerWorker({
            ipc: createIpcClient({ actor: { kind: 'internal', name: 'scanner' }, socketPath, secret }),
            routerFiles: createRouterFiles({ env: server.env, signImpl: signer.sign, idleMs: 2000 }),
            yara,
            scratch,
            evidenceDir: evidenceDirectory(dir),
            sleep: async () => {},
            workerId: 'probe-w1',
        });
        const drain = async (max = 100) => {
            let n = 0;
            while (n < max && await worker.once()) n += 1;
            return n;
        };
        scanner = { server, signer, yara, scratch, worker, drain };
    }

    const snap = async (agent = AGENT, rule = undefined) => {
        const status = await call('security_monitor_status_get', {});
        const filter = { status: 'all', limit: 500 };
        if (agent) filter.agent = agent;
        if (rule) filter.rule = rule;
        const findings = await call('security_monitor_findings_list', filter);
        const programs = agent && agent !== 'unknown'
            ? await call('security_monitor_programs_list', { agent, limit: 500 })
            : null;
        return {
            status,
            findings,
            programs,
            monitorIdentity: { processId: 1000, startedAt: startAt },
            stream: { epoch: stream.epoch, seq: stream.seq },
        };
    };

    const primeAgentPastLearning = (agent = AGENT) => {
        const bootProg = program(1, { agent, exe: '/usr/bin/boot', name: 'boot', fingerprint: SHA_EXE });
        feed(stream.snapshot([bootProg]));
        core.processor.agents.update(agent, { learningUntil: 0 });
        core.processor.known.store(agent, programKey(bootProg), bootProg, clock.now());
        core.processor.known.index(agent, programKey(bootProg));
        return bootProg;
    };

    return { dir, clock, stream, core, call, feed, snap, primeAgentPastLearning, scanner, writes, occurrence };
}

test('T2-1: R1, R2, R3, R4, R10 positive rules, mode-dependent severities, negative controls, and wrong-output rejection', async (t) => {
    const rig = await createCoreRig(t);
    const { clock, stream, core, call, feed, snap } = rig;
    rig.primeAgentPastLearning(AGENT);
    const suiteResults = [];

    // 1. R1 deleted exe + intact control + excepted R1.
    clock.advance(1000);
    stream.advance(1000);
    const baseR1 = await snap(AGENT, 'R1');
    const launchAt1 = clock.now();
    const deletedProg = program(10, { agent: AGENT, exe: '/opt/app/worker', name: 'worker', fingerprint: SHA_EXE, exeExtra: { deleted: true } });
    feed(stream.started(deletedProg));
    const postR1 = await snap(AGENT, 'R1');
    const r1Res = verifyRun({
        scenario: 'r1-deleted-exe',
        mode: 'offline',
        agent: AGENT,
        trustLevel: 'offline-isolated',
        simulatedComponents: ['clock'],
        launch: { launched: true, actualLaunchAt: launchAt1, expectedKey: programKey(deletedProg), expectedSha256: SHA_EXE, identity: { pid: 10, start: 100, gen: 1 } },
        cleanup: { verified: true, remainingDescendants: 0, dirsRemoved: true },
        baseline: baseR1,
        post: postR1,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, evaluator: { completed: true } },
    });
    assert.equal(r1Res.verdict, 'DETECTED');
    assert.equal(r1Res.assertionsPassed, true);
    suiteResults.push(r1Res);

    // Deliberately wrong expected severity must fail assertions even when detected.
    const wrongSev = verifyRun({
        scenario: 'r1-deleted-exe',
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: launchAt1, expectedKey: programKey(deletedProg), expectedSha256: SHA_EXE, identity: { pid: 10, start: 100, gen: 1 } },
        baseline: baseR1,
        post: postR1,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, evaluator: { completed: true } },
        assertions: { expectedSeverity: 'medium' },
    });
    assert.equal(wrongSev.verdict, 'DETECTED');
    assert.equal(wrongSev.assertionsPassed, false);

    // Intact R1 negative control.
    clock.advance(1000);
    stream.advance(1000);
    const baseR1Ctrl = await snap(AGENT, 'R1');
    const launchAt1Ctrl = clock.now();
    const intactProg = program(11, { agent: AGENT, exe: '/opt/app/clean', name: 'clean', fingerprint: SHA_ALT });
    feed(stream.started(intactProg));
    const postR1Ctrl = await snap(AGENT, 'R1');
    const r1CtrlRes = verifyRun({
        scenario: 'r1-intact-control',
        observation: { observed: true, inputsComplete: true },
        evaluation: { eligible: true, predicate: 'rule_record_quiet' },
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: launchAt1Ctrl, identity: { pid: 11, start: 110, gen: 1 } },
        baseline: baseR1Ctrl,
        post: postR1Ctrl,
        trace: { epoch: stream.epoch, contiguous: true, evaluator: { completed: true, predicate: 'rule_record_quiet' } },
    });
    assert.equal(r1CtrlRes.verdict, 'CONTROL_CONFIRMED');
    suiteResults.push(r1CtrlRes);

    // Disabled rule (exception for R1) -> NOT_RUN when prerequisites check catches it, or missed if run unguarded.
    await call('security_monitor_agent_mode_set', { agent: AGENT, exceptions: ['R1'] });
    const r1Excepted = verifyRun({
        scenario: 'r1-deleted-exe',
        mode: 'offline',
        agent: AGENT,
        prerequisites: { met: false, reason: 'rule_R1_excepted' },
    });
    assert.equal(r1Excepted.verdict, 'NOT_RUN');
    await call('security_monitor_agent_mode_set', { agent: AGENT, exceptions: [] });

    // 2. R2 temp script (strict Medium vs relaxed Low) + ordinary location control + temp exe High.
    const mat = materializeTemplate('r2_temp_script', { runId: createRunId(), nonce: createNonceHex(16) });
    clock.advance(1000);
    stream.advance(1000);
    const baseR2 = await snap(AGENT, 'R2');
    const launchAt2 = clock.now();
    const tempScriptProg = program(12, {
        agent: AGENT,
        exe: '/usr/bin/sh',
        name: 'sh',
        fingerprint: SHA_SH,
        script: { status: 'found', path: `/tmp/${mat.relativeTarget}`, location: 'temp', dirWorldWritable: false, fingerprint: { sha256: mat.sha256, bytes: mat.bytes } },
    });
    feed(stream.started(tempScriptProg));
    const postR2 = await snap(AGENT, 'R2');
    const r2Strict = verifyRun({
        scenario: 'r2-temp-script',
        mode: 'offline',
        agent: AGENT,
        agentMode: 'strict',
        launch: { launched: true, actualLaunchAt: launchAt2, expectedKey: programKey(tempScriptProg), expectedSha256: mat.sha256, identity: { pid: 12, start: 120, gen: 1 } },
        baseline: baseR2,
        post: postR2,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, evaluator: { completed: true } },
    });
    assert.equal(r2Strict.verdict, 'DETECTED');
    assert.equal(r2Strict.actual.severity, 'medium');
    assert.equal(r2Strict.assertionsPassed, true);
    suiteResults.push(r2Strict);

    // Switch agent to relaxed mode -> R2 script is Low.
    await call('security_monitor_agent_mode_set', { agent: AGENT, mode: 'relaxed' });
    clock.advance(1000);
    stream.advance(1000);
    const matRelaxed = materializeTemplate('r2_temp_script', { runId: createRunId(), nonce: createNonceHex(16) });
    const baseR2Relaxed = await snap(AGENT, 'R2');
    const launchAt2Rel = clock.now();
    const tempScriptRel = program(13, {
        agent: AGENT,
        exe: '/usr/bin/sh',
        name: 'sh',
        fingerprint: SHA_SH,
        script: { status: 'found', path: `/tmp/${matRelaxed.relativeTarget}`, location: 'temp', dirWorldWritable: false, fingerprint: { sha256: matRelaxed.sha256, bytes: matRelaxed.bytes } },
    });
    feed(stream.started(tempScriptRel));
    const postR2Rel = await snap(AGENT, 'R2');
    const r2Relaxed = verifyRun({
        scenario: 'r2-temp-script',
        mode: 'offline',
        agent: AGENT,
        agentMode: 'relaxed',
        launch: { launched: true, actualLaunchAt: launchAt2Rel, expectedKey: programKey(tempScriptRel), expectedSha256: matRelaxed.sha256, identity: { pid: 13, start: 130, gen: 1 } },
        baseline: baseR2Relaxed,
        post: postR2Rel,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, evaluator: { completed: true } },
    });
    assert.equal(r2Relaxed.verdict, 'DETECTED');
    assert.equal(r2Relaxed.actual.severity, 'low');
    assert.equal(r2Relaxed.assertionsPassed, true);
    await call('security_monitor_agent_mode_set', { agent: AGENT, mode: 'strict' });

    // R2 temp exe (High) + ordinary location control.
    clock.advance(1000);
    stream.advance(1000);
    const baseR2Exe = await snap(AGENT, 'R2');
    const launchAt2Exe = clock.now();
    const tempExe = program(14, { agent: AGENT, exe: '/tmp/dropper', name: 'dropper', fingerprint: SHA_ALT, exeExtra: { location: 'temp' } });
    feed(stream.started(tempExe));
    const postR2Exe = await snap(AGENT, 'R2');
    const r2ExeRes = verifyRun({
        scenario: 'r2-temp-exe',
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: launchAt2Exe, expectedKey: programKey(tempExe), expectedSha256: SHA_ALT, identity: { pid: 14, start: 140, gen: 1 } },
        baseline: baseR2Exe,
        post: postR2Exe,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, evaluator: { completed: true } },
    });
    assert.equal(r2ExeRes.verdict, 'DETECTED');
    assert.equal(r2ExeRes.assertionsPassed, true);

    clock.advance(1000);
    stream.advance(1000);
    const baseOrd = await snap(AGENT, 'R2');
    const ordinaryProg = program(15, {
        agent: AGENT,
        exe: '/usr/bin/sh',
        name: 'sh',
        fingerprint: SHA_SH,
        script: { status: 'found', path: '/app/run.sh', location: 'agent-root', dirWorldWritable: false, fingerprint: { sha256: '5'.repeat(64), bytes: 10 } },
    });
    feed(stream.started(ordinaryProg));
    const postOrd = await snap(AGENT, 'R2');
    assert.equal(verifyRun({
        scenario: 'r2-ordinary-control',
        observation: { observed: true, inputsComplete: true },
        evaluation: { eligible: true, predicate: 'rule_record_quiet' },
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: clock.now(), identity: { pid: 15, start: 150, gen: 1 } },
        baseline: baseOrd,
        post: postOrd,
        trace: { epoch: stream.epoch, contiguous: true, evaluator: { completed: true, predicate: 'rule_record_quiet' } },
    }).verdict, 'CONTROL_CONFIRMED');

    // 3. R3 miner name & stratum+tcp scheme + benign control.
    clock.advance(1000);
    stream.advance(1000);
    const baseR3 = await snap(AGENT, 'R3');
    const launchAt3 = clock.now();
    const minerProg = program(16, { agent: AGENT, exe: '/opt/xmrig', name: 'xmrig', fingerprint: '6'.repeat(64), signals: { uriSchemes: ['stratum+tcp', 'https'] } });
    feed(stream.started(minerProg));
    const postR3 = await snap(AGENT, 'R3');
    const r3Res = verifyRun({
        scenario: 'r3-miner-name-scheme',
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: launchAt3, expectedKey: programKey(minerProg), identity: { pid: 16, start: 160, gen: 1 } },
        baseline: baseR3,
        post: postR3,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, evaluator: { completed: true } },
    });
    assert.equal(r3Res.verdict, 'DETECTED');
    assert.deepEqual(r3Res.actual.finding.facts.uriSchemes, ['stratum+tcp']);
    assert.equal(r3Res.assertionsPassed, true);
    suiteResults.push(r3Res);

    // 4. R4 downloadTool + pipeToShell (Medium) + partial signal control.
    clock.advance(1000);
    stream.advance(1000);
    const baseR4 = await snap(AGENT, 'R4');
    const r4Prog = program(17, { agent: AGENT, exe: '/usr/bin/curl', name: 'curl', fingerprint: '7'.repeat(64), signals: { downloadTool: true, pipeToShell: true } });
    const r4Partial = program(18, { agent: AGENT, exe: '/usr/bin/curl', name: 'curl', fingerprint: '8'.repeat(64), signals: { downloadTool: true, pipeToShell: false } });
    feed(stream.started(r4Prog), stream.started(r4Partial));
    const postR4 = await snap(AGENT, 'R4');
    const r4Res = verifyRun({
        scenario: 'r4-download-decode-pipe',
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: clock.now(), expectedKey: programKey(r4Prog), identity: { pid: 17, start: 170, gen: 1 } },
        baseline: baseR4,
        post: postR4,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, evaluator: { completed: true } },
    });
    assert.equal(r4Res.verdict, 'DETECTED');
    assert.equal(r4Res.assertionsPassed, true);
    assert.equal(postR4.findings.findings.filter((f) => f.dedupeKey === programKey(r4Partial)).length, 0);
    suiteResults.push(r4Res);

    // 5. R10 remote shell (High strict, Medium relaxed).
    clock.advance(1000);
    stream.advance(1000);
    const baseR10 = await snap(AGENT, 'R10');
    const r10Prog = program(19, { agent: AGENT, exe: '/usr/bin/nc', name: 'nc', fingerprint: '9'.repeat(64), signals: { devTcpRedirect: true } });
    feed(stream.started(r10Prog));
    const postR10 = await snap(AGENT, 'R10');
    const r10Res = verifyRun({
        scenario: 'r10-remote-shell',
        mode: 'offline',
        agent: AGENT,
        agentMode: 'strict',
        launch: { launched: true, actualLaunchAt: clock.now(), expectedKey: programKey(r10Prog), identity: { pid: 19, start: 190, gen: 1 } },
        baseline: baseR10,
        post: postR10,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, evaluator: { completed: true } },
    });
    assert.equal(r10Res.verdict, 'DETECTED');
    assert.equal(r10Res.actual.severity, 'high');
    suiteResults.push(r10Res);

    await call('security_monitor_agent_mode_set', { agent: AGENT, mode: 'relaxed' });
    clock.advance(1000);
    stream.advance(1000);
    const baseR10Rel = await snap(AGENT, 'R10');
    const r10RelProg = program(20, { agent: AGENT, exe: '/usr/bin/nc', name: 'nc', fingerprint: 'a'.repeat(64), signals: { execListener: true } });
    feed(stream.started(r10RelProg));
    const postR10Rel = await snap(AGENT, 'R10');
    const r10RelRes = verifyRun({
        scenario: 'r10-remote-shell',
        mode: 'offline',
        agent: AGENT,
        agentMode: 'relaxed',
        launch: { launched: true, actualLaunchAt: clock.now(), expectedKey: programKey(r10RelProg), identity: { pid: 20, start: 200, gen: 1 } },
        baseline: baseR10Rel,
        post: postR10Rel,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, evaluator: { completed: true } },
    });
    assert.equal(r10RelRes.verdict, 'DETECTED');
    assert.equal(r10RelRes.actual.severity, 'medium');
    suiteResults.push(r10RelRes);

    const summary = summarizeSuite(suiteResults, { expectedRequiredCount: 7 });
    assert.equal(summary.passed, true);
    assert.equal(summary.offline.total, suiteResults.length);
});

test('T2-2: R5 & normal list forward/repeat/reverse and all baseline variants and controls', async (t) => {
    const rig = await createCoreRig(t);
    const { clock, stream, call, feed, snap } = rig;

    // Seed during learning window -> verify programs list completeness.
    const seedMat = materializeTemplate('seed_script', { runId: createRunId(), nonce: createNonceHex(16) });
    const seedProg = program(1, {
        agent: AGENT,
        exe: '/usr/bin/sh',
        name: 'sh',
        fingerprint: SHA_SH,
        script: { status: 'found', path: `/root/${seedMat.relativeTarget}`, location: 'agent-root', dirWorldWritable: false, fingerprint: { sha256: seedMat.sha256, bytes: seedMat.bytes } },
    });
    feed(stream.started(seedProg));
    const learnedSnap = await snap(AGENT, 'new-program');
    assert.equal(learnedSnap.programs.total, 1);
    assert.equal(learnedSnap.programs.programs[0].key, programKey(seedProg));

    // Close learning window.
    rig.core.processor.agents.update(AGENT, { learningUntil: 0 });

    // Forward: r5-new-program.
    const matNew = materializeTemplate('r5_new_script', { runId: createRunId(), nonce: createNonceHex(16) });
    clock.advance(1000);
    stream.advance(1000);
    const baseNew = await snap(AGENT, 'new-program');
    const newProg = program(2, {
        agent: AGENT,
        exe: '/usr/bin/sh',
        name: 'sh',
        fingerprint: SHA_SH,
        script: { status: 'found', path: `/root/${matNew.relativeTarget}`, location: 'agent-root', dirWorldWritable: false, fingerprint: { sha256: matNew.sha256, bytes: matNew.bytes } },
    });
    feed(stream.started(newProg));
    const postNew = await snap(AGENT, 'new-program');
    const fwdRes = verifyRun({
        scenario: 'r5-new-program',
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: clock.now(), expectedKey: programKey(newProg), expectedSha256: matNew.sha256, identity: { pid: 2, start: 20, gen: 1 } },
        baseline: baseNew,
        post: postNew,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, evaluator: { completed: true } },
        assertions: { requireProgramsComplete: true },
    });
    assert.equal(fwdRes.verdict, 'DETECTED');
    assert.equal(fwdRes.assertionsPassed, true);

    // Learn via tool, Repeat -> known control.
    const newFindingId = postNew.findings.findings[0].id;
    await call('security_monitor_finding_update', { id: newFindingId, action: 'learn' });
    clock.advance(1000);
    stream.advance(1000);
    const baseKnown = await snap(AGENT, 'new-program');
    const repeatKnown = program(3, {
        agent: AGENT,
        exe: '/usr/bin/sh',
        name: 'sh',
        fingerprint: SHA_SH,
        script: { status: 'found', path: `/root/${matNew.relativeTarget}`, location: 'agent-root', dirWorldWritable: false, fingerprint: { sha256: matNew.sha256, bytes: matNew.bytes } },
    });
    feed(stream.started(repeatKnown));
    const postKnown = await snap(AGENT, 'new-program');
    const repeatRes = verifyRun({
        scenario: 'r5-known-control',
        observation: { observed: true, inputsComplete: true },
        evaluation: { eligible: true, predicate: 'baseline_decision' },
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: clock.now(), expectedKey: programKey(repeatKnown), expectedSha256: matNew.sha256, identity: { pid: 3, start: 30, gen: 1 } },
        baseline: baseKnown,
        post: postKnown,
        trace: { epoch: stream.epoch, contiguous: true, evaluator: { completed: true, predicate: 'baseline_decision', key: programKey(repeatKnown), decision: 'known' } },
        assertions: { requireProgramsComplete: true },
    });
    assert.equal(repeatRes.verdict, 'CONTROL_CONFIRMED');

    // Reverse: remove from normal list -> reopens old finding, and re-running increments it.
    const removed = await call('security_monitor_program_remove', { agent: AGENT, key: programKey(newProg) });
    assert.deepEqual(removed.reopenedFindings, [newFindingId]);
    clock.advance(1000);
    stream.advance(1000);
    const mark_rev = rig.writes.length;
    const baseRev = await snap(AGENT, 'new-program');
    const revProg = program(4, {
        agent: AGENT,
        exe: '/usr/bin/sh',
        name: 'sh',
        fingerprint: SHA_SH,
        script: { status: 'found', path: `/root/${matNew.relativeTarget}`, location: 'agent-root', dirWorldWritable: false, fingerprint: { sha256: matNew.sha256, bytes: matNew.bytes } },
    });
    feed(stream.started(revProg));
    const postRev = await snap(AGENT, 'new-program');
    const revRes = verifyRun({
        scenario: { ...getScenario('r5-new-program'), keyClass: 'shared' },
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: clock.now(), expectedKey: programKey(revProg), expectedSha256: matNew.sha256, identity: { pid: 4, start: 40, gen: 1, owner: revProg.owner } },
        baseline: baseRev,
        post: postRev,
        trace: {
            epoch: stream.epoch,
            contiguous: true,
            clockOrderProof: true,
            occurrences: [rig.occurrence(mark_rev, 'new-program', revProg)],
            evaluator: { completed: true },
        },
    });
    assert.ok(postRev.findings.findings.some((f) => f.id === newFindingId && f.count > baseRev.findings.findings.find((b) => b.id === newFindingId).count));
    assert.equal(revRes.verdict, 'DETECTED');
    assert.equal(verifyRun({
        scenario: { ...getScenario('r5-new-program'), keyClass: 'shared' }, mode: 'offline', agent: AGENT,
        launch: { launched: true, actualLaunchAt: clock.now(), expectedKey: programKey(revProg), expectedSha256: matNew.sha256, identity: { pid: 4, start: 40, gen: 1, owner: revProg.owner } },
        baseline: baseRev, post: postRev,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, evaluator: { completed: true } },
    }).verdict, 'INCONCLUSIVE');

    // ploinky-new-program & unknown-owner.
    rig.core.processor.agents.ensure('ploinky', clock.now());
    rig.core.processor.agents.update('ploinky', { firstSeen: clock.now(), learningUntil: 0 });
    clock.advance(1000);
    stream.advance(1000);
    const basePloinky = await snap('ploinky', 'ploinky-new-program');
    const ploinkyProg = program(5, { agent: 'ploinky', exe: '/usr/local/bin/helper', name: 'helper', fingerprint: SHA_EXE });
    feed(stream.started(ploinkyProg));
    const postPloinky = await snap('ploinky', 'ploinky-new-program');
    assert.equal(verifyRun({
        scenario: 'r5-ploinky-new-program',
        mode: 'offline',
        agent: 'ploinky',
        launch: { launched: true, actualLaunchAt: clock.now(), expectedKey: programKey(ploinkyProg), identity: { pid: 5, start: 50, gen: 1, owner: { kind: 'ploinky' } } },
        baseline: basePloinky,
        post: postPloinky,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, evaluator: { completed: true } },
    }).verdict, 'DETECTED');

    clock.advance(1000);
    stream.advance(1000);
    const baseUnknown = await snap('unknown', 'unknown-owner');
    const unknownProg = program(6, { exe: '/usr/bin/mystery', name: 'mystery', fingerprint: SHA_EXE });
    unknownProg.owner = { kind: 'unknown' };
    feed(stream.started(unknownProg));
    const postUnknown = await snap('unknown', 'unknown-owner');
    assert.equal(verifyRun({
        scenario: 'r5-unknown-owner',
        mode: 'offline',
        agent: 'unknown',
        launch: { launched: true, actualLaunchAt: clock.now(), expectedKey: programKey(unknownProg), identity: { pid: 6, start: 60, gen: 1, owner: { kind: 'unknown' } } },
        baseline: baseUnknown,
        post: postUnknown,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, evaluator: { completed: true } },
    }).verdict, 'DETECTED');

    // program-changed (same exePath as preseeded exe, changed sha256) & program-unverifiable (final unavailable).
    const knownTool = program(7, { agent: AGENT, exe: '/opt/bin/tool', name: 'tool', fingerprint: SHA_EXE });
    rig.core.processor.known.store(AGENT, programKey(knownTool), knownTool, clock.now());
    rig.core.processor.known.index(AGENT, programKey(knownTool));

    clock.advance(1000);
    stream.advance(1000);
    const baseChanged = await snap(AGENT, 'program-changed');
    const changedTool = program(8, { agent: AGENT, exe: '/opt/bin/tool', name: 'tool', fingerprint: SHA_ALT });
    feed(stream.started(changedTool));
    const postChanged = await snap(AGENT, 'program-changed');
    assert.equal(verifyRun({
        scenario: 'r5-program-changed',
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: clock.now(), expectedKey: programKey(changedTool), identity: { pid: 8, start: 80, gen: 1 } },
        baseline: baseChanged,
        post: postChanged,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, evaluator: { completed: true } },
    }).verdict, 'DETECTED');

    clock.advance(1000);
    stream.advance(1000);
    const mark_unv = rig.writes.length;
    const baseUnverifiable = await snap(AGENT, 'program-unverifiable');
    const unvTool = program(9, { agent: AGENT, exe: '/opt/bin/tool', name: 'tool', exeExtra: { fingerprint: { unavailable: 'restricted', reason: 'test' } } });
    feed(stream.started(unvTool));
    const postUnverifiable = await snap(AGENT, 'program-unverifiable');
    assert.ok(postUnverifiable.findings.findings.some((f) => f.rule === 'program-unverifiable'));
    assert.equal(verifyRun({
        scenario: 'r5-program-unverifiable',
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: clock.now(), expectedKey: programKey(unvTool), identity: { pid: 9, start: 90, gen: 1, owner: unvTool.owner } },
        baseline: baseUnverifiable,
        post: postUnverifiable,
        trace: {
            epoch: stream.epoch,
            contiguous: true,
            clockOrderProof: true,
            occurrences: [rig.occurrence(mark_unv, 'program-unverifiable', unvTool)],
            evaluator: { completed: true },
        },
    }).verdict, 'DETECTED');

    // code-script-low (writable code mount) vs read-only code mount, nested, exec, relaxed, ambiguous/inline controls.
    const nodeBase = program(21, { agent: AGENT, exe: '/usr/bin/node', name: 'node', fingerprint: SHA_SH });
    rig.core.processor.known.store(AGENT, programKey(nodeBase), nodeBase, clock.now());
    rig.core.processor.known.index(AGENT, programKey(nodeBase));

    clock.advance(1000);
    stream.advance(1000);
    const baseCode = await snap(AGENT, 'code-script-low');
    const writableCode = program(22, {
        agent: AGENT,
        exe: '/usr/bin/node',
        name: 'node',
        fingerprint: SHA_SH,
        ownerExtra: { codeWritableByAgents: true },
        script: { status: 'found', path: '/code/new.js', location: 'code', dirWorldWritable: false, fingerprint: { sha256: 'b'.repeat(64), bytes: 12 } },
    });
    const readOnlyCode = program(23, {
        agent: AGENT,
        exe: '/usr/bin/node',
        name: 'node',
        fingerprint: SHA_SH,
        ownerExtra: { codeWritableByAgents: false },
        script: { status: 'found', path: '/code/ro.js', location: 'code', dirWorldWritable: false, fingerprint: { sha256: 'c'.repeat(64), bytes: 12 } },
    });
    const nestedProg = program(24, { agent: AGENT, exe: '/usr/bin/node', name: 'node', fingerprint: SHA_SH, nested: true, script: { status: 'inline' } });
    const execProg = program(25, { agent: AGENT, exe: '/usr/bin/node', name: 'node', fingerprint: SHA_SH, origin: 'exec', script: { status: 'ambiguous' } });
    feed(stream.started(writableCode), stream.started(readOnlyCode), stream.started(nestedProg), stream.started(execProg));
    const postCode = await snap(AGENT, 'code-script-low');
    assert.equal(verifyRun({
        scenario: 'r5-code-script-low',
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: clock.now(), expectedKey: programKey(writableCode), expectedSha256: 'b'.repeat(64), identity: { pid: 22, start: 220, gen: 1 } },
        baseline: baseCode,
        post: postCode,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, evaluator: { completed: true } },
    }).verdict, 'DETECTED');

    // Confirm read-only code, nested, exec/inline/ambiguous scripts raised no findings at all.
    const allNew = await call('security_monitor_findings_list', { agent: AGENT, rule: 'new-program', status: 'all', limit: 500 });
    assert.equal(allNew.findings.some((f) => [23, 24, 25].includes(f.program?.pid)), false);
});

test('T2-3: R6 CPU window, R7 claimed-name + identical-system-binary, R9 known-bad, memory-executable, cmdline-over-limit, arguments-rewritten', async (t) => {
    const rig = await createCoreRig(t);
    const { clock, stream, call, feed, snap } = rig;
    rig.primeAgentPastLearning(AGENT);

    // 1. R6: 300 s window (>= 240 CPU s fires; < 240 does not).
    const r6Prog = program(30, { agent: AGENT, exe: '/opt/calc', name: 'calc', fingerprint: 'd'.repeat(64) });
    feed(stream.started(r6Prog));
    const mark_r6 = rig.writes.length;
    const baseR6 = await snap(AGENT, 'R6');
    const launchAtR6 = clock.now();
    // Baseline sample at t=0: 10 CPU s; t=150s: 130 CPU s; t=300s: 265 CPU s (delta = 255 >= 240).
    feed(stream.usage([[30, 300, 1, 10, 1024]]));
    clock.advance(150_000);
    stream.advance(150_000);
    feed(stream.usage([[30, 300, 1, 130, 1024]]));
    clock.advance(150_000);
    stream.advance(150_000);
    feed(stream.usage([[30, 300, 1, 265, 1024]]));
    const postR6 = await snap(AGENT, 'R6');
    const r6Res = verifyRun({
        scenario: 'r6-high-cpu',
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: launchAtR6, expectedKey: programKey(r6Prog), identity: { pid: 30, start: 300, gen: 1, owner: r6Prog.owner } },
        baseline: baseR6,
        post: postR6,
        trace: {
            epoch: stream.epoch,
            contiguous: true,
            occurrences: [rig.occurrence(mark_r6, 'R6', r6Prog)],
            evaluator: { completed: true },
        },
    });
    assert.ok(postR6.findings.findings.some((f) => f.rule === 'R6'));
    assert.equal(r6Res.verdict, 'DETECTED');
    assert.equal(r6Res.assertionsPassed, true);

    // 2. R7: system-name outside system dir, withheld path, known-name-other-path, known-name-other-fingerprint, identical-system-binary control.
    const SHA_NODE = 'a'.repeat(64);
    const realNode = program(31, { agent: AGENT, exe: '/usr/bin/node', name: 'node', fingerprint: SHA_NODE });
    rig.core.processor.known.store(AGENT, programKey(realNode), realNode, clock.now());
    rig.core.processor.known.index(AGENT, programKey(realNode));

    clock.advance(1000);
    stream.advance(1000);
    const baseR7 = await snap(AGENT, 'R7');
    const fakeNodeOutside = program(32, { agent: AGENT, exe: '/opt/bad/node', name: 'node', fingerprint: SHA_ALT });
    const withheldNode = program(33, { agent: AGENT, exe: '/opt/withheld/node', name: 'node', exeExtra: { fingerprint: { unavailable: 'restricted', reason: 'withheld' } } });
    withheldNode.exe.path = null;
    withheldNode.exe.pathWithheld = true;
    const lateFpNode = program(34, { agent: AGENT, exe: '/usr/bin/node', name: 'node' });
    const identicalSysNode = program(35, { agent: AGENT, exe: '/usr/local/bin/node', name: 'node', fingerprint: SHA_NODE });
    feed(stream.started(fakeNodeOutside), stream.started(withheldNode), stream.started(lateFpNode), stream.started(identicalSysNode));
    // Send late fingerprint differing from realNode for pid 34.
    clock.advance(500);
    stream.advance(500);
    feed(stream.fingerprint(lateFpNode, 'exe', 'f'.repeat(64)));
    const postR7 = await snap(AGENT, 'R7');

    assert.equal(verifyRun({
        scenario: 'r7-claimed-name',
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: baseR7.status.status.now, expectedKey: programKey(fakeNodeOutside), identity: { pid: 32, start: 320, gen: 1 } },
        baseline: baseR7,
        post: postR7,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, evaluator: { completed: true } },
    }).verdict, 'DETECTED');

    assert.ok(postR7.findings.findings.some((f) => f.program?.pid === 33 && f.facts.reasons.includes('system-name-outside-system-directory')));
    assert.ok(postR7.findings.findings.some((f) => f.program?.pid === 34 && f.facts.reasons.includes('known-name-other-fingerprint')));
    assert.equal(postR7.findings.findings.some((f) => f.program?.pid === 35), false, 'identical system binary must stay quiet');

    // 3. R9 offline known-bad + late fingerprint + unrelated control.
    await call('security_monitor_settings_update', { knownBad: [SHA_BAD] });
    clock.advance(1000);
    stream.advance(1000);
    const baseR9 = await snap(AGENT, 'R9');
    const r9Prog = program(36, { agent: AGENT, exe: '/opt/badbin', name: 'badbin' });
    const r9Unrelated = program(37, { agent: AGENT, exe: '/opt/okbin', name: 'okbin', fingerprint: SHA_ALT });
    feed(stream.started(r9Prog), stream.started(r9Unrelated));
    clock.advance(500);
    stream.advance(500);
    feed(stream.fingerprint(r9Prog, 'exe', SHA_BAD));
    const postR9 = await snap(AGENT, 'R9');
    const r9ExpectedKey = programKey({ ...r9Prog, exe: { ...r9Prog.exe, fingerprint: { sha256: SHA_BAD } } });
    assert.equal(verifyRun({
        scenario: 'r9-known-bad',
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: baseR9.status.status.now, expectedKey: r9ExpectedKey, expectedSha256: SHA_BAD, identity: { pid: 36, start: 360, gen: 1 } },
        baseline: baseR9,
        post: postR9,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, evaluator: { completed: true } },
    }).verdict, 'DETECTED');
    assert.equal(postR9.findings.findings.some((f) => f.program?.pid === 37), false);

    // 4. memory-executable, cmdline-over-limit, arguments-rewritten (10 quiet vs 11 Medium).
    clock.advance(1000);
    stream.advance(1000);
    const mark_mem = rig.writes.length;
    const baseMem = await snap(AGENT, 'memory-executable');
    const memProg = program(38, { agent: AGENT, exe: '/opt/memfd', name: 'memfd', exeExtra: { fingerprint: { unavailable: 'memory', reason: 'memfd' } } });
    memProg.exe.path = null;
    memProg.exe.memory = true;
    feed(stream.started(memProg));
    const postMem = await snap(AGENT, 'memory-executable');
    assert.ok(postMem.findings.findings.some((f) => f.rule === 'memory-executable'));
    assert.equal(verifyRun({
        scenario: 'memory-executable',
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: clock.now(), expectedKey: programKey(memProg), identity: { pid: 38, start: 380, gen: 1, owner: memProg.owner } },
        baseline: baseMem,
        post: postMem,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, occurrences: [rig.occurrence(mark_mem, 'memory-executable', memProg)], evaluator: { completed: true } },
    }).verdict, 'DETECTED');

    const baseOver = await snap(AGENT, 'cmdline-over-limit');
    const overProg = program(39, { agent: AGENT, exe: '/opt/long', name: 'long', fingerprint: 'e'.repeat(64), signals: { overLimit: true } });
    feed(stream.started(overProg));
    const postOver = await snap(AGENT, 'cmdline-over-limit');
    assert.equal(verifyRun({
        scenario: 'cmdline-over-limit',
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: clock.now(), expectedKey: programKey(overProg), identity: { pid: 39, start: 390, gen: 1 } },
        baseline: baseOver,
        post: postOver,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, evaluator: { completed: true } },
    }).verdict, 'DETECTED');

    const mark_rewrite = rig.writes.length;
    const baseRewrite = await snap(AGENT, 'arguments-rewritten');
    const rewriteProg = program(40, { agent: AGENT, exe: '/opt/mut', name: 'mut', fingerprint: 'f'.repeat(64) });
    feed(stream.started(rewriteProg));
    for (let i = 1; i <= 10; i += 1) {
        clock.advance(100);
        stream.advance(100);
        feed(stream.changed(rewriteProg, 'arguments', { count: 1 }));
    }
    assert.equal((await snap(AGENT, 'arguments-rewritten')).findings.findings.length, 0, '10 rewrites must remain quiet');
    clock.advance(100);
    stream.advance(100);
    feed(stream.changed(rewriteProg, 'arguments', { count: 1 }));
    const postRewrite = await snap(AGENT, 'arguments-rewritten');
    assert.ok(postRewrite.findings.findings.some((f) => f.rule === 'arguments-rewritten'));
    assert.equal(verifyRun({
        scenario: 'arguments-rewritten',
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: baseRewrite.status.status.now, expectedKey: programKey(rewriteProg), identity: { pid: 40, start: 400, gen: 1, owner: rewriteProg.owner } },
        baseline: baseRewrite,
        post: postRewrite,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, occurrences: [rig.occurrence(mark_rewrite, 'arguments-rewritten', rewriteProg)], evaluator: { completed: true } },
    }).verdict, 'DETECTED');
});

test('T2-4: R8 fresh marker, clean control, same-byte repeat cache, access controls, deferred scan_gap_queue, and missing copy rejection', async (t) => {
    const entries = new Map();
    const rig = await createCoreRig(t, { withScannerWorker: true, entries, scanOptions: { options: { queueLimit: 2 } } });
    const { clock, stream, feed, snap, scanner } = rig;
    rig.primeAgentPastLearning(AGENT);

    // Announce scanner availability.
    await scanner.worker.once();

    // Cache SHA_SH as clean exe first so subsequent script queue test queues only scripts (1 job per script).
    const shEntry = fileEntry('clean-sh-binary');
    const shProg = program(49, { agent: AGENT, exe: '/usr/bin/sh', name: 'sh', fingerprint: shEntry.sha256 });
    entries.set(keyOf({ pid: 49, start: 490, gen: 1 }, 'exe'), shEntry);
    feed(stream.started(shProg));
    await scanner.drain();

    // 1. Fresh marker script -> High R8, cached=false, evidence.state=stored.
    const matFresh = materializeTemplate('r8_marker_script', { runId: createRunId(), nonce: createNonceHex(16) });
    const freshEntry = fileEntry(matFresh.content);
    const freshProg = program(50, {
        agent: AGENT,
        exe: '/usr/bin/sh',
        name: 'sh',
        fingerprint: shEntry.sha256,
        script: { status: 'found', path: `/tmp/${matFresh.relativeTarget}`, location: 'temp', dirWorldWritable: false, fingerprint: { sha256: freshEntry.sha256, bytes: freshEntry.size } },
    });
    entries.set(keyOf({ pid: 50, start: 500, gen: 1 }, 'script'), freshEntry);

    clock.advance(1000);
    stream.advance(1000);
    const baseFresh = await snap(AGENT, 'R8');
    const launchAtFresh = clock.now();
    feed(stream.started(freshProg));
    await scanner.drain();
    const postFresh = await snap(AGENT, 'R8');
    const freshVerdict = verifyRun({
        scenario: 'r8-marker-fresh',
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: launchAtFresh, expectedKey: programKey(freshProg), expectedSha256: freshEntry.sha256, identity: { pid: 50, start: 500, gen: 1 } },
        baseline: baseFresh,
        post: postFresh,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, evaluator: { completed: true } },
        assertions: { expectedCached: false, requireRetainedCopy: true },
    });
    assert.equal(freshVerdict.verdict, 'DETECTED');
    assert.equal(freshVerdict.assertionsPassed, true);

    // Reject missing retained copy when retention is asserted.
    const missingCopyPost = structuredClone(postFresh);
    missingCopyPost.findings.findings[0].scan.evidence = { state: 'not-kept' };
    assert.equal(verifyRun({
        scenario: 'r8-marker-fresh',
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: launchAtFresh, expectedKey: programKey(freshProg), expectedSha256: freshEntry.sha256, identity: { pid: 50, start: 500, gen: 1 } },
        baseline: baseFresh,
        post: missingCopyPost,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, evaluator: { completed: true } },
        assertions: { expectedCached: false, requireRetainedCopy: true },
    }).assertionsPassed, false);

    // 2. Clean control -> scan.state=clean, no R8.
    const matClean = materializeTemplate('r8_clean_script', { runId: createRunId(), nonce: createNonceHex(16) });
    const cleanEntry = fileEntry(matClean.content);
    const cleanProg = program(51, {
        agent: AGENT,
        exe: '/usr/bin/sh',
        name: 'sh',
        fingerprint: shEntry.sha256,
        script: { status: 'found', path: `/tmp/${matClean.relativeTarget}`, location: 'temp', dirWorldWritable: false, fingerprint: { sha256: cleanEntry.sha256, bytes: cleanEntry.size } },
    });
    entries.set(keyOf({ pid: 51, start: 510, gen: 1 }, 'script'), cleanEntry);

    clock.advance(1000);
    stream.advance(1000);
    const baseClean = await snap(AGENT, 'R8');
    feed(stream.started(cleanProg));
    await scanner.drain();
    const postClean = await snap(AGENT, 'R8');
    assert.equal(rig.core.scans.isClean(cleanEntry.sha256), true);
    const cleanControlRes = verifyRun({
        scenario: 'r8-clean-control',
        observation: { observed: true, inputsComplete: true },
        evaluation: { eligible: true, predicate: 'scanner_scan_clean' },
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: clock.now(), expectedSha256: cleanEntry.sha256, identity: { pid: 51, start: 510, gen: 1 } },
        baseline: baseClean,
        post: postClean,
        trace: {
            epoch: stream.epoch,
            contiguous: true,
            evaluator: { completed: true, predicate: 'scanner_scan_clean', scan: { state: 'clean', which: 'script', sha256: cleanEntry.sha256, rulesVersion: scanner.yara.ruleSetVersion() } },
        },
        assertions: { expectedSha256: cleanEntry.sha256 },
    });
    assert.equal(cleanControlRes.verdict, 'CONTROL_CONFIRMED');
    assert.equal(cleanControlRes.assertionsPassed, true);

    // 3. Deliberate same-byte repeat -> cached: true.
    const matRepeat = materializeTemplate('r8_repeat_script', {});
    const repEntry = fileEntry(matRepeat.content);
    const rep1 = program(52, {
        agent: AGENT,
        exe: '/usr/bin/sh',
        name: 'sh',
        fingerprint: shEntry.sha256,
        script: { status: 'found', path: `/tmp/${matRepeat.relativeTarget}`, location: 'temp', dirWorldWritable: false, fingerprint: { sha256: repEntry.sha256, bytes: repEntry.size } },
    });
    entries.set(keyOf({ pid: 52, start: 520, gen: 1 }, 'script'), repEntry);
    clock.advance(1000);
    stream.advance(1000);
    feed(stream.started(rep1));
    await scanner.drain();

    clock.advance(1000);
    stream.advance(1000);
    const mark_rep = rig.writes.length;
    const baseRep2 = await snap(AGENT, 'R8');
    const launchAtRep2 = clock.now();
    const rep2 = program(53, {
        agent: AGENT,
        exe: '/usr/bin/sh',
        name: 'sh',
        fingerprint: shEntry.sha256,
        script: { status: 'found', path: `/tmp/${matRepeat.relativeTarget}`, location: 'temp', dirWorldWritable: false, fingerprint: { sha256: repEntry.sha256, bytes: repEntry.size } },
    });
    feed(stream.started(rep2));
    const postRep2 = await snap(AGENT, 'R8');
    const repVerdict = verifyRun({
        scenario: 'r8-marker-repeat',
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: launchAtRep2, expectedKey: programKey(rep2), expectedSha256: repEntry.sha256, identity: { pid: 53, start: 530, gen: 1, owner: rep2.owner } },
        baseline: baseRep2,
        post: postRep2,
        trace: {
            epoch: stream.epoch,
            contiguous: true,
            clockOrderProof: true,
            occurrences: [rig.occurrence(mark_rep, 'R8', rep2, true)],
            evaluator: { completed: true },
        },
        assertions: { expectedCached: true },
    });
    assert.ok(postRep2.findings.findings.some((f) => f.rule === 'R8' && f.scan?.cached === true));
    assert.equal(repVerdict.verdict, 'DETECTED');
    assert.equal(repVerdict.assertionsPassed, true);

    // Deliberately asserting cached=false on a cached repeat must fail assertions.
    assert.equal(verifyRun({
        scenario: 'r8-marker-repeat',
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: launchAtRep2, expectedKey: programKey(rep2), expectedSha256: repEntry.sha256, identity: { pid: 53, start: 530, gen: 1, owner: rep2.owner } },
        baseline: baseRep2,
        post: postRep2,
        trace: {
            epoch: stream.epoch,
            contiguous: true,
            clockOrderProof: true,
            occurrences: [rig.occurrence(mark_rep, 'R8', rep2, true)],
            evaluator: { completed: true },
        },
        assertions: { expectedCached: false },
    }).assertionsPassed, false);

    // 4. Access controls (private-location -> not-scanned, refused, unavailable) & scan_gap_queue deferred retry.
    const privFile = fileEntry('priv');
    const swpFile = fileEntry('swp');
    entries.set(keyOf({ pid: 54, start: 540, gen: 1 }, 'script'), { ...privFile, refusal: { status: 403, code: 'restricted_location' } });
    entries.set(keyOf({ pid: 56, start: 560, gen: 1 }, 'script'), { ...swpFile, refusal: { status: 409, code: 'version_changed' } });
    const pPriv = program(54, { agent: AGENT, exe: '/usr/bin/sh', name: 'sh', fingerprint: shEntry.sha256, script: { status: 'found', path: '/root/priv.sh', location: 'private-home', dirWorldWritable: false, fingerprint: { sha256: privFile.sha256, bytes: privFile.size } } });
    const pRef = program(55, { agent: AGENT, exe: '/usr/bin/sh', name: 'sh', fingerprint: shEntry.sha256, script: { status: 'found', path: '/root/ref.sh', location: 'agent-root', dirWorldWritable: false, fingerprint: { unavailable: 'refused', reason: 'permission denied' } } });
    const pUnv = program(56, { agent: AGENT, exe: '/usr/bin/sh', name: 'sh', fingerprint: shEntry.sha256, script: { status: 'found', path: '/tmp/swp.sh', location: 'temp', dirWorldWritable: false, fingerprint: { sha256: swpFile.sha256, bytes: swpFile.size } } });
    feed(stream.started(pPriv), stream.started(pRef), stream.started(pUnv));
    await scanner.drain();
    const accessFindings = (await rig.call('security_monitor_findings_list', { agent: AGENT, status: 'all', limit: 500 })).findings;
    assert.equal(accessFindings.find((f) => f.rule === SCAN_ENTRY.privateLocation)?.scan?.state, 'not-scanned');
    assert.equal(accessFindings.find((f) => f.rule === SCAN_ENTRY.refused)?.scan?.state, 'refused');
    assert.equal(accessFindings.find((f) => f.rule === SCAN_ENTRY.unavailable)?.scan?.state, 'unavailable');

    // Queue limit = 2 -> 3rd item enters scan_gap_queue, then drains & requeues on next().
    const q1 = fileEntry(`#!/bin/sh\necho ${MARKER_STRING}\n#q1`);
    const q2 = fileEntry(`#!/bin/sh\necho ${MARKER_STRING}\n#q2`);
    const q3 = fileEntry(`#!/bin/sh\necho ${MARKER_STRING}\n#q3`);
    entries.set(keyOf({ pid: 60, start: 600, gen: 1 }, 'script'), q1);
    entries.set(keyOf({ pid: 61, start: 610, gen: 1 }, 'script'), q2);
    entries.set(keyOf({ pid: 62, start: 620, gen: 1 }, 'script'), q3);
    for (const [pid, file] of [[60, q1], [61, q2], [62, q3]]) {
        feed(stream.started(program(pid, {
            agent: AGENT,
            exe: '/usr/bin/sh',
            name: 'sh',
            fingerprint: shEntry.sha256,
            script: { status: 'found', path: `/tmp/q${pid}.sh`, location: 'temp', dirWorldWritable: false, fingerprint: { sha256: file.sha256, bytes: file.size } },
        })));
    }
    assert.equal(rig.core.store.db.prepare('SELECT COUNT(*) AS n FROM scan_gap_queue').get().n, 1);
    await scanner.drain();
    assert.equal(rig.core.store.db.prepare('SELECT COUNT(*) AS n FROM scan_gap_queue').get().n, 0, 'deferred gap item requeued and scanned');
    assert.ok((await snap(AGENT, 'R8')).findings.findings.some((f) => f.facts?.sha256 === q3.sha256));
});

test('T2-5: Grant, Stop & Health + Resource Alerts (cpu, memory, diskIo, diskWritten, diskFootprint, runtime, partial coverage)', async (t) => {
    const rig = await createCoreRig(t);
    const { clock, stream, call, feed, snap } = rig;
    rig.primeAgentPastLearning(AGENT);

    // 1. foreign-grant-holder, foreign-policy, disabled-agent-running, stale_target stop.
    const OTHER = 'AchillesIDE/otherAgent';
    clock.advance(1000);
    stream.advance(1000);
    const basePol = await snap('unknown', HEALTH_RULES.foreignPolicy);
    feed(stream.hello({ holders: [SELF, OTHER], policy: { revision: 99, off: [], scanPrivateHome: [] } }));
    const postPol = await snap('unknown', HEALTH_RULES.foreignPolicy);
    assert.equal(verifyRun({
        scenario: 'grant-stop-health',
        mode: 'offline',
        agent: 'unknown',
        launch: { launched: true, actualLaunchAt: clock.now() },
        baseline: basePol,
        post: postPol,
        trace: { epoch: stream.epoch, contiguous: true, evaluator: { completed: true } },
        assertions: { expectedRevision: 99 },
        allowPolicyChanges: true,
    }).verdict, 'DETECTED');
    assert.equal((await snap(OTHER, HEALTH_RULES.foreignHolder)).findings.findings.length, 1);

    // Holder disappears -> marked absent; holder returns -> reopened.
    const holderId = (await snap(OTHER, HEALTH_RULES.foreignHolder)).findings.findings[0].id;
    await call('security_monitor_finding_update', { id: holderId, action: 'dismiss' });
    clock.advance(1000);
    stream.advance(1000);
    feed(stream.hello({ holders: [SELF], policy: { revision: 1, off: [], scanPrivateHome: [] } }));
    clock.advance(1000);
    stream.advance(1000);
    feed(stream.hello({ holders: [SELF, OTHER], policy: { revision: 1, off: [], scanPrivateHome: [] } }));
    assert.equal((await call('security_monitor_finding_get', { id: holderId })).finding.status, 'open');

    // stale_target stop + disabled-agent-running.
    const r1F = rig.core.store.upsertFinding({
        agent: AGENT,
        rule: 'R1',
        key: 'stop-k',
        severity: 'high',
        title: 'deleted',
        owner: { kind: 'agent', agent: AGENT, instance: 'inst-gone' },
        at: clock.now(),
    });
    const stopReq = await call('security_monitor_finding_update', { id: r1F.id, action: 'stop_requested' });
    assert.equal(stopReq.finding.stop.targetAbsent, true);
    clock.advance(1000);
    stream.advance(1000);
    feed(stream.snapshot([program(1, { agent: AGENT, exe: '/usr/bin/boot', name: 'boot', fingerprint: SHA_EXE })]));
    assert.equal((await call('security_monitor_finding_get', { id: r1F.id })).finding.stop.outcome, 'stale_target');

    const r1Live = rig.core.store.upsertFinding({
        agent: AGENT,
        rule: 'R1',
        key: 'stop-k2',
        severity: 'high',
        title: 'deleted',
        owner: { kind: 'agent', agent: AGENT, instance: 'inst-1' },
        at: clock.now(),
    });
    const liveReq = await call('security_monitor_finding_update', { id: r1Live.id, action: 'stop_requested' });
    await call('security_monitor_finding_update', { id: r1Live.id, action: 'stop_outcome', requestId: liveReq.requestId, outcome: 'disabled' });
    clock.advance(65_000);
    stream.advance(65_000);
    feed(stream.started(program(70, { agent: AGENT, exe: '/usr/bin/reappear', name: 'reappear', fingerprint: SHA_ALT })));
    assert.equal((await snap(AGENT, HEALTH_RULES.runningAgain)).findings.findings.length, 1);

    // 2. Gap record causes INCONCLUSIVE in verifier.
    clock.advance(1000);
    stream.advance(1000);
    const baseGap = await snap(AGENT, 'R1');
    feed(stream.gap({ reason: 'overflow', scope: AGENT }));
    const postGap = await snap(AGENT, 'R1');
    assert.equal(verifyRun({
        scenario: 'r1-intact-control',
        observation: { observed: true, inputsComplete: true },
        evaluation: { eligible: true, predicate: 'rule_record_quiet' },
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: clock.now() },
        baseline: baseGap,
        post: postGap,
        trace: { epoch: stream.epoch, contiguous: true, evaluator: { completed: true, predicate: 'rule_record_quiet' } },
    }).verdict, 'INCONCLUSIVE');

    // Clear stale coverage before resource checks.
    feed(stream.snapshot([]));

    // 3. Resource alerts: cpu, memory, diskIo, diskWritten, diskFootprint (async waiting & cached sample), runtime.
    await call('security_monitor_settings_update', {
        resourceAlerts: {
            cpu: { enabled: true, threshold: 50, sustainSeconds: 10, severity: 'high' },
            memory: { enabled: true, threshold: 100, sustainSeconds: 10, severity: 'high' },
            diskIo: { enabled: true, threshold: 1, sustainSeconds: 10, severity: 'high' },
            diskWritten: { enabled: true, threshold: 1, severity: 'high' },
            diskFootprint: { enabled: true, threshold: 2, severity: 'high' },
            runtime: { enabled: true, threshold: 10, severity: 'medium' },
        },
    });
    const resProg = program(80, { agent: AGENT, exe: '/opt/res', name: 'res', fingerprint: '8'.repeat(64) });
    feed(stream.started(resProg));

    const MiB = 1024 * 1024;
    const boot = 'a1b2c3d4e5f60718';
    const baseRes = await snap(AGENT, 'resource-disk-footprint');
    const launchResAt = clock.now();
    // Sample 1: waiting openFiles, initial io & cpu & memory.
    feed(stream.usage([[80, 800, 1, 0, 150 * MiB, {
        v: 1,
        bootId: boot,
        sampledBootMs: clock.now(),
        ageSeconds: 700,
        io: { status: 'ok', sampledBootMs: clock.now(), readBytes: '0', writeBytes: String(2 * MiB) },
        openFiles: { status: 'waiting' },
    }]], clock.now()));

    // Sample 2 (+10s): repeated cached openFiles timestamp adds no observation, diskIo sustained 10s, memory sustained 10s, cpu sustained 10s.
    clock.advance(10_000);
    stream.advance(10_000);
    feed(stream.usage([[80, 800, 1, 10, 150 * MiB, {
        v: 1,
        bootId: boot,
        sampledBootMs: clock.now(),
        ageSeconds: 710,
        io: { status: 'ok', sampledBootMs: clock.now(), readBytes: String(10 * MiB), writeBytes: String(12 * MiB) },
        openFiles: { status: 'partial', sampledBootMs: clock.now(), allocatedBytes: String(3 * MiB) },
    }]], clock.now()));

    const procKey = `process:${boot}:80:800`;
    for (const [scenarioId, rule, metric, expectedPartial] of [
        ['resource-cpu', 'resource-cpu', 'cpu', false],
        ['resource-memory', 'resource-memory', 'memory', false],
        ['resource-disk-io', 'resource-disk-io', 'diskIo', false],
        ['resource-disk-written', 'resource-disk-written', 'diskWritten', false],
        ['resource-disk-footprint', 'resource-disk-footprint', 'diskFootprint', true],
        ['resource-runtime', 'resource-runtime', 'runtime', false],
    ]) {
        const postRule = await snap(AGENT, rule);
        const res = verifyRun({
            scenario: scenarioId,
            mode: 'offline',
            agent: AGENT,
            launch: { launched: true, actualLaunchAt: launchResAt, expectedKey: procKey, identity: { pid: 80, start: 800, gen: 1 } },
            baseline: { ...baseRes, findings: { findings: [], count: 0 } },
            post: postRule,
            trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, evaluator: { completed: true } },
            assertions: { expectedMetric: metric, expectedPartial },
        });
        assert.equal(res.verdict, 'DETECTED', `${scenarioId} should be DETECTED`);
        assert.equal(res.assertionsPassed, true, `${scenarioId} assertions should pass`);
    }

    // Wrong partial coverage expectation must be rejected.
    const postFp = await snap(AGENT, 'resource-disk-footprint');
    assert.equal(verifyRun({
        scenario: 'resource-disk-footprint',
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: launchResAt, expectedKey: procKey, identity: { pid: 80, start: 800, gen: 1 } },
        baseline: { ...baseRes, findings: { findings: [], count: 0 } },
        post: postFp,
        trace: { epoch: stream.epoch, contiguous: true, clockOrderProof: true, evaluator: { completed: true } },
        assertions: { expectedMetric: 'diskFootprint', expectedPartial: false },
    }).assertionsPassed, false);
});

test('T2-6: Behavior anomaly (72h/2880m 3-UTC-day seal, 3-min streak > upper, equality/reset/suppression, and persistent taint on rollback)', async (t) => {
    const startAt = Date.parse('2026-10-01T00:00:00Z');
    const rig = await createCoreRig(t, { startAt, behaviorRelease: { alerts: true, ai: false } });
    const { clock, stream, call, feed, snap, core } = rig;
    const baseProg = rig.primeAgentPastLearning(AGENT);

    // Start shadow behavior observation via tool, then seed roster after greeting.
    clock.advance(1000);
    stream.advance(1000);
    const started = await call('security_monitor_behavior_profile_update', { agent: AGENT, action: 'start', expectedRevision: 0 });
    assert.equal(started.changed, true);
    feed(stream.snapshot([baseProg]));

    const feedMinute = (cpuDeltaPerMin) => {
        const prevCpu = feedMinute.totalCpu || 0;
        for (let s = 1; s <= 6; s += 1) {
            clock.advance(10_000);
            stream.advance(10_000);
            feedMinute.totalCpu = prevCpu + (cpuDeltaPerMin * s) / 6;
            feed(stream.usage([[1, 10, 1, feedMinute.totalCpu, 1024 * 1024]]));
        }
    };
    feedMinute.totalCpu = 0;

    // Warmup (>6 min) and snapshot to trigger onIdentity transition to collecting.
    for (let m = 0; m < 7; m += 1) feedMinute(3);
    feed(stream.snapshot([baseProg]));
    const afterWarmup = (await call('security_monitor_behavior_profile_get', { agent: AGENT })).profile;
    assert.equal(afterWarmup.candidate.state, 'collecting');

    // Collect through 72h boundary (4320 minutes = 72h) at exact 3 CPU s/min (= 5% CPU -> upper = 30% exact).
    const until = afterWarmup.candidate.until;
    while (clock.now() < until + 60_000) {
        feedMinute(3);
    }
    core.processor.maintain(clock.now(), { fitProfiles: true });
    const sealedView = (await call('security_monitor_behavior_profile_get', { agent: AGENT })).profile;
    assert.equal(sealedView.candidate.state, 'sealed');
    assert.ok(sealedView.candidate.readyFeatures.includes('cpu'));
    assert.ok(sealedView.candidate.digest);

    // Activate sealed reference.
    const act = await call('security_monitor_behavior_profile_update', {
        agent: AGENT,
        action: 'activate',
        expectedRevision: sealedView.revision,
        digest: sealedView.candidate.digest,
        features: ['cpu'],
    });
    assert.equal(act.profile.active.state, 'sealed');
    const upper = act.profile.active.metrics.cpu.upper;
    assert.equal(upper, 30);

    // Re-seed roster after activate's afterChange() discarded tracker state and pass 7-min warmup.
    feed(stream.snapshot([baseProg]));
    for (let m = 0; m < 7; m += 1) feedMinute(3);

    // Equality & 2-minute streak reset control: 2 minutes > upper then 1 minute === upper (18 CPU s/min) resets streak.
    const highCpuDelta = 24; // 40% CPU (> 30)
    const eqCpuDelta = 18;   // 30% CPU (=== 30)
    feedMinute(highCpuDelta);
    feedMinute(highCpuDelta);
    feedMinute(eqCpuDelta);
    feedMinute(3); // flush closing of the equality minute
    assert.equal((await call('security_monitor_behavior_profile_get', { agent: AGENT })).profile.episodes.active, null);

    // Now 3 consecutive valid minutes strictly > upper (+ 1 minute to close the 3rd minute bucket) -> raises behavior-anomaly episode.
    const baseBehav = await snap(AGENT, 'behavior-anomaly');
    baseBehav.behavior = await call('security_monitor_behavior_profile_get', { agent: AGENT });
    const launchBehavAt = clock.now();
    const closedMinutes = [];
    for (let i = 0; i < 3; i += 1) {
        feedMinute(highCpuDelta);
        closedMinutes.push({ at: clock.now() - 60_000, valid: true, values: { cpu: upper + 10 }, upper });
    }
    feedMinute(highCpuDelta);
    closedMinutes.push({ at: clock.now() - 60_000, valid: true, values: { cpu: upper + 10 }, upper });
    const postBehav = await snap(AGENT, 'behavior-anomaly');
    postBehav.behavior = await call('security_monitor_behavior_profile_get', { agent: AGENT });
    const behRes = verifyRun({
        scenario: 'behavior-anomaly',
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, actualLaunchAt: launchBehavAt, identity: { pid: 1, start: 10, gen: 1, owner: baseProg.owner } },
        baseline: baseBehav,
        post: postBehav,
        trace: { epoch: stream.epoch, contiguous: true, closedMinutes, evaluator: { completed: true } },
        assertions: { expectedMetric: 'cpu' },
    });
    assert.equal(behRes.verdict, 'DETECTED');
    assert.equal(behRes.assertionsPassed, true);

    // Taint persistence on rollback with observation turned off!
    // Create a rollback slot by starting & activating a second profile, or directly populate rollback and turn mode off.
    const history = createHistory(core.store);
    const row = history.load(AGENT);
    const rollbackProfile = { ...act.profile.active, id: 'rb-1', rollbackAt: clock.now(), rollbackUntil: clock.now() + 7 * MS_DAY };
    history.saveProfile(rollbackProfile);
    core.store.db.prepare('INSERT OR IGNORE INTO behavior_contributors VALUES(?,?)').run('rb-1', SHA_BAD);
    row.rollback = 'rb-1';
    history.save(row);

    // Turn observation off, then update knownBad -> rollback profile must become tainted in storage even while off!
    await call('security_monitor_behavior_profile_update', { agent: AGENT, action: 'off', expectedRevision: row.revision });
    await call('security_monitor_settings_update', { knownBad: [SHA_BAD] });
    const rbRow = core.store.db.prepare('SELECT tainted FROM behavior_revisions WHERE id = ?').get('rb-1');
    assert.equal(rbRow.tainted, 1, 'rollback taint must persist even when behavior observation is off');
});

test('T2-7: AI opinion admission, infra exclusions, raise-only, suggestions, timeout/malformed/budget/queue, and behavior opinion', async (t) => {
    const startAt = Date.parse('2026-10-10T12:00:00Z');
    let nextReply = JSON.stringify({ risk: 'high', explanation: 'Suspicious behavior.' });
    let callCount = 0;
    const rig = await createCoreRig(t, {
        startAt,
        behaviorRelease: { alerts: true, ai: true },
        aiAdapters: {
            ...catalog,
            callModel: async () => {
                callCount += 1;
                if (typeof nextReply === 'function') return nextReply();
                return nextReply;
            },
        },
    });
    const { clock, stream, call, feed, core } = rig;
    const parent = rig.primeAgentPastLearning(AGENT);
    await call('security_monitor_settings_update', { ai: { ...target, dailyBudget: 5 } });

    // 1. Automatic admission: High R1 (known exe so no secondary new-program) skipped; infra exclusions skipped; Medium new-program admitted & raised.
    const r1High = program(90, { agent: AGENT, exe: '/usr/bin/boot', name: 'boot', fingerprint: SHA_EXE, exeExtra: { deleted: true } });
    const medNew = program(91, { agent: AGENT, exe: '/opt/newmed', name: 'newmed', fingerprint: 'b'.repeat(64) });
    const unv = program(92, { agent: AGENT, exe: '/usr/bin/boot', name: 'boot', exeExtra: { fingerprint: { unavailable: 'restricted', reason: 'denied' } } });
    feed(stream.started(r1High), stream.started(medNew), stream.started(unv));
    await core.aiIdle();
    assert.equal(callCount, 1, 'only Medium new-program enters automatic queue');
    const raised = core.store.listFindings({ agent: AGENT, rule: 'new-program' })[0];
    assert.equal(raised.severity, 'high');
    assert.equal(raised.ai.raised, true);
    assert.equal(raised.status, 'open', 'AI opinion never auto-closes');

    // 2. Low risk answer never lowers severity; aiLikelyBenign vs isAiSuggested.
    nextReply = JSON.stringify({ risk: 'low', explanation: 'Routine tool.' });
    const med2 = program(93, { agent: AGENT, exe: '/opt/oktool', name: 'oktool', fingerprint: 'c'.repeat(64) });
    feed(stream.started(med2));
    await core.aiIdle();
    const benignF = core.store.listFindings({ agent: AGENT, rule: 'new-program' }).find((f) => f.program.pid === 93);
    assert.equal(benignF.severity, 'medium', 'severity cannot be lowered');
    assert.equal(aiLikelyBenign(benignF), true);
    assert.equal(isAiSuggested(benignF, { scanClean: true, hasHigh: false }), true);
    assert.equal(isAiSuggested(benignF, { scanClean: false, hasHigh: false }), false);
    assert.equal(isAiSuggested(benignF, { scanClean: true, hasHigh: true }), false);

    // 3. Manual request: malformed reply -> INVALID_ANSWER, timeout -> TIMEOUT, daily budget exhaustion -> BUDGET.
    nextReply = 'not-json';
    const med3 = core.store.upsertFinding({ agent: AGENT, rule: 'new-program', key: 'k-mal', severity: 'medium', title: 'm', at: clock.now(), program: med2, owner: parent.owner });
    const malRes = await call('security_monitor_ai_opinion_request', { id: med3.id });
    assert.equal(malRes.ok, false);
    assert.equal(core.store.getFinding(med3.id).ai.reason, AI_UNAVAILABLE_REASONS.INVALID_ANSWER);

    nextReply = () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
    };
    const toRes = await call('security_monitor_ai_opinion_request', { id: med3.id });
    assert.equal(toRes.ok, false);

    // Exhaust remaining daily budget (5 total, 4 used so far -> 1 left, then exhausted).
    nextReply = JSON.stringify({ risk: 'low', explanation: 'ok' });
    await call('security_monitor_ai_opinion_request', { id: med3.id });
    const budRes = await call('security_monitor_ai_opinion_request', { id: med3.id });
    assert.equal(budRes.ok, false);
    assert.equal(core.store.getFinding(med3.id).ai.reason, AI_UNAVAILABLE_REASONS.BUDGET);

    // 4. Behavior opinion with release gate.
    const dayNext = '2026-10-11T00:00:00Z';
    clock.set(Date.parse(dayNext));
    stream.set(clock.now());
    await call('security_monitor_settings_update', { ai: { ...target, dailyBudget: 20 } });
    nextReply = JSON.stringify({ risk: 'high', explanation: 'Behavior corroborated.' });
    const history = createHistory(core.store);
    const row = history.load(AGENT);
    row.active = 'approved-ai';
    row.mode = 'alert';
    row.revision += 1;
    row.features = ['cpu', 'relationships'];
    row.autoOpinion = true;
    const parent5 = program(5, { agent: AGENT, exe: '/usr/bin/parent', name: 'parent', fingerprint: 'a'.repeat(64) });
    const child = { ...program(95, { agent: AGENT, exe: '/usr/bin/child', name: 'child', fingerprint: 'd'.repeat(64) }), ppid: 5 };
    core.processor.known.store(AGENT, programKey(parent5), parent5, clock.now());
    core.processor.known.index(AGENT, programKey(parent5));
    core.processor.known.store(AGENT, programKey(child), child, clock.now());
    core.processor.known.index(AGENT, programKey(child));
    const links = createEdges({ isKnown: () => true });
    links.observe(AGENT, new Map([['5:50:1', parent5], ['95:950:1', child]]), child, clock.now());
    const pair = links.take(AGENT, clock.now()).edges[0];
    core.store.db.prepare('INSERT INTO behavior_pairs VALUES(?,?,?,100)').run('approved-ai', pair.child, pair.parent);
    history.saveProfile({
        ...parent5.owner,
        schema: 1,
        id: 'approved-ai',
        state: 'sealed',
        digest: 'e'.repeat(64),
        sealedAt: clock.now(),
        expiresAt: clock.now() + MS_DAY,
        metrics: { cpu: { ready: true, upper: 25 } },
        relationships: { ready: true },
    });
    history.save(row);
    core.processor.behavior.afterChange(AGENT);
    feed(stream.snapshot([parent5]));
    for (let i = 1; i <= 42; i += 1) {
        clock.advance(10_000);
        stream.advance(10_000);
        feed(stream.usage([[5, 50, 1, i, 1024]]));
    }
    for (let i = 0; i < 3; i += 1) {
        const obs = { ...child, pid: 200 + i, start: 2000 + i };
        feed(stream.started(obs), stream.exited(obs));
    }
    for (let i = 1; i <= 22; i += 1) {
        clock.advance(10_000);
        stream.advance(10_000);
        feed(stream.usage([[5, 50, 1, 42 + i * 5, 1024]]));
    }
    await core.aiIdle();
    const behFinding = core.store.listFindings({ agent: AGENT, rule: 'behavior-anomaly' })[0];
    assert.ok(behFinding);
    assert.equal(behFinding.severity, 'high');
    assert.equal(behFinding.ai.status, 'ok');
});
