import { inspectLiveFixture, liveObservationCommands, publishBinding, runningProbeId } from './liveFixture.mjs';
import { executeLiveAcceptance } from './liveAcceptance.mjs';
import { createLiveObserver } from './liveObserver.mjs';
import { runT6Acceptance } from './acceptanceRunner.mjs';
import { PROBE_REF } from './fixturePackage.mjs';

function requireState(ok, message) {
    if (!ok) throw new Error(message);
}

export function unwrapToolResult(result) {
    const error = result?.rawText?.match(/^MCP error -?\d+: ([a-z0-9_]+):/i)?.[1] || result?.error;
    if (error || result?.ok === false || result?.rawText !== undefined) {
        const code = typeof error === 'string' && /^[a-z0-9_]+$/i.test(error) ? error : 'unexpected_tool_failure';
        throw Object.assign(new Error(code), { code });
    }
    return result;
}

// The Monitor can settle a pending Stop from the process stream before the
// Marketplace reply arrives. The later browser report must still be audited.
export function verifyStopAudit({ entries, updated, id, requestId, owner, outcome }) {
    const targetMatches = target => target?.instance === owner.instance
        && target?.enableGeneration === owner.enableGeneration && target?.container === owner.container;
    const final = updated?.finding?.stop;
    if (!requestId || final?.requestId !== requestId || final.outcome !== outcome
        || !targetMatches(final.target) || final.resumedAt || !Array.isArray(entries)) return false;
    const rows = entries.filter(row => row.subject === id && row.detail?.requestId === requestId
        && row.detail.agent === PROBE_REF);
    const start = rows.find(row => row.action === 'finding.stop_requested' && targetMatches(row.detail.target));
    const reply = rows.find(row => row.action === 'finding.stop_outcome' && row.detail.outcome === outcome
        && row.detail.applied === updated.applied);
    if (!start || !reply || !start.actor?.id || start.actor.id !== reply.actor?.id
        || Number(start.id) >= Number(reply.id)) return false;
    if (updated.applied === true) return true;
    return outcome === 'disabled' && updated.applied === false && final.observed === 'no-programs'
        && rows.some(row => row.action === 'finding.stop_observed' && row.actor?.id === 'internal:monitor'
            && row.detail.outcome === outcome && row.detail.observed === final.observed
            && row.at === final.outcomeAt && Number(start.id) < Number(row.id) && Number(row.id) < Number(reply.id));
}

export function operatorSessions({ admin, fixture, previous, inspectId = runningProbeId, observe = () => {} }) {
    function endpoint(agent) {
        return { async tool(name, args) {
            if (new URL(admin.page.url()).origin !== fixture.origin) throw new Error('Operator session origin changed');
            const value = unwrapToolResult(await admin.tool(name, args, agent));
            observe(name, value);
            return value;
        } };
    }
    const monitor = endpoint('securityMonitorAgent');
    const probe = endpoint('securityProbeAgent');
    const stop = async (finding, stale) => {
        const id = String(finding.id);
        const subject = (await monitor.tool('security_monitor_finding_get', { id })).finding;
        const owner = subject?.owner;
        const expectedId = fixture.agentContainerIds.securityProbeAgent;
        requireState(subject?.agent === PROBE_REF && subject.rule === 'R2' && !owner?.canary
            && owner?.container === fixture.containerName && owner.instance === fixture.instanceId
            && owner.enableGeneration === fixture.enableGeneration && inspectId(fixture) === expectedId,
        'Refusing to target another agent or instance');
        const expected = stale ? previous : { expectedInstanceId: owner.instance, expectedEnableGeneration: owner.enableGeneration };
        requireState(expected?.expectedInstanceId && expected.expectedEnableGeneration
            && (!stale || (expected.expectedInstanceId !== owner.instance && expected.expectedEnableGeneration !== owner.enableGeneration)),
        'Missing distinct previous fixture identity');
        const request = await monitor.tool('security_monitor_finding_update', { id, action: 'stop_requested' });
        const { requestId } = request;
        requireState(requestId && request.finding?.stop?.requestId === requestId
            && request.finding.stop.target.instance === owner.instance && request.finding.stop.target.enableGeneration === owner.enableGeneration
            && inspectId(fixture) === expectedId, 'Stop target or request changed');
        const reply = await admin.marketplace({
            action: 'disable_agent', agentRef: PROBE_REF, instance: owner.container,
            expectedInstanceId: expected.expectedInstanceId, expectedEnableGeneration: expected.expectedEnableGeneration,
        });
        const outcome = reply.status === 409 && reply.body?.error === 'stale_target' ? 'stale_target'
            : reply.status === 200 && reply.body?.ok === true ? 'disabled' : 'refused';
        const updated = await monitor.tool('security_monitor_finding_update', { id, action: 'stop_outcome', requestId, outcome });
        const afterId = inspectId(fixture);
        const { entries } = await monitor.tool('security_monitor_audit_list', { limit: 100 });
        const auditVerified = verifyStopAudit({ entries, updated, id, requestId, owner, outcome });
        return { ok: outcome === (stale ? 'stale_target' : 'disabled'), statusCode: reply.status, outcome,
            auditVerified, identityVerified: stale ? afterId === expectedId : afterId === null, requestId, findingId: id };
    };
    return { monitor, probe, verifyStaleTarget: ({ finding }) => stop(finding, true),
        verifyMarketplaceStop: ({ finding }) => stop(finding, false) };
}

// The caller owns a real authenticated Explorer browser session. Its credentials never enter the evidence.
export async function runLiveHarness({ admin, previous, observe, ...options }) {
    const { env, keyPair } = options;
    const inspected = inspectLiveFixture(options);
    const { fixture, quotas, preflight } = inspected;
    const who = await admin.identity();
    requireState(who.status === 200 && who.roles.includes('admin') && !who.roles.includes('guest')
        && new URL(admin.page.url()).origin === fixture.origin, 'Verified fixture administrator required');
    const sessions = operatorSessions({ admin, fixture, previous, observe });
    const status = await sessions.probe.tool('security_probe_status', {});
    const monitor = await sessions.monitor.tool('security_monitor_status_get', {});
    requireState(status.mode === 'disposable-test' && status.targetAgent === PROBE_REF && status.bootId
        && !status.reconcileRequired && !status.journalPending && !status.activeLease && !status.cleanupPending
        && monitor.status?.ai?.state === 'off' && monitor.status.stream.connected, 'Unexpected fixture state');
    fixture.bootId = status.bootId;
    return runT6Acceptance({
        env, dryRun: false, fixture, quotas, preflight,
        async executeLiveFn({ guard }) {
            publishBinding({ inspected, bootId: fixture.bootId, keyPair });
            // Host filesystem propagation can lag atomic replacement on a virtualized mount.
            const deadline = Date.now() + 5000;
            while (true) {
                const ready = await sessions.probe.tool('security_probe_status', {});
                requireState(ready.bootId === fixture.bootId && !ready.reconcileRequired && !ready.activeLease,
                    'Probe changed during trust publication');
                if (ready.readiness?.canLaunch === true && ready.limitsEnforced === true
                    && ready.quotas?.enforced === true && ready.readiness.keyId === keyPair.keyId) break;
                requireState(Date.now() < deadline, 'Signed fixture readiness failed');
                await new Promise(resolve => setTimeout(resolve, 200));
            }
            const observer = createLiveObserver({ fixture, sessions, ...liveObservationCommands(fixture) });
            return executeLiveAcceptance({ fixture, sessions, keyPair, observer, guard, sourceRevisions: fixture.sourceRevisions });
        },
    });
}
