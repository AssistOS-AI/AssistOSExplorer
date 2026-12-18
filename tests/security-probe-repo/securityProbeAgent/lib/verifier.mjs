import {
    adaptBehaviorProfile,
    adaptFindingDetail,
    adaptFindingsList,
    adaptProgramsList,
    adaptSettings,
    adaptStatus,
    baselineFindingCounts,
} from './adapters.mjs';
import { COMPLETION_PREDICATES, getScenario } from './catalog.mjs';
import { fail } from './errors.mjs';

export const VERDICTS = Object.freeze([
    'NOT_RUN',
    'ERROR',
    'CANCELLED',
    'INCONCLUSIVE',
    'DETECTED',
    'MISSED',
    'CONTROL_CONFIRMED',
    'UNEXPECTED_FINDING',
]);

function isPlain(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveScenario(scenarioInput) {
    if (typeof scenarioInput === 'string') {
        return getScenario(scenarioInput);
    }
    if (!isPlain(scenarioInput)) {
        throw fail('invalid_catalog', 'Scenario must be a scenario id or scenario descriptor.');
    }
    if (!scenarioInput.completionPredicate || !Object.hasOwn(COMPLETION_PREDICATES, scenarioInput.completionPredicate)) {
        throw fail('invalid_catalog', `Scenario ${String(scenarioInput.id || 'unknown')} has undefined or unregistered completionPredicate.`);
    }
    return scenarioInput;
}

function assertFindingDetailConsistency(findings, detailsInput, conflicts) {
    if (!detailsInput) return;
    const byId = new Map(findings.map((item) => [item.id, item]));
    const detailList = Array.isArray(detailsInput)
        ? detailsInput
        : (isPlain(detailsInput) ? Object.values(detailsInput) : []);
    for (const raw of detailList) {
        const detail = adaptFindingDetail(raw);
        if (!detail || !detail.id) {
            conflicts.push('invalid_finding_detail');
            continue;
        }
        const summary = byId.get(detail.id);
        if (!summary) {
            conflicts.push(`detail_missing_in_list:${detail.id}`);
            continue;
        }
        if (
            summary.agent !== detail.agent
            || summary.rule !== detail.rule
            || summary.dedupeKey !== detail.dedupeKey
            || summary.severity !== detail.severity
            || summary.status !== detail.status
            || summary.count !== detail.count
            || summary.firstAt !== detail.firstAt
            || summary.lastAt !== detail.lastAt
        ) {
            conflicts.push(`finding_detail_mismatch:${detail.id}`);
        }
    }
}

function sameOwnerField(expected, actual, key) {
    if (expected?.[key] === undefined || expected?.[key] === null) return true;
    return actual?.[key] === expected[key];
}

function matchesOwnerIdentity(finding, expectedOwner) {
    if (!expectedOwner) return true;
    const actual = finding?.owner;
    if (!actual) return false;
    return (
        sameOwnerField(expectedOwner, actual, 'kind')
        && sameOwnerField(expectedOwner, actual, 'agent')
        && sameOwnerField(expectedOwner, actual, 'instance')
        && sameOwnerField(expectedOwner, actual, 'enableGeneration')
    );
}

function matchesProcessIdentity(finding, identity) {
    if (!identity) return true;
    const prog = finding?.program;
    if (!prog) return false;
    if (Number.isSafeInteger(identity.pid) && prog.pid !== identity.pid) return false;
    if (Number.isSafeInteger(identity.start) && prog.start !== identity.start) return false;
    if (Number.isSafeInteger(identity.gen) && prog.gen !== identity.gen) return false;
    return true;
}

function hasEqualTimestampProof(trace, candidateSeq, launchSeq) {
    if (trace?.clockOrderProof === true || trace?.clockOrderProof?.atOrAfterLaunch === true) return true;
    if (Number.isSafeInteger(candidateSeq) && Number.isSafeInteger(launchSeq) && candidateSeq > launchSeq) return true;
    return false;
}

function selectOccurrenceForRun(occurrences, { candidate, expectedKey, identity, expectedSha256 }) {
    const list = Array.isArray(occurrences) ? occurrences : [];
    for (const occ of list) {
        if (!isPlain(occ)) continue;
        if (occ.findingId !== undefined && String(occ.findingId) !== candidate.id) continue;
        if (expectedKey && occ.programKey && occ.programKey !== expectedKey) continue;
        if (identity) {
            if (Number.isSafeInteger(identity.pid) && occ.pid !== identity.pid) continue;
            if (Number.isSafeInteger(identity.start) && occ.start !== identity.start) continue;
            if (Number.isSafeInteger(identity.gen) && occ.gen !== identity.gen) continue;
            if (identity.owner && occ.owner && !matchesOwnerIdentity({ owner: occ.owner }, identity.owner)) continue;
        }
        if (expectedSha256) {
            const occSha = occ.scriptSha256 || occ.exeSha256 || occ.sha256 || null;
            if (occSha && occSha !== expectedSha256) continue;
        }
        return occ;
    }
    return null;
}

function isPositiveMinuteStreak(minutes, metric) {
    if (!Array.isArray(minutes) || minutes.length < 3) return false;
    let streak = 0;
    let lastAt = null;
    for (const m of minutes) {
        if (!isPlain(m) || m.valid === false || !Number.isFinite(m.at)) {
            streak = 0;
            lastAt = null;
            continue;
        }
        const value = metric ? m.values?.[metric] : m.value;
        const upper = metric ? (m.upper ?? m.metrics?.[metric]?.upper) : m.upper;
        if (!Number.isFinite(value) || !Number.isFinite(upper)) {
            streak = 0;
            lastAt = m.at;
            continue;
        }
        const contiguous = lastAt === null || m.at === lastAt + 60_000;
        if (!contiguous) streak = 0;
        if (value > upper) streak += 1;
        else streak = 0;
        lastAt = m.at;
        if (streak >= 3) return true;
    }
    return false;
}

function makeAssertion(name, passed, expected, actual, message = null) {
    return { name, passed: Boolean(passed), expected, actual, ...(message ? { message } : {}) };
}

function evaluateCompletionAssertions({
    scenario,
    verdict,
    attributedFinding,
    matchedEpisode,
    matchedOccurrence,
    launch,
    expectedRule,
    expectedSeverity,
    expectedSha256,
    expectedCached,
    requireRetainedCopy,
    assertionsConfig,
    postStatus,
    trace,
    cleanup,
}) {
    const assertions = [];
    const expectedWhich = scenario.artifactRole === 'script' ? 'script' : 'exe';

    if (verdict === 'DETECTED' && attributedFinding) {
        if (expectedSeverity) {
            assertions.push(makeAssertion(
                'severity',
                attributedFinding.severity === expectedSeverity,
                expectedSeverity,
                attributedFinding.severity,
                attributedFinding.severity === expectedSeverity ? null : `Expected severity ${expectedSeverity}, got ${attributedFinding.severity}.`,
            ));
        }

        if (scenario.artifactRole === 'script' && expectedSha256) {
            const actualScriptSha = attributedFinding.identity?.script?.sha256 || attributedFinding.scan?.sha256 || null;
            assertions.push(makeAssertion('script_sha256', actualScriptSha === expectedSha256, expectedSha256, actualScriptSha));
        }

        if (scenario.completionPredicate === 'scanner_scan_matched') {
            const scan = attributedFinding.scan;
            const scanner = postStatus?.scanner || null;
            assertions.push(makeAssertion('scanner_state_ok', scanner?.state === 'ok', 'ok', scanner?.state ?? null));
            assertions.push(makeAssertion('scanner_queued_zero', scanner?.queued === 0, 0, scanner?.queued ?? null));
            assertions.push(makeAssertion('scanner_in_flight_zero', scanner?.inFlight === 0, 0, scanner?.inFlight ?? null));
            assertions.push(makeAssertion('scan_which', scan?.which === expectedWhich, expectedWhich, scan?.which ?? null));
            assertions.push(makeAssertion('scan_state', scan?.state === 'matched', 'matched', scan?.state ?? null));
            assertions.push(makeAssertion('scan_marker_rule', Array.isArray(scan?.matches) && scan.matches.some((rule) => rule?.rule === 'secmon_test_marker' && rule?.namespace === 'secmon_test'), 'secmon_test:secmon_test_marker', scan?.matches ?? null));
            assertions.push(makeAssertion('scan_expected_digest', typeof expectedSha256 === 'string' && expectedSha256.length > 0, 'expected digest', expectedSha256));
            if (expectedCached === false) {
                assertions.push(makeAssertion('scan_after_launch', Number.isFinite(scan?.scannedAt) && scan.scannedAt >= launch.actualLaunchAt, 'scan after launch', scan?.scannedAt ?? null));
            } else if (expectedCached === true) {
                assertions.push(makeAssertion('cache_application', Number.isFinite(matchedOccurrence?.scanAppliedAt) && matchedOccurrence.scanAppliedAt >= launch.actualLaunchAt && matchedOccurrence.scanRulesVersion === scan?.rulesVersion && matchedOccurrence.scanSha256 === expectedSha256, 'current cache application', matchedOccurrence?.scanAppliedAt ?? null));
            }
            assertions.push(makeAssertion(
                'scan_rules_version',
                typeof scanner?.ruleSetVersion === 'string' && scanner.ruleSetVersion.length > 0 && scan?.rulesVersion === scanner.ruleSetVersion,
                scanner?.ruleSetVersion ?? 'current rulesVersion required',
                scan?.rulesVersion ?? null,
            ));
            if (expectedSha256) {
                assertions.push(makeAssertion('scan_sha256', scan?.sha256 === expectedSha256, expectedSha256, scan?.sha256 ?? null));
            }
            if (expectedCached !== undefined) {
                assertions.push(makeAssertion('scan_cached', scan?.cached === expectedCached, expectedCached, scan?.cached ?? null));
            }
            if (requireRetainedCopy === true) {
                assertions.push(makeAssertion('retained_evidence_copy', scan?.evidence?.state === 'stored', 'stored', scan?.evidence?.state ?? null));
            }
        }

        if (scenario.completionPredicate === 'rule_record_match') {
            if (expectedRule === 'R1') {
                assertions.push(makeAssertion('exe_deleted', attributedFinding.identity?.exe?.deleted === true, true, attributedFinding.identity?.exe?.deleted ?? null));
            } else if (expectedRule === 'R2') {
                const expectedWhich = scenario.artifactRole === 'script' ? 'script' : 'exe';
                assertions.push(makeAssertion('r2_which', attributedFinding.facts?.which === expectedWhich, expectedWhich, attributedFinding.facts?.which ?? null));
            } else if (expectedRule === 'R4') {
                assertions.push(makeAssertion('r4_pipe_to_shell', attributedFinding.facts?.pipeToShell === true, true, attributedFinding.facts?.pipeToShell ?? null));
            } else if (expectedRule === 'memory-executable') {
                assertions.push(makeAssertion('exe_memory', attributedFinding.identity?.exe?.memory === true, true, attributedFinding.identity?.exe?.memory ?? null));
            } else if (expectedRule === 'cmdline-over-limit') {
                assertions.push(makeAssertion('over_limit_signal', attributedFinding.identity?.signals?.overLimit === true, true, attributedFinding.identity?.signals?.overLimit ?? null));
            }
        }

        if (scenario.completionPredicate === 'resource_alert_sustained') {
            const facts = attributedFinding.facts || {};
            if (assertionsConfig.expectedMetric) {
                assertions.push(makeAssertion('resource_metric', facts.metric === assertionsConfig.expectedMetric, assertionsConfig.expectedMetric, facts.metric ?? null));
            }
            if (Number.isFinite(facts.sustainSeconds)) {
                assertions.push(makeAssertion('resource_sustain', Number(facts.observedSeconds) >= facts.sustainSeconds, `>= ${facts.sustainSeconds}`, facts.observedSeconds ?? null));
            }
            if (assertionsConfig.expectedPartial !== undefined) {
                assertions.push(makeAssertion('resource_partial', facts.partial === assertionsConfig.expectedPartial, assertionsConfig.expectedPartial, facts.partial ?? null));
            }
        }

        if (scenario.completionPredicate === 'behavior_episode_observed' && matchedEpisode) {
            assertions.push(makeAssertion('behavior_episode_id', Boolean(matchedEpisode.episodeId), 'non-empty episodeId', matchedEpisode.episodeId ?? null));
            assertions.push(makeAssertion('behavior_profile_key', Boolean(matchedEpisode.profileKey), 'non-empty profileKey', matchedEpisode.profileKey ?? null));
        }

        if (isPlain(assertionsConfig.expectedFacts)) {
            for (const [key, val] of Object.entries(assertionsConfig.expectedFacts)) {
                assertions.push(makeAssertion(`fact_${key}`, attributedFinding.facts?.[key] === val, val, attributedFinding.facts?.[key] ?? null));
            }
        }
    }

    if (verdict === 'CONTROL_CONFIRMED') {
        if (scenario.completionPredicate === 'scanner_scan_clean') {
            const scan = trace?.evaluator?.scan || attributedFinding?.scan || null;
            const scanner = postStatus?.scanner || null;
            assertions.push(makeAssertion('scanner_state_ok', scanner?.state === 'ok', 'ok', scanner?.state ?? null));
            assertions.push(makeAssertion('scanner_queued_zero', scanner?.queued === 0, 0, scanner?.queued ?? null));
            assertions.push(makeAssertion('scanner_in_flight_zero', scanner?.inFlight === 0, 0, scanner?.inFlight ?? null));
            assertions.push(makeAssertion('scan_clean_which', scan?.which === expectedWhich, expectedWhich, scan?.which ?? null));
            assertions.push(makeAssertion('scan_clean_state', scan?.state === 'clean', 'clean', scan?.state ?? null));
            assertions.push(makeAssertion('scan_clean_expected_digest', typeof expectedSha256 === 'string' && expectedSha256.length > 0, 'expected digest', expectedSha256));
            if (expectedSha256) {
                assertions.push(makeAssertion('scan_clean_sha256', scan?.sha256 === expectedSha256, expectedSha256, scan?.sha256 ?? null));
            }
            assertions.push(makeAssertion('scan_clean_rules_version', typeof scanner?.ruleSetVersion === 'string' && scanner.ruleSetVersion.length > 0 && scan?.rulesVersion === scanner.ruleSetVersion, scanner?.ruleSetVersion ?? 'current rulesVersion required', scan?.rulesVersion ?? null));
        }
    }

    if (cleanup !== null) {
        const cleanupVerified = cleanup.verified === true && cleanup.pending !== true;
        assertions.push(makeAssertion('cleanup_verified', cleanupVerified, true, cleanupVerified));
    }

    return assertions;
}

export function verifyRun(input = {}) {
    const scenario = resolveScenario(input.scenario);
    const sourceMode = input.sourceMode || input.mode || 'offline';
    const trustLevel = input.trustLevel || (sourceMode === 'offline' ? 'offline-isolated' : 'unverified');
    const simulatedComponents = Array.isArray(input.simulatedComponents) ? [...input.simulatedComponents] : [];
    const targetAgent = input.agent ?? input.launch?.identity?.owner?.agent ?? null;
    const agentMode = input.agentMode || 'strict';
    const expectedOutcome = input.expectedOutcome || scenario.expectedOutcome;
    const expectedRule = input.expectedRule !== undefined ? input.expectedRule : scenario.expectedRule;
    const assertionsConfig = isPlain(input.assertions) ? input.assertions : {};
    const expectedSeverity = assertionsConfig.expectedSeverity !== undefined
        ? assertionsConfig.expectedSeverity
        : (scenario.expectedSeverityByMode?.[agentMode] ?? scenario.expectedSeverity ?? null);
    const expectedKey = assertionsConfig.expectedKey ?? input.launch?.expectedKey ?? null;
    const expectedSha256 = assertionsConfig.expectedSha256 ?? input.launch?.expectedSha256 ?? null;
    const expectedCached = assertionsConfig.expectedCached !== undefined
        ? assertionsConfig.expectedCached
        : (scenario.id === 'r8-marker-fresh' ? false : scenario.id === 'r8-marker-repeat' ? true : undefined);
    const requireRetainedCopy = assertionsConfig.requireRetainedCopy !== undefined
        ? assertionsConfig.requireRetainedCopy === true
        : scenario.id === 'r8-marker-fresh';
    const gaps = [];
    const warnings = [];
    const conflicts = [];

    const rawLaunch = isPlain(input.launch) ? input.launch : {};
    const launch = {
        status: rawLaunch.workerFailed || rawLaunch.error ? 'failed' : (rawLaunch.launched ? 'launched' : 'not_launched'),
        launched: rawLaunch.launched === true,
        released: rawLaunch.released !== false,
        actualLaunchAt: Number.isFinite(rawLaunch.actualLaunchAt) ? rawLaunch.actualLaunchAt : null,
        workReleasedAt: Number.isFinite(rawLaunch.workReleasedAt) ? rawLaunch.workReleasedAt : null,
        exitedAt: Number.isFinite(rawLaunch.exitedAt) ? rawLaunch.exitedAt : null,
        exitCode: Number.isSafeInteger(rawLaunch.exitCode) ? rawLaunch.exitCode : null,
        error: rawLaunch.error ?? null,
        stage: rawLaunch.stage ?? null,
        identity: isPlain(rawLaunch.identity) ? rawLaunch.identity : null,
    };

    const cleanup = isPlain(input.cleanup)
        ? {
            verified: input.cleanup.verified === true,
            pending: input.cleanup.pending === true,
            remainingDescendants: Number.isSafeInteger(input.cleanup.remainingDescendants) ? input.cleanup.remainingDescendants : null,
            dirsRemoved: typeof input.cleanup.dirsRemoved === 'boolean' ? input.cleanup.dirsRemoved : null,
            detail: input.cleanup.detail ?? null,
        }
        : null;

    const trace = isPlain(input.trace) ? input.trace : {};
    const baseStatus = input.baseline?.status ? adaptStatus(input.baseline.status) : null;
    const postStatus = input.post?.status ? adaptStatus(input.post.status) : null;
    const baseFindings = input.baseline?.findings ? adaptFindingsList(input.baseline.findings) : null;
    const postFindings = input.post?.findings ? adaptFindingsList(input.post.findings) : null;
    const baseCounts = baselineFindingCounts(input.baseline?.findings);
    const baseBehavior = input.baseline?.behavior ? adaptBehaviorProfile(input.baseline.behavior) : null;
    const postBehavior = input.post?.behavior ? adaptBehaviorProfile(input.post.behavior) : null;

    const observation = {
        observed: input.observation?.observed === true,
        inputsComplete: input.observation?.inputsComplete === true,
        streamContiguous: trace.contiguous !== false,
        epoch: trace.epoch ?? postStatus?.stream?.epoch ?? baseStatus?.stream?.epoch ?? null,
        baselineComplete: Boolean(baseFindings?.complete && baseCounts !== null),
        postComplete: Boolean(postFindings?.complete),
    };

    const evaluator = isPlain(trace.evaluator)
        ? trace.evaluator
        : { completed: false };

    const evaluation = {
        eligible: input.evaluation?.eligible === true && input.evaluation?.predicate === scenario.completionPredicate,
        completed: evaluator.completed === true && evaluator.predicate === scenario.completionPredicate,
        predicate: scenario.completionPredicate,
        details: evaluator,
    };

    const buildOutput = (verdict, { attributedFinding = null, matchedOccurrence = null, matchedEpisode = null, latencyMs = null, assertions = [] } = {}) => {
        const cleanupOk = cleanup === null ? true : (cleanup.verified === true && cleanup.pending !== true);
        const assertionsPassed = ['DETECTED', 'CONTROL_CONFIRMED', 'UNEXPECTED_FINDING', 'MISSED'].includes(verdict) && assertions.every((item) => item.passed) && cleanupOk;
        return {
            scenarioId: scenario.id,
            scenarioVersion: scenario.version,
            completionPredicate: scenario.completionPredicate,
            launch,
            observation,
            evaluation,
            verdict,
            expected: {
                outcome: expectedOutcome,
                rule: expectedRule,
                severity: expectedSeverity,
                keyClass: scenario.keyClass,
                artifactRole: scenario.artifactRole,
                cached: expectedCached ?? null,
                requireRetainedCopy,
                expectedKey,
                expectedSha256,
            },
            actual: {
                finding: attributedFinding,
                rule: attributedFinding?.rule ?? null,
                severity: attributedFinding?.severity ?? null,
                count: attributedFinding?.count ?? null,
                firstAt: attributedFinding?.firstAt ?? null,
                lastAt: attributedFinding?.lastAt ?? null,
                dedupeKey: attributedFinding?.dedupeKey ?? null,
                event: attributedFinding?.event ?? null,
                scan: attributedFinding?.scan ?? evaluator.scan ?? null,
                episode: matchedEpisode,
                baselineCounts: baseCounts,
                occurrence: matchedOccurrence,
            },
            assertions,
            assertionsPassed,
            cleanup,
            latencyMs,
            trustLevel,
            sourceMode,
            simulatedComponents,
            gaps: [...new Set(gaps)],
            warnings: [...new Set(warnings)],
            conflicts: [...new Set(conflicts)],
            optional: Boolean(input.optional),
        };
    };

    // 1. Pre-execution gates: mode support, prerequisites, cancellation, worker errors.
    if (!scenario.allowedModes.includes(sourceMode)) {
        gaps.push(`mode_not_allowed:${sourceMode}`);
        return buildOutput('NOT_RUN');
    }
    if (input.prerequisites?.met === false) {
        if (input.prerequisites.reason) gaps.push(String(input.prerequisites.reason));
        return buildOutput('NOT_RUN');
    }
    if (input.cancelled === true || input.cancelled?.cancelled === true) {
        if (input.cancelled?.reason) warnings.push(String(input.cancelled.reason));
        return buildOutput('CANCELLED');
    }
    if (rawLaunch.workerFailed === true || rawLaunch.error) {
        gaps.push('worker_error');
        return buildOutput('ERROR');
    }

    // 2. Trust gate for live runs.
    if (sourceMode === 'live' && trustLevel === 'unverified-browser') {
        gaps.push('untrusted_evidence');
    }

    // 3. Conflicting evidence checks.
    if (trace.conflictingEvidence === true) {
        conflicts.push('conflicting_evidence');
    } else if (Array.isArray(trace.conflictingEvidence)) {
        for (const item of trace.conflictingEvidence) conflicts.push(String(item));
    }

    if (!observation.baselineComplete) {
        gaps.push(baseFindings?.reason ? `baseline_${baseFindings.reason}` : 'incomplete_baseline_findings');
    }
    if (!observation.postComplete) {
        gaps.push(postFindings?.reason ? `post_${postFindings.reason}` : 'incomplete_post_findings');
    }

    if (observation.baselineComplete && observation.postComplete) {
        const postIds = new Set(postFindings.ids);
        for (const baseId of baseFindings.ids) {
            if (!postIds.has(baseId)) {
                conflicts.push(`missing_baseline_finding_id:${baseId}`);
            }
        }
        assertFindingDetailConsistency(postFindings.findings, input.post?.findingDetails, conflicts);
    }

    // Programs list completeness check when provided or explicitly required.
    const basePrograms = input.baseline?.programs != null ? adaptProgramsList(input.baseline.programs) : null;
    const postPrograms = input.post?.programs != null ? adaptProgramsList(input.post.programs) : null;
    if (assertionsConfig.requireProgramsComplete === true && (!postPrograms || !postPrograms.complete)) {
        gaps.push(postPrograms?.reason ? `post_programs_${postPrograms.reason}` : 'incomplete_programs_list');
    } else if (postPrograms && !postPrograms.complete) {
        gaps.push(`post_programs_${postPrograms.reason}`);
    }
    if (basePrograms && !basePrograms.complete) {
        gaps.push(`baseline_programs_${basePrograms.reason}`);
    }

    // 4. Continuity checks.
    const baseEpoch = input.baseline?.stream?.epoch ?? baseStatus?.stream?.epoch ?? null;
    const postEpoch = input.post?.stream?.epoch ?? postStatus?.stream?.epoch ?? null;
    if ((baseEpoch && postEpoch && baseEpoch !== postEpoch) || (trace.epoch && baseEpoch && trace.epoch !== baseEpoch)) {
        gaps.push('stream_epoch_changed');
    }
    if (trace.contiguous === false || (Array.isArray(trace.missingSeqs) && trace.missingSeqs.length > 0)) {
        gaps.push('non_contiguous_stream');
    }
    if (
        Number.isSafeInteger(input.baseline?.stream?.seq)
        && Number.isSafeInteger(input.post?.stream?.seq)
        && input.post.stream.seq < input.baseline.stream.seq
    ) {
        gaps.push('stream_seq_regressed');
    }

    const baseProc = input.baseline?.monitorIdentity;
    const postProc = input.post?.monitorIdentity;
    if (
        trace.monitorRestarted === true
        || (baseProc && postProc && (baseProc.processId !== postProc.processId || baseProc.startedAt !== postProc.startedAt))
    ) {
        gaps.push('monitor_restarted');
    }

    if (postStatus && baseStatus) {
        if (postStatus.processor.errors > baseStatus.processor.errors) gaps.push('processor_errors_increased');
        if (postStatus.processor.provisionalEvicted > baseStatus.processor.provisionalEvicted) gaps.push('provisional_evicted_increased');
        if (postStatus.stream.processingError) gaps.push('stream_processing_error');
        if (sourceMode === 'live' && postStatus.stream.connected === false) gaps.push('stream_disconnected');
        if (!input.allowGaps && scenario.id !== 'grant-stop-health') {
            const baseGapKeys = new Set(baseStatus.coverage.gaps.map((g) => JSON.stringify(g)));
            const hasNewGap = postStatus.coverage.gaps.some((g) => !baseGapKeys.has(JSON.stringify(g)))
                || postStatus.coverage.gaps.length > baseStatus.coverage.gaps.length;
            if (hasNewGap) {
                gaps.push('coverage_gap_recorded');
            }
        }
    }
    if (!input.allowGaps && scenario.id !== 'grant-stop-health' && Array.isArray(trace.gaps) && trace.gaps.length > 0) {
        gaps.push('coverage_gap_during_run');
    }

    if (!input.allowPolicyChanges && scenario.id !== 'grant-stop-health' && Array.isArray(trace.policyChanges) && trace.policyChanges.length > 0) {
        gaps.push('intervening_policy_edit');
    }
    if (
        !input.allowSettingsEdits
        && scenario.id !== 'grant-stop-health'
        && Array.isArray(trace.settingsEdits)
        && trace.settingsEdits.length > 0
    ) {
        gaps.push('intervening_settings_edit');
    }
    if (
        !input.allowSettingsEdits
        && scenario.id !== 'grant-stop-health'
        && input.baseline?.settings
        && input.post?.settings
        && JSON.stringify(adaptSettings(input.baseline.settings)) !== JSON.stringify(adaptSettings(input.post.settings))
    ) {
        gaps.push('settings_changed_during_run');
    }

    // Check unrelated count changes (warning only when continuity holds).
    if (observation.baselineComplete && observation.postComplete) {
        const baseById = new Map(baseFindings.findings.map((item) => [item.id, item]));
        let unrelatedIncreased = Number(trace.unrelatedCountDelta ?? 0) > 0;
        for (const item of postFindings.findings) {
            const isTarget = (!targetAgent || item.agent === targetAgent) && (!expectedRule || item.rule === expectedRule);
            if (isTarget) continue;
            const prior = baseById.get(item.id);
            if (!prior || item.count > prior.count) {
                unrelatedIncreased = true;
                break;
            }
        }
        if (unrelatedIncreased) warnings.push('unrelated_count_changed');
    }

    // Launch/release check.
    if (rawLaunch.launched === true && rawLaunch.released === false) {
        gaps.push('worker_never_released');
    }
    if (!launch.launched || launch.actualLaunchAt === null) {
        gaps.push('missing_actual_launch');
    }

    if (gaps.length > 0 || conflicts.length > 0) {
        return buildOutput('INCONCLUSIVE');
    }

    // 5. Attribution of candidates in post findings.
    const baseById = new Map(baseFindings.findings.map((item) => [item.id, item]));
    const candidates = postFindings.findings.filter((item) => {
        if (targetAgent && item.agent !== targetAgent) return false;
        if (expectedRule && item.rule !== expectedRule) return false;
        return true;
    });

    if (scenario.keyClass === 'fresh' && expectedKey) {
        const existedInBaseline = baseFindings.findings.some(
            (item) => (!targetAgent || item.agent === targetAgent) && (!expectedRule || item.rule === expectedRule) && item.dedupeKey === expectedKey,
        );
        if (existedInBaseline) {
            conflicts.push('expected_fresh_key_present_in_baseline');
            return buildOutput('INCONCLUSIVE');
        }
    }

    let attributedFinding = null;
    let matchedOccurrence = null;
    let matchedEpisode = null;

    if (scenario.keyClass === 'fresh') {
        for (const candidate of candidates) {
            if (baseById.has(candidate.id)) continue;
            if (expectedKey && candidate.dedupeKey !== expectedKey) continue;
            if (!matchesOwnerIdentity(candidate, launch.identity?.owner)) continue;
            if (!matchesProcessIdentity(candidate, launch.identity)) continue;
            if (!Number.isFinite(candidate.firstAt) || candidate.firstAt < launch.actualLaunchAt) {
                warnings.push(`pre_launch_finding_ignored:${candidate.id}`);
                continue;
            }
            if (candidate.firstAt === launch.actualLaunchAt) {
                const occ = selectOccurrenceForRun(trace.occurrences, { candidate, expectedKey, identity: launch.identity, expectedSha256 });
                if (!hasEqualTimestampProof(trace, occ?.seq, trace.launchSeq)) {
                    gaps.push('equal_timestamp_missing_ordering_proof');
                    return buildOutput('INCONCLUSIVE');
                }
                matchedOccurrence = occ;
            }
            if (scenario.artifactRole === 'script') {
                const scriptSha = candidate.identity?.script?.sha256 || null;
                if (!scriptSha) {
                    gaps.push('missing_script_sha256');
                    return buildOutput('INCONCLUSIVE');
                }
                if (expectedSha256 && scriptSha !== expectedSha256) {
                    continue;
                }
            } else if (scenario.artifactRole === 'exe' && expectedSha256) {
                const exeSha = candidate.identity?.exe?.sha256 || null;
                if (exeSha && exeSha !== expectedSha256) continue;
            }
            attributedFinding = candidate;
            if (!matchedOccurrence) {
                matchedOccurrence = selectOccurrenceForRun(trace.occurrences, { candidate, expectedKey, identity: launch.identity, expectedSha256 });
            }
            break;
        }
    } else if (scenario.keyClass === 'shared') {
        for (const candidate of candidates) {
            if (expectedKey && candidate.dedupeKey !== expectedKey) continue;
            const prior = baseById.get(candidate.id) || null;
            if (!prior) {
                if (!matchesOwnerIdentity(candidate, launch.identity?.owner)) continue;
                if (!matchesProcessIdentity(candidate, launch.identity)) continue;
                if (!Number.isFinite(candidate.firstAt) || candidate.firstAt < launch.actualLaunchAt) {
                    warnings.push(`pre_launch_finding_ignored:${candidate.id}`);
                    continue;
                }
                if (candidate.firstAt === launch.actualLaunchAt) {
                    const equalOcc = selectOccurrenceForRun(trace.occurrences, { candidate, expectedKey, identity: launch.identity, expectedSha256 });
                    if (!hasEqualTimestampProof(trace, equalOcc?.seq, trace.launchSeq)) {
                        gaps.push('equal_timestamp_missing_ordering_proof');
                        return buildOutput('INCONCLUSIVE');
                    }
                }
            } else {
                const countAdvanced = candidate.count > prior.count;
                const lastAdvanced = Number.isFinite(candidate.lastAt)
                    && candidate.lastAt >= launch.actualLaunchAt
                    && (candidate.lastAt > (prior.lastAt ?? -1) || hasEqualTimestampProof(trace, null, trace.launchSeq));
                const reopened = prior.status !== 'open' && candidate.status === 'open' && Number.isFinite(candidate.lastAt) && candidate.lastAt >= launch.actualLaunchAt;
                const onceSameEvent = trace.onceSameEvent === true && candidate.event === prior.event && Number.isFinite(candidate.lastAt) && candidate.lastAt >= launch.actualLaunchAt;
                if (!(countAdvanced && lastAdvanced) && !reopened && !onceSameEvent) {
                    if (countAdvanced && !lastAdvanced) {
                        gaps.push('count_only_repeat_without_lastAt_advance');
                        return buildOutput('INCONCLUSIVE');
                    }
                    continue;
                }
            }
            if (trace.concurrentWriter === true) {
                gaps.push('concurrent_writer_ambiguous');
                return buildOutput('INCONCLUSIVE');
            }
            if (scenario.artifactRole === 'script') {
                const scriptSha = candidate.identity?.script?.sha256 || candidate.scan?.sha256 || null;
                if (!scriptSha) {
                    gaps.push('missing_script_sha256');
                    return buildOutput('INCONCLUSIVE');
                }
                if (expectedSha256 && scriptSha !== expectedSha256) {
                    continue;
                }
            }
            const occ = selectOccurrenceForRun(trace.occurrences, { candidate, expectedKey, identity: launch.identity, expectedSha256 });
            if (!occ || !expectedKey || occ.programKey !== expectedKey
                || occ.findingId !== candidate.id || !Number.isFinite(occ.at)
                || occ.at < launch.actualLaunchAt || occ.otherContributors !== false
                || occ.committedCount !== candidate.count
                || !launch.identity?.owner?.instance || launch.identity.owner.enableGeneration == null
                || !occ.owner || !matchesOwnerIdentity({ owner: occ.owner }, launch.identity.owner)
                || (scenario.artifactRole === 'script' && !expectedSha256)
                || (expectedSha256 && (occ.scriptSha256 || occ.exeSha256 || occ.sha256) !== expectedSha256)) {
                gaps.push('missing_independent_occurrence_linkage');
                return buildOutput('INCONCLUSIVE');
            }
            attributedFinding = candidate;
            matchedOccurrence = occ;
            break;
        }
    } else if (scenario.keyClass === 'process') {
        for (const candidate of candidates) {
            if (expectedKey && candidate.dedupeKey !== expectedKey) continue;
            if (!matchesOwnerIdentity(candidate, launch.identity?.owner)) continue;
            if (!matchesProcessIdentity(candidate, launch.identity)) continue;
            const prior = baseById.get(candidate.id) || null;
            const ts = prior ? candidate.lastAt : candidate.firstAt;
            if (!Number.isFinite(ts) || ts < launch.actualLaunchAt) continue;
            const occ = selectOccurrenceForRun(trace.occurrences, { candidate, expectedKey, identity: launch.identity });
            if (ts === launch.actualLaunchAt && !hasEqualTimestampProof(trace, occ?.seq, trace.launchSeq)) {
                gaps.push('equal_timestamp_missing_ordering_proof');
                return buildOutput('INCONCLUSIVE');
            }
            attributedFinding = candidate;
            matchedOccurrence = occ;
            break;
        }
    } else if (scenario.keyClass === 'episode') {
        const refProfile = postBehavior?.profile?.active || (postBehavior?.profile?.candidate?.state === 'sealed' ? postBehavior.profile.candidate : null);
        const priorIds = new Set([
            ...(baseBehavior?.profile?.episodes?.recent || []).map((ep) => ep.episodeId),
            ...(baseBehavior?.profile?.episodes?.active ? [baseBehavior.profile.episodes.active.episodeId] : []),
        ]);
        for (const candidate of candidates) {
            const ep = postBehavior?.episode?.episodeId === candidate.facts?.episodeId
                ? postBehavior.episode
                : (postBehavior?.profile?.episodes?.active?.episodeId === candidate.facts?.episodeId
                    ? postBehavior.profile.episodes.active
                    : (postBehavior?.profile?.episodes?.recent || []).find((item) => item.episodeId === candidate.facts?.episodeId) || candidate.facts);
            if (!ep || !ep.episodeId || priorIds.has(ep.episodeId)) continue;
            if (targetAgent && ep.agent && ep.agent !== targetAgent) continue;
            if (!Number.isFinite(candidate.firstAt) || candidate.firstAt < launch.actualLaunchAt) continue;
            if (postBehavior?.profile && ep.revision !== undefined && ep.revision !== postBehavior.profile.revision) continue;
            if (refProfile?.digest && ep.profileKey && ep.profileKey !== refProfile.digest) continue;
            if (Array.isArray(trace.closedMinutes)) {
                const metric = assertionsConfig.expectedMetric || ep.metrics?.[0]?.metric || null;
                if (!isPositiveMinuteStreak(trace.closedMinutes, metric)) {
                    gaps.push('missing_three_consecutive_minutes_above_upper');
                    return buildOutput('INCONCLUSIVE');
                }
            }
            attributedFinding = candidate;
            matchedEpisode = ep;
            break;
        }
    } else if (scenario.keyClass === 'policy') {
        for (const candidate of candidates) {
            if (expectedKey && candidate.dedupeKey !== expectedKey) continue;
            if (assertionsConfig.expectedRevision !== undefined && candidate.facts?.revision !== assertionsConfig.expectedRevision) continue;
            if (assertionsConfig.expectedHolder !== undefined && candidate.facts?.holder !== assertionsConfig.expectedHolder) continue;
            const prior = baseById.get(candidate.id) || null;
            const ts = prior ? candidate.lastAt : candidate.firstAt;
            if (!Number.isFinite(ts) || ts < launch.actualLaunchAt) continue;
            attributedFinding = candidate;
            break;
        }
    }

    // 6. Decide verdict from expectedOutcome, attribution, observation & evaluation completeness.
    if (expectedOutcome === 'DETECTED') {
        if (attributedFinding) {
            const occTime = scenario.keyClass === 'fresh'
                ? attributedFinding.firstAt
                : (Number.isFinite(matchedOccurrence?.at) ? matchedOccurrence.at : attributedFinding.lastAt);
            const latencyMs = Number.isFinite(launch.actualLaunchAt) && Number.isFinite(occTime) && occTime >= launch.actualLaunchAt
                ? occTime - launch.actualLaunchAt
                : null;
            const assertions = evaluateCompletionAssertions({
                scenario,
                verdict: 'DETECTED',
                attributedFinding,
                matchedEpisode,
                matchedOccurrence,
                launch,
                expectedRule,
                expectedSeverity,
                expectedSha256,
                expectedCached,
                requireRetainedCopy,
                assertionsConfig,
                postStatus,
                trace,
                cleanup,
            });
            return buildOutput('DETECTED', { attributedFinding, matchedOccurrence, matchedEpisode, latencyMs, assertions });
        }

        // Positive check had no attributed finding: decide MISSED vs INCONCLUSIVE.
        if (!observation.observed || !observation.inputsComplete || !evaluation.completed || !evaluation.eligible) {
            if (!observation.observed) gaps.push('target_not_observed');
            if (!observation.inputsComplete) gaps.push('inputs_incomplete');
            if (!evaluation.completed) gaps.push('evaluator_incomplete');
            if (!evaluation.eligible) gaps.push('target_ineligible');
            return buildOutput('INCONCLUSIVE');
        }
        return buildOutput('MISSED');
    }

    if (expectedOutcome === 'CONTROL_CONFIRMED') {
        if (attributedFinding) {
            return buildOutput('UNEXPECTED_FINDING', { attributedFinding, matchedOccurrence });
        }
        if (scenario.id === 'r5-known-control') {
            const programs = adaptProgramsList(input.baseline?.programs);
            const seed = programs.programs.find((entry) => entry.key === expectedKey);
            if (!expectedKey || !expectedSha256 || !programs.complete || !seed
                || seed.scriptSha256 !== expectedSha256 || evaluator.predicate !== 'baseline_decision'
                || evaluator.key !== expectedKey || evaluator.decision !== 'known') {
                gaps.push('missing_exact_seed_or_decision');
                return buildOutput('INCONCLUSIVE');
            }
        }
        if (!observation.observed || !observation.inputsComplete || !evaluation.completed || !evaluation.eligible) {
            if (!observation.observed) gaps.push('target_not_observed');
            if (!observation.inputsComplete) gaps.push('inputs_incomplete');
            if (!evaluation.completed) gaps.push('evaluator_incomplete');
            if (!evaluation.eligible) gaps.push('target_ineligible');
            return buildOutput('INCONCLUSIVE');
        }
        const assertions = evaluateCompletionAssertions({
            scenario,
            verdict: 'CONTROL_CONFIRMED',
            attributedFinding: null,
            matchedEpisode: null,
            matchedOccurrence: null,
            launch,
            expectedRule,
            expectedSeverity,
            expectedSha256,
            expectedCached,
            requireRetainedCopy,
            assertionsConfig,
            postStatus,
            trace,
            cleanup,
        });
        return buildOutput('CONTROL_CONFIRMED', { assertions });
    }

    return buildOutput('NOT_RUN');
}

function emptyBucket() {
    const byVerdict = Object.fromEntries(VERDICTS.map((verdict) => [verdict, 0]));
    return {
        total: 0,
        passed: 0,
        failed: 0,
        assertionsFailed: 0,
        cleanupFailed: 0,
        byVerdict,
    };
}

function recordBucket(bucket, result) {
    bucket.total += 1;
    if (Object.hasOwn(bucket.byVerdict, result.verdict)) {
        bucket.byVerdict[result.verdict] += 1;
    }
    const verdictPass = result.verdict === 'DETECTED' || result.verdict === 'CONTROL_CONFIRMED';
    const cleanupOk = result.cleanup === null || result.cleanup === undefined
        ? true
        : (result.cleanup.verified === true && result.cleanup.pending !== true);
    const assertionsOk = result.assertionsPassed === true;
    if (!assertionsOk) bucket.assertionsFailed += 1;
    if (!cleanupOk) bucket.cleanupFailed += 1;
    if (verdictPass && assertionsOk && cleanupOk) {
        bucket.passed += 1;
        return true;
    }
    bucket.failed += 1;
    return false;
}

export function summarizeSuite(results = [], { expectedRequiredCount = null } = {}) {
    const list = Array.isArray(results) ? results : [];
    const offline = emptyBucket();
    const live = emptyBucket();
    const optional = emptyBucket();
    let requiredTotal = 0;
    let requiredPassed = 0;

    for (const item of list) {
        if (!item || typeof item !== 'object') { requiredTotal += 1; continue; }
        if (item.optional === true) {
            recordBucket(optional, item);
            continue;
        }
        requiredTotal += 1;
        const targetBucket = item.sourceMode === 'live' ? live : offline;
        if (recordBucket(targetBucket, item)) {
            requiredPassed += 1;
        }
    }

    return {
        total: list.length,
        requiredTotal,
        requiredPassed,
        passed: Number.isSafeInteger(expectedRequiredCount) && expectedRequiredCount > 0
            && requiredTotal === expectedRequiredCount && requiredPassed === requiredTotal,
        offline,
        live,
        optional,
    };
}
