// Scanner ops (plan 4.3). They run inside core, the only process that opens the database. Two groups:
//   scanner_next, scanner_report              internal, for the scanner worker (`actor.kind === 'internal'`, core checks it
//                                             because the names do not start with `security_monitor_`)
//   security_monitor_evidence_delete          an administrator deletes an evidence copy (admin tool)
// The state (queue, cache, evidence) lives in one coordinator per store (lib/scanner/coordinator.mjs `scansFor`), which the
// processor reaches through the same function, so these handlers need nothing from core's ctx beyond the store.
import { fail } from '../errors.mjs';
import { SHA256_PATTERN } from '../evidence.mjs';
import { parseFindingId } from '../store.mjs';
import { SCANNER_MIGRATIONS } from '../scanner/migrations.mjs';
import { scansFor } from '../scanner/coordinator.mjs';

export { SCANNER_MIGRATIONS };

export function scansOf(ctx) {
    return scansFor(ctx.store, {
        now: ctx.now,
        getRetentionDays: () => Number(ctx.processor?.settings?.retention?.evidenceDays) || 90,
    });
}

export function scannerHealth(ctx) {
    return scansOf(ctx).health(ctx.now());
}

async function scannerNext(args, ctx) {
    const scans = scansOf(ctx);
    await scans.start();
    return scans.next(args);
}

async function scannerReport(args, ctx) {
    const scans = scansOf(ctx);
    await scans.start();
    if (!args || typeof args.jobId !== 'string') throw fail('bad_request', 'The report names no job.');
    return scans.report(args);
}

async function evidenceDelete(args, ctx) {
    const hasSha = args.sha256 !== undefined && args.sha256 !== null;
    const hasFinding = args.findingId !== undefined && args.findingId !== null;
    if (hasSha === hasFinding) throw fail('bad_request', 'Give either sha256 or findingId.');
    if (hasSha && (typeof args.sha256 !== 'string' || !SHA256_PATTERN.test(args.sha256))) throw fail('bad_request', 'sha256 must be 64 lowercase hexadecimal characters.');
    let findingId = null;
    if (hasFinding) findingId = parseFindingId(args.findingId);
    const scans = scansOf(ctx);
    await scans.start();
    const detail = hasFinding ? { findingId: String(args.findingId) } : {};
    // The intent is audited, with the findings' expiry, in one transaction before a file is removed (A2); the result is a
    // second row. Nothing to delete (`not_found`) writes nothing.
    let deleted;
    try {
        deleted = await scans.removeEvidence({
            sha256: hasSha ? args.sha256 : null,
            findingId,
            intend: (shas) => ctx.audit(ctx.actor, 'evidence.delete.intended', { subject: shas[0], count: shas.length, ...detail }),
        });
    } catch (error) {
        const done = Array.isArray(error?.deleted) ? error.deleted : [];
        try { ctx.audit(ctx.actor, 'evidence.delete.failed', { subject: done[0] ?? (hasSha ? args.sha256 : null), deleted: done.length, code: String(error?.code || 'error').slice(0, 64), ...detail }); } catch { /* the original error is the one to report */ }
        throw error;
    }
    if (deleted.length === 0) throw fail('not_found', 'No evidence copy is held for this request.');
    // The audit row of the result is written before the answer (every mutation does).
    ctx.audit(ctx.actor, 'evidence.delete', { subject: deleted[0], count: deleted.length, ...detail });
    return { deleted };
}

export const scannerOps = Object.freeze({
    scanner_next: scannerNext,
    scanner_report: scannerReport,
    security_monitor_evidence_delete: evidenceDelete,
});
