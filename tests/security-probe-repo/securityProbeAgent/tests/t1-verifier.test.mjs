import assert from 'node:assert/strict';
import test from 'node:test';
import { importFromSibling } from '../../../helpers/sibling-roots.mjs';

import {
    adaptAgents,
    adaptBehaviorProfile,
    adaptFindingDetail,
    adaptFindingsList,
    adaptProgramsList,
    adaptSettings,
    adaptStatus,
    adaptStreamRecord,
    baselineFindingCounts,
    extractArtifactIdentity,
    validateFindingsPageCompleteness,
    validateProgramsCompleteness,
} from '../lib/adapters.mjs';
import {
    CATALOG_VERSION,
    COMPLETION_PREDICATES,
    CONTROL_TYPES,
    EXECUTION_MODES,
    KEY_CLASSES,
    SCENARIOS,
    getScenario,
    listScenarios,
    validateCatalog,
} from '../lib/catalog.mjs';
import { adaptEvidenceEnvelopeForVerifier } from '../lib/evidenceEnvelope.mjs';
import { ProbeError } from '../lib/errors.mjs';
import { createNonceHex, createRunId, probeLabel } from '../lib/ids.mjs';
import { deriveExpectedPolicy, verifyEffectivePolicy } from '../lib/policyCompare.mjs';
import { materializeTemplate } from '../lib/templates.mjs';
import { VERDICTS, summarizeSuite, verifyRun } from '../lib/verifier.mjs';

const { maskArguments, maskText } = await importFromSibling(
    'ploinky', 'cli', 'server', 'workspaceProcesses', 'commandMasking.mjs',
);

const AGENT = 'AchillesIDE/testAgent';
const SELF = 'AchillesIDE/securityMonitorAgent';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_SH = 'c'.repeat(64);

function makeFinding({
    id = '101',
    agent = AGENT,
    rule = 'R2',
    severity = 'medium',
    status = 'open',
    dedupeKey = 'k1',
    count = 1,
    firstAt = 2_000,
    lastAt = 2_000,
    pid = 100,
    start = 1000,
    gen = 1,
    instance = 'inst-1',
    enableGeneration = 1,
    exePath = '/usr/bin/sh',
    exeSha256 = SHA_SH,
    exeDeleted = false,
    exeMemory = false,
    scriptStatus = 'found',
    scriptPath = '/tmp/secprobe_temp.sh',
    scriptSha256 = SHA_A,
    signals = {},
    facts = { which: 'script', location: 'temp' },
    scan = null,
    event = null,
} = {}) {
    return {
        id,
        agent,
        rule,
        severity,
        status,
        title: `${rule} finding`,
        count,
        firstAt,
        lastAt,
        dedupeKey,
        event,
        facts,
        owner: { kind: 'agent', agent, container: 'c1', instance, enableGeneration },
        program: {
            pid,
            start,
            gen,
            name: 'sh',
            cmd: { text: `sh ${scriptPath || ''}`.trim(), rawLength: 24, args: 2, truncated: false },
            signals,
            exe: {
                path: exePath,
                location: 'agent-root',
                dirWorldWritable: false,
                deleted: exeDeleted,
                ...(exeMemory ? { memory: true } : {}),
                ...(exeSha256 ? { fingerprint: { sha256: exeSha256, bytes: 100 } } : {}),
            },
            script: scriptStatus === 'none'
                ? { status: 'none' }
                : {
                    status: scriptStatus,
                    path: scriptPath,
                    location: 'temp',
                    dirWorldWritable: false,
                    ...(scriptSha256 ? { fingerprint: { sha256: scriptSha256, bytes: 64 } } : {}),
                },
        },
        scan,
        ai: null,
        learn: { eligible: false, reason: 'rule-not-learnable' },
    };
}

function makeStatus({ now = 3_000, epoch = 'e1', seq = 10, errors = 0, provisionalEvicted = 0, gaps = [], connected = true } = {}) {
    return {
        status: {
            now,
            deployment: { supported: true, reason: '' },
            stream: { connected, state: connected ? 'connected' : 'disconnected', ageMs: 500, lastRecordAt: now - 500, epoch, cursor: { epoch, seq }, recordsReceived: 50, reconnects: 0, lastError: null, processingError: null, holders: [SELF] },
            coverage: { degraded: gaps.length > 0, gaps },
            fileCoverage: { blocked: false, blockers: [] },
            storage: { state: 'ok', nearlyFull: false, usedBytes: 4096, limitBytes: 1048576, reserveBytes: 65536, walBytes: 0, trimmedRows: 0 },
            policy: { revision: 1, ackedAt: 900, error: null, notApplied: false, off: [] },
            ai: { state: 'off', robotId: '', codingAgent: '', model: '', dropped: 0 },
            ruleSetVersion: 'forge-test:aaaa',
            scanner: { state: 'ok', queued: 0, inFlight: 0, ruleSetVersion: 'forge-test:aaaa' },
            processor: { records: 50, duplicates: 0, droppedOff: 0, orphans: 0, errors, evicted: 0, provisionalEvicted, live: 1, pending: 0, knownTotal: 0 },
        },
    };
}

