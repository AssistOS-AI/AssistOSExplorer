// The map of operation names to handlers `(args, ctx)`, assembled from lib/ops/*.mjs. A later phase adds one import line
// and one spread (Phase 4 evidence).
//
// Who may call: an operation whose name starts with `security_monitor_` is a tool and needs an administrator actor
// (lib/admin.mjs); every other operation is internal (the scanner) and needs an actor of kind `internal`.
// The scanner's `scanner_*` operations are of the second kind and never reachable by a user. E-mail alerts are deferred
// (owner decision 2026-12-11): the notifier's operations (lib/ops/notify.mjs) and the `security_monitor_notify_status` tool
// are not registered.
import { behaviorOps } from './behavior.mjs';
import { agentsOps } from './agents.mjs';
import { aiOps } from './ai.mjs';
import { auditOps } from './audit.mjs';
import { findingsOps } from './findings.mjs';
import { programsOps } from './programs.mjs';
import { scannerOps } from './scanner.mjs';
import { settingsOps } from './settings.mjs';
import { statusOps } from './status.mjs';

export const OPS = Object.freeze({
    ...statusOps,
    ...findingsOps,
    ...agentsOps,
    ...behaviorOps,
    ...programsOps,
    ...settingsOps,
    ...auditOps,
    ...aiOps,
    ...scannerOps,
});

export function accessOf(op) {
    return op.startsWith('security_monitor_') ? 'admin' : 'internal';
}
