import { REQUEST_ID_PATTERN, RUN_ID_PATTERN, text } from './security-probe-contract.js';

/**
 * Pure presentation, readiness, attribution breakdown, and safe export logic.
 * Zero DOM, clock side effects, or network access.
 */

export const STORAGE_RESUME_KEY = 'secprobe.activeRun.v1';

const UNSAFE_CHARACTERS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/gu;
const SENSITIVE_KEY_PATTERN = /(secret|token|password|passwd|credential|cookie|session|privatekey|assertion(?!s)|authorization|api_?key)/i;
const SECRET_VALUE_PATTERNS = [
    /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    /(-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----)/g,
    /\b(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
];
const RAW_CONTENT_KEYS = new Set(['rawContent', 'rawBytes', 'fileContent', 'fileBytes', 'unmaskedCmd', 'cmdlineRaw']);

export function isAdminProjection(user) {
    if (!user || typeof user !== 'object' || Array.isArray(user)) return false;
    const roles = Array.isArray(user.roles) ? user.roles.map((role) => String(role || '').trim().toLowerCase()) : [];
    if (roles.includes('guest')) return false;
    const username = String(user.username || '').trim().toLowerCase();
    const id = String(user.id || user.userId || '').trim().toLowerCase();
    return roles.includes('admin') || username === 'admin' || id === 'local:admin';
}

export function displaySafe(value, maxLength = 8_192) {
    let result = typeof value === 'string'
        ? value
        : (typeof value === 'number' && Number.isFinite(value) ? String(value) : '');
    let clipped = false;
    if (result.length > maxLength) {
        result = result.slice(0, maxLength);
        clipped = true;
    }
    result = result.replace(UNSAFE_CHARACTERS, (character) => `<U+${character.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}>`);
    return clipped ? `${result} …` : result;
}

export function formatTime(value) {
    if (value === null || value === undefined || value === '') return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '—' : `${date.toISOString().replace('T', ' ').slice(0, 19)} UTC`;
}

export function formatBytes(value) {
    if (!Number.isFinite(value)) return '—';
    const units = ['B', 'KiB', 'MiB', 'GiB'];
    let scaled = value;
    let unit = 0;
    while (scaled >= 1024 && unit < units.length - 1) {
        scaled /= 1024;
        unit += 1;
    }
    return `${unit === 0 ? scaled : scaled.toFixed(1)} ${units[unit]}`;
}

export function formatDurationSeconds(seconds) {
    if (!Number.isFinite(seconds)) return '—';
    if (seconds < 60) return `${seconds} s`;
    const mins = Math.floor(seconds / 60);
    const rem = seconds % 60;
    return rem ? `${mins}m ${rem}s` : `${mins}m`;
}

export function extractResumeIdentifiers({ search = '', hash = '', storage = null } = {}) {
    let runId = '';
    let requestId = '';
    let suiteId = '';

    const searchParams = new URLSearchParams(String(search || '').replace(/^\?/, ''));
    const hashQuery = String(hash || '').includes('?') ? String(hash).split('?').slice(1).join('?') : '';
    const hashParams = new URLSearchParams(hashQuery);

    const pick = (key) => searchParams.get(key) || hashParams.get(key) || '';
    const candidateRunId = pick('runId');
    const candidateRequestId = pick('requestId');
    const candidateSuiteId = pick('suiteId');

    if (RUN_ID_PATTERN.test(candidateRunId)) runId = candidateRunId;
    if (REQUEST_ID_PATTERN.test(candidateRequestId)) requestId = candidateRequestId;
    if (REQUEST_ID_PATTERN.test(candidateSuiteId)) suiteId = candidateSuiteId;

    if (!runId && !requestId && !suiteId && storage) {
        try {
            const raw = storage.getItem(STORAGE_RESUME_KEY);
            if (raw) {
                const parsed = JSON.parse(raw);
                if (RUN_ID_PATTERN.test(String(parsed?.runId || ''))) runId = parsed.runId;
                if (REQUEST_ID_PATTERN.test(String(parsed?.requestId || ''))) requestId = parsed.requestId;
                if (REQUEST_ID_PATTERN.test(String(parsed?.suiteId || ''))) suiteId = parsed.suiteId;
            }
        } catch {
            // Ignore malformed storage entries.
        }
    }

    return { runId, requestId, suiteId };
}

export function saveActiveResumeIdentifiers(storage, { runId = '', requestId = '', suiteId = '' } = {}) {
    if (!storage) return;
    try {
        storage.setItem(STORAGE_RESUME_KEY, JSON.stringify({
            runId: RUN_ID_PATTERN.test(runId) ? runId : '',
            requestId: REQUEST_ID_PATTERN.test(requestId) ? requestId : '',
            suiteId: REQUEST_ID_PATTERN.test(suiteId) ? suiteId : '',
        }));
    } catch {
        // Ignore storage quota or disabled storage errors.
    }
}

export function clearActiveResumeIdentifiers(storage) {
    if (!storage) return;
    try {
        storage.removeItem(STORAGE_RESUME_KEY);
    } catch {
        // Ignore storage errors.
    }
}

export function filterScenarios(scenarios = [], filters = {}) {
    const family = text(filters.family).trim().toLowerCase();
    const expectedFinding = text(filters.expectedFinding).trim().toLowerCase();
    const controlType = text(filters.controlType).trim().toLowerCase();
    const mode = text(filters.mode).trim().toLowerCase();

    return (Array.isArray(scenarios) ? scenarios : []).filter((item) => {
        if (family && family !== 'all' && text(item.family).toLowerCase() !== family) return false;
        if (expectedFinding && expectedFinding !== 'all' && text(item.expectedFinding).toLowerCase() !== expectedFinding) return false;
        if (controlType && controlType !== 'all' && text(item.controlType).toLowerCase() !== controlType) return false;
        if (mode && mode !== 'all' && text(item.mode).toLowerCase() !== mode) return false;
        return true;
    });
}

export function probeRow(status, agents = []) {
    if (status?.targetAgent) return agents.find(row => row.agent === status.targetAgent);
    const matches = agents.filter(row => row.agent?.endsWith('/securityProbeAgent'));
    return matches.length === 1 ? matches[0] : null;
}

export function launchReadiness(probeStatus, monitorStatus, monitorAgents, behaviorProfile, scenario = null) {
    const blockedReasons = [];
    const warnings = [];

    if (!probeStatus) {
        blockedReasons.push('Probe status is unavailable.');
        return { allowed: false, blockedReasons, warnings };
    }

    if (probeStatus.workspaceMode !== 'disposable-test') {
        blockedReasons.push(`Workspace mode is "${probeStatus.workspaceMode}" (disposable-test is required for live execution).`);
    }
    if (!probeStatus.modeValid) {
        blockedReasons.push(probeStatus.modeReason || 'Workspace mode configuration failed validation.');
    }
    if (!probeStatus.fixtureAdmitted) {
        blockedReasons.push('Disposable fixture admission is missing or unverified.');
    }
    if (probeStatus.canLaunch === false) blockedReasons.push('The runner has not cleared preflight.');
    if (!probeStatus.limitsEnforced || !probeStatus.quotas?.enforced) {
        blockedReasons.push('Cgroup v2 hardware limits or scratch quotas are not enforced.');
    }
    if (probeStatus.journalPending) {
        blockedReasons.push('recovery_journal_pending: finish or reconcile the pending setup journal first.');
    }
    if (probeStatus.cleanupPending) {
        blockedReasons.push('cleanup_pending: unresolved probe cleanup blocks new launches.');
    }
    if (probeStatus.activeLease) {
        blockedReasons.push(`conflict_active_probe: active lease held by ${probeStatus.activeLease.runId || probeStatus.activeLease.requestId}.`);
    }
    for (const reason of probeStatus.blockingReasons || []) {
        if (!blockedReasons.includes(reason)) blockedReasons.push(reason);
    }

    const target = probeRow(probeStatus, monitorAgents);
    if (!target?.monitoringEnabled) blockedReasons.push('The probe must be uniquely identified and monitored.');
    if (!monitorStatus?.connected) {
        blockedReasons.push('Security Monitor stream is unavailable.');
    }
    if (monitorStatus && monitorStatus.coverageDegraded) {
        warnings.push('Security Monitor reports degraded coverage gaps.');
    }

    if (scenario) {
        if (scenario.synthetic || scenario.mode === 'offline') {
            blockedReasons.push('Synthetic or offline scenarios execute in isolated offline tests only, never as live container workloads.');
        }
        if (target?.exceptions?.includes(scenario.expectedFinding) || (scenario.family === 'R6' && !target?.r6Enabled)) {
            blockedReasons.push('The requested rule is disabled for this agent.');
        }
        if (scenario.requiresStrictMode && target?.mode !== 'strict') blockedReasons.push('Strict monitoring is required.');
        if (['R5', 'R6', 'behavior'].includes(scenario.family) && target?.learningState !== 'normal') {
            blockedReasons.push('Wait for the learning window to close.');
        }
        if (scenario.requiresScanner && monitorStatus && monitorStatus.scannerState !== 'ok') {
            blockedReasons.push(`Scanner is "${monitorStatus.scannerState}" (must be "ok" for scanner scenarios).`);
        }
        if (scenario.requiresBehaviorProfile) {
            const ready = behaviorProfile?.found && behaviorProfile.compatible && behaviorProfile.mode !== 'off' && behaviorProfile.state === 'sealed'
                && !behaviorProfile.tainted
                && behaviorProfile.eligibleMinutes >= 2880
                && behaviorProfile.utcDays >= 3;
            if (!ready) {
                blockedReasons.push('Behavior profile is not sealed with 2,880 eligible minutes across 3 UTC days.');
            }
        }
    }

    return {
        allowed: blockedReasons.length === 0,
        blockedReasons,
        warnings,
    };
}

export function runStageBreakdown(run) {
    if (!run) return [];
    return [
        { key: 'launch', label: 'Launch', status: run.launch?.status || 'pending', at: run.launch?.at, summary: run.launch?.summary || 'Slot requested / waiting for worker release.' },
        { key: 'observation', label: 'Observation', status: run.observation?.status || 'pending', at: run.observation?.at, summary: run.observation?.summary || 'Awaiting contiguous Router/Monitor stream observation.' },
        { key: 'evaluation', label: 'Evaluation', status: run.evaluation?.status || 'pending', at: run.evaluation?.at, summary: run.evaluation?.summary || 'Awaiting signed independent evidence evaluation.' },
        { key: 'verdict', label: 'Verdict', status: run.verdict || 'INCONCLUSIVE', at: run.updatedAt, summary: run.verdictSummary || 'Pending final attribution.' },
        { key: 'cleanup', label: 'Cleanup', status: run.cleanup?.status || (run.cleanupVerified ? 'verified' : 'pending'), at: run.cleanup?.at, summary: run.cleanup?.summary || (run.cleanupVerified ? 'Owned processes exited and scratch directories removed.' : 'Cleanup verification pending.') },
    ];
}

export function stopAllSummary(result) {
    if (!result) return null;
    const accepted = result.cancellationAccepted === true;
    const verified = result.cleanupVerified === true;
    if (accepted && verified) {
        return {
            tone: 'success',
            headline: 'Cancellation accepted and cleanup verified',
            detail: result.message || 'All probe workloads drained and owned directories verified removed.',
        };
    }
    if (accepted && !verified) {
        return {
            tone: 'warning',
            headline: 'Cancellation accepted; cleanup verification still pending',
            detail: result.message || 'Stop request was accepted and audited for probe workloads. Wait for reaper directory and descendant verification before launching new work.',
        };
    }
    return {
        tone: 'danger',
        headline: 'Stop request not accepted',
        detail: result.message || 'The probe did not accept the stop request.',
    };
}

export function computeSuiteTotals(suiteRun) {
    const emptyBucket = () => ({ total: 0, passed: 0, failed: 0, inconclusive: 0, notRun: 0, cancelled: 0, error: 0 });
    const totals = {
        offline: emptyBucket(),
        live: emptyBucket(),
        optional: emptyBucket(),
    };
    const cases = Array.isArray(suiteRun?.cases) ? suiteRun.cases : [];
    for (const item of cases) {
        const bucket = item.optional ? totals.optional : (item.mode === 'live' ? totals.live : totals.offline);
        bucket.total += 1;
        if (item.verdict === 'DETECTED' || item.verdict === 'CONTROL_CONFIRMED') {
            if (item.assertionsPassed === false) bucket.failed += 1;
            else if (item.cleanupVerified !== true || item.assertionsPassed !== true) bucket.inconclusive += 1;
            else bucket.passed += 1;
        }
        else if (item.verdict === 'MISSED' || item.verdict === 'UNEXPECTED_FINDING') bucket.failed += 1;
        else if (item.verdict === 'INCONCLUSIVE') bucket.inconclusive += 1;
        else if (item.verdict === 'NOT_RUN') bucket.notRun += 1;
        else if (item.verdict === 'CANCELLED') bucket.cancelled += 1;
        else if (item.verdict === 'ERROR') bucket.error += 1;
    }
    return totals;
}

export function effectivePolicyComparison(probeStatus, monitorStatus, monitorAgents = [], monitorSettings = null) {
    const echo = probeStatus?.journal?.policyEcho || {};
    const requestedOff = monitorAgents.filter((agent) => !agent.monitoringEnabled).map((agent) => agent.agent).sort();
    const requestedPrivateHome = monitorAgents.filter((agent) => agent.scanPrivateHome).map((agent) => agent.agent).sort();
    const alerts = monitorSettings?.resourceAlerts || {};
    const diskSet = new Set();
    if (alerts.diskIo?.enabled === true || alerts.diskWritten?.enabled === true) diskSet.add('io');
    if (alerts.diskFootprint?.enabled === true) diskSet.add('openFiles');
    const requestedDiskMetrics = [...diskSet].sort();

    const echoOff = Array.isArray(echo.off) ? [...echo.off].map(String).sort() : [];
    const echoPrivateHome = Array.isArray(echo.scanPrivateHome) ? [...echo.scanPrivateHome].map(String).sort() : [];
    const echoDiskMetrics = Array.isArray(echo.diskMetrics) ? [...echo.diskMetrics].map(String).sort() : [];

    const match = (a, b) => JSON.stringify(a) === JSON.stringify(b);

    return [
        {
            list: 'off',
            requested: requestedOff,
            routerEcho: echoOff,
            matched: !monitorAgents.length || !Array.isArray(echo.off) || echo.offKnown === false ? null : match(requestedOff, echoOff),
            note: echo.offKnown === false ? 'Router echo unavailable' : '',
        },
        {
            list: 'scanPrivateHome',
            requested: requestedPrivateHome,
            routerEcho: echoPrivateHome,
            matched: !monitorAgents.length || !Array.isArray(echo.scanPrivateHome) || echo.privateHomeKnown === false ? null : match(requestedPrivateHome, echoPrivateHome),
            note: echo.privateHomeKnown === false ? 'Router echo unavailable' : '',
        },
        {
            list: 'diskMetrics',
            requested: requestedDiskMetrics,
            routerEcho: echoDiskMetrics,
            matched: !monitorSettings || !Array.isArray(echo.off) || !Array.isArray(echo.scanPrivateHome)
                || echo.diskUnsupported || (echo.diskMetrics !== undefined && !Array.isArray(echo.diskMetrics))
                ? null : match(requestedDiskMetrics, echoDiskMetrics),
            note: echo.diskUnsupported ? 'Disk metrics unsupported on this Router' : 'Omitted optional disk metrics normalize to empty',
        },
    ];
}

export function redactTextValue(input, maxLength = 2000) {
    let out = String(input ?? '');
    for (const pattern of SECRET_VALUE_PATTERNS) {
        out = out.replace(pattern, '[REDACTED]');
    }
    if (out.length > maxLength) {
        out = `${out.slice(0, maxLength)}...[truncated]`;
    }
    return out;
}

export function redactExportValue(value, depth = 0) {
    if (depth > 16) return '[MAX_DEPTH]';
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return redactTextValue(value);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (Array.isArray(value)) return value.map((item) => redactExportValue(item, depth + 1));
    if (typeof value === 'object') {
        const out = {};
        for (const [key, entry] of Object.entries(value)) {
            if (SENSITIVE_KEY_PATTERN.test(key) || RAW_CONTENT_KEYS.has(key)) {
                out[key] = '[REDACTED]';
                continue;
            }
            out[key] = redactExportValue(entry, depth + 1);
        }
        return out;
    }
    return String(value);
}

export function escapeFormulaPrefix(value) {
    const str = String(value ?? '');
    return /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
}

export function escapeMarkdownExportCell(value) {
    const safe = escapeFormulaPrefix(redactTextValue(value, 500));
    return safe
        .replace(/\\/g, '\\\\')
        .replace(/\|/g, '\\|')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/[\r\n]+/g, ' ')
        .trim();
}