test('catalog exports required constants, covers every Section 5 scenario, and rejects unregistered predicates', () => {
    assert.equal(CATALOG_VERSION, 1);
    assert.deepEqual(EXECUTION_MODES, ['offline', 'live']);
    assert.deepEqual(KEY_CLASSES, ['fresh', 'shared', 'process', 'episode', 'policy']);
    assert.deepEqual(CONTROL_TYPES, ['positive', 'negative', 'ineligible']);
    assert.ok(Object.keys(COMPLETION_PREDICATES).length >= 10);
    assert.deepEqual(validateCatalog(SCENARIOS), { valid: true, version: 1, count: SCENARIOS.length });

    const requiredIds = [
        'r1-deleted-exe', 'r2-temp-script', 'r2-temp-exe', 'r3-miner-name-scheme', 'r4-download-decode-pipe',
        'r10-remote-shell', 'r5-new-program', 'r5-ploinky-new-program', 'r5-unknown-owner', 'r5-program-changed',
        'r5-program-unverifiable', 'r5-code-script-low', 'r5-known-control', 'r6-high-cpu', 'r7-claimed-name',
        'r9-known-bad', 'r8-marker-fresh', 'r8-clean-control', 'r8-marker-repeat', 'r8-access-controls',
        'memory-executable', 'cmdline-over-limit', 'arguments-rewritten', 'grant-stop-health',
        'resource-cpu', 'resource-memory', 'resource-disk-io', 'resource-disk-written', 'resource-disk-footprint',
        'resource-runtime', 'behavior-anomaly', 'ai-opinion',
    ];
    for (const id of requiredIds) {
        const scenario = getScenario(id);
        assert.equal(scenario.id, id);
        assert.ok(Object.hasOwn(COMPLETION_PREDICATES, scenario.completionPredicate));
    }

    assert.deepEqual(getScenario('r9-known-bad').allowedModes, ['offline']);
    assert.equal(getScenario('r6-high-cpu').presets.some((p) => p.targetCpuSeconds === 255), true);
    assert.ok(listScenarios({ mode: 'live' }).length >= 5);
    assert.ok(listScenarios({ family: 'R5' }).length >= 7);

    assert.throws(
        () => validateCatalog([{ ...getScenario('r1-deleted-exe'), completionPredicate: undefined }]),
        (err) => err instanceof ProbeError && err.code === 'invalid_catalog',
    );
    assert.throws(
        () => validateCatalog([{ ...getScenario('r1-deleted-exe'), completionPredicate: 'not_registered' }]),
        (err) => err instanceof ProbeError && err.code === 'invalid_catalog',
    );
    assert.throws(
        () => verifyRun({ scenario: { ...getScenario('r1-deleted-exe'), completionPredicate: 'missing_pred' } }),
        (err) => err instanceof ProbeError && err.code === 'invalid_catalog',
    );
});

test('real commandMasking.mjs preserves probe paths and labels while retaining ordinary secret masking', () => {
    const runId = createRunId();
    const label = probeLabel(runId);
    const nonce = createNonceHex(16);
    const mat = materializeTemplate('r2_temp_script', { runId, nonce });
    assert.ok(mat.content.includes(label));
    assert.equal(mat.sha256.length, 64);

    const maskedArgs = maskArguments(['/bin/sh', `/tmp/${mat.relativeTarget}`, '--label', label, '--token', 'superSecretTokenValue123456'], { executable: '/bin/sh' });
    assert.equal(maskedArgs.args[0], '/bin/sh');
    assert.equal(maskedArgs.args[1], `/tmp/${mat.relativeTarget}`);
    assert.equal(maskedArgs.args[3], label);
    assert.equal(maskedArgs.args[5], '***');
    assert.equal(maskedArgs.masked, 1);

    const counter = { masked: 0 };
    assert.equal(maskText(`/tmp/${label}.sh`, counter), `/tmp/${label}.sh`);
    assert.equal(counter.masked, 0);
    assert.equal(maskText('Authorization: Bearer secret_token_value_here', counter), 'Authorization: Bearer ***');
    assert.equal(counter.masked, 1);
});

test('adapters enforce findings/programs completeness, nested identity, explicit behavior not_found, and null baseline counts', () => {
    assert.equal(baselineFindingCounts(null), null);
    assert.equal(baselineFindingCounts(undefined), null);
    assert.equal(baselineFindingCounts({ findings: [], count: 1 }), null);
    assert.equal(validateFindingsPageCompleteness({ findings: [], count: 1 }).complete, false);

    const pageOf500 = {
        findings: Array.from({ length: 500 }, (_, i) => makeFinding({ id: String(i + 1) })),
        count: 500,
    };
    assert.deepEqual(validateFindingsPageCompleteness(pageOf500), { complete: false, reason: 'page_limit_reached', ids: [] });
    assert.equal(baselineFindingCounts(pageOf500), null);

    const duplicateIds = {
        findings: [makeFinding({ id: '7' }), makeFinding({ id: '7' })],
        count: 2,
    };
    assert.equal(validateFindingsPageCompleteness(duplicateIds).complete, false);

    const completePage = {
        findings: [
            makeFinding({ id: '1', severity: 'high', status: 'open', count: 2 }),
            makeFinding({ id: '2', severity: 'medium', status: 'acknowledged', count: 5 }),
        ],
        count: 2,
    };
    assert.deepEqual(validateFindingsPageCompleteness(completePage), { complete: true, reason: null, ids: ['1', '2'] });
    const counts = baselineFindingCounts(completePage);
    assert.equal(counts.total, 2);
    assert.equal(counts.open, 1);
    assert.equal(counts.acknowledged, 1);
    assert.deepEqual(counts.byId, { '1': 2, '2': 5 });

    assert.equal(validateProgramsCompleteness({ programs: [{ key: 'a' }], total: 2 }).complete, false);
    assert.equal(validateProgramsCompleteness({ programs: [{ key: 'a' }], total: 1 }).complete, true);
    assert.equal(adaptProgramsList({ agent: AGENT, programs: [{ key: 'a' }], total: 1 }).complete, true);

    const withheldFinding = makeFinding({ exePath: null, exeSha256: null });
    withheldFinding.program.exe.pathWithheld = true;
    withheldFinding.program.exe.deleted = true;
    const identity = extractArtifactIdentity(withheldFinding);
    assert.equal(identity.exe.pathWithheld, true);
    assert.equal(identity.exe.deleted, true);
    assert.equal(identity.script.sha256, SHA_A);

    assert.deepEqual(adaptBehaviorProfile({ code: 'not_found', message: 'missing' }), { state: 'not_found', profile: null, episode: null });
    assert.deepEqual(adaptBehaviorProfile({ profile: null }), { state: 'not_found', profile: null, episode: null });
    assert.equal(adaptBehaviorProfile({ profile: { agent: AGENT, revision: 2, mode: 'shadow' } }).state, 'ok');

    assert.equal(adaptStatus(makeStatus()).stream.connected, true);
    assert.equal(adaptAgents({ agents: [{ agent: AGENT, monitoring: { enabled: true }, mode: 'strict', exceptions: [], r6Enabled: true, scanPrivateHome: false, learning: { state: 'normal', until: null, reason: '' } }] })[0].monitoring.enabled, true);
    assert.equal(adaptSettings({ settings: { learningWindowHours: 24, relearnMinutes: 60, knownBad: [] } }).relearnMinutes, 60);
    assert.equal(adaptFindingDetail({ finding: makeFinding({ id: '99' }) }).id, '99');
    assert.equal(adaptFindingsList(completePage).complete, true);
    assert.equal(adaptStreamRecord({ t: 'hello', e: 'e1', s: 0, at: 100, holders: [SELF] }).type, 'hello');
});

