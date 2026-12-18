import { adaptAgents, adaptSettings, adaptStatus } from './adapters.mjs';

const QUALIFIED_AGENT = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DEFAULT_MONITOR_AGENT = 'AchillesIDE/securityMonitorAgent';

function isPlain(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanQualifiedList(list) {
    return [...new Set((Array.isArray(list) ? list : [])
        .filter((entry) => typeof entry === 'string' && QUALIFIED_AGENT.test(entry)))].sort();
}

function cleanDiskMetrics(list) {
    const allowed = new Set(['io', 'openFiles']);
    return [...new Set((Array.isArray(list) ? list : [])
        .filter((entry) => typeof entry === 'string' && allowed.has(entry)))].sort();
}

function arraysEqual(left, right) {
    return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function deriveExpectedPolicy({ agents = [], settings = null } = {}) {
    const normalizedAgents = adaptAgents(agents);
    const normalizedSettings = settings ? adaptSettings(settings) : null;
    const offSet = new Set();
    const privateHomeSet = new Set();
    const explicitPrivateHomeFalse = new Set();

    for (const row of normalizedAgents) {
        if (!QUALIFIED_AGENT.test(row.agent)) continue;
        if (row.monitoring.enabled === false) offSet.add(row.agent);
        if (row.scanPrivateHome === true) privateHomeSet.add(row.agent);
        else explicitPrivateHomeFalse.add(row.agent);
    }

    if (normalizedSettings?.privateHomeScan && isPlain(normalizedSettings.privateHomeScan)) {
        for (const [agent, enabled] of Object.entries(normalizedSettings.privateHomeScan)) {
            if (enabled === true && QUALIFIED_AGENT.test(agent) && !explicitPrivateHomeFalse.has(agent)) {
                privateHomeSet.add(agent);
            }
        }
    }

    const alerts = normalizedSettings?.resourceAlerts || {};
    const disk = [];
    if (alerts.diskIo?.enabled === true || alerts.diskWritten?.enabled === true) disk.push('io');
    if (alerts.diskFootprint?.enabled === true) disk.push('openFiles');

    return {
        off: [...offSet].sort(),
        scanPrivateHome: [...privateHomeSet].sort(),
        diskMetrics: disk.sort(),
    };
}

export function verifyEffectivePolicy({
    agents = [],
    settings = null,
    routerHello = null,
    monitorStatus = null,
    monitorAck = null,
    routerAudit = null,
    expectedCallerAgentId = DEFAULT_MONITOR_AGENT,
} = {}) {
    const expected = deriveExpectedPolicy({ agents, settings });
    const mismatches = [];
    const errors = [];

    const helloPolicy = routerHello?.policy ?? routerHello?.hello?.policy ?? null;
    if (!isPlain(helloPolicy) || !Number.isSafeInteger(helloPolicy.revision) || helloPolicy.revision < 1) {
        errors.push('missing_hello_policy');
    }

    const observedHello = isPlain(helloPolicy)
        ? {
            revision: Number.isSafeInteger(helloPolicy.revision) ? helloPolicy.revision : null,
            off: cleanQualifiedList(helloPolicy.off),
            scanPrivateHome: cleanQualifiedList(helloPolicy.scanPrivateHome),
            diskMetrics: cleanDiskMetrics(helloPolicy.diskMetrics),
        }
        : null;

    if (observedHello) {
        if (!arraysEqual(expected.off, observedHello.off)) {
            mismatches.push({ field: 'off', expected: expected.off, actual: observedHello.off });
        }
        if (!arraysEqual(expected.scanPrivateHome, observedHello.scanPrivateHome)) {
            mismatches.push({ field: 'scanPrivateHome', expected: expected.scanPrivateHome, actual: observedHello.scanPrivateHome });
        }
        if (!arraysEqual(expected.diskMetrics, observedHello.diskMetrics)) {
            mismatches.push({ field: 'diskMetrics', expected: expected.diskMetrics, actual: observedHello.diskMetrics });
        }
    }

    const status = monitorStatus ? adaptStatus(monitorStatus) : null;
    const statusPolicy = status?.policy ?? null;

    let freshAck = true;
    if (!isPlain(monitorAck)) {
        freshAck = false;
        errors.push('missing_monitor_ack');
    } else {
        if (monitorAck.stale === true) {
            freshAck = false;
            errors.push('stale_monitor_ack');
        }
        if (!Number.isFinite(monitorAck.ackedAt)) {
            freshAck = false;
            errors.push('unacknowledged_policy');
        } else if (Number.isFinite(monitorAck.sentAt) && monitorAck.ackedAt < monitorAck.sentAt) {
            freshAck = false;
            errors.push('stale_ack_timestamp');
        }
        if (Number.isSafeInteger(monitorAck.beforeRevision)
            && (!Number.isSafeInteger(monitorAck.revision) || monitorAck.revision <= monitorAck.beforeRevision)) {
            freshAck = false;
            errors.push('non_advancing_ack_revision');
        }
        if (monitorAck.notApplied === true || statusPolicy?.notApplied === true) {
            freshAck = false;
            errors.push('policy_not_applied');
        }
        if (monitorAck.error || statusPolicy?.error) {
            freshAck = false;
            errors.push(`policy_error:${String(monitorAck.error || statusPolicy.error)}`);
        }
        if (monitorAck.diskUnsupported === true || statusPolicy?.diskUnsupported === true) {
            freshAck = false;
            errors.push('disk_metrics_unsupported');
        }
    }

    const targetRevision = observedHello?.revision ?? null;
    let revisionMatch = targetRevision !== null;
    if (targetRevision !== null && isPlain(monitorAck) && monitorAck.revision !== targetRevision) {
        revisionMatch = false;
        mismatches.push({ field: 'ack.revision', expected: targetRevision, actual: monitorAck.revision ?? null });
    }
    if (targetRevision !== null && statusPolicy?.revision != null && statusPolicy.revision !== targetRevision) {
        revisionMatch = false;
        mismatches.push({ field: 'status.policy.revision', expected: targetRevision, actual: statusPolicy.revision });
    }

    const auditCandidates = Array.isArray(routerAudit) ? routerAudit : (isPlain(routerAudit) ? [routerAudit] : []);
    const matchedAudit = targetRevision !== null
        ? auditCandidates.find((entry) => isPlain(entry) && entry.revision === targetRevision)
        : null;
    let auditMatch = false;
    if (!matchedAudit) {
        errors.push('missing_matching_router_audit');
    } else {
        const callerOk = typeof matchedAudit.callerAgentId === 'string'
            && matchedAudit.callerAgentId.length > 0
            && (!expectedCallerAgentId || matchedAudit.callerAgentId === expectedCallerAgentId);
        const actionOk = matchedAudit.action === undefined || matchedAudit.action === 'workspace_processes_policy_set';
        if (!callerOk) {
            mismatches.push({
                field: 'routerAudit.callerAgentId',
                expected: expectedCallerAgentId,
                actual: matchedAudit.callerAgentId ?? null,
            });
        }
        if (!actionOk) {
            mismatches.push({
                field: 'routerAudit.action',
                expected: 'workspace_processes_policy_set',
                actual: matchedAudit.action ?? null,
            });
        }
        auditMatch = callerOk && actionOk;
    }

    const listsMatch = observedHello !== null
        && !mismatches.some((item) => ['off', 'scanPrivateHome', 'diskMetrics'].includes(item.field));

    return {
        ok: mismatches.length === 0 && errors.length === 0,
        expected,
        observedHello,
        revision: targetRevision,
        callerAgentId: matchedAudit?.callerAgentId ?? null,
        mismatches,
        errors,
        checks: {
            listsMatch,
            revisionMatch,
            freshAck,
            auditMatch,
        },
    };
}