export function buildSuiteExportPayload(suite, context = {}) {
    const totals = computeSuiteTotals(suite);
    const unexpectedOutcomes = (suite?.cases || [])
        .filter((item) => item.verdict === 'MISSED' || item.verdict === 'UNEXPECTED_FINDING' || item.verdict === 'ERROR')
        .map((item) => `${item.scenarioId}: ${item.verdict}`);
    const evidenceGaps = [
        ...(suite?.evidenceGaps || []),
        ...((suite?.cases || []).flatMap((item) => (item.gaps || []).map((gap) => `${item.scenarioId}: ${gap}`))),
    ];
    return redactExportValue({
        schemaVersion: '1.0',
        exportedAt: context.exportedAt || new Date().toISOString(),
        suiteId: suite?.suiteId || '',
        requestId: suite?.requestId || '',
        suiteMode: suite?.suiteMode || 'forward',
        status: suite?.status || 'unknown',
        requiredCount: suite?.requiredCount ?? null,
        sourceMode: suite?.sourceMode || context.workspaceMode || 'read-only-shared',
        revisions: {
            ...(suite?.revisions || {}),
            ...(context.sourceRevision ? { probeRevision: context.sourceRevision } : {}),
            ...(context.ruleSetVersion ? { ruleSetVersion: context.ruleSetVersion } : {}),
        },
        limits: suite?.limits && Object.keys(suite.limits).length ? suite.limits : (context.limits || {}),
        controls: suite?.controls || [],
        exclusions: suite?.exclusions || [],
        evidenceGaps,
        unexpectedOutcomes,
        cleanupStatus: suite?.cleanupStatus || 'pending',
        totals,
        cases: (suite?.cases || []).map((item) => ({
            runId: item.runId,
            scenarioId: item.scenarioId,
            mode: item.mode,
            controlType: item.controlType,
            optional: item.optional,
            stage: item.stage,
            expected: item.expected,
            actual: item.actual,
            verdict: item.verdict,
            findingId: item.findingId,
            cleanupVerified: item.cleanupVerified,
            missingProof: item.missingProof,
            gaps: item.gaps,
            conflicts: item.conflicts,
        })),
    });
}