test('verifier rejects untrusted live evidence, moving pages, missing IDs, detail mismatches, and equal-timestamp ambiguity', () => {
    const baseInput = () => ({
        scenario: 'r2-temp-script',
        mode: 'live',
        trustLevel: 'driver-signed',
        agent: AGENT,
        launch: {
            launched: true,
            released: true,
            actualLaunchAt: 2_000,
            expectedKey: `${AGENT}|exe=sha256:${SHA_SH}|script=sha256:${SHA_A}`,
            expectedSha256: SHA_A,
            identity: { pid: 100, start: 1000, gen: 1, owner: { kind: 'agent', agent: AGENT, instance: 'inst-1', enableGeneration: 1 } },
        },
        observation: { observed: true, inputsComplete: true },
        evaluation: { eligible: true, predicate: 'rule_record_match' },
        cleanup: { verified: true, remainingDescendants: 0, dirsRemoved: true },
        baseline: {
            status: makeStatus({ now: 1_500, seq: 5 }),
            findings: { findings: [makeFinding({ id: '1', rule: 'R1', dedupeKey: 'old', firstAt: 1_000, lastAt: 1_000 })], count: 1 },
            monitorIdentity: { processId: 42, startedAt: 100 },
            stream: { epoch: 'e1', seq: 5 },
        },
        post: {
            status: makeStatus({ now: 3_000, seq: 10 }),
            findings: {
                findings: [
                    makeFinding({ id: '1', rule: 'R1', dedupeKey: 'old', firstAt: 1_000, lastAt: 1_000 }),
                    makeFinding({ id: '2', rule: 'R2', dedupeKey: `${AGENT}|exe=sha256:${SHA_SH}|script=sha256:${SHA_A}`, firstAt: 2_100, lastAt: 2_100 }),
                ],
                count: 2,
            },
            monitorIdentity: { processId: 42, startedAt: 100 },
            stream: { epoch: 'e1', seq: 10 },
        },
        trace: {
            epoch: 'e1',
            contiguous: true,
            launchSeq: 6,
            occurrences: [{ findingId: '2', pid: 100, start: 1000, gen: 1, scriptSha256: SHA_A, seq: 8, at: 2_100 }],
            evaluator: { completed: true, predicate: 'rule_record_match' },
        },
    });

    // Valid baseline live run succeeds.
    const ok = verifyRun(baseInput());
    assert.equal(ok.verdict, 'DETECTED');
    assert.equal(ok.assertionsPassed, true);
    assert.equal(ok.latencyMs, 100);

    // Unverified browser cannot settle live run.
    const untrusted = baseInput();
    untrusted.trustLevel = 'unverified-browser';
    assert.equal(verifyRun(untrusted).verdict, 'INCONCLUSIVE');

    // Moving-page 501st row (>= 500 findings) -> INCONCLUSIVE.
    const moving = baseInput();
    moving.post.findings = {
        findings: Array.from({ length: 500 }, (_, i) => makeFinding({ id: String(i + 1) })),
        count: 500,
    };
    const movingRes = verifyRun(moving);
    assert.equal(movingRes.verdict, 'INCONCLUSIVE');
    assert.ok(movingRes.gaps.includes('post_page_limit_reached'));

    // Missing existing baseline ID -> INCONCLUSIVE + conflict.
    const missingId = baseInput();
    missingId.post.findings = {
        findings: [makeFinding({ id: '2', rule: 'R2', dedupeKey: `${AGENT}|exe=sha256:${SHA_SH}|script=sha256:${SHA_A}`, firstAt: 2_100, lastAt: 2_100 })],
        count: 1,
    };
    const missingIdRes = verifyRun(missingId);
    assert.equal(missingIdRes.verdict, 'INCONCLUSIVE');
    assert.ok(missingIdRes.conflicts.includes('missing_baseline_finding_id:1'));

    // Detail mismatch -> INCONCLUSIVE + conflict.
    const detailMismatch = baseInput();
    detailMismatch.post.findingDetails = [makeFinding({ id: '2', rule: 'R2', severity: 'high', dedupeKey: `${AGENT}|exe=sha256:${SHA_SH}|script=sha256:${SHA_A}`, firstAt: 2_100, lastAt: 2_100 })];
    const detailRes = verifyRun(detailMismatch);
    assert.equal(detailRes.verdict, 'INCONCLUSIVE');
    assert.ok(detailRes.conflicts.includes('finding_detail_mismatch:2'));

    // Two scripts sharing /usr/bin/sh interpreter: wrong script sha256 cannot attribute.
    const wrongScript = baseInput();
    wrongScript.post.findings.findings[1] = makeFinding({
        id: '2',
        rule: 'R2',
        dedupeKey: `${AGENT}|exe=sha256:${SHA_SH}|script=sha256:${SHA_B}`,
        scriptSha256: SHA_B,
        firstAt: 2_100,
        lastAt: 2_100,
    });
    assert.equal(verifyRun(wrongScript).verdict, 'MISSED');

    // Pre-launch insertion cannot count as DETECTED.
    const preLaunch = baseInput();
    preLaunch.post.findings.findings[1].firstAt = 1_900;
    preLaunch.post.findings.findings[1].lastAt = 1_900;
    const preLaunchRes = verifyRun(preLaunch);
    assert.equal(preLaunchRes.verdict, 'MISSED');
    assert.equal(preLaunchRes.latencyMs, null);

    // Equal timestamp requires ordering proof.
    const equalTsNoProof = baseInput();
    equalTsNoProof.post.findings.findings[1].firstAt = 2_000;
    equalTsNoProof.trace.occurrences[0].seq = 5;
    equalTsNoProof.trace.launchSeq = 6;
    assert.equal(verifyRun(equalTsNoProof).verdict, 'INCONCLUSIVE');

    const equalTsWithProof = baseInput();
    equalTsWithProof.post.findings.findings[1].firstAt = 2_000;
    equalTsWithProof.trace.occurrences[0].seq = 7;
    equalTsWithProof.trace.launchSeq = 6;
    const equalOk = verifyRun(equalTsWithProof);
    assert.equal(equalOk.verdict, 'DETECTED');
    assert.equal(equalOk.latencyMs, 0);
});

