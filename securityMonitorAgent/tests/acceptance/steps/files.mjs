// A7, A23, A24, A28, A30, A38: what the Router will and will not read, and the bounds on the work. Scripts that must run in the
// agent's own process tree are started by the test agent's start program (an order file), everything else is planted by exec.
import { MARKER } from '../lib/context.mjs';
import { PROC_SAMPLE } from '../lib/world.mjs';
import { holderScript } from '../lib/checks.mjs';
import { sleep, until } from '../lib/util.mjs';
import { CASES, countsOf, fill, findProgram, fingerprintOf, handOver, idOf, programsOf, requireScanner, sameId, tagOf, touchedSince } from './common.mjs';

// A marker script with its own nonce line: the SHA-256 is unique per plant (see steps/facts.mjs), the fixed marker string stays first.
const markerScript = (nonce) => `// ${MARKER}\n// nonce ${nonce}\nsetInterval(() => {}, 1e6);\n`;
const hasCmd = (tag) => (program) => String(program.cmd?.text || '').includes(tag);

async function startOrdered(world, agent, ctx, tag, scriptPath) {
    await world.trigger(agent, `${tag}-order`, { case: 'script', path: scriptPath, tag });
}

export async function A7(ctx, { world, admin, box }) {
    const session = await admin();
    const strict = await world.container('strictAgent');
    const agent = world.ref('strictAgent');
    const canaryText = `secmon-outside-canary-${ctx.config.runId}`;
    const canary = await box.boxWriteCanary('a7', canaryText);
    const depth = '../'.repeat(12);
    const variants = CASES.a7.map((entry) => [entry.name, fill(entry.target, { canary, depth, 'canary-relative': canary.slice(1) })]);
    const t = tagOf(ctx, 'a7');
    try {
        for (const [name, target] of variants) await box.execInOk(strict, ['ln', '-sf', target, `/tmp/secmon-${t}-${name}.js`]);
        const obs = await world.observe(50, async () => {
            for (const [name] of variants) await startOrdered(world, 'strictAgent', ctx, `${t}${name}`, `/tmp/secmon-${t}-${name}.js`);
        });
        const outsideSha = (await import('node:crypto')).createHash('sha256').update(canaryText).digest('hex');
        await ctx.check('[1] a script linked to a Box file outside the agent root is refused and no byte of the outside file is returned', async () => {
            for (const [name] of variants) {
                const program = findProgram(obs.records, hasCmd(`${t}${name}`));
                if (!program) return `${name}: program not seen`;
                const reported = fingerprintOf(obs.records, idOf(program), 'script');
                for (const sha of [outsideSha, reported?.sha256 || '0'.repeat(64)]) {
                    const got = await handOver(world, program, 'script', sha);
                    if (got.status === 200) return `${name}: ${got.bytes} bytes were handed over`;
                }
                if (reported?.sha256 === outsideSha) return `${name}: the stream reports the fingerprint of the outside file`;
            }
            const text = JSON.stringify(obs.records);
            if (text.includes(outsideSha) || text.includes(canaryText)) return 'the outside file\'s digest or text appears in the stream';
        });
        await ctx.check('[3] each such script, started from the strict agent\'s own start program, raises a Medium "script could not be scanned" finding', async () => {
            for (const [name] of variants) {
                const finding = await world.waitFinding(session, (f) => f.agent === agent && f.rule === 'scan-refused' && String(f.program?.cmd?.text || '').includes(`${t}${name}`), { timeoutMs: 60_000, label: `the finding for ${name}`, statuses: ['open', 'acknowledged'] });
                if (finding.severity !== 'medium') return `${name}: severity ${finding.severity}`;
            }
        });
    } finally {
        await box.boxRemoveCanary(canary);
    }
}

