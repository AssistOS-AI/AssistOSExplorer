// A12 (CPU of the Router and its children), A14 (reduced live run), A20 and A31's component runs. A12 needs the Security Monitor
// off for the idle baseline, which this run did not create, so the baseline is an operator gate.
import path from 'node:path';

import { EXPLORER_ROOT } from '../lib/context.mjs';
import { run, sleep } from '../lib/util.mjs';
import { programsOf } from './common.mjs';

const MIB = 1024 * 1024;

async function meminfoKiB(box, key) {
    const text = await box.boxReadProc('meminfo');
    const match = new RegExp(`^${key}:\\s+(\\d+) kB`, 'm').exec(text);
    return match ? Number(match[1]) : null;
}

export async function A12(ctx, { world, admin, box }) {
    const session = await admin();
    const pid = await world.routerPid();
    const loadedSeconds = Number(process.env.SECMON_A12_SECONDS || 600);
    const reduced = loadedSeconds === 600 ? '' : ` (REDUCED to ${loadedSeconds} s)`;
    // First: details arrive for every program, so the test cannot pass on a stream that withholds everything.
    const first = await world.observe(15);
    await ctx.check('details arrive for every monitored program (a stream that withholds everything cannot pass)', () => {
        const programs = programsOf(first.records.filter((r) => r.t === 'snapshot'));
        const monitored = programs.filter((p) => p.owner?.kind === 'agent' || p.owner?.kind === 'ploinky');
        if (monitored.length < 20) return `only ${monitored.length} programs in the snapshot`;
        const withExe = monitored.filter((p) => typeof p.exe?.path === 'string' && p.exe.path).length;
        const withCmd = monitored.filter((p) => typeof p.cmd?.text === 'string' && p.cmd.text).length;
        ctx.info('snapshot', `${monitored.length} programs, ${withExe} with an executable path, ${withCmd} with a command line`);
        if (withExe / monitored.length < 0.9) return `${withExe} of ${monitored.length} programs have an executable path`;
        if (withCmd / monitored.length < 0.9) return `${withCmd} of ${monitored.length} programs have a command line`;
    });
    const gate = (name, text) => ctx.gate(name, text);
    let baseline = null;
    const off = await gate('a12-monitor-off', [
        'A12 needs an idle baseline: the Router with no subscriber. The Security Monitor is the only subscriber and this driver did not create it, so it does not stop it.',
        'Do, from the test workspace (lsof guard first on PATH): ploinky disable agent <registry key of the Security Monitor>   (ploinky status shows it).',
        'Wait 90 seconds: the Router keeps the sampler for 60 seconds after the last subscriber and then stops it.',
    ].join('\n'));
    if (off) {
        baseline = await world.procSample(pid, loadedSeconds, 5000);
        ctx.writeJson('a12-baseline', baseline);
        const on = await gate('a12-monitor-on', 'Enable the Security Monitor again (ploinky enable agent AchillesIDE/securityMonitorAgent, the same mode as before) and wait until its status page shows the stream connected. Then create the file named below.');
        if (!on) { ctx.notRun('[1] the loaded measurements', 'the monitor was not confirmed to be running again, so a loaded figure could be taken with no subscriber and would prove nothing'); return; }
    }
    // The loaded figure counts only while the monitor really is a subscriber and the details still arrive.
    const subscribed = async (label) => {
        const status = await world.status(session);
        if (status.stream?.connected !== true || !(status.stream?.ageMs < 15_000)) throw new Error(`${label}: the monitor is not a connected subscriber (${JSON.stringify(status.stream)})`);
        const snapshot = programsOf((await world.observe(10)).records.filter((r) => r.t === 'snapshot'));
        const detailed = snapshot.filter((p) => typeof p.exe?.path === 'string' && p.exe.path).length;
        if (!(detailed >= 20)) throw new Error(`${label}: only ${detailed} programs arrive with details`);
        return snapshot;
    };
    const measure = async (label, seconds) => {
        const loaded = await world.procSample(pid, seconds, 5000);
        ctx.writeJson(`a12-${label}`, loaded);
        return loaded;
    };
    try { await subscribed('normal fleet'); } catch (error) { ctx.record('FAIL', '[1] the monitor subscribes before the loaded measurement', error.message); return; }
    const normal = await measure('normal-fleet', loadedSeconds);
    await ctx.check(`[1] normal fleet${reduced}: Router plus every child, minus the idle baseline, stays below 2% of one core (${normal.cpuPercentOfOneCore?.toFixed(2)}% loaded, ${baseline?.cpuPercentOfOneCore?.toFixed(2) ?? 'no'}% baseline)`, () => {
        if (!baseline) return 'there is no idle baseline (the operator gate was not completed); the loaded figure alone proves nothing';
        if (normal.gone) return 'the Router process ended during the measurement';
        const net = normal.cpuPercentOfOneCore - baseline.cpuPercentOfOneCore;
        ctx.info('net CPU', `${net.toFixed(2)}% of one core with ${normal.descendantsMax} descendants`);
        if (!(net < 2)) return `net ${net.toFixed(2)}%`;
    });
    if (!ctx.config.allowHeavy) { ctx.notRun('[1] about 1,000 processes', 'heavy step: set SECMON_ALLOW_HEAVY=1 (1,000 sleepers in the strict test agent)'); return; }
    const available = await meminfoKiB(box, 'MemAvailable');
    if (!(available > 3 * 1024 * 1024)) { ctx.notRun('[1] about 1,000 processes', `MemAvailable in the Box is ${Math.round((available || 0) / 1024)} MiB; 3 GiB are required`); return; }
    const smallSnapshot = await subscribed('before the sleepers').catch(() => []);
    await world.trigger('strictAgent', `a12-sleepers`, { case: 'sleepers', count: 1000, seconds: loadedSeconds + 200 });
    await sleep(30_000);
    let bigSnapshot;
    try { bigSnapshot = await subscribed('about 1,000 processes'); } catch (error) { ctx.record('FAIL', '[1] the monitor subscribes before the 1,000-process measurement', error.message); return; }
    const sleepersSeen = bigSnapshot.length - smallSnapshot.length;
    if (!(sleepersSeen >= 800)) { ctx.record('FAIL', '[1] about 1,000 processes are really in the stream', `the snapshot grew by ${sleepersSeen} programs after 1,000 sleepers were ordered`); return; }
    ctx.info('programs in the snapshot', `${bigSnapshot.length}, ${sleepersSeen} more than before`);
    const big = await measure('about-1000-processes', loadedSeconds);
    await ctx.check(`[1] about 1,000 processes${reduced}: net CPU below 2% of one core (the Phase 1 measurement was 3.31%; the owner has not set another target) - measured ${big.cpuPercentOfOneCore?.toFixed(2)}% loaded`, () => {
        if (!baseline) return 'there is no idle baseline';
        const net = big.cpuPercentOfOneCore - baseline.cpuPercentOfOneCore;
        if (!(net < 2)) return `net ${net.toFixed(2)}%`;
    });
}

