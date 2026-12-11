// The audit trail: switch changes, settings changes, finding actions and stop-button presses, with the identity of the
// administrator (plan 4.3 "Audit").
import { fail } from '../errors.mjs';

export function auditList(args, ctx) {
    const limit = args.limit === undefined ? 200 : args.limit;
    if (!Number.isSafeInteger(limit) || limit < 1) throw fail('bad_request', 'limit must be a positive integer.');
    const since = args.since === undefined ? 0 : args.since;
    if (!Number.isFinite(since) || since < 0) throw fail('bad_request', 'since must be a time in milliseconds.');
    if (args.action !== undefined && (typeof args.action !== 'string' || args.action.length > 64)) throw fail('bad_request', 'action is not valid.');
    return { entries: ctx.store.listAudit({ since, action: args.action, limit: Math.min(limit, 500), before: args.before }) };
}

export const auditOps = Object.freeze({ security_monitor_audit_list: auditList });
