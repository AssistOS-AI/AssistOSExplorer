/**
 * Pure contract module for Security Probe tools, schemas, enums, and payload normalization.
 * Zero DOM, clock, or network side effects.
 */

export const PROBE_AGENT = 'securityProbeAgent';
export const MONITOR_AGENT = 'securityMonitorAgent';

export const PROBE_TOOLS = Object.freeze({
    status: 'security_probe_status',
    catalog: 'security_probe_catalog',
    history: 'security_probe_history',
    runStart: 'security_probe_run_start',
    suiteStart: 'security_probe_suite_start',
    runAdmit: 'security_probe_run_admit',
    runHeartbeat: 'security_probe_run_heartbeat',
    runEvaluate: 'security_probe_run_evaluate',
    stopAll: 'security_probe_stop_all',
    journalBegin: 'security_probe_journal_begin',
    journalMark: 'security_probe_journal_mark',
    reconcile: 'security_probe_reconcile',
});

export const MONITOR_TOOLS = Object.freeze({
    status: 'security_monitor_status_get',
    agentsList: 'security_monitor_agents_list',
    findingsList: 'security_monitor_findings_list',
    findingGet: 'security_monitor_finding_get',
    programsList: 'security_monitor_programs_list',
    settingsGet: 'security_monitor_settings_get',
    behaviorGet: 'security_monitor_behavior_profile_get',
});

export const WORKSPACE_MODES = Object.freeze(['read-only-shared', 'disposable-test']);
export const SUITE_MODES = Object.freeze(['forward', 'repeat', 'reverse', 'full']);
export const CONTROL_TYPES = Object.freeze(['positive', 'negative', 'ineligible']);
export const EXECUTION_MODES = Object.freeze(['offline', 'live']);
export const RUN_STAGES = Object.freeze([
    'Requested',
    'Admitted',
    'Starting',
    'Running',
    'Measured',
    'Awaiting evidence',
    'Completed',
    'Cleaning',
    'Cleaned',
    'Failed',
]);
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

export const RUN_ID_PATTERN = /^r[0-9a-f]{12}$/;
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{4,64}$/;
export const IDENTIFIER_PATTERN = /^[A-Za-z0-9._-]{2,64}$/;

export function text(value) {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return '';
}