test('verifier handles continuity, restarts without count change, change-and-restore edits, shared non-open repeats, and assertions', () => {
    const sharedKey = `${AGENT}|exe=sha256:${SHA_SH}|script=sha256:${SHA_A}`;
    const makeShared = () => ({
        scenario: 'r8-marker-repeat',
        mode: 'offline',
        agent: AGENT,
        launch: {
            launched: true,
            released: true,
            actualLaunchAt: 5_000,
            expectedKey: sharedKey,
            expectedSha256: SHA_A,
            identity: { pid: 202, start: 2020, gen: 1, owner: { kind: 'agent', agent: AGENT, instance: 'inst-2', enableGeneration: 1 } },
        },
        cleanup: { verified: true, remainingDescendants: 0, dirsRemoved: true },
        baseline: {
            status: makeStatus({ now: 4_500, seq: 10 }),
            findings: {
                findings: [makeFinding({
                    id: '10',
                    rule: 'R8',
                    severity: 'high',
                    status: 'acknowledged',
                    dedupeKey: sharedKey,
                    count: 1,
                    firstAt: 1_000,
                    lastAt: 1_000,
                    pid: 101,
                    start: 1010,
                    instance: 'inst-1',
                    scan: { state: 'matched', which: 'script', sha256: SHA_A, rulesVersion: 'forge-test:aaaa', cached: false },
                })],
                count: 1,
            },
            monitorIdentity: { processId: 77, startedAt: 100 },
            stream: { epoch: 'e1', seq: 10 },
        },
        post: {
            status: makeStatus({ now: 6_000, seq: 15 }),
            findings: {
                findings: [makeFinding({
                    id: '10',
                    rule: 'R8',
                    severity: 'high',
                    status: 'acknowledged',
                    dedupeKey: sharedKey,
                    count: 2,
                    firstAt: 1_000,
                    lastAt: 5_200,
                    pid: 101,
                    start: 1010,
                    instance: 'inst-1',
                    scan: { state: 'matched', which: 'script', sha256: SHA_A, rulesVersion: 'forge-test:aaaa', matches: [{ namespace: 'secmon_test', rule: 'secmon_test_marker' }], cached: true, evidence: { state: 'stored' } },
                })],
                count: 1,
            },
            monitorIdentity: { processId: 77, startedAt: 100 },
            stream: { epoch: 'e1', seq: 15 },
        },
        trace: {
            epoch: 'e1',
            contiguous: true,
            occurrences: [{ findingId: '10', programKey: sharedKey, pid: 202, start: 2020, gen: 1, scriptSha256: SHA_A, at: 5_200, scanAppliedAt: 5_200, scanRulesVersion: 'forge-test:aaaa', scanSha256: SHA_A, committedCount: 2, otherContributors: false, owner: { kind: 'agent', agent: AGENT, instance: 'inst-2', enableGeneration: 1 } }],
            evaluator: { completed: true },
        },
        assertions: { expectedCached: true, requireRetainedCopy: true },
    });

    const fromEnvelope = (fixture, target) => {
        const envelope = {
            baseline: { ...fixture.baseline, status: fixture.baseline.status.status, epoch: 'e1' },
            observations: { target, postStatus: fixture.post.status.status, findings: fixture.post.findings,
                monitorIdentity: fixture.post.monitorIdentity, streamContinuity: { contiguous: true, gaps: [] },
                occurrences: fixture.trace.occurrences, evaluator: fixture.trace.evaluator },
            interval: { epoch: 'e1', startSeq: 10, endSeq: 15, contiguous: true },
            completeness: { streamContiguous: true, monitorStable: true, policyVerified: true },
        };
        const adapted = adaptEvidenceEnvelopeForVerifier(envelope);
        return verifyRun({ ...adapted, scenario: fixture.scenario, mode: 'offline', agent: AGENT,
            launch: { ...adapted.launch, launched: true, actualLaunchAt: 5000, expectedSha256: SHA_A }, cleanup: fixture.cleanup });
    };
    const signedFixture = makeShared();
    assert.equal(fromEnvelope(signedFixture, { expectedKey: sharedKey, identity: signedFixture.launch.identity }).verdict, 'DETECTED');
    assert.equal(fromEnvelope(signedFixture, { identity: signedFixture.launch.identity }).verdict, 'INCONCLUSIVE');
    assert.equal(fromEnvelope(signedFixture, { expectedKey: sharedKey, identity: { pid: 202, start: 2020, gen: 1 } }).verdict, 'INCONCLUSIVE');

    // Non-open repeat retaining first owner/program succeeds with independent linkage.
    const sharedOk = verifyRun(makeShared());
    assert.equal(sharedOk.verdict, 'DETECTED');
    assert.equal(sharedOk.assertionsPassed, true);
    assert.equal(sharedOk.latencyMs, 200);

    for (const [field, value] of [['at', 4_999], ['programKey', undefined], ['owner', undefined], ['scriptSha256', undefined], ['committedCount', 1], ['otherContributors', undefined]]) {
        const incomplete = makeShared();
        incomplete.trace.occurrences[0][field] = value;
        assert.equal(verifyRun(incomplete).verdict, 'INCONCLUSIVE', field);
    }

    const staleCacheApplication = makeShared();
    staleCacheApplication.trace.occurrences[0].scanRulesVersion = 'old';
    assert.equal(verifyRun(staleCacheApplication).assertionsPassed, false);

    // Count-only repeat (lastAt did not advance) -> INCONCLUSIVE.
    const countOnly = makeShared();
    countOnly.post.findings.findings[0].lastAt = 1_000;
    assert.equal(verifyRun(countOnly).verdict, 'INCONCLUSIVE');

    // Concurrent writer or missing independent occurrence -> INCONCLUSIVE.
    const concurrent = makeShared();
    concurrent.trace.concurrentWriter = true;
    assert.equal(verifyRun(concurrent).verdict, 'INCONCLUSIVE');

    const noOcc = makeShared();
    noOcc.trace.occurrences = [];
    assert.equal(verifyRun(noOcc).verdict, 'INCONCLUSIVE');

    // Unrelated count change WITHOUT Monitor restart -> warning only, still DETECTED.
    const unrelatedWarn = makeShared();
    unrelatedWarn.post.findings.findings.push(makeFinding({ id: '99', agent: 'Other/agent', rule: 'R1', dedupeKey: 'other', firstAt: 5_100, lastAt: 5_100 }));
    unrelatedWarn.post.findings.count = 2;
    const warnRes = verifyRun(unrelatedWarn);
    assert.equal(warnRes.verdict, 'DETECTED');
    assert.ok(warnRes.warnings.includes('unrelated_count_changed'));

    // Monitor restart WITH same epoch and ZERO unrelated count change -> INCONCLUSIVE.
    const restarted = makeShared();
    restarted.post.monitorIdentity = { processId: 88, startedAt: 5_050 };
    const restartRes = verifyRun(restarted);
    assert.equal(restartRes.verdict, 'INCONCLUSIVE');
    assert.ok(restartRes.gaps.includes('monitor_restarted'));

    // Intervening change-and-restore settings edit -> INCONCLUSIVE even if snapshots match.
    const edited = makeShared();
    edited.trace.settingsEdits = [{ at: 5_010, field: 'relearnMinutes', from: 60, to: 1 }, { at: 5_020, field: 'relearnMinutes', from: 1, to: 60 }];
    const editedRes = verifyRun(edited);
    assert.equal(editedRes.verdict, 'INCONCLUSIVE');
    assert.ok(editedRes.gaps.includes('intervening_settings_edit'));

    // Wrong severity, missing retained copy, wrong cached flag, or incomplete cleanup keeps DETECTED but assertionsPassed=false.
    const wrongSeverity = makeShared();
    wrongSeverity.post.findings.findings[0].severity = 'medium';
    const sevRes = verifyRun(wrongSeverity);
    assert.equal(sevRes.verdict, 'DETECTED');
    assert.equal(sevRes.assertionsPassed, false);

    const wrongCached = makeShared();
    wrongCached.post.findings.findings[0].scan.cached = false;
    const cachedRes = verifyRun(wrongCached);
    assert.equal(cachedRes.verdict, 'DETECTED');
    assert.equal(cachedRes.assertionsPassed, false);

    const missingCopy = makeShared();
    missingCopy.post.findings.findings[0].scan.evidence = { state: 'not-kept' };
    const copyRes = verifyRun(missingCopy);
    assert.equal(copyRes.verdict, 'DETECTED');
    assert.equal(copyRes.assertionsPassed, false);

    const dirtyCleanup = makeShared();
    dirtyCleanup.cleanup = { verified: false, remainingDescendants: 1, dirsRemoved: false };
    const dirtyRes = verifyRun(dirtyCleanup);
    assert.equal(dirtyRes.verdict, 'DETECTED');
    assert.equal(dirtyRes.assertionsPassed, false);
});