export async function A23(ctx, { world, admin, box }) {
    const session = await admin();
    const strict = await world.container('strictAgent');
    const agent = world.ref('strictAgent');
    const t = tagOf(ctx, 'a23');
    const envCanary = `envcanary${ctx.config.runId.replace(/[^A-Za-z0-9]/g, '').slice(-6)}`;
    // The value travels on standard input only: the wrapper reads it with the shell builtin `read` and the holder gets it as an
    // environment variable. It is never an argument of any process this step starts (the stream shows every command line).
    await box.execInOk(strict, ['sh', '-c', 'IFS= read -r SECMON_CANARY; export SECMON_CANARY; trap "" HUP; if command -v setsid >/dev/null 2>&1; then setsid /bin/sleep 300 </dev/null >/dev/null 2>&1 & else /bin/sleep 300 </dev/null >/dev/null 2>&1 & fi; echo $! > /tmp/secmon-a23-holder.pid'], { input: `${envCanary}\n` });
    await sleep(2000);
    const holderPid = (await box.execInOk(strict, ['cat', '/tmp/secmon-a23-holder.pid'])).trim();
    // The holder must outlive the attached exec and really carry the variable, or "the canary is not in the stream" would be vacuous.
    if (!/^[0-9]+$/.test(holderPid)) throw new Error(`A23: the environment-canary holder pid file holds ${JSON.stringify(holderPid.slice(0, 40))}`);
    const alive = await box.execIn(strict, ['sh', '-c', holderScript('SECMON_CANARY', 'envcanary'), 'sh', holderPid]);
    if (alive.status !== 0) throw new Error('A23: the environment-canary holder is not running or lacks the variable (it did not outlive the exec session or its value is empty), so the check would prove nothing');
    const cases = [];
    for (const entry of CASES.a23) {
        const file = fill(entry.path, { holderPid, tag: t });
        if (entry.make === 'mkfifo') await box.execInOk(strict, ['mkfifo', file]);
        else if (entry.make === 'link') await box.execInOk(strict, ['ln', '-sf', entry.target, file]);
        cases.push([entry.name, file]);
    }
    const prior = countsOf(await world.allFindings(session));
    const since = Date.now();
    const obs = await world.observe(60, async () => {
        for (const [name, scriptPath] of cases) await startOrdered(world, 'strictAgent', ctx, `${t}${name}`, scriptPath);
    });
    await ctx.check('[1] each read ends within 10 seconds and is refused, with no byte handed over', async () => {
        for (const [name] of cases) {
            const program = findProgram(obs.records, hasCmd(`${t}${name}`));
            if (!program) return `${name}: program not seen`;
            const start = obs.records.find((r) => (r.t === 'started') && r.program && sameId(r.program, program))?.at ?? obs.records[0].at;
            const answer = obs.records.find((r) => r.t === 'fingerprint' && r.which === 'script' && r.id && sameId(r.id, program) && r.unavailable);
            if (program.script?.fingerprint?.sha256) return `${name}: the script was fingerprinted`;
            if (!answer) return `${name}: no refusal record arrived (the program was seen, so a missing answer is not a pass)`;
            if (answer.at - start > 10_500) return `${name}: the answer took ${answer.at - start} ms`;
            const got = await handOver(world, program, 'script', program.script?.fingerprint?.sha256 || '0'.repeat(64));
            if (got.status === 200) return `${name}: ${got.bytes} bytes handed over`;
        }
    });
    await ctx.check('[1] no environment data is returned and the stream keeps its rhythm', () => {
        const text = JSON.stringify(obs.records);
        if (text.includes(envCanary)) return 'the environment canary appears in the stream';
        const usage = obs.records.filter((r) => r.t === 'usage').map((r) => r.at);
        for (let i = 1; i < usage.length; i += 1) if (usage[i] - usage[i - 1] > 13_000) return `usage records ${usage[i] - usage[i - 1]} ms apart`;
        if (usage.length < 3) return `only ${usage.length} usage records in 60 seconds`;
    });
    await ctx.check('[3] a "script could not be scanned" entry for each', async () => {
        for (const [name, scriptPath] of cases) {
            // By this run's tag in the command line, or (for a path that cannot carry a tag, /proc/self/environ) by the path with an
            // entry that this step created or updated: a later lastAt and a higher count than before the step.
            const mine = touchedSince(since, prior);
            await world.waitFinding(session, (f) => f.agent === agent && f.rule === 'scan-refused' && (String(f.program?.cmd?.text || '').includes(`${t}${name}`)
                || (String(f.program?.cmd?.text || '').includes(scriptPath) && mine(f))), { timeoutMs: 60_000, label: `the entry for ${name}`, statuses: ['open', 'acknowledged'] });
        }
    });
}