function object(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function list(value) {
    return Array.isArray(value) ? value : [];
}

function number(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export const probeArgs = Object.freeze({
    status: () => ({}),
    catalog: ({ family, mode, controlType } = {}) => {
        const out = {};
        if (typeof family === 'string' && family.trim() && family !== 'all') out.family = family.trim().slice(0, 64);
        if (['offline', 'live', 'all'].includes(mode)) out.mode = mode;
        if (['positive', 'negative', 'ineligible', 'all'].includes(controlType)) out.controlType = controlType;
        return out;
    },
    history: ({ runId, requestId, suiteId, limit, includeAudit } = {}) => {
        const out = {};
        if (typeof runId === 'string' && RUN_ID_PATTERN.test(runId)) out.runId = runId;
        if (typeof requestId === 'string' && requestId.length >= 4 && requestId.length <= 64) out.requestId = requestId;
        if (typeof suiteId === 'string' && suiteId.length >= 4 && suiteId.length <= 64) out.suiteId = suiteId;
        if (Number.isInteger(limit) && limit >= 1 && limit <= 100) out.limit = limit;
        if (typeof includeAudit === 'boolean') out.includeAudit = includeAudit;
        return out;
    },
    runStart: ({ requestId, scenarioId, presetId, preSnapshot } = {}) => {
        if (!REQUEST_ID_PATTERN.test(String(requestId || ''))) {
            throw new Error('requestId must match ^[A-Za-z0-9._:-]{4,64}$.');
        }
        if (!IDENTIFIER_PATTERN.test(String(scenarioId || ''))) {
            throw new Error('scenarioId must match ^[A-Za-z0-9._-]{2,64}$.');
        }
        if (!IDENTIFIER_PATTERN.test(String(presetId || ''))) {
            throw new Error('presetId must match ^[A-Za-z0-9._-]{2,64}$.');
        }
        const out = { requestId, scenarioId, presetId };
        if (preSnapshot && typeof preSnapshot === 'object' && !Array.isArray(preSnapshot)) {
            out.preSnapshot = preSnapshot;
        }
        return out;
    },
    suiteStart: ({ requestId, suiteMode, scenarioIds, preSnapshot } = {}) => {
        if (!REQUEST_ID_PATTERN.test(String(requestId || ''))) {
            throw new Error('requestId must match ^[A-Za-z0-9._:-]{4,64}$.');
        }
        if (!SUITE_MODES.includes(suiteMode)) {
            throw new Error('suiteMode must be forward, repeat, reverse, or full.');
        }
        const ids = list(scenarioIds).filter((id) => IDENTIFIER_PATTERN.test(String(id || '')));
        if (!ids.length || ids.length > 32) {
            throw new Error('scenarioIds must contain between 1 and 32 valid scenario IDs.');
        }
        const out = { requestId, suiteMode, scenarioIds: ids };
        if (preSnapshot && typeof preSnapshot === 'object' && !Array.isArray(preSnapshot)) {
            out.preSnapshot = preSnapshot;
        }
        return out;
    },
    runEvaluate: ({ runId, postSnapshot } = {}) => {
        if (!RUN_ID_PATTERN.test(String(runId || ''))) {
            throw new Error('runId must match ^r[0-9a-f]{12}$.');
        }
        const out = { runId };
        if (postSnapshot && typeof postSnapshot === 'object' && !Array.isArray(postSnapshot)) {
            out.postSnapshot = postSnapshot;
        }
        return out;
    },
    stopAll: ({ reason, requestId } = {}) => {
        const out = {};
        if (typeof reason === 'string' && reason.trim()) out.reason = reason.trim().slice(0, 256);
        if (typeof requestId === 'string' && REQUEST_ID_PATTERN.test(requestId)) out.requestId = requestId;
        return out;
    },
});

export function normalizeProbeStatus(payload) {
    const body = object(payload);
    const status = object(body.status && typeof body.status === 'object' ? body.status : body);
    const limits = object(status.limits);
    const quotas = object(status.quotas);
    const storage = object(status.storage);
    const fixture = object(status.fixture);
    const readiness = object(status.readiness);
    const journal = object(status.journal);
    const setup = object(status.setup);
    const pendingJournals = list(status.pendingJournals);
    const activeLeaseRaw = status.activeLease && typeof status.activeLease === 'object'
        ? object(status.activeLease)
        : (status.activeRun && typeof status.activeRun === 'object' ? object(status.activeRun) : null);
    const modeStr = text(status.workspaceMode || status.mode) || 'read-only-shared';
    const keyReady = status.driverSignedKeyReady === true || fixture.verifyKeyReady === true || readiness.verificationKeyConfigured === true;
    return {
        workspaceMode: modeStr,
        targetAgent: text(status.targetAgent),
        canLaunch: readiness.canLaunch !== false,
        modeValid: status.modeValid !== false,
        modeReason: text(status.modeReason),
        fixtureAdmitted: (status.fixtureAdmitted ?? fixture.admitted) === true,
        fixtureId: text(fixture.id || status.fixtureId),
        boxId: text(fixture.boxId || status.boxId),
        workspacePath: text(fixture.workspacePath || status.workspacePath),
        generation: text(fixture.generation || status.generation),
        imageDigest: text(fixture.imageDigest || status.imageDigest),
        driverSignedKeyReady: keyReady,
        limitsEnforced: (status.limitsEnforced ?? limits.enforced) === true,
        limits: {
            cpus: number(limits.cpus) ?? 2,
            workerRssMiB: number(limits.workerRssMiB ?? limits.memoryMib) ?? 512,
            maxChildren: number(limits.maxChildren ?? limits.maxChildPids) ?? 128,
            timeoutSeconds: number(limits.timeoutSeconds ?? limits.maxDurationSeconds) ?? 600,
            cgroupPath: text(limits.cgroupPath),
            cpuQuotaOk: limits.cpuQuotaOk !== false,
            memoryMaxOk: limits.memoryMaxOk !== false,
            pidsMaxOk: limits.pidsMaxOk !== false,
            reason: text(limits.reason),
        },
        quotas: {
            rootScratchMiB: number(quotas.rootScratchMiB) ?? 192,
            tmpScratchMiB: number(quotas.tmpScratchMiB) ?? 192,
            dbVolumeMiB: number(quotas.dbVolumeMiB) ?? 64,
            enforced: quotas.enforced === true,
            usedBytes: number(quotas.usedBytes ?? quotas.totalBytes ?? storage.totalBytes),
            limitBytes: number(quotas.limitBytes ?? quotas.maxDbBytes ?? storage.maxDbBytes),
        },
        activeLease: activeLeaseRaw
            ? {
                runId: text(activeLeaseRaw.runId),
                requestId: text(activeLeaseRaw.requestId),
                stage: text(activeLeaseRaw.stage),
                startedAt: activeLeaseRaw.startedAt ?? null,
            }
            : null,
        journalPending: status.journalPending === true || Boolean(journal.pending) || pendingJournals.length > 0,
        cleanupPending: status.cleanupPending === true || status.reconcileRequired === true || Number(status.emergencyStopsPending || 0) > 0 || list(status.unresolvedCleanup).length > 0,
        unresolvedCleanup: list(status.unresolvedCleanup).map(text).filter(Boolean),
        journal: {
            state: text(journal.state || pendingJournals[0]?.state) || ((status.journalPending || pendingJournals.length > 0) ? 'pending' : 'clean'),
            operationId: text(journal.operationId),
            recoveryOwner: text(journal.recoveryOwner),
            updatedAt: journal.updatedAt ?? null,
            changedFields: list(journal.changedFields).map(text).filter(Boolean),
            seedKeys: list(journal.seedKeys || setup.seedKeys).map(text).filter(Boolean),
            checklist: list(setup.checklist).map((item) => {
                const entry = object(item);
                return {
                    id: text(entry.id),
                    label: text(entry.label),
                    status: text(entry.status) || 'pending',
                    detail: text(entry.detail),
                };
            }),
            policyEcho: object(setup.policyEcho || journal.policyEcho || status.policyEcho),
        },
        blockingReasons: list(status.blockingReasons).map(text).filter(Boolean),
        sourceRevision: text(status.sourceRevision),
        a5Pending: status.a5Pending !== false,
        now: status.now ?? null,
    };
}

export function normalizePreset(raw) {
    const preset = object(raw);
    return {
        id: text(preset.id || preset.presetId) || 'default',
        label: text(preset.label || preset.name || preset.id) || 'Default preset',
        durationSeconds: number(preset.durationSeconds ?? preset.maxDurationSeconds ?? preset.timeoutSeconds),
        cpuBudget: text(preset.cpuBudget ?? preset.cpus),
        memoryMiB: number(preset.memoryMiB ?? preset.memoryMib),
        scratchMiB: number(preset.scratchMiB),
        costSummary: text(preset.costSummary),
    };
}

export function normalizeCatalogItem(raw) {
    const item = object(raw);
    const allPresets = list(item.presets).map(normalizePreset);
    const allowedModes = list(item.allowedModes).map(text).filter(Boolean);
    const derivedMode = text(item.mode) || (allowedModes.includes('live') ? 'live' : 'offline');
    const family = text(item.family);
    const presets = derivedMode === 'live' ? allPresets.filter(p => !p.id.startsWith('offline-')) : allPresets;
    const liveCapable = item.eligibleLive === true || allowedModes.includes('live') || derivedMode === 'live';
    return {
        id: text(item.id || item.scenarioId),
        version: text(item.version) || '1',
        title: text(item.title || item.name || item.id),
        family,
        expectedFinding: text(item.expectedFinding || item.expectedRule || item.rule),
        controlType: text(item.controlType) || 'positive',
        mode: derivedMode,
        allowedModes: allowedModes.length ? allowedModes : [derivedMode],
        synthetic: item.synthetic === true || (!liveCapable && derivedMode === 'offline'),
        optional: item.optional === true || item.optionalLive === true,
        eligibleLive: liveCapable,
        keyClass: text(item.keyClass) || 'fresh',
        artifactRole: text(item.artifactRole),
        observationDeadlineSeconds: number(item.observationDeadlineSeconds ?? (Number.isFinite(item.observationDeadlineMs) ? Math.round(item.observationDeadlineMs / 1000) : null)),
        completionPredicate: text(item.completionPredicate),
        evidenceRequirements: list(item.evidenceRequirements || item.requiredInputs).map(text).filter(Boolean),
        cleanupObligations: list(item.cleanupObligations).map(text).filter(Boolean),
        syntheticCoverageSummary: text(item.syntheticCoverageSummary || item.coverageSummary || item.description),
        presets: presets.length ? presets : [normalizePreset({ id: 'default', label: 'Default' })],
        requiresScanner: item.requiresScanner === true || family === 'R8',
        requiresBehaviorProfile: item.requiresBehaviorProfile === true || family === 'behavior',
        requiresStrictMode: item.requiresStrictMode === true || family === 'R5',
    };
}

export function normalizeCatalog(payload) {
    const body = object(payload);
    const rawList = Array.isArray(body.scenarios)
        ? body.scenarios
        : Array.isArray(body.items)
            ? body.items
            : Array.isArray(body.catalog)
                ? body.catalog
                : [];
    return rawList.map(normalizeCatalogItem).filter((item) => item.id);
}

function normalizeStageState(raw, fallbackStatus = 'pending') {
    const stage = object(raw);
    return {
        status: text(stage.status || stage.state) || fallbackStatus,
        at: stage.at ?? stage.timestamp ?? null,
        summary: text(stage.summary || stage.message),
        detail: object(stage.detail),
    };
}

export function normalizeRunRecord(raw) {
    const run = object(raw);
    const stages = object(run.stages);
    const detail = object(run.verdictDetail);
    const launch = normalizeStageState(
        run.launch ?? stages.launch ?? (run.startedAt ? { status: run.releasedAt ? 'released' : 'started', at: run.releasedAt ?? run.startedAt } : null),
        text(run.stage) ? 'recorded' : 'pending',
    );
    const observation = normalizeStageState(
        run.observation ?? stages.observation ?? (detail.observation ? { status: detail.observation.observed ? 'observed' : 'missing', detail: detail.observation } : null),
        'pending',
    );
    const evaluation = normalizeStageState(
        run.evaluation ?? stages.evaluation ?? (detail.evaluation ? { status: detail.evaluation.completed ? 'completed' : 'pending', detail: detail.evaluation } : null),
        'pending',
    );
    const verdictObj = object(run.verdict && typeof run.verdict === 'object' ? run.verdict : { code: run.verdict });
    const cleanup = normalizeStageState(
        run.cleanup ?? stages.cleanup ?? (run.cleanupState ? { status: run.cleanupState } : null),
        text(run.cleanupStatus || run.cleanupState) || 'pending',
    );
    const actualFinding = object(detail.actual?.finding);
    return {
        runId: text(run.runId || run.id),
        requestId: text(run.requestId),
        suiteId: text(run.suiteId),
        scenarioId: text(run.scenarioId),
        presetId: text(run.presetId),
        family: text(run.family),
        mode: text(run.mode) || 'offline',
        controlType: text(run.controlType) || 'positive',
        optional: run.optional === true,
        stage: text(run.stage) || 'Requested',
        expected: text(run.expected || run.expectedFinding || detail.expected?.rule),
        actual: text(run.actual || run.actualOutcome || detail.actual?.rule || verdictObj.code || run.verdict),
        findingId: text(run.findingId || run.matchedFindingId || actualFinding.id),
        findingAgent: text(run.findingAgent || run.agent || actualFinding.agent),
        verdict: text(verdictObj.code || run.verdictCode || run.verdict) || 'INCONCLUSIVE',
        assertionsPassed: (run.assertionsPassed ?? detail.assertionsPassed) === true,
        verdictSummary: text(verdictObj.summary || run.verdictSummary || detail.verdict),
        verdictDetail: text(verdictObj.detail || (typeof run.verdictDetail === 'string' ? run.verdictDetail : '')),
        launch,
        observation,
        evaluation,
        cleanup,
        cleanupVerified: run.cleanupVerified !== false && (run.cleanupVerified === true
            || run.cleanupState === 'cleaned' || cleanup.status === 'verified' || cleanup.status === 'cleaned'),
        missingProof: list(run.missingProof).map(text).filter(Boolean),
        gaps: list(run.gaps || detail.gaps).map(text).filter(Boolean),
        conflicts: list(run.conflicts || detail.conflicts).map(text).filter(Boolean),
        latencyMs: number(run.latencyMs ?? detail.latencyMs),
        createdAt: run.createdAt ?? null,
        updatedAt: run.updatedAt ?? null,
        evidenceTrust: text(run.evidenceTrust || detail.trustLevel) || 'unverified',
        rawRedacted: object(run.evidenceSummary || detail),
    };
}

export function normalizeSuiteRecord(raw) {
    const suite = object(raw);
    return {
        suiteId: text(suite.suiteId || suite.id),
        requestId: text(suite.requestId),
        suiteMode: text(suite.suiteMode || suite.mode) || 'forward',
        status: text(suite.status) || 'pending',
        sourceMode: text(suite.sourceMode) || 'offline',
        requiredCount: number(suite.requiredCount),
        revisions: object(suite.revisions),
        limits: object(suite.limits),
        controls: list(suite.controls).map(text).filter(Boolean),
        exclusions: list(suite.exclusions).map(text).filter(Boolean),
        evidenceGaps: list(suite.evidenceGaps).map(text).filter(Boolean),
        unexpectedOutcomes: list(suite.unexpectedOutcomes).map(text).filter(Boolean),
        cleanupStatus: text(suite.cleanupStatus) || 'pending',
        cases: list(suite.cases || suite.runs).map(normalizeRunRecord),
        createdAt: suite.createdAt ?? null,
        updatedAt: suite.updatedAt ?? null,
    };
}

export function normalizeHistory(payload) {
    const body = object(payload);
    return {
        runs: list(body.runs).map(normalizeRunRecord).filter((item) => item.runId || item.requestId),
        suites: list(body.suites).map(normalizeSuiteRecord).filter((item) => item.suiteId || item.requestId),
        audit: list(body.audit).map((entry) => {
            const row = object(entry);
            return {
                id: text(row.id),
                at: row.at ?? row.createdAt ?? null,
                action: text(row.action || row.op),
                actor: text(row.actor),
                outcome: text(row.outcome),
                reason: text(row.reason),
                runId: text(row.runId),
                requestId: text(row.requestId),
            };
        }),
        journal: object(body.journal),
    };
}

export function normalizeMonitorStatus(payload) {
    const body = object(payload);
    const status = object(body.status && typeof body.status === 'object' ? body.status : body);
    const stream = object(status.stream);
    const scanner = object(status.scanner);
    const policy = object(status.policy);
    const ai = object(status.ai);
    const coverage = object(status.coverage);
    return {
        connected: stream.connected === true,
        streamEpoch: text(stream.epoch),
        streamSeq: number(object(stream.cursor).seq),
        lastRecordAt: stream.lastRecordAt ?? null,
        ageMs: number(stream.ageMs),
        scannerState: text(scanner.state) || 'unknown',
        scannerQueued: number(scanner.queued) ?? 0,
        scannerInFlight: number(scanner.inFlight) ?? 0,
        ruleSetVersion: text(status.ruleSetVersion),
        coverageDegraded: coverage.degraded === true,
        gapsCount: list(coverage.gaps).length,
        policyState: text(policy.state),
        policyRevision: text(policy.revision),
        aiState: text(ai.state) || 'off',
    };
}

export function normalizeMonitorAgents(payload) {
    const body = object(payload);
    return list(body.agents || body.items).map((raw) => {
        const agent = object(raw);
        const monitoring = object(agent.monitoring);
        const learning = object(agent.learning);
        return {
            agent: text(agent.agent ?? agent.ref),
            monitoringEnabled: (typeof agent.monitoring === 'boolean' ? agent.monitoring : monitoring.enabled) === true,
            mode: text(agent.mode) || 'unknown',
            exceptions: list(agent.exceptions),
            r6Enabled: agent.r6Enabled !== false,
            scanPrivateHome: agent.scanPrivateHome === true,
            learningState: text(learning.state ?? agent.learningState) || 'unknown',
            learningUntil: learning.until ?? agent.learningUntil ?? null,
            firstSeenAt: agent.firstSeenAt ?? null,
        };
    }).filter((item) => item.agent);
}

export function normalizeMonitorSettings(payload) {
    const body = object(payload);
    const settings = object(body.settings && typeof body.settings === 'object' ? body.settings : body);
    return {
        learningWindowHours: number(settings.learningWindowHours),
        knownBadCount: list(settings.knownBad).length,
        resourceAlerts: object(settings.resourceAlerts),
        policyRevision: text(body.revision || settings.revision),
    };
}

export function normalizeBehaviorProfile(payload) {
    const body = object(payload);
    if (body.notFound === true || body.code === 'not_found') {
        return { found: false, state: 'not_found', eligibleMinutes: 0, utcDays: 0, featuresReady: [] };
    }
    const profile = object(body.profile && typeof body.profile === 'object' ? body.profile : body);
    const active = object(profile.active);
    const candidate = object(profile.candidate);
    const reference = active.state ? active : candidate;
    const featuresReady = list(profile.features ?? reference.readyFeatures);
    const metrics = featuresReady.map(name => object(reference.metrics?.[name]))
        .filter(metric => metric.ready && metric.count >= 2880 && metric.days >= 3);
    const best = metrics.sort((a, b) => b.count - a.count)[0];
    return {
        found: Boolean(profile.revision || active.state || candidate.state || profile.mode),
        revision: text(profile.revision),
        mode: text(profile.mode) || 'off',
        state: text(active.state || candidate.state || profile.state) || 'unready',
        eligibleMinutes: number(best?.count) ?? 0,
        utcDays: number(best?.days) ?? 0,
        featuresReady,
        compatible: profile.compatible === true && profile.coverage?.state === 'observing',
        tainted: profile.tainted === true || reference.tainted === true,
        lastUsageAt: object(profile.coverage).lastUsageAt ?? null,
    };
}

export function normalizeStopAllResult(payload) {
    const body = object(payload);
    const drainResult = object(body.drainResult);
    const cancellationAccepted = body.cancellationAccepted === true || body.accepted === true || body.ok === true;
    const cleanupVerified = body.cleanupVerified === true || (body.cleanupVerified === undefined && drainResult.ok === true && Number(drainResult.unresolvedCount || 0) === 0);
    return {
        ok: body.ok !== false,
        cancellationAccepted,
        cleanupVerified,
        status: text(body.status) || (cleanupVerified ? 'cleanup_verified' : cancellationAccepted ? 'cancellation_accepted' : 'unknown'),
        requestId: text(body.requestId),
        auditId: text(body.auditId || body.stopId),
        activeCount: number(body.activeCount) ?? 0,
        drainedRuns: list(body.drainedRuns).map(text).filter(Boolean),
        pendingRuns: list(body.pendingRuns).map(text).filter(Boolean),
        message: text(body.message),
    };
}
