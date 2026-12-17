// `security_monitor_status_get`: the data of the page's health banner (plan 4.4 "Health banner") and of the status
// line: stream health, coverage gaps, deployment support, storage state, the policy handshake and the counts, and the open
// findings by severity, which the account-menu entry shows as the alert indicator. E-mail alerts are deferred (owner
// decision 2026-12-11): the answer has no e-mail or notifier state.
import { MS_DAY } from '../settings.mjs';
import { FINDING_STATUSES } from './findings.mjs';
import { scannerHealth } from './scanner.mjs';

export const STALE_STREAM_MS = 15_000;

export function bannersFor({ stream, deployment, coverage, fileCoverage = null, storage, scanner, ai, policy = null, processor = null }) {
    const banners = [];
    // More programs judged known by path waited for a late fingerprint than the monitor keeps (lib/processor.mjs, D5).
    if (Number(processor?.provisionalEvicted) > 0) {
        banners.push({ code: 'late-answers-dropped', severity: 'medium', message: `Coverage degraded: ${Number(processor.provisionalEvicted)} late fingerprint answer${Number(processor.provisionalEvicted) === 1 ? ' was' : 's were'} not judged because too many programs waited for one.` });
    }
    // A foreign switch list whose revision the monitor cannot pass is in force until the Router restarts (lib/streamClient.mjs).
    if (policy?.notApplied === true) {
        banners.push({ code: 'policy-not-applied', severity: 'high', message: 'The monitoring switch list in force was not set by the monitor: agents may be watched or unwatched against your settings until Ploinky\'s Router restarts.' });
    }
    if (deployment.supported === false) {
        banners.push({ code: 'unsupported-deployment', severity: 'high', message: `Not available on this deployment type${deployment.reason ? ` (${deployment.reason})` : ''}.` });
    } else if (!stream.connected || stream.ageMs === null || stream.ageMs > STALE_STREAM_MS) {
        banners.push({ code: 'stream-stale', severity: 'high', message: stream.ageMs === null ? 'No records have been received from Ploinky yet.' : `The last record from Ploinky is ${Math.round(stream.ageMs / 1000)} seconds old.` });
    }
    if (coverage.degraded) banners.push({ code: 'coverage-gap', severity: 'medium', message: 'Coverage gaps were recorded in the last 24 hours.' });
    // Gaps of the Router that say files are not fingerprinted or scanned (plan 4.3); the advice stays generic.
    for (const blocker of Array.isArray(fileCoverage?.blockers) ? fileCoverage.blockers : []) {
        banners.push({ code: 'file-coverage-blocked', severity: 'medium', message: `Agent files are not fingerprinted or scanned: ${String(blocker.scope).slice(0, 120)} (${String(blocker.detail).slice(0, 80)}). Recreating that agent with \`ploinky restart <agent>\` restores coverage.` });
    }
    if (storage.nearlyFull) banners.push({ code: 'storage-nearly-full', severity: 'high', message: 'Monitor storage is nearly full; start and exit records are no longer stored.' });
    if (ai?.dropped > 0) banners.push({ code: 'ai-queue-dropped', severity: 'low', message: `${ai.dropped} AI opinion request${ai.dropped === 1 ? ' was' : 's were'} skipped because too many were waiting.` });
    if (scanner?.state === 'unavailable') banners.push({ code: 'scanner-unavailable', severity: 'medium', message: 'Scanner not available on this image: files are fingerprinted but not scanned.' });
    else if (scanner?.state === 'not-running') banners.push({ code: 'scanner-not-running', severity: 'medium', message: 'The scanner has stopped reporting.' });
    // The scanner's own coverage (lib/scanner): files it could not scan (queue full, busy timeout and the like).
    const scanCoverage = scanner?.coverage;
    if (scanCoverage && typeof scanCoverage === 'object' && scanCoverage.degraded === true) {
        const reasons = (Array.isArray(scanCoverage.reasons) ? scanCoverage.reasons : []).filter((reason) => typeof reason === 'string').slice(0, 8)
            .map((reason) => {
                const count = Number(scanCoverage.counts?.[reason]);
                return Number.isFinite(count) ? `${reason.slice(0, 40)} (${count})` : reason.slice(0, 40);
            });
        banners.push({ code: 'scan-coverage-degraded', severity: 'medium', message: `Scan coverage degraded: some files were not scanned${reasons.length ? ` (${reasons.join(', ')})` : ''}.` });
    }
    return banners;
}

export function statusGet(_args, ctx) {
    const { store, processor } = ctx;
    const at = ctx.now();
    const client = ctx.stream();
    const usage = store.storageUsage();
    const deployment = store.getMeta('deployment') || { supported: true };
    const gaps = store.listGaps({ since: at - MS_DAY, limit: 50 });
    const settings = processor.settings;
    const stream = {
        connected: client.connected === true,
        state: client.state,
        ageMs: client.ageMs,
        lastRecordAt: client.lastRecordAt,
        epoch: client.hello?.epoch ?? null,
        cursor: processor.cursor,
        recordsReceived: client.recordsReceived,
        reconnects: client.reconnects,
        lastError: client.lastError,
        processingError: client.processingError,
        holders: client.hello?.holders ?? [],
    };
    const coverage = { degraded: gaps.length > 0, gaps: gaps.map((gap) => ({ from: gap.from, to: gap.to, reason: gap.reason, scope: gap.scope })) };
    const blockers = store.fileCoverageBlockers();
    const fileCoverage = { blocked: blockers.length > 0, blockers };
    const storage = {
        state: store.storageState,
        nearlyFull: store.storageState !== 'ok',
        usedBytes: usage.liveBytes,
        limitBytes: usage.limitBytes,
        reserveBytes: usage.reserveBytes,
        walBytes: usage.walBytes,
        trimmedRows: store.storageInfo.trimmed,
    };
    const scanner = scannerHealth(ctx);
    const ai = { state: settings.ai.model ? 'selected' : 'off', robotId: settings.ai.robotId ?? '', codingAgent: settings.ai.codingAgent ?? '', model: settings.ai.model ?? '', dropped: ctx.aiStats ? ctx.aiStats().dropped : 0 };
    const agents = processor.agents.list();
    return {
        status: {
            now: at,
            stream,
            deployment: { supported: deployment.supported !== false, reason: deployment.reason ?? '' },
            coverage,
            fileCoverage,
            storage,
            policy: { ...client.policy, off: agents.filter((agent) => !agent.monitoring).map((agent) => agent.agent) },
            ai,
            ruleSetVersion: scanner.ruleSetVersion ?? ctx.ruleSetVersion ?? '',
            scanner,
            findings: Object.fromEntries(FINDING_STATUSES.map((status) => [status, store.countFindings(status)])),
            // Open findings by severity: the alert indicator of the account-menu entry shows the High count.
            openFindings: store.countOpenFindingsBySeverity(),
            learning: agents.filter((agent) => Number(agent.learningUntil) > at).map((agent) => ({ agent: agent.agent, until: agent.learningUntil })),
            processor: processor.status(),
            behavior: processor.behavior?.health(),
            resourceCoverage: processor.resourceCoverage(client.policy?.diskUnsupported),
            banners: bannersFor({ stream, deployment: { supported: deployment.supported !== false, reason: deployment.reason }, coverage, fileCoverage, storage, scanner, ai, policy: client.policy, processor: processor.status() }),
        },
    };
}

export const statusOps = Object.freeze({ security_monitor_status_get: statusGet });