test('verifier quiet controls require observation/evaluator completion, and summarizeSuite separates offline/live/optional', () => {
    const makeControl = () => ({
        scenario: 'r8-clean-control',
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, released: true, actualLaunchAt: 1_000, expectedSha256: SHA_A },
        cleanup: { verified: true, remainingDescendants: 0, dirsRemoved: true },
        observation: { observed: true, inputsComplete: true },
        evaluation: { eligible: true, predicate: 'scanner_scan_clean' },
        baseline: { status: makeStatus({ now: 900, seq: 1 }), findings: { findings: [], count: 0 }, monitorIdentity: { processId: 1, startedAt: 1 }, stream: { epoch: 'e1', seq: 1 } },
        post: { status: makeStatus({ now: 2_000, seq: 4 }), findings: { findings: [], count: 0 }, monitorIdentity: { processId: 1, startedAt: 1 }, stream: { epoch: 'e1', seq: 4 } },
        trace: {
            epoch: 'e1',
            contiguous: true,
            evaluator: { completed: true, predicate: 'scanner_scan_clean', scan: { state: 'clean', which: 'script', sha256: SHA_A, rulesVersion: 'forge-test:aaaa' } },
        },
        assertions: { expectedSha256: SHA_A },
    });

    const controlOk = verifyRun(makeControl());
    assert.equal(controlOk.verdict, 'CONTROL_CONFIRMED');
    assert.equal(controlOk.assertionsPassed, true);
    assert.equal(controlOk.latencyMs, null);

    // Silent observation window / unsampled child -> INCONCLUSIVE.
    const silent = makeControl();
    silent.observation.observed = false;
    assert.equal(verifyRun(silent).verdict, 'INCONCLUSIVE');

    // Suite totals keep offline, live, and optional separate.
    const livePass = verifyRun({
        ...makeControl(),
        mode: 'live',
        trustLevel: 'driver-signed',
    });
    const optionalFail = verifyRun({
        ...makeControl(),
        scenario: 'behavior-anomaly',
        mode: 'live',
        trustLevel: 'driver-signed',
        optional: true,
        prerequisites: { met: false, reason: 'profile_not_ready' },
    });
    assert.equal(optionalFail.verdict, 'NOT_RUN');

    assert.equal(summarizeSuite([controlOk]).passed, false);
    assert.equal(summarizeSuite([controlOk], { expectedRequiredCount: 2 }).passed, false);
    assert.equal(summarizeSuite([controlOk, null], { expectedRequiredCount: 2 }).passed, false);
    const summary = summarizeSuite([controlOk, livePass, optionalFail], { expectedRequiredCount: 2 });
    assert.equal(summary.passed, true);
    assert.equal(summary.offline.total, 1);
    assert.equal(summary.offline.passed, 1);
    assert.equal(summary.live.total, 1);
    assert.equal(summary.live.passed, 1);
    assert.equal(summary.optional.total, 1);
    assert.equal(summary.optional.failed, 1);

    const summaryWithFailedRequired = summarizeSuite([controlOk, verifyRun({ ...makeControl(), observation: { observed: false } })], { expectedRequiredCount: 2 });
    assert.equal(summaryWithFailedRequired.passed, false);
    assert.equal(summaryWithFailedRequired.offline.failed, 1);
    assert.deepEqual(VERDICTS, ['NOT_RUN', 'ERROR', 'CANCELLED', 'INCONCLUSIVE', 'DETECTED', 'MISSED', 'CONTROL_CONFIRMED', 'UNEXPECTED_FINDING']);
});