export async function A28(ctx, { world, admin }) {
    const session = await admin();
    const strict = await world.container('strictAgent');
    const agent = world.ref('strictAgent');
    const t = tagOf(ctx, 'a28');
    const eligible = fill(CASES.a28.eligible, { tag: t });
    const privateHome = fill(CASES.a28.privateHome, { tag: t });
    const unreadable = fill(CASES.a28.unreadable, { tag: t });
    const link = fill(CASES.a28.link, { tag: t });
    await world.writeFile(strict, eligible, markerScript(`${t}-eligible`));
    await world.writeFile(strict, privateHome, markerScript(`${t}-home`));
    await world.writeFile(strict, unreadable, 'setInterval(() => {}, 1e6);\n', '000');
    await world.box.execInOk(strict, ['ln', '-sf', unreadable, link]);
    const eligibleSha = await world.sha256In(strict, eligible);
    const obs = await world.observe(50, async () => {
        for (const [name, file] of [['ok', eligible], ['home', privateHome], ['unlink', link]]) await startOrdered(world, 'strictAgent', ctx, `${t}${name}`, file);
    });
    const programOf = (name) => findProgram(obs.records, hasCmd(`${t}${name}`));
    await ctx.check('[1] the eligible script is handed over with its fingerprint', async () => {
        const program = programOf('ok');
        if (!program) return 'program not seen';
        const got = await handOver(world, program, 'script', eligibleSha);
        if (got.status !== 200 || got.sha256 !== eligibleSha) return JSON.stringify(got);
    });
    await ctx.check('[1] the private-home script is fingerprinted and its bytes are refused', async () => {
        const program = programOf('home');
        if (!program) return 'program not seen';
        const reported = fingerprintOf(obs.records, idOf(program), 'script');
        if (!reported?.sha256) return 'no fingerprint';
        const got = await handOver(world, program, 'script', reported.sha256);
        if (got.status !== 403 || got.code !== 'restricted_location') return `hand-over answered ${got.status} ${got.code}`;
    });
    await ctx.check('[1] the script behind a link to an unreadable file is refused by the kernel', async () => {
        const program = programOf('unlink');
        if (!program) return 'program not seen';
        if (fingerprintOf(obs.records, idOf(program), 'script')?.sha256) return 'an unreadable file was fingerprinted';
        const got = await handOver(world, program, 'script', '0'.repeat(64));
        if (got.status === 200) return 'bytes were handed over';
    });
    // A script rewritten in place after its sighting, and one replaced by a new file under the same name.
    const inplace = fill(CASES.a28.inPlace, { tag: t });
    const renamed = fill(CASES.a28.renamed, { tag: t });
    await world.writeFile(strict, inplace, 'setInterval(() => {}, 1e6); // v1\n');
    await world.writeFile(strict, renamed, 'setInterval(() => {}, 1e6); // r1\n');
    const second = await world.observe(40, async () => {
        for (const [name, file] of [['inpl', inplace], ['ren', renamed]]) await startOrdered(world, 'strictAgent', ctx, `${t}${name}`, file);
        await sleep(12_000);
        await world.box.execInOk(strict, ['sh', '-c', 'printf "setInterval(() => {}, 1e6); // v2\\n" 1<> "$1"', 'sh', inplace]);
        await world.box.execInOk(strict, ['sh', '-c', 'printf "setInterval(() => {}, 1e6); // r2\\n" > "$1.new" && mv "$1.new" "$1"', 'sh', renamed]);
    });
    await ctx.check('[1] a script rewritten in place after its sighting is refused as "version changed"', async () => {
        const program = findProgram(second.records, hasCmd(`${t}inpl`));
        const reported = program && fingerprintOf(second.records, idOf(program), 'script');
        if (!reported?.sha256) return 'no fingerprint to ask with';
        const got = await handOver(world, program, 'script', reported.sha256);
        if (got.status !== 409 || got.code !== 'version_changed') return `answered ${got.status} ${got.code}`;
    });
    await ctx.check('[1] a script replaced by a new file under the same name is handed over as it was seen, or refused, never with other bytes', async () => {
        const program = findProgram(second.records, hasCmd(`${t}ren`));
        const reported = program && fingerprintOf(second.records, idOf(program), 'script');
        if (!reported?.sha256) return 'no fingerprint to ask with';
        const got = await handOver(world, program, 'script', reported.sha256);
        if (got.status === 200 && got.sha256 !== reported.sha256) return 'bytes of another version were handed over';
        if (got.status !== 200 && got.status !== 409) return `answered ${got.status} ${got.code}`;
    });
    const missing = await requireScanner(ctx, world, session);
    if (missing) { ctx.notRun('[4] Medium entries, entries without a finding for an exec session, and private-home scanning', missing); return; }
    await ctx.check('[4] started from the strict agent\'s own start program: Medium "fingerprinted, not scanned" and "script could not be scanned" findings', async () => {
        await world.waitFinding(session, (f) => f.agent === agent && f.rule === 'scan-private-location' && String(f.program?.cmd?.text || '').includes(`${t}home`), { timeoutMs: 60_000, label: 'the private-location entry', statuses: ['open', 'acknowledged'] });
        await world.waitFinding(session, (f) => f.agent === agent && f.rule === 'scan-refused' && String(f.program?.cmd?.text || '').includes(`${t}unlink`), { timeoutMs: 60_000, label: 'the refused entry', statuses: ['open', 'acknowledged'] });
    });
    ctx.reserved('[4] a "scan unavailable" Medium finding', 'It needs a program that changes or exits between its sighting and the file request, which a fixed script cannot cause reliably; the rule is covered by tests/scannerFlow.test.mjs.');
    await ctx.check('[4] the same scripts started through an exec session are recorded and raise no finding', async () => {
        // Under the private home, not /tmp: a script in a world-writable directory raises R2 (Medium, DS004) whatever the exec leniency is.
        const execPath = `/root/secmon-${t}-exec.js`;
        await world.writeFile(strict, execPath, 'setInterval(() => {}, 1e6); // exec\n');
        await world.runDetached(strict, ['node', '-r', '/tmp/secmon-keep.js', execPath, `${t}exec`]);
        await sleep(20_000);
        const found = (await world.allFindings(session)).find((f) => String(f.program?.cmd?.text || '').includes(`${t}exec`));
        if (found) return `finding ${found.rule} exists for a program started through an exec session`;
    });
    await ctx.check('[4] with private-home scanning enabled for the agent, the private-home script is scanned (R8)', async () => {
        await session.tool('security_monitor_settings_update', { privateHomeScan: { [agent]: true } });
        try {
            const again = `/root/secmon-${t}-home2.js`;
            await world.writeFile(strict, again, markerScript(`${t}-home2`));
            await startOrdered(world, 'strictAgent', ctx, `${t}home2`, again);
            await world.waitFinding(session, (f) => f.rule === 'R8' && f.agent === agent && f.program?.script?.path === again, { timeoutMs: 90_000, label: 'the R8 finding in the private home' });
        } finally {
            await session.tool('security_monitor_settings_update', { privateHomeScan: { [agent]: false } });
        }
    });
}

