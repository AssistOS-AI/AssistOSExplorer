export function adaptEvidenceEnvelopeForVerifier(envPayload, run) {
    if (!envPayload || typeof envPayload !== 'object') return {};
    // Support direct verifier payloads (used in isolated T3 unit tests) as well as driver-signed evidenceEnvelope.
    if (!envPayload.observations) return envPayload;

    const obs = envPayload.observations || {};
    const baseSrc = envPayload.baseline || {};
    const toVerifierFindings = (f) => (f && typeof f === 'object' && 'reportedCount' in f ? { ...f, count: f.reportedCount } : f);
    const baseline = {
        status: baseSrc.status ?? null,
        settings: baseSrc.settings ?? null,
        findings: toVerifierFindings(baseSrc.findings ?? null),
        programs: baseSrc.programs ?? null,
        behavior: baseSrc.behaviorProfile ?? baseSrc.behavior ?? null,
        monitorIdentity: baseSrc.monitorIdentity
            ? {
                processId: baseSrc.monitorIdentity.pid ?? baseSrc.monitorIdentity.processId ?? null,
                startedAt: baseSrc.monitorIdentity.startedAt ?? null,
            }
            : null,
        stream: {
            epoch: baseSrc.epoch ?? baseSrc.stream?.hello?.epoch ?? envPayload.interval?.epoch ?? null,
            seq: baseSrc.stream?.continuity?.lastSeq ?? envPayload.interval?.startSeq ?? null,
        },
    };

    const post = {
        status: obs.postStatus ? { status: obs.postStatus } : (obs.status ?? null),
        settings: obs.postSettings ? { settings: obs.postSettings } : (obs.settings ?? null),
        findings: toVerifierFindings(obs.findings ?? null),
        findingDetails: obs.findings?.details ?? obs.findingDetails ?? null,
        programs: obs.programs ?? null,
        behavior: obs.behaviorProfile ?? obs.behavior ?? null,
        monitorIdentity: obs.monitorIdentity
            ? {
                processId: obs.monitorIdentity.pid ?? obs.monitorIdentity.processId ?? null,
                startedAt: obs.monitorIdentity.startedAt ?? null,
            }
            : null,
        stream: {
            epoch: envPayload.interval?.epoch ?? obs.postStatus?.stream?.epoch ?? null,
            seq: envPayload.interval?.endSeq ?? obs.postStatus?.stream?.cursor?.seq ?? null,
        },
    };

    const uncertainty = Array.isArray(envPayload.uncertainty) ? envPayload.uncertainty : [];
    const conflictCodes = [];
    if (uncertainty.some((u) => u.code === 'conflicting_evidence')) conflictCodes.push('conflicting_evidence');
    if (Array.isArray(obs.findings?.detailInconsistencies) && obs.findings.detailInconsistencies.length > 0) {
        conflictCodes.push('findings_detail_inconsistency');
    }
    const trace = {
        epoch: envPayload.interval?.epoch ?? null,
        contiguous: envPayload.interval?.contiguous === true && obs.streamContinuity?.contiguous === true
            && envPayload.completeness?.streamContiguous === true
            && envPayload.completeness?.monitorStable === true
            && envPayload.completeness?.policyVerified === true,
        missingSeqs: obs.streamContinuity?.gaps || [],
        monitorRestarted: uncertainty.some((u) => u.code === 'monitor_restarted'),
        conflictingEvidence: conflictCodes.length > 0 ? conflictCodes : false,
        occurrences: obs.occurrences ?? undefined,
        evaluator: obs.evaluator ?? undefined,
        launchSeq: obs.launchSeq ?? undefined,
        clockOrderProof: obs.clockOrderProof ?? undefined,
        policyChanges: obs.policyComparison?.ok === false && obs.policyComparison?.code !== 'hello_policy_unobserved'
            ? obs.policyComparison.mismatches
            : undefined,
    };

    return {
        agent: obs.postAgentRow?.agent ?? envPayload.agent ?? null,
        agentMode: obs.postAgentRow?.mode ?? envPayload.agentMode ?? 'strict',
        launch: {
            expectedKey: obs.target?.expectedKey,
            identity: obs.target?.identity,
        },
        baseline,
        post,
        trace,
        observation: obs.observation,
        evaluation: obs.evaluation,
    };
}