test('policyCompare derives expected policy lists and rejects stale acks, notApplied, diskUnsupported, and foreign audits', () => {
    const agents = [
        { agent: 'Repo/b', monitoring: { enabled: false }, scanPrivateHome: true },
        { agent: 'Repo/a', monitoring: { enabled: false }, scanPrivateHome: false },
        { agent: 'Repo/c', monitoring: { enabled: true }, scanPrivateHome: true },
    ];
    const settings = {
        resourceAlerts: {
            cpu: { enabled: true, threshold: 80, sustainSeconds: 60, severity: 'high' },
            memory: { enabled: false, threshold: 1024, sustainSeconds: 60, severity: 'high' },
            diskIo: { enabled: true, threshold: 50, sustainSeconds: 60, severity: 'high' },
            diskWritten: { enabled: false, threshold: 10240, severity: 'high' },
            diskFootprint: { enabled: false, threshold: 10240, severity: 'high' },
            runtime: { enabled: false, threshold: 1440, severity: 'medium' },
        },
    };
    const derived = deriveExpectedPolicy({ agents, settings });
    assert.deepEqual(derived, {
        off: ['Repo/a', 'Repo/b'],
        scanPrivateHome: ['Repo/b', 'Repo/c'],
        diskMetrics: ['io'],
    });

    const statusRev5 = makeStatus();
    statusRev5.status.policy.revision = 5;
    const okCheck = verifyEffectivePolicy({
        agents,
        settings,
        routerHello: { policy: { revision: 5, off: ['Repo/b', 'Repo/a'], scanPrivateHome: ['Repo/c', 'Repo/b'], diskMetrics: ['io'] } },
        monitorStatus: statusRev5,
        monitorAck: { revision: 5, beforeRevision: 4, sentAt: 1000, ackedAt: 1050, notApplied: false, error: null, diskUnsupported: false },
        routerAudit: [{ action: 'workspace_processes_policy_set', callerAgentId: SELF, revision: 5 }],
    });
    assert.equal(okCheck.ok, true);

    // Omitted diskMetrics in hello treated as [] (passes when none enabled, fails when io is enabled).
    const omittedDiskNoAlerts = verifyEffectivePolicy({
        agents,
        settings: { resourceAlerts: { diskIo: { enabled: false }, diskWritten: { enabled: false }, diskFootprint: { enabled: false } } },
        routerHello: { policy: { revision: 5, off: ['Repo/a', 'Repo/b'], scanPrivateHome: ['Repo/b', 'Repo/c'] } },
        monitorAck: { revision: 5, sentAt: 1000, ackedAt: 1050 },
        routerAudit: { action: 'workspace_processes_policy_set', callerAgentId: SELF, revision: 5 },
    });
    assert.equal(omittedDiskNoAlerts.ok, true);
    assert.deepEqual(omittedDiskNoAlerts.observedHello.diskMetrics, []);

    const omittedDiskWithAlerts = verifyEffectivePolicy({
        agents,
        settings,
        routerHello: { policy: { revision: 5, off: ['Repo/a', 'Repo/b'], scanPrivateHome: ['Repo/b', 'Repo/c'] } },
        monitorAck: { revision: 5, sentAt: 1000, ackedAt: 1050 },
        routerAudit: { action: 'workspace_processes_policy_set', callerAgentId: SELF, revision: 5 },
    });
    assert.equal(omittedDiskWithAlerts.ok, false);
    assert.equal(omittedDiskWithAlerts.checks.listsMatch, false);

    // Rejects stale ack, notApplied, diskUnsupported, foreign callerAgentId.
    const staleAck = verifyEffectivePolicy({
        agents,
        settings,
        routerHello: { policy: { revision: 5, off: ['Repo/a', 'Repo/b'], scanPrivateHome: ['Repo/b', 'Repo/c'], diskMetrics: ['io'] } },
        monitorAck: { revision: 5, stale: true, sentAt: 1000, ackedAt: 1050 },
        routerAudit: { callerAgentId: SELF, revision: 5 },
    });
    assert.equal(staleAck.ok, false);
    assert.ok(staleAck.errors.includes('stale_monitor_ack'));

    const notApplied = verifyEffectivePolicy({
        agents,
        settings,
        routerHello: { policy: { revision: 5, off: ['Repo/a', 'Repo/b'], scanPrivateHome: ['Repo/b', 'Repo/c'], diskMetrics: ['io'] } },
        monitorStatus: { status: { policy: { revision: 5, notApplied: true, diskUnsupported: true, error: 'policy_revision_exhausted' } } },
        monitorAck: { revision: 5, sentAt: 1000, ackedAt: 1050, notApplied: true, diskUnsupported: true },
        routerAudit: { callerAgentId: 'Other/foreignAgent', revision: 5 },
    });
    assert.equal(notApplied.ok, false);
    assert.equal(notApplied.checks.freshAck, false);
    assert.equal(notApplied.checks.auditMatch, false);
});