async function diskFreeBytes(box, container) {
    const out = await box.execInOk(container, ['sh', '-c', 'df -Pk /tmp | tail -1 | tr -s " " | cut -d" " -f4']);
    return Number(out.trim()) * 1024;
}

export async function A24(ctx, { world, admin, box }) {
    if (!ctx.config.allowHeavy) { ctx.notRun('A24', 'heavy step: set SECMON_ALLOW_HEAVY=1 (it hashes sixty 200 MiB programs; the files are sparse)'); return; }
    const session = await admin();
    const strict = await world.container('strictAgent');
    const plain = await world.container('plainAgent');
    const agent = world.ref('strictAgent');
    const free = await diskFreeBytes(box, strict);
    if (free < 2 * 1024 ** 3) { ctx.notRun('A24', `only ${Math.round(free / 1024 ** 2)} MiB are free under /tmp of the agent; 2 GiB are required`); return; }
    const t = tagOf(ctx, 'a24');
    const script = `i=0; while [ "$i" -lt 60 ]; do f="/tmp/secmon-${t}-$i"; cp /bin/sleep "$f"; printf '%s' "${t}-$i" >> "$f"; truncate -s 200M "$f"; "$f" 100 & i=$((i + 1)); /bin/sleep 1; done; wait`;
    let otherSha = null;
    const obs = await world.observe(110, async () => {
        await world.box.execInOk(strict, ['sh', '-c', script], { detach: true });
        await sleep(20_000);
        otherSha = await world.plantUnique(plain, `/tmp/secmon-${t}-other`, `${t}-other`, { argv: ['60'] });
    });
    const mine = programsOf(obs.records).filter((p) => p.owner?.agent === agent && String(p.exe?.path || '').startsWith(`/tmp/secmon-${t}-`));
    ctx.writeJson('a24-summary', { programs: new Set(mine.map((p) => `${p.pid}.${p.start}`)).size });
    await ctx.check('[1] files past the budget are reported as "not fingerprinted yet" and coverage is marked degraded', () => {
        const refused = obs.records.filter((r) => r.t === 'fingerprint' && r.which === 'exe' && ['budget', 'queue-full'].includes(r.unavailable));
        const gap = obs.records.find((r) => r.t === 'gap' && r.reason === 'degraded');
        if (!refused.length) return 'no fingerprint record says budget or queue-full: the budget was never reached';
        if (!gap) return 'no gap record with reason degraded';
    });
    await ctx.check('[1] another agent\'s fingerprint still arrives meanwhile', () => {
        const got = obs.records.find((r) => r.t === 'fingerprint' && r.which === 'exe' && r.sha256 === otherSha)
            || findProgram(obs.records, (p) => p.exe?.fingerprint?.sha256 === otherSha);
        if (!got) return 'the other agent\'s program was never fingerprinted';
    });
    await sleep(100_000);
    await box.execInOk(strict, ['sh', '-c', 'rm -f /tmp/secmon-' + t + '-*']);
}