export function buildSuiteExportJson(suite, context = {}) {
    return JSON.stringify(buildSuiteExportPayload(suite, context), null, 2);
}

export function buildSuiteExportMarkdown(suite, context = {}) {
    const payload = buildSuiteExportPayload(suite, context);
    const lines = [
        '# Security Probe Suite Report',
        '',
        `- Suite ID: ${escapeMarkdownExportCell(payload.suiteId || '—')}`,
        `- Request ID: ${escapeMarkdownExportCell(payload.requestId || '—')}`,
        `- Suite Mode: ${escapeMarkdownExportCell(payload.suiteMode)}`,
        `- Source Mode: ${escapeMarkdownExportCell(payload.sourceMode)}`,
        `- Cleanup Status: ${escapeMarkdownExportCell(payload.cleanupStatus)}`,
        `- Exported At: ${escapeMarkdownExportCell(payload.exportedAt)}`,
        '',
        '## Totals (Separated)',
        '',
        '| Scope | Total | Passed | Failed | Inconclusive | Not Run | Cancelled | Error |',
        '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ];
    for (const [scope, bucket] of [['offline', payload.totals.offline], ['live', payload.totals.live], ['optional', payload.totals.optional]]) {
        lines.push(`| ${scope} | ${bucket.total} | ${bucket.passed} | ${bucket.failed} | ${bucket.inconclusive} | ${bucket.notRun} | ${bucket.cancelled} | ${bucket.error} |`);
    }
    lines.push(
        '',
        '## Revisions and Limits',
        '',
        `- Revisions: ${escapeMarkdownExportCell(JSON.stringify(payload.revisions))}`,
        `- Limits: ${escapeMarkdownExportCell(JSON.stringify(payload.limits))}`,
        `- Controls: ${escapeMarkdownExportCell((payload.controls || []).join(', ') || 'None')}`,
        `- Exclusions: ${escapeMarkdownExportCell((payload.exclusions || []).join(', ') || 'None')}`,
        `- Evidence Gaps: ${escapeMarkdownExportCell((payload.evidenceGaps || []).join('; ') || 'None')}`,
        `- Unexpected Outcomes: ${escapeMarkdownExportCell((payload.unexpectedOutcomes || []).join('; ') || 'None')}`,
        '',
        '## Cases',
        '',
        '| Run ID | Scenario | Mode | Control | Verdict | Finding | Cleanup |',
        '| --- | --- | --- | --- | --- | --- | --- |',
    );
    for (const item of payload.cases) {
        lines.push(`| ${escapeMarkdownExportCell(item.runId || '—')} | ${escapeMarkdownExportCell(item.scenarioId)} | ${escapeMarkdownExportCell(item.mode)} | ${escapeMarkdownExportCell(item.controlType)} | ${escapeMarkdownExportCell(item.verdict)} | ${escapeMarkdownExportCell(item.findingId || '—')} | ${item.cleanupVerified ? 'verified' : 'pending'} |`);
    }
    return lines.join('\n');
}
