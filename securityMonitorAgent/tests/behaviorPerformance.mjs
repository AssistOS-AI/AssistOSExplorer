// Offline matched replay. Usage: node tests/behaviorPerformance.mjs BASE_AGENT_DIR [CANDIDATE_AGENT_DIR]
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, stat, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import { pathToFileURL, fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const self = fileURLToPath(import.meta.url);
const agent = 'AchillesIDE/gitAgent';
const load = async (root, file) => import(pathToFileURL(path.join(root, file)).href);
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
async function size(dir) {
    let total = 0;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        const name = path.join(dir, entry.name);
        total += entry.isDirectory() ? await size(name) : (await stat(name)).size;
    }
    return total;
}
async function child(root, enabled) {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'sm-performance-'));
    let core;
    try {
        const [{ startCore }, { createClock, grant, sharedInvocationAuth }, { createStream, program, asItems }, { actorForIpc }] = await Promise.all([
            load(root, 'server/core.mjs'), load(root, 'tests/helpers.mjs'), load(root, 'tests/streamRecords.mjs'), load(root, 'lib/admin.mjs'),
        ]);
        const { authInfoFromInvocation } = await import(pathToFileURL(sharedInvocationAuth).href);
        const actor = actorForIpc(authInfoFromInvocation(grant({ tool: 'security_monitor_status_get', sub: 'user:sso:42', actor: { kind: 'user', id: 'user:sso:42', roles: ['admin'] }, usr: { id: 'sso:42', username: 'ana', roles: ['admin'] } })));
        const clock = createClock(1_800_000_000_000);
        const stream = createStream({ at: clock.now() });
        const programs = Array.from({ length: 1000 }, (_, i) => program(i + 10, { agent, fingerprint: 'a'.repeat(64) }));
        core = await startCore({ env: { SECURITY_MONITOR_DATA_ROOT: directory, PLOINKY_AGENT_ID: 'agent:AchillesIDE/securityMonitorAgent' }, now: clock.now, startStream: false, timers: false });
        const latencies = [];
        let peakRss = process.memoryUsage().rss;
        const delay = monitorEventLoopDelay({ resolution: 10 });
        delay.enable();
        const batch = async (records, firstUnnumbered = false) => {
            const start = performance.now();
            core.processor.processBatch(asItems(records, { firstUnnumbered }));
            latencies.push(performance.now() - start);
            peakRss = Math.max(peakRss, process.memoryUsage().rss);
            await new Promise(resolve => setImmediate(resolve));
        };
        const policy = { revision: 1, off: [], scanPrivateHome: [] };
        core.store.recordPolicySent({ ...policy, at: clock.now() });
        await batch([stream.firstHello({ policy })], true);
        clock.advance(1000); stream.advance(1000);
        await batch([stream.snapshot(programs)]);
        core.processor.agents.update(agent, { learningUntil: 0 });
        if (enabled) await core.dispatch({ op: 'security_monitor_behavior_profile_update', args: { agent, action: 'start', expectedRevision: 0 }, actor });
        let used = 0;
        async function phase(ticks, increment) {
            const start = latencies.length;
            for (let tick = 0; tick < ticks; tick++) {
                clock.advance(10_000);
                stream.advance(10_000);
                const records = [];
                if (tick % 6 === 0) records.push(stream.snapshot(programs));
                used += increment;
                records.push(stream.usage(programs.map(p => [p.pid, p.start, p.gen, used, 1048576])));
                await batch(records);
            }
            return percentile(latencies.slice(start), 0.95);
        }
        const observationP95Ms = await phase(78, 1);
        // Keep input batches identical on both builds. Prefill only the remaining historical
        // aggregates, outside measured batches. The real coordinator fits and scores the holdout.
        const get = async () => (await core.dispatch({ op: 'security_monitor_behavior_profile_get', args: { agent }, actor })).profile;
        const jump = (72 * 60 - 13 + 6 + 1) * 60_000;
        if (enabled) {
            const profile = await get();
            if (!profile.candidate?.metrics?.cpu?.count) throw Error('No eligible observations before historical fill');
            const history = (await load(root, 'lib/behavior/profiles.mjs')).createHistory(core.store);
            core.store.transaction(() => {
                for (let at = profile.candidate.startedAt; at < profile.candidate.until; at += 60_000) {
                    history.write(agent, { at, values: { cpu: 10000, arrivals: 0, processes: 1000, rss: 1000 },
                        opportunities: 0, resolved: 0, unverified: 0, limited: false });
                }
            });
        }
        clock.advance(jump);
        stream.advance(jump);
        const t0 = performance.now();
        core.processor.maintain();
        const fitAndMaintenanceMs = performance.now() - t0;
        if (enabled && (await get()).candidate?.state !== 'sealed') throw Error('Training window did not seal');
        await batch([stream.firstHello({ policy })], true);
        const shadowP95Ms = await phase(78, 2);
        const status = core.processor.status();
        const profile = enabled ? (await core.dispatch({ op: 'security_monitor_behavior_profile_get', args: { agent }, actor })).profile : null;
        if (status.live !== 1000 || status.errors || status.droppedOff || status.evicted || status.provisionalEvicted || status.duplicates) throw new Error(`Invalid replay: ${JSON.stringify(status)}`);
        if (enabled && (!profile.episodes.active?.shadow || profile.episodes.active.findingId ||
            profile.candidate.metrics.cpu.count !== 4320 || core.store.listFindings({ rule: 'behavior-anomaly' }).length)) {
            throw new Error(`Expected scored shadow episode: ${JSON.stringify(profile)}`);
        }
        const diskBytes = await size(directory);
        delay.disable();
        peakRss = Math.max(peakRss, process.resourceUsage().maxRSS * 1024);
        const result = { root, enabled, observationP95Ms, shadowP95Ms, fitAndMaintenanceMs, processes: programs.length, batches: latencies.length, p95Ms: percentile(latencies, 0.95), peakRssBytes: peakRss, diskBytes, eventLoopDelayP95Ms: delay.percentile(95) / 1e6, status, profile };
        await core.stop(); core = null;
        process.stdout.write(JSON.stringify(result));
    } finally {
        if (core) await core.stop();
        await rm(directory, { recursive: true, force: true });
    }
}
if (process.argv[2] === '--child') {
    await child(path.resolve(process.argv[3]), process.argv[4] === 'candidate');
} else {
    const base = process.argv[2];
    if (!base) throw new Error('Usage: node tests/behaviorPerformance.mjs BASE_AGENT_DIR [CANDIDATE_AGENT_DIR]');
    const candidate = process.argv[3] || path.resolve(here, '..');
    const runs = { baseline: [], candidate: [] };
    for (let i = 0; i < 3; i++) for (const [label, root] of [['baseline', base], ['candidate', candidate]]) {
        const run = spawnSync(process.execPath, [self, '--child', root, label], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
        if (run.status !== 0) throw new Error(`${label} run ${i + 1} failed: ${run.stderr || run.stdout}`);
        runs[label].push(JSON.parse(run.stdout));
    }
    const median = values => percentile(values, 0.5);
    const baselineP95 = median(runs.baseline.map(r => r.p95Ms));
    const candidateP95 = median(runs.candidate.map(r => r.p95Ms));
    const addedPeakRssBytes = runs.candidate.map((r, i) => r.peakRssBytes - runs.baseline[i].peakRssBytes);
    const rssLimitBytes = 32 * 1024 * 1024;
    const p95LimitMs = baselineP95 * 1.25 + 2;
    const comparison = {
        medianBaselineP95Ms: baselineP95, medianCandidateP95Ms: candidateP95, p95LimitMs,
        addedPeakRssBytes, medianAddedPeakRssBytes: median(addedPeakRssBytes), rssLimitBytes,
        withinLatencyLimit: candidateP95 <= p95LimitMs,
        withinMemoryLimit: addedPeakRssBytes.every(bytes => bytes <= rssLimitBytes),
        note: 'Isolated core. Synthetic history prefills the fit input. No external scanner or Router process.',
    };
    console.log(JSON.stringify({ runs, comparison }, null, 2));
}