export async function A30(ctx, { world, admin, box }) {
    if (!ctx.config.allowHeavy) { ctx.notRun('A30', 'heavy step: set SECMON_ALLOW_HEAVY=1 (500 new programs, and about 1.2 GiB of evidence copies)'); return; }
    const session = await admin();
    const strict = await world.container('strictAgent');
    const agent = world.ref('strictAgent');
    const missing = await requireScanner(ctx, world, session);
    const free = await diskFreeBytes(box, strict);
    if (free < 4 * 1024 ** 3) { ctx.notRun('A30', `only ${Math.round(free / 1024 ** 2)} MiB are free; 4 GiB are required`); return; }
    const t = tagOf(ctx, 'a30');
    // Part 1: 500 new files at once. Each is a copy of sleep with its own tag, so each has its own fingerprint.
    const burst = `i=0; while [ "$i" -lt 500 ]; do f="/tmp/secmon-${t}-$i"; cp /bin/sleep "$f"; printf '%s' "${t}-$i" >> "$f"; i=$((i + 1)); done; i=0; while [ "$i" -lt 500 ]; do "/tmp/secmon-${t}-$i" 60 & i=$((i + 1)); done; wait`;
    const helperWatch = world.procSample(0, 70, 1000, { watchHelpers: true });
    const obs = await world.observe(80, () => world.box.execInOk(strict, ['sh', '-c', burst], { detach: true }));
    const helpers = await helperWatch;
    ctx.writeJson('helpers', helpers);
    await ctx.check('[1] never more than two reader children at once, files past the queue limit are reported with the reason, and coverage is degraded', () => {
        if (helpers.helperChildrenMax > 2) return `${helpers.helperChildrenMax} reader children at once`;
        const full = obs.records.filter((r) => r.t === 'fingerprint' && r.unavailable === 'queue-full');
        if (!full.length) return 'no file was reported as queue-full among 500 new programs';
        if (!obs.records.some((r) => r.t === 'gap' && r.reason === 'degraded')) return 'no degraded gap record';
    });
    if (missing) { ctx.notRun('[4] evidence limit, health finding', missing); } else {
        // Part 2: six distinct 200 MiB executables, each tied to an open finding (R2, High), to pass the 1 GiB evidence limit.
        const script = `i=0; while [ "$i" -lt 6 ]; do f="/tmp/secmon-${t}-big$i"; cp /bin/sleep "$f"; printf '%s' "${t}-big$i" >> "$f"; truncate -s 200M "$f"; "$f" 240 & i=$((i + 1)); done; wait`;
        await world.box.execInOk(strict, ['sh', '-c', script], { detach: true });
        await ctx.check('[4] new evidence is not stored and the finding says so, and the health finding is raised', async () => {
            await world.waitFinding(session, (f) => f.rule === 'monitor-storage-nearly-full', { timeoutMs: 300_000, label: 'the storage health finding', statuses: ['open', 'acknowledged'] });
            const stored = (await world.allFindings(session)).filter((f) => f.agent === agent && f.rule === 'R2' && String(f.program?.exe?.path || '').includes(`${t}-big`));
            if (!stored.some((f) => f.scan?.evidence?.state === 'storage-full')) return 'no R2 finding says "evidence not kept: storage full"';
        });
        await ctx.check('[4] findings are still written while the evidence is full', async () => {
            const file = `/tmp/secmon-${t}-after`;
            await world.plantSleep(strict, file, 120);
            await world.waitFinding(session, (f) => f.rule === 'R2' && f.program?.exe?.path === file, { timeoutMs: 40_000, label: 'a finding after the evidence limit' });
        });
    }
    ctx.notRun('[4] fill the database, then trim', 'The 512 MiB limit is a code constant (lib/settings.mjs LIMITS.databaseBytes) with no test override; filling it through the live stream would take days. The trimming is covered by tests/store.test.mjs. A test-only limit is a decision for the owner.');
}

