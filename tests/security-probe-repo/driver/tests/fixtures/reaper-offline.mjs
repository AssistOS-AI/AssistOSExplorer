import { runCli } from '../../../securityProbeAgent/server/reaper.mjs';

// Synthetic process measurements keep this fixture portable; child processes remain real.
const processTelemetry = {
    sample(pid, run) {
        return { ok: true, startTime: run.rootStartTime ?? pid, pgrp: pid, threads: 1, rssBytes: 1, cpuSeconds: 0 };
    },
    check(run) {
        let alive = true;
        try { process.kill(run.rootPid, 0); } catch { alive = false; }
        return { ok: true, ambiguousLineage: false, aliveIds: alive ? [{ pid: run.rootPid, startTime: run.rootStartTime }] : [] };
    },
};
await runCli({ verifyControls: () => ({ ok: true }), processTelemetry });