test('verifier enforces scanner health/which/defaults, 50-gap wraparound, shared script SHA-256, and behavior settingsEdits', () => {
    const freshKey = `${AGENT}|exe=sha256:${SHA_SH}|script=sha256:${SHA_A}`;
    const makeFresh = () => ({
        scenario: 'r8-marker-fresh',
        mode: 'offline',
        agent: AGENT,
        launch: {
            launched: true,
            released: true,
            actualLaunchAt: 1_000,
            expectedKey: freshKey,
            expectedSha256: SHA_A,
            identity: { pid: 100, start: 1000, gen: 1, owner: { kind: 'agent', agent: AGENT, instance: 'inst-1', enableGeneration: 1 } },
        },
        cleanup: { verified: true, remainingDescendants: 0, dirsRemoved: true },
        baseline: {
            status: makeStatus({ now: 900, seq: 1 }),
            findings: { findings: [], count: 0 },
            monitorIdentity: { processId: 1, startedAt: 1 },
            stream: { epoch: 'e1', seq: 1 },
        },
        post: {
            status: makeStatus({ now: 2_500, seq: 8 }),
            findings: {
                findings: [makeFinding({
                    id: '200',
                    rule: 'R8',
                    severity: 'high',
                    dedupeKey: freshKey,
                    firstAt: 2_000,
                    lastAt: 2_000,
                    scan: { state: 'matched', which: 'script', sha256: SHA_A, rulesVersion: 'forge-test:aaaa', matches: [{ namespace: 'secmon_test', rule: 'secmon_test_marker' }], scannedAt: 2_000, cached: false, evidence: { state: 'stored' } },
                })],
                count: 1,
            },
            monitorIdentity: { processId: 1, startedAt: 1 },
            stream: { epoch: 'e1', seq: 8 },
        },
        trace: {
            epoch: 'e1',
            contiguous: true,
            occurrences: [{ findingId: '200', programKey: freshKey, pid: 100, start: 1000, gen: 1, scriptSha256: SHA_A, at: 2_000 }],
            evaluator: { completed: true },
        },
    });

    // H1: Defaults expectedCached=false and requireRetainedCopy=true for r8-marker-fresh even when assertions is omitted.
    const okFresh = verifyRun(makeFresh());
    assert.equal(okFresh.verdict, 'DETECTED');
    assert.equal(okFresh.assertionsPassed, true);

    const wrongCachedDefault = makeFresh();
    wrongCachedDefault.post.findings.findings[0].scan.cached = true;
    assert.equal(verifyRun(wrongCachedDefault).assertionsPassed, false);

    const missingRetainedDefault = makeFresh();
    missingRetainedDefault.post.findings.findings[0].scan.evidence = { state: 'omitted' };
    assert.equal(verifyRun(missingRetainedDefault).assertionsPassed, false);

    const beforeLaunchScan = makeFresh();
    beforeLaunchScan.post.findings.findings[0].scan.scannedAt = 999;
    assert.equal(verifyRun(beforeLaunchScan).assertionsPassed, false);
    const wrongMarker = makeFresh();
    wrongMarker.post.findings.findings[0].scan.matches[0].rule = 'other_rule';
    assert.equal(verifyRun(wrongMarker).assertionsPassed, false);
    const staleRules = makeFresh();
    staleRules.post.findings.findings[0].scan.rulesVersion = 'old';
    assert.equal(verifyRun(staleRules).assertionsPassed, false);

    // H1: Scanner state, queued/inFlight, and scan.which are verified.
    const badScanner = makeFresh();
    badScanner.post.status.status.scanner = { state: 'degraded', queued: 1, inFlight: 1, ruleSetVersion: 'forge-test:aaaa' };
    assert.equal(verifyRun(badScanner).assertionsPassed, false);

    const wrongWhich = makeFresh();
    wrongWhich.post.findings.findings[0].scan.which = 'exe';
    assert.equal(verifyRun(wrongWhich).assertionsPassed, false);

    // H1: Default expectedCached=true on r8-marker-repeat even without assertions override.
    const repeatRes = verifyRun({
        ...makeFresh(),
        scenario: 'r8-marker-repeat',
    });
    assert.equal(repeatRes.assertionsPassed, false);

    // H1: 50-entry coverage.gaps ring buffer wraparound still triggers INCONCLUSIVE.
    const wrapBaseGaps = Array.from({ length: 50 }, (_, idx) => ({ from: idx * 10, to: idx * 10 + 1, reason: 'g' }));
    const wrapPostGaps = [...wrapBaseGaps.slice(1), { from: 500, to: 501, reason: 'g' }];
    const wrapRes = verifyRun({
        ...makeFresh(),
        baseline: { ...makeFresh().baseline, status: makeStatus({ now: 900, seq: 1, gaps: wrapBaseGaps }) },
        post: { ...makeFresh().post, status: makeStatus({ now: 2_500, seq: 8, gaps: wrapPostGaps }) },
    });
    assert.equal(wrapRes.verdict, 'INCONCLUSIVE');
    assert.ok(wrapRes.gaps.includes('coverage_gap_recorded'));

    // M5: Shared-key script scenario missing script.sha256 -> INCONCLUSIVE.
    const sharedMissingSha = makeFresh();
    sharedMissingSha.scenario = 'r8-marker-repeat';
    sharedMissingSha.post.findings.findings[0] = makeFinding({
        id: '201',
        rule: 'R8',
        severity: 'high',
        dedupeKey: freshKey,
        firstAt: 2_000,
        lastAt: 2_000,
        scriptSha256: null,
        scan: { state: 'matched', which: 'script', sha256: null, rulesVersion: 'forge-test:aaaa', matches: [{ namespace: 'secmon_test', rule: 'secmon_test_marker' }], cached: true, evidence: { state: 'stored' } },
    });
    const missingShaRes = verifyRun(sharedMissingSha);
    assert.equal(missingShaRes.verdict, 'INCONCLUSIVE');
    assert.ok(missingShaRes.gaps.includes('missing_script_sha256'));

    // M5: behavior-anomaly no longer exempt from intervening trace.settingsEdits.
    const behEdited = verifyRun({
        scenario: 'behavior-anomaly',
        mode: 'offline',
        agent: AGENT,
        launch: { launched: true, released: true, actualLaunchAt: 1_000 },
        baseline: { status: makeStatus({ now: 900, seq: 1 }), findings: { findings: [], count: 0 }, monitorIdentity: { processId: 1, startedAt: 1 }, stream: { epoch: 'e1', seq: 1 } },
        post: { status: makeStatus({ now: 2_000, seq: 5 }), findings: { findings: [], count: 0 }, monitorIdentity: { processId: 1, startedAt: 1 }, stream: { epoch: 'e1', seq: 5 } },
        trace: {
            epoch: 'e1',
            contiguous: true,
            settingsEdits: [{ at: 1500, field: 'relearnMinutes', from: 60, to: 1 }],
            evaluator: { completed: true },
        },
    });
    assert.equal(behEdited.verdict, 'INCONCLUSIVE');
    assert.ok(behEdited.gaps.includes('intervening_settings_edit'));
});