export async function A14(ctx, { world, admin }) {
    const session = await admin();
    const monitor = await world.monitorContainer();
    const seconds = Number(process.env.SECMON_A14_SECONDS || 600);
    const sizeOf = async () => {
        const out = await world.box.execInOk(monitor, ['sh', '-c', 'cat /root/security-monitor.sqlite /root/security-monitor.sqlite-wal 2>/dev/null | wc -c']);
        return Number(out.trim());
    };
    const before = await sizeOf();
    const start = Date.now();
    await world.trigger('strictAgent', 'a14-loops', { case: 'sleep-loops', seconds });
    await sleep((seconds + 30) * 1000);
    const after = await sizeOf();
    await ctx.check(`[3] REDUCED live run (about ${seconds * 20} start and exit pairs; the plan's 170,000 are in tests/integration.test.mjs): the database grows by less than 5 MiB and nothing is raised`, async () => {
        const growth = (after - before) / MIB;
        ctx.info('database growth', `${growth.toFixed(2)} MiB (database plus write-ahead log, before ${before}, after ${after})`);
        if (!(growth < 5)) return `grew by ${growth.toFixed(2)} MiB`;
        const fresh = (await world.allFindings(session)).filter((f) => f.firstAt >= start && /sleep/.test(`${f.program?.name || ''} ${f.program?.cmd?.text || ''}`));
        if (fresh.length) return `${fresh.length} findings about the sleep loops`;
    });
    ctx.reserved('[3] the full-size recorded day of 170,000 pairs', 'Fed from a recording, not from live programs: it runs in the agent\'s own integration test (tests/integration.test.mjs "A14"), part of A20.');
}

export async function A20(ctx) {
    // A20 is a unit-level check of every fixed rule, R1 to R10: one record that must raise it and one near-miss that must not.
    // This step runs the agent's own tests, offline, from the Explorer checkout under test.
    const files = ['tests/rules.test.mjs', 'tests/baseline.test.mjs', 'tests/integration.test.mjs'];
    const result = await run(process.execPath, ['--test', ...files], { cwd: path.join(EXPLORER_ROOT, 'securityMonitorAgent'), timeoutMs: 15 * 60_000 });
    ctx.writeText('unit-tests', `${result.stdout}\n${result.stderr}`.slice(-8000));
    await ctx.check('[3] rules, baseline and integration tests pass with no skip', () => {
        const pass = Number(/# pass (\d+)/.exec(result.stdout)?.[1] ?? NaN);
        const fail = Number(/# fail (\d+)/.exec(result.stdout)?.[1] ?? NaN);
        const skipped = Number(/# skipped (\d+)/.exec(result.stdout)?.[1] ?? NaN);
        if (result.status !== 0 || fail !== 0 || !(pass > 0)) return `exit ${result.status}, pass ${pass}, fail ${fail}`;
        if (skipped !== 0) return `${skipped} tests were skipped; a skip is not a pass`;
    });
}