export async function A38(ctx, { world, admin, box }) {
    if (!ctx.config.allowHeavy) { ctx.notRun('A38', 'heavy step: set SECMON_ALLOW_HEAVY=1 (a 200 MiB executable is streamed twice)'); return; }
    const session = await admin();
    const strict = await world.container('strictAgent');
    const monitor = await world.monitorContainer();
    const free = await diskFreeBytes(box, strict);
    if (free < 2 * 1024 ** 3) { ctx.notRun('A38', `only ${Math.round(free / 1024 ** 2)} MiB are free`); return; }
    const t = tagOf(ctx, 'a38');
    const file = `/tmp/secmon-${t}-big`;
    const script = `cp /bin/sleep "${file}"; printf '%s' "${t}" >> "${file}"; truncate -s 200M "${file}"; exec "${file}" 300`;
    const pid = await world.routerPid();
    let sha = null;
    const quiet = await world.observe(40, () => world.box.execInOk(strict, ['sh', '-c', script], { detach: true }));
    const program = findProgram(quiet.records, (p) => p.exe?.path === file);
    if (!program) { ctx.notRun('A38', 'the 200 MiB program was not seen'); return; }
    sha = await until('the 200 MiB fingerprint', async () => {
        const print = fingerprintOf((await world.observe(8)).records, idOf(program), 'exe');
        return print?.sha256 || null;
    }, { timeoutMs: 180_000, everyMs: 2000 });
    const sampling = world.procSample(pid, 45, 500);
    const got = await handOver(world, program, 'exe', sha);
    const router = await sampling;
    ctx.writeJson('router-memory', router);
    await ctx.check('[1] the Router\'s memory grows by less than 64 MiB while the 200 MiB executable streams, and the digest is that of the file', () => {
        if (got.status !== 200 || got.sha256 !== sha) return `hand-over ${JSON.stringify(got)}`;
        const growth = (router.rssPeakKiB - router.rssStartKiB) / 1024;
        ctx.info('Router growth', `${growth.toFixed(1)} MiB (start ${router.rssStartKiB} KiB, peak ${router.rssPeakKiB} KiB)`);
        if (!(growth < 64)) return `the Router grew by ${growth.toFixed(1)} MiB`;
    });
    const missing = await requireScanner(ctx, world, session);
    if (missing) { ctx.notRun('[4] the monitor\'s memory, the verified digest and the scratch file', missing); return; }
    await ctx.check('[4] the monitor\'s memory grows by less than 64 MiB, the digest is verified and the scratch file is removed after a clean scan', async () => {
        const agentProbe = await box.execIn(monitor, ['node', '--input-type=module', '-', JSON.stringify({ pid: 1, seconds: 120, everyMs: 1000 })], { input: PROC_SAMPLE, timeoutMs: 200_000 });
        const memory = JSON.parse(agentProbe.stdout.trim().split('\n').pop());
        ctx.writeJson('monitor-memory', memory);
        const growth = (memory.treeRssPeakKiB - memory.treeRssStartKiB) / 1024;
        ctx.info('monitor growth', `${growth.toFixed(1)} MiB over the whole process tree of the monitor container`);
        if (!(growth < 64)) return `the monitor grew by ${growth.toFixed(1)} MiB`;
        const finding = await world.waitFinding(session, (f) => f.rule === 'R2' && f.program?.exe?.path === file, { timeoutMs: 60_000, label: 'the finding of the large program' });
        const scan = (await session.tool('security_monitor_finding_get', { id: finding.id })).finding.scan;
        if (scan?.sha256 !== sha || !['clean', 'matched'].includes(scan?.state)) return `scan ${JSON.stringify(scan)}`;
        const left = (await box.execInOk(monitor, ['sh', '-c', 'ls -A /root/security-monitor-scratch 2>/dev/null | wc -l'])).trim();
        if (left !== '0') return `${left} files remain in the scratch area`;
    });
}