test('known-program control cannot pass without explicit observation, eligibility, and exact seed', () => {
    const input = {
        scenario: 'r5-known-control', mode: 'offline', agent: AGENT,
        launch: { launched: true, released: true, actualLaunchAt: 1000, expectedKey: 'seed', expectedSha256: SHA_A },
        baseline: { status: makeStatus({ now: 900, seq: 1 }), findings: { findings: [], count: 0 }, programs: { programs: [], total: 0 }, monitorIdentity: { processId: 1, startedAt: 1 }, stream: { epoch: 'e1', seq: 1 } },
        post: { status: makeStatus({ now: 2000, seq: 4 }), findings: { findings: [], count: 0 }, monitorIdentity: { processId: 1, startedAt: 1 }, stream: { epoch: 'e1', seq: 4 } },
        trace: { epoch: 'e1', contiguous: true },
    };
    assert.equal(verifyRun(input).verdict, 'INCONCLUSIVE');
    input.observation = { observed: true, inputsComplete: true };
    input.evaluation = { eligible: true, predicate: 'baseline_decision' };
    input.trace.evaluator = { completed: true, predicate: 'baseline_decision', key: 'seed', decision: 'known' };
    assert.equal(verifyRun(input).verdict, 'INCONCLUSIVE');
    input.baseline.programs = { programs: [{ key: 'seed', scriptSha256: SHA_A }], total: 1 };
    assert.equal(verifyRun(input).verdict, 'CONTROL_CONFIRMED');
    const env = {
        baseline: { ...input.baseline, status: input.baseline.status.status, epoch: 'e1' },
        observations: { target: { expectedKey: 'seed' }, postStatus: input.post.status.status,
            findings: input.post.findings, monitorIdentity: input.post.monitorIdentity,
            streamContinuity: { contiguous: true, gaps: [] }, observation: input.observation,
            evaluation: input.evaluation, evaluator: input.trace.evaluator },
        interval: { epoch: 'e1', startSeq: 1, endSeq: 4, contiguous: true },
        completeness: { streamContiguous: true, monitorStable: true, policyVerified: true },
    };
    const adapted = adaptEvidenceEnvelopeForVerifier(env);
    const run = (a) => verifyRun({ ...a, scenario: input.scenario, mode: 'offline', agent: AGENT,
        launch: { ...a.launch, launched: true, actualLaunchAt: 1000, expectedSha256: SHA_A } });
    assert.equal(run(adapted).verdict, 'CONTROL_CONFIRMED');
    delete env.observations.target.expectedKey;
    assert.equal(run(adaptEvidenceEnvelopeForVerifier(env)).verdict, 'INCONCLUSIVE');
});
