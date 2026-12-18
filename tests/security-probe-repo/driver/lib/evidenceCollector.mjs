import { fail } from '../../securityProbeAgent/lib/errors.mjs';
import { sha256Hex } from '../../securityProbeAgent/lib/ids.mjs';
import { redactValue } from '../../securityProbeAgent/lib/redaction.mjs';
import { canonicalJson } from '../../securityProbeAgent/lib/signing.mjs';
import { EVIDENCE_SCHEMA_VERSION, signEvidenceEnvelope } from './signer.mjs';

export const FINDINGS_PAGE_LIMIT = 500;
export const PROGRAMS_PAGE_LIMIT = 1000;

function sortedUnique(items) {
    return [...new Set((Array.isArray(items) ? items : []).map(String))].sort();
}

function sameSortedArrays(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

function isNotFoundError(error) {
    const code = String(error?.code || '').toLowerCase();
    const msg = String(error?.message || '').toLowerCase();
    return code === 'not_found' || msg.includes('not_found') || msg.includes('not found');
}

/**
 * Derive the expected Router policy lists (`off`, `scanPrivateHome`, `diskMetrics`)
 * directly from Monitor agent rows and settings.
 */
export function deriveExpectedPolicy({ agents = [], settings = {} } = {}) {
    const off = [];
    const scanPrivateHome = [];
    for (const row of Array.isArray(agents) ? agents : []) {
        if (!row || row.agent === 'ploinky') continue;
        const enabled = row.monitoring?.enabled !== undefined ? row.monitoring.enabled : row.monitoring;
        if (enabled === false) off.push(row.agent);
        if (row.scanPrivateHome === true) scanPrivateHome.push(row.agent);
    }
    if (settings?.privateHomeScan && typeof settings.privateHomeScan === 'object') {
        for (const [agent, enabled] of Object.entries(settings.privateHomeScan)) {
            if (enabled === true && !scanPrivateHome.includes(agent)) scanPrivateHome.push(agent);
        }
    }
    const alerts = settings?.resourceAlerts || {};
    const diskMetrics = [];
    if (alerts.diskIo?.enabled === true || alerts.diskWritten?.enabled === true) diskMetrics.push('io');
    if (alerts.diskFootprint?.enabled === true) diskMetrics.push('openFiles');

    return {
        off: sortedUnique(off),
        scanPrivateHome: sortedUnique(scanPrivateHome),
        diskMetrics: sortedUnique(diskMetrics),
    };
}

/**
 * Compare expected policy against Router hello echo, fresh Monitor acknowledgment, and Router audit.
 */
export function compareEffectivePolicy({
    agents = [],
    settings = {},
    helloPolicy = null,
    monitorStatusPolicy = null,
    routerAudit = null,
    expectedCallerAgent = 'AchillesIDE/securityMonitorAgent',
    minAckedAt = 0,
} = {}) {
    const expected = deriveExpectedPolicy({ agents, settings });
    const mismatches = [];

    if (!helloPolicy || !Number.isSafeInteger(helloPolicy.revision)) {
        mismatches.push({ field: 'helloPolicy', reason: 'Router hello policy or revision is missing.' });
        return { ok: false, code: 'missing_hello_policy', mismatches, expected, actualHello: null };
    }

    const actualHello = {
        revision: helloPolicy.revision,
        off: sortedUnique(helloPolicy.off || []),
        scanPrivateHome: sortedUnique(helloPolicy.scanPrivateHome || []),
        // Router inventory omits diskMetrics when empty; treat omitted field as [].
        diskMetrics: sortedUnique(helloPolicy.diskMetrics || []),
    };

    if (!sameSortedArrays(expected.off, actualHello.off)) {
        mismatches.push({ field: 'off', expected: expected.off, actual: actualHello.off });
    }
    if (!sameSortedArrays(expected.scanPrivateHome, actualHello.scanPrivateHome)) {
        mismatches.push({ field: 'scanPrivateHome', expected: expected.scanPrivateHome, actual: actualHello.scanPrivateHome });
    }
    if (!sameSortedArrays(expected.diskMetrics, actualHello.diskMetrics)) {
        mismatches.push({ field: 'diskMetrics', expected: expected.diskMetrics, actual: actualHello.diskMetrics });
    }

    let monitorAckOk = true;
    if (!monitorStatusPolicy || typeof monitorStatusPolicy !== 'object') {
        monitorAckOk = false;
        mismatches.push({ field: 'monitorAck', reason: 'Monitor policy status is missing.' });
    } else {
        if (monitorStatusPolicy.revision !== actualHello.revision) {
            monitorAckOk = false;
            mismatches.push({
                field: 'monitorAck.revision',
                expected: actualHello.revision,
                actual: monitorStatusPolicy.revision ?? null,
                reason: 'Monitor acknowledged revision does not match Router hello revision.',
            });
        }
        if (!Number.isFinite(monitorStatusPolicy.ackedAt) || monitorStatusPolicy.ackedAt < minAckedAt) {
            monitorAckOk = false;
            mismatches.push({
                field: 'monitorAck.ackedAt',
                expectedMin: minAckedAt,
                actual: monitorStatusPolicy.ackedAt ?? null,
                reason: 'Monitor policy acknowledgment is missing or stale.',
            });
        }
        if (monitorStatusPolicy.notApplied === true) {
            monitorAckOk = false;
            mismatches.push({ field: 'monitorAck.notApplied', reason: 'Monitor reports policy notApplied=true.' });
        }
        if (monitorStatusPolicy.error) {
            monitorAckOk = false;
            mismatches.push({ field: 'monitorAck.error', reason: `Monitor policy error: ${monitorStatusPolicy.error}` });
        }
        if (expected.diskMetrics.length > 0 && monitorStatusPolicy.diskUnsupported === true) {
            monitorAckOk = false;
            mismatches.push({ field: 'monitorAck.diskUnsupported', reason: 'Router/Monitor reported diskMetrics unsupported.' });
        }
    }

    let routerAuditMatch = null;
    const auditEntries = Array.isArray(routerAudit) ? routerAudit : (routerAudit ? [routerAudit] : []);
    if (auditEntries.length === 0) {
        mismatches.push({ field: 'routerAudit', reason: 'No Router policy audit entry was provided.' });
    } else {
        routerAuditMatch = auditEntries.find((entry) => (
            (entry?.action === 'workspace_processes_policy_set' || entry?.event === 'workspace_processes_policy_set' || !entry?.action)
            && entry?.revision === actualHello.revision
            && entry?.callerAgentId === expectedCallerAgent
        )) || null;
        if (!routerAuditMatch) {
            mismatches.push({
                field: 'routerAudit',
                reason: `No Router audit entry matches caller "${expectedCallerAgent}" and revision ${actualHello.revision}.`,
            });
        }
    }

    return {
        ok: mismatches.length === 0,
        code: mismatches.length === 0 ? null : 'policy_verification_failed',
        mismatches,
        expected,
        actualHello,
        monitorAckOk,
        routerAuditMatch,
    };
}

/**
 * Verify stream record continuity: non-empty epoch, no unexpected epoch changes, and contiguous sequences.
 */
export function verifyStreamContinuity(streamData, context = null) {
    if (!streamData || typeof streamData !== 'object') {
        return { collected: false, contiguous: false, epoch: null, gaps: [], reason: 'stream_not_collected' };
    }
    const records = Array.isArray(streamData.records) ? streamData.records : [];
    const epoch = streamData.hello?.epoch ?? records.find((r) => r?.e)?.e ?? null;
    if (!epoch) {
        return { collected: true, contiguous: false, epoch: null, gaps: [{ reason: 'missing_epoch' }], reason: 'missing_epoch' };
    }
    const gaps = [];
    let prevSeq = null;
    let firstSeq = null;
    let lastSeq = null;
    for (const rec of records) {
        if (rec?.e && rec.e !== epoch) {
            gaps.push({ reason: 'epoch_changed', expected: epoch, actual: rec.e, seq: rec.s ?? null });
        }
        if (!Number.isSafeInteger(rec?.s) || rec?.e !== epoch) {
            gaps.push({ reason: 'unnumbered_or_unscoped_record' });
        }
        if (Number.isSafeInteger(rec?.s)) {
            if (firstSeq === null) firstSeq = rec.s;
            if (prevSeq !== null && rec.s !== prevSeq + 1) {
                gaps.push({ reason: 'sequence_gap', prevSeq, actualSeq: rec.s });
            }
            prevSeq = rec.s;
            lastSeq = rec.s;
        }
    }
    const boundaries = streamData.boundaries;
    if (!boundaries || !['baselineSeq', 'launchSeq', 'endSeq', 'commitSeq'].every((key) => Number.isSafeInteger(boundaries[key]))
        || boundaries.baselineSeq > boundaries.launchSeq || boundaries.launchSeq > boundaries.endSeq
        || boundaries.endSeq > boundaries.commitSeq || firstSeq === null
        || firstSeq > boundaries.baselineSeq || lastSeq < boundaries.commitSeq
        || streamData.truncated === true) {
        gaps.push({ reason: 'incomplete_interval_boundaries' });
    }
    if (streamData.configurationAuditComplete !== true || !Array.isArray(streamData.configurationChanges) || streamData.configurationChanges.length !== 0) {
        gaps.push({ reason: 'configuration_continuity_unverified' });
    }
    if (!context) gaps.push({ reason: 'run_boundaries_unverified' });
    if (context) {
        const { baseline, postStatus, postCapturedAtMs, actualLaunchAt, workReleasedAt, measuredAt } = context;
        const preCursor = baseline?.status?.stream?.cursor;
        const postCursor = postStatus?.stream?.cursor;
        const launchRecord = records.find((record) => record?.s === boundaries?.launchSeq);
        const endRecord = records.find((record) => record?.s === boundaries?.endSeq);
        const commitRecord = records.find((record) => record?.s === boundaries?.commitSeq);
        if (!Number.isFinite(baseline?.capturedAtMs) || !Number.isFinite(actualLaunchAt)
            || !Number.isFinite(workReleasedAt) || baseline.capturedAtMs > actualLaunchAt
            || actualLaunchAt > workReleasedAt || !Number.isFinite(measuredAt) || measuredAt < workReleasedAt
            || !Number.isFinite(postCapturedAtMs) || postCapturedAtMs < measuredAt
            || preCursor?.epoch !== epoch || postCursor?.epoch !== epoch
            || preCursor?.seq !== boundaries?.baselineSeq || postCursor?.seq !== boundaries?.commitSeq
            || !Number.isFinite(launchRecord?.at) || launchRecord.at < baseline.capturedAtMs || launchRecord.at > actualLaunchAt
            || !Number.isFinite(endRecord?.at) || endRecord.at < measuredAt || endRecord.at > postCapturedAtMs
            || !Number.isFinite(commitRecord?.at) || commitRecord.at < endRecord.at || commitRecord.at > postCapturedAtMs) {
            gaps.push({ reason: 'run_boundaries_unverified' });
        }
    }
    return {
        collected: true,
        contiguous: gaps.length === 0,
        epoch,
        firstSeq,
        lastSeq,
        recordCount: records.length,
        lastCursor: streamData.lastCursor || null,
        ended: streamData.ended ?? null,
        gaps,
        reason: gaps.length === 0 ? null : gaps[0].reason,
    };
}

async function fetchBoundedFindings(session, { agent, rule, candidateIds = null }) {
    const queryArgs = { status: 'all', limit: FINDINGS_PAGE_LIMIT };
    if (agent) queryArgs.agent = agent;
    if (rule) queryArgs.rule = rule;
    const listResp = await session.tool('security_monitor_findings_list', queryArgs);
    const findings = Array.isArray(listResp?.findings) ? listResp.findings : [];
    const reportedCount = listResp?.count;

    const seenIds = new Set();
    let duplicateIds = false;
    for (const row of findings) {
        if (seenIds.has(row.id)) duplicateIds = true;
        seenIds.add(row.id);
    }

    const truncated = findings.length >= FINDINGS_PAGE_LIMIT;
    const countMismatch = !Number.isSafeInteger(reportedCount) || reportedCount !== findings.length;
    const complete = !truncated && !countMismatch && !duplicateIds;

    const targetIds = Array.isArray(candidateIds) && candidateIds.length > 0
        ? candidateIds
        : findings.map((f) => f.id);
    const details = [];
    const detailInconsistencies = [];

    for (const id of targetIds) {
        try {
            const resp = await session.tool('security_monitor_finding_get', { id });
            const detail = resp?.finding || null;
            if (!detail) {
                detailInconsistencies.push({ id, reason: 'empty_detail' });
                continue;
            }
            const listRow = findings.find((f) => f.id === id);
            if (listRow && (
                listRow.dedupeKey !== detail.dedupeKey
                || listRow.agent !== detail.agent
                || listRow.rule !== detail.rule
                || listRow.severity !== detail.severity
                || listRow.status !== detail.status
                || Number(detail.count) < Number(listRow.count)
            )) {
                detailInconsistencies.push({ id, reason: 'list_detail_mismatch' });
            }
            details.push(redactValue(detail));
        } catch (error) {
            detailInconsistencies.push({ id, reason: isNotFoundError(error) ? 'not_found' : 'fetch_error' });
        }
    }

    return {
        findings: findings.map((f) => redactValue(f)),
        details,
        count: findings.length,
        reportedCount: reportedCount ?? null,
        truncated,
        complete: complete && detailInconsistencies.length === 0,
        detailInconsistencies,
    };
}

/**
 * Capture a read-only Monitor and stream snapshot solely via verified admin session tools
 * and an authorized stream probe callback. Never touches Monitor's SQLite database.
 */
export async function captureSnapshot({
    session,
    agent,
    rule = undefined,
    candidateFindingIds = null,
    streamProbe = null,
    monitorIdentityProbe = null,
    clockFn = Date.now,
} = {}) {
    if (!session || typeof session.tool !== 'function') {
        throw fail('invalid_session', 'Verified administrator session with tool() is required.');
    }

    const driverStartedAtMs = clockFn();
    const missingFields = [];

    const statusResp = await session.tool('security_monitor_status_get', {});
    const status = statusResp?.status || null;
    if (!status) missingFields.push('status');

    const agentsResp = await session.tool('security_monitor_agents_list', {});
    const agents = Array.isArray(agentsResp?.agents) ? agentsResp.agents : [];
    const agentRow = agent ? (agents.find((row) => row.agent === agent) || null) : null;
    if (agent && !agentRow) missingFields.push('agentRow');

    const settingsResp = await session.tool('security_monitor_settings_get', {});
    const rawSettings = settingsResp?.settings || null;
    const settings = rawSettings
        ? {
            learningWindowHours: rawSettings.learningWindowHours,
            relearnMinutes: rawSettings.relearnMinutes,
            retention: rawSettings.retention,
            knownBadDigest: sha256Hex(canonicalJson(rawSettings.knownBad || [])),
            knownBadCount: Array.isArray(rawSettings.knownBad) ? rawSettings.knownBad.length : 0,
            ai: redactValue(rawSettings.ai || {}),
            resourceAlerts: rawSettings.resourceAlerts || {},
            privateHomeScan: rawSettings.privateHomeScan || {},
        }
        : null;
    if (!settings) missingFields.push('settings');

    const findingsResult = await fetchBoundedFindings(session, { agent, rule, candidateIds: candidateFindingIds });

    let programsResult = { collected: false, programs: [], total: null, truncated: false, complete: false };
    if (agent) {
        const progResp = await session.tool('security_monitor_programs_list', { agent, limit: PROGRAMS_PAGE_LIMIT, offset: 0 });
        const programs = Array.isArray(progResp?.programs) ? progResp.programs : [];
        const total = Number.isSafeInteger(progResp?.total) ? progResp.total : null;
        const truncated = total === null || programs.length < total;
        programsResult = {
            collected: true,
            programs: programs.map((p) => redactValue(p)),
            total,
            truncated,
            complete: total !== null && !truncated && total === programs.length,
        };
    } else {
        missingFields.push('programs');
    }

    let behaviorProfile = { status: 'not_requested', profile: null };
    if (agent && agent !== 'ploinky') {
        try {
            const behResp = await session.tool('security_monitor_behavior_profile_get', { agent });
            behaviorProfile = { status: 'present', profile: redactValue(behResp?.profile || null) };
        } catch (error) {
            if (isNotFoundError(error)) {
                behaviorProfile = { status: 'not_found', profile: null };
                missingFields.push('behaviorProfile:not_found');
            } else {
                throw error;
            }
        }
    } else {
        missingFields.push('behaviorProfile');
    }

    let monitorIdentity = null;
    if (typeof monitorIdentityProbe === 'function') {
        monitorIdentity = await monitorIdentityProbe();
    }
    if (!monitorIdentity) missingFields.push('monitorIdentity');

    let streamData = null;
    if (typeof streamProbe === 'function') {
        streamData = await streamProbe();
    } else {
        missingFields.push('stream');
    }
    const streamContinuity = verifyStreamContinuity(streamData);
    const driverFinishedAtMs = clockFn();

    const lastStreamRecord = Array.isArray(streamData?.records) && streamData.records.length > 0
        ? streamData.records[streamData.records.length - 1]
        : null;
    const monitorStatusNowMs = Number.isFinite(status?.now) ? status.now : null;
    const routerStreamAtMs = Number.isFinite(lastStreamRecord?.at) ? lastStreamRecord.at : (status?.stream?.lastRecordAt ?? null);

    const statusGaps = Array.isArray(status?.coverage?.gaps) ? status.coverage.gaps : [];

    return {
        capturedAtMs: driverFinishedAtMs,
        status: redactValue(status),
        agents: agents.map((row) => redactValue(row)),
        agentRow: agentRow ? redactValue(agentRow) : null,
        settings,
        findings: findingsResult,
        programs: programsResult,
        behaviorProfile,
        monitorIdentity,
        stream: streamData
            ? {
                hello: redactValue(streamData.hello || null),
                continuity: streamContinuity,
                records: (Array.isArray(streamData.records) ? streamData.records : []).map((r) => redactValue(r)),
                lastCursor: streamData.lastCursor || null,
                boundaries: streamData.boundaries || null,
                configurationAuditComplete: streamData.configurationAuditComplete === true,
                configurationChanges: streamData.configurationChanges || null,
                truncated: streamData.truncated === true,
                ended: streamData.ended ?? null,
            }
            : null,
        truncation: {
            findingsTruncated: findingsResult.truncated,
            programsTruncated: programsResult.truncated,
            gapsTruncated: statusGaps.length >= 50,
            streamTruncated: Boolean(streamData?.truncated),
        },
        clockDomains: {
            driverStartedAtMs,
            driverFinishedAtMs,
            monitorStatusNowMs,
            routerStreamAtMs,
            skewObservedMs: monitorStatusNowMs !== null ? monitorStatusNowMs - driverFinishedAtMs : null,
        },
        missingFields,
    };
}

/**
 * Collect post-run evidence, validate continuity and effective policy, track uncertainty,
 * and sign ONLY the evidence actually collected.
 */
export async function collectRunEvidence({
    session,
    agent,
    rule = undefined,
    preBaseline,
    runIdentity,
    sourceRevisions,
    targetEvidence = null,
    streamProbe = null,
    monitorIdentityProbe = null,
    routerAuditProbe = null,
    minPolicyAckedAt = 0,
    privateKeyPem,
    keyId = null,
    clockFn = Date.now,
} = {}) {
    if (!preBaseline || typeof preBaseline !== 'object') {
        throw fail('missing_baseline', 'Pre-run baseline snapshot is required before collecting post-run evidence.');
    }

    const post = await captureSnapshot({
        session,
        agent,
        rule,
        streamProbe,
        monitorIdentityProbe,
        clockFn,
    });

    if (post.stream) {
        post.stream.continuity = verifyStreamContinuity(post.stream, {
            baseline: preBaseline,
            postStatus: post.status,
            postCapturedAtMs: post.capturedAtMs,
            actualLaunchAt: runIdentity?.actualLaunchAt,
            workReleasedAt: runIdentity?.workReleasedAt,
            measuredAt: runIdentity?.measuredAt,
        });
    }

    const uncertainty = [];
    const missingFields = sortedUnique([
        ...(preBaseline.missingFields || []),
        ...(post.missingFields || []),
    ]);

    // Detect Monitor process restart across pre/post even if Router epoch survived.
    if (Number.isSafeInteger(preBaseline.monitorIdentity?.pid) && Number.isFinite(preBaseline.monitorIdentity?.startedAt)
        && Number.isSafeInteger(post.monitorIdentity?.pid) && Number.isFinite(post.monitorIdentity?.startedAt)) {
        if (
            preBaseline.monitorIdentity.pid !== post.monitorIdentity.pid
            || preBaseline.monitorIdentity.startedAt !== post.monitorIdentity.startedAt
        ) {
            uncertainty.push({
                code: 'monitor_restarted',
                reason: 'Monitor process PID or startedAt changed during the evidence interval.',
            });
        }
    } else {
        uncertainty.push({
            code: 'monitor_identity_unverified',
            reason: 'Monitor process identity (pid/startedAt) was not available for pre/post comparison.',
        });
    }

    if (post.stream?.continuity) {
        if (!post.stream.continuity.contiguous) {
            uncertainty.push({
                code: 'stream_discontinuity',
                reason: `Stream continuity failed (${post.stream.continuity.reason}).`,
                gaps: post.stream.continuity.gaps,
            });
        }
    } else {
        uncertainty.push({
            code: 'stream_unobserved',
            reason: 'No Router stream window was captured for this run.',
        });
    }

    if (post.status?.stream?.processingError) {
        uncertainty.push({
            code: 'stream_processing_error',
            reason: String(post.status.stream.processingError),
        });
    }
    if (!post.findings.complete) {
        uncertainty.push({
            code: 'findings_incomplete',
            reason: post.findings.truncated
                ? 'Findings query reached 500-row ceiling; completeness not established.'
                : 'Findings list/detail consistency check failed.',
        });
    }
    if (agent && !post.programs.complete) {
        uncertainty.push({
            code: 'programs_incomplete',
            reason: 'Programs list did not match reported total.',
        });
    }

    let routerAudit = null;
    if (typeof routerAuditProbe === 'function') {
        routerAudit = await routerAuditProbe();
    }
    const policyComparison = post.stream?.hello?.policy
        ? compareEffectivePolicy({
            agents: post.agents,
            settings: post.settings,
            helloPolicy: post.stream.hello.policy,
            monitorStatusPolicy: post.status?.policy,
            routerAudit,
            minAckedAt: minPolicyAckedAt,
        })
        : { ok: false, code: 'hello_policy_unobserved', mismatches: [{ field: 'helloPolicy', reason: 'Router hello was not captured.' }] };

    if (!policyComparison.ok) {
        uncertainty.push({
            code: policyComparison.code || 'policy_unverified',
            reason: 'Effective policy comparison against Router hello/ack/audit did not pass.',
            mismatches: policyComparison.mismatches,
        });
    }

    const observations = {
        postStatus: post.status,
        postAgentRow: post.agentRow,
        postSettings: post.settings,
        findings: post.findings,
        programs: post.programs,
        behaviorProfile: post.behaviorProfile,
        monitorIdentity: post.monitorIdentity,
        streamContinuity: post.stream?.continuity || null,
        policyComparison,
        ...(targetEvidence && typeof targetEvidence === 'object' ? redactValue({
            target: targetEvidence.target,
            observation: targetEvidence.observation,
            evaluation: targetEvidence.evaluation,
            evaluator: targetEvidence.evaluator,
            occurrences: targetEvidence.occurrences,
            launchSeq: targetEvidence.launchSeq,
            clockOrderProof: targetEvidence.clockOrderProof,
        }) : {}),
    };

    const interval = {
        fromMs: preBaseline.capturedAtMs,
        actualLaunchAt: runIdentity?.actualLaunchAt ?? null,
        workReleasedAt: runIdentity?.workReleasedAt ?? null,
        measuredAt: runIdentity?.measuredAt ?? null,
        toMs: post.capturedAtMs,
        epoch: post.stream?.continuity?.epoch ?? post.status?.stream?.epoch ?? null,
        startSeq: post.stream?.continuity?.firstSeq ?? null,
        endSeq: post.stream?.continuity?.lastSeq ?? null,
        contiguous: Boolean(post.stream?.continuity?.contiguous),
    };

    const completeness = {
        findingsComplete: Boolean(preBaseline.findings?.complete && post.findings.complete),
        programsComplete: Boolean(preBaseline.programs?.complete && post.programs.complete),
        streamContiguous: Boolean(post.stream?.continuity?.contiguous),
        policyVerified: Boolean(policyComparison.ok),
        monitorStable: !uncertainty.some((u) => u.code === 'monitor_restarted' || u.code === 'monitor_identity_unverified'),
    };

    const { evidenceEnvelope, signature } = signEvidenceEnvelope(
        {
            schemaVersion: EVIDENCE_SCHEMA_VERSION,
            runId: runIdentity.runId,
            requestId: runIdentity.requestId,
            scenarioId: runIdentity.scenarioId,
            presetId: runIdentity.presetId,
            actorId: runIdentity.actorId,
            workspace: runIdentity.workspace,
            workspaceId: runIdentity.workspaceId,
            box: runIdentity.box,
            boxId: runIdentity.boxId,
            containerId: runIdentity.containerId,
            bootId: runIdentity.bootId || runIdentity.supervisorBootId,
            enableGeneration: runIdentity.enableGeneration,
            baseline: {
                capturedAtMs: preBaseline.capturedAtMs,
                findingsCount: preBaseline.findings?.count ?? null,
                findingsComplete: Boolean(preBaseline.findings?.complete),
                programsTotal: preBaseline.programs?.total ?? null,
                monitorIdentity: preBaseline.monitorIdentity || null,
                epoch: preBaseline.status?.stream?.epoch ?? null,
                digest: sha256Hex(canonicalJson(preBaseline)),
                ...(preBaseline.status ? { status: preBaseline.status } : {}),
                ...(preBaseline.settings ? { settings: preBaseline.settings } : {}),
                ...(preBaseline.findings ? { findings: preBaseline.findings } : {}),
                ...(preBaseline.programs ? { programs: preBaseline.programs } : {}),
                ...(preBaseline.behaviorProfile ? { behaviorProfile: preBaseline.behaviorProfile } : {}),
                ...(preBaseline.stream ? { stream: preBaseline.stream } : {}),
            },
            interval,
            observations,
            source: {
                collector: 'driver/evidenceCollector',
                directSqliteAccess: false,
                viaAdminSession: true,
                streamProbeUsed: Boolean(streamProbe),
            },
            completeness,
            clockDomains: {
                pre: preBaseline.clockDomains,
                post: post.clockDomains,
            },
            uncertainty,
            sourceRevisions,
            missingFields,
            truncation: post.truncation,
        },
        privateKeyPem,
        { keyId },
    );

    return {
        evidenceEnvelope,
        signature,
        post,
        policyComparison,
        completeness,
        uncertainty,
        missingFields,
    };
}
