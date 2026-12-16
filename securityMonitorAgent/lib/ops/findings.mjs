// Findings tools: list, get, and the actions an administrator takes on one (acknowledge, dismiss, flag, note, and the two
// records of the stop button). Every mutation writes its audit row, with the administrator's verified identity, in the
// same transaction and before the answer.
import { randomUUID } from 'node:crypto';
import { fail } from '../errors.mjs';
import { SELF_AGENT } from '../settings.mjs';
import { parseFindingId } from '../store.mjs';

export const FINDING_STATUSES = Object.freeze(['open', 'acknowledged', 'dismissed', 'false_positive']);
export const SEVERITIES = Object.freeze(['high', 'medium', 'low']);
export const STOP_OUTCOMES = Object.freeze(['disabled', 'stale_target', 'instance_not_found', 'refused', 'no_answer', 'not_sent']);
// No stop button (and no stop record) for these (plan 4.4): disabling them takes down sign-in, the page or the monitor.
const NO_STOP = new Set(['AchillesIDE/explorer', 'AchillesIDE/userPersistoAgent', SELF_AGENT, 'ploinky', 'unknown']);
const MAX_LIMIT = 500;

// A finding as the tools answer it. The row keeps its `email` column and its `notify_at` time (migrations are not undone, and a
// later re-enable of the e-mail alerts reads them), but e-mail alerts are deferred (owner decision 2026-12-11): no tool shows an
// e-mail delivery state or the notifier's own `notifyAt`.
export function publishedFinding(finding) {
    if (!finding || typeof finding !== 'object') return finding;
    const { email, notifyAt, ...rest } = finding;
    return rest;
}

function limitOf(value, fallback = 200) {
    if (value === undefined) return fallback;
    if (!Number.isSafeInteger(value) || value < 1) throw fail('bad_request', 'limit must be a positive integer.');
    return Math.min(value, MAX_LIMIT);
}

export function findingsList(args, ctx) {
    const filter = { limit: limitOf(args.limit) };
    if (args.status !== undefined && args.status !== null && args.status !== 'all') {
        if (!FINDING_STATUSES.includes(args.status)) throw fail('bad_request', 'status must be open, acknowledged, dismissed or false_positive.');
        filter.status = args.status;
    }
    if (args.severity !== undefined) {
        if (!SEVERITIES.includes(args.severity)) throw fail('bad_request', 'severity must be high, medium or low.');
        filter.severity = args.severity;
    }
    if (typeof args.agent === 'string') filter.agent = args.agent;
    if (typeof args.rule === 'string') filter.rule = args.rule.slice(0, 64);
    if (args.before !== undefined) filter.before = args.before;
    const findings = ctx.store.listFindings(filter).map(publishedFinding);
    return { findings, count: findings.length };
}

export function findingGet(args, ctx) {
    const finding = ctx.store.getFinding(args.id);
    if (!finding) throw fail('not_found', 'The finding does not exist.');
    return { finding: publishedFinding(finding) };
}

export function findingUpdate(args, ctx) {
    const { store, actor } = ctx;
    const id = parseFindingId(args.id);
    const action = args.action;
    const finding = store.getFinding(id);
    if (!finding) throw fail('not_found', 'The finding does not exist.');
    const at = ctx.now();
    const by = ctx.identity(actor);
    let requestId;
    let applied = true;
    let targetAbsent = false;
    let auditDetail = {};
    store.transaction(() => {
        switch (action) {
            case 'acknowledge':
                store.setFindingStatus(id, 'acknowledged');
                break;
            case 'dismiss':
                store.setFindingStatus(id, 'dismissed');
                break;
            case 'false_positive':
                store.setFindingStatus(id, 'false_positive');
                break;
            case 'reopen':
                store.setFindingStatus(id, 'open');
                break;
            case 'note': {
                const note = typeof args.note === 'string' ? args.note.trim() : '';
                if (!note) throw fail('bad_request', 'The note is empty.');
                store.addFindingNote(id, { at, by: by.name, text: note });
                break;
            }
            case 'stop_requested':
                if (finding.rule === 'behavior-anomaly' || NO_STOP.has(finding.agent) || finding.owner?.canary === true) throw fail('stop_not_allowed', 'There is no stop action for this finding.');
                requestId = randomUUID();
                // Noted now, from the monitor's own view: a target that is already gone cannot be proven stopped by its absence.
                targetAbsent = ctx.processor.stopTargetAbsent(finding.agent, finding.owner?.instance, at) === true;
                auditDetail = { requestId, target: finding.owner, ...(targetAbsent ? { targetAbsent } : {}) };
                store.setFindingStop(id, { requestId, requestedAt: at, requestedBy: by.name, requestedById: by.id, target: finding.owner, outcome: null, outcomeAt: null, ...(targetAbsent ? { targetAbsent } : {}) });
                break;
            case 'stop_outcome': {
                if (finding.rule === 'behavior-anomaly') throw fail('stop_not_allowed', 'There is no stop action for this finding.');
                if (!finding.stop) throw fail('no_stop_requested', 'No stop was requested for this finding.');
                if (!STOP_OUTCOMES.includes(args.outcome)) throw fail('bad_request', 'The outcome is not one of the known stop outcomes.');
                requestId = args.requestId;
                if (typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestId)
                    || !store.stopRequestAudit(id, requestId, by.id)) throw fail('bad_request', 'The stop request does not match this administrator.');
                // The page's own stale_target for a request the monitor already settled that way confirms it and nothing else does.
                const confirms = args.outcome === 'stale_target' && finding.stop.outcome === 'stale_target' && finding.stop.observed === 'absent-at-request';
                applied = finding.stop.requestId === requestId && finding.stop.requestedById === by.id && !finding.stop.resumedAt
                    && (confirms || (finding.stop.outcome == null && !finding.stop.observed));
                auditDetail = { requestId, outcome: args.outcome, applied, ...(applied && confirms ? { confirmedObservation: true } : {}) };
                if (!applied) break;
                if (confirms) {
                    if (typeof args.code === 'string' && args.code) store.setFindingStop(id, { ...finding.stop, code: args.code.slice(0, 64) });
                    break;
                }
                const stop = { ...finding.stop, outcome: args.outcome, outcomeAt: at };
                if (typeof args.code === 'string' && args.code) stop.code = args.code.slice(0, 64);
                store.setFindingStop(id, stop);
                break;
            }
            default:
                throw fail('bad_request', 'Unknown finding action.');
        }
        ctx.audit(actor, `finding.${action}`, { subject: String(id), agent: finding.agent, rule: finding.rule, ...auditDetail });
    });
    // A stop request without an outcome is one the stream can settle (P2): the processor learns of it at once.
    if (action === 'stop_outcome' || action === 'stop_requested') ctx.processor.refreshStops();
    return { finding: publishedFinding(store.getFinding(id)), ...(requestId ? { requestId } : {}), ...(action === 'stop_outcome' ? { applied } : {}) };
}

export const findingsOps = Object.freeze({
    security_monitor_findings_list: findingsList,
    security_monitor_finding_get: findingGet,
    security_monitor_finding_update: findingUpdate,
});
