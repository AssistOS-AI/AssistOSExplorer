import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const WORK_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// The shell that runs the launcher; set STARTAGENT_TEST_SHELL to `/bin/dash` or `bash --posix` to check another.
const TEST_SHELL = (process.env.STARTAGENT_TEST_SHELL || 'sh').split(' ');

async function writeFixture(directory, name, source) {
    const filePath = join(directory, name);
    await writeFile(filePath, source, { mode: 0o755 });
    return filePath;
}

async function waitForFiles(paths, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (!paths.every((filePath) => existsSync(filePath))) {
        if (Date.now() > deadline) throw new Error(`fixture did not start: ${paths.join(', ')}`);
        await delay(20);
    }
}

// The launcher initializes Podman storage before it starts either child.
async function storageInitFixture(directory) {
    await writeFixture(directory, 'roboteam-podman-init', '#!/bin/sh\nexit 0\n');
    await writeFixture(directory, 'prepare-storage.mjs', "process.stdout.write('/dev/null');\n");
    return `${directory}:${process.env.PATH}`;
}

// Steady-state supervision. The launcher blocks on exit notices from the watcher of each child, so it starts no
// process while both children run. Run with STARTAGENT_TEST_SHELL set to `/bin/dash` or `bash --posix` to check
// another shell.
const SCRIPT = join(WORK_ROOT, 'scripts', 'startAgent.sh');

function spawnLauncher(t, env) {
    const child = spawn(TEST_SHELL[0], [...TEST_SHELL.slice(1), SCRIPT], {
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.resume();
    const exited = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`launcher hung\n${stderr}`)), 15000);
        child.once('error', reject);
        child.once('exit', (code, signal) => {
            clearTimeout(timeout);
            resolve({ code, signal, stderr, at: Date.now() });
        });
    });
    exited.catch(() => {});
    t.after(() => {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    });
    return { child, exited };
}

// Both children record readiness with a timestamp. `serviceBody` and `agentBody` run after the startup wait ends.
async function supervisorFixture(directory, { serviceBody = '', agentBody = '' } = {}) {
    const fixturePath = await storageInitFixture(directory);
    const childSource = (role, body) => `
import { writeFileSync, existsSync } from 'node:fs';
const stamp = () => String(Date.now());
const sentinel = ${JSON.stringify(join(directory, 'service-checked'))};
process.on('SIGTERM', () => { writeFileSync(${JSON.stringify(join(directory, `${role}-termed`))}, stamp()); process.exit(0); });
writeFileSync(${JSON.stringify(join(directory, `${role}-ready`))}, stamp());
// Start the body only once the launcher has finished its startup wait.
const timer = setInterval(() => {
    if (!existsSync(sentinel)) return;
    clearInterval(timer);
    setInterval(() => {}, 1000);
    ${body}
}, 5);
`;
    const service = await writeFixture(directory, 'service.mjs', childSource('service', serviceBody));
    const agentMain = await writeFixture(directory, 'agent-server.mjs', childSource('agent-server', agentBody));
    const agent = await writeFixture(directory, 'agent-server.sh', `#!/bin/sh\nexec node ${JSON.stringify(agentMain)}\n`);
    const check = await writeFixture(directory, 'check.mjs', `
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(directory, 'service-checked'))}, String(Date.now()));
`);
    return {
        env: {
            PATH: fixturePath,
            XDG_RUNTIME_DIR: join(directory, 'xdg'),
            ROBOWORK_STORAGE_PREPARE_SCRIPT: join(directory, 'prepare-storage.mjs'),
            ROBOWORK_AGENT_SERVER_SCRIPT: agent,
            ROBOWORK_SERVICE_MAIN: service,
            ROBOWORK_SERVICE_CHECK: check,
        },
        ready: [join(directory, 'service-ready'), join(directory, 'agent-server-ready'), join(directory, 'service-checked')],
    };
}

async function sandbox(t, prefix) {
    const directory = await mkdtemp(join(tmpdir(), prefix));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return directory;
}

test('the steady-state loop starts no sleep process while both children run', async (t) => {
    const directory = await sandbox(t, 'robowork-sup-nosleep-');
    const fixture = await supervisorFixture(directory);
    const counter = join(directory, 'sleep-calls');
    const realSleep = ['/bin/sleep', '/usr/bin/sleep'].find((candidate) => existsSync(candidate));
    const shimDir = join(directory, 'shim');
    await mkdir(shimDir);
    await writeFixture(shimDir, 'sleep', `#!/bin/sh\necho "$*" >> ${JSON.stringify(counter)}\nexec ${realSleep} "$@"\n`);
    const { child, exited } = spawnLauncher(t, { ...fixture.env, PATH: `${shimDir}:${fixture.env.PATH ?? process.env.PATH}` });
    await waitForFiles(fixture.ready);
    await delay(300);
    const calls = async () => (existsSync(counter) ? (await readFile(counter, 'utf8')).split('\n').filter(Boolean).length : 0);
    const before = await calls();
    await delay(5000);
    assert.equal((await calls()) - before, 0);
    assert.equal(child.exitCode, null);
    child.kill('SIGTERM');
    assert.equal((await exited).code, 0);
});

test('AgentServer exiting after readiness ends the launcher with its status and stops the service', async (t) => {
    const directory = await sandbox(t, 'robowork-sup-agent-exit-');
    const fixture = await supervisorFixture(directory, { agentBody: 'setTimeout(() => process.exit(7), 200);' });
    const { exited } = spawnLauncher(t, fixture.env);
    const result = await exited;
    const readyAt = Number(await readFile(join(directory, 'agent-server-ready'), 'utf8'));
    assert.equal(result.code, 7, result.stderr);
    assert.ok(result.at - readyAt - 200 < 1000, `exit took ${result.at - readyAt - 200} ms after the AgentServer exit`);
    assert.match(result.stderr, /RoboWork AgentServer exited; stopping service/);
    await access(join(directory, 'service-termed'));
});

test('a clean service exit after readiness fails the launcher with status 1 and stops AgentServer', async (t) => {
    const directory = await sandbox(t, 'robowork-sup-service-exit-');
    const fixture = await supervisorFixture(directory, { serviceBody: 'setTimeout(() => process.exit(0), 200);' });
    const { exited } = spawnLauncher(t, fixture.env);
    const result = await exited;
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /RoboWork service exited; stopping AgentServer/);
    await access(join(directory, 'agent-server-termed'));
});

test('TERM after readiness and TERM during startup are handled within 0.3 seconds', async (t) => {
    const directory = await sandbox(t, 'robowork-sup-term-fast-');
    const fixture = await supervisorFixture(directory);
    const { child, exited } = spawnLauncher(t, fixture.env);
    await waitForFiles(fixture.ready);
    await delay(100);
    const sent = Date.now();
    child.kill('SIGTERM');
    const result = await exited;
    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.at - sent < 300, `drain took ${result.at - sent} ms`);
    for (const role of ['service', 'agent-server']) await access(join(directory, `${role}-termed`));

    const waiting = await sandbox(t, 'robowork-sup-term-startup-');
    const startup = await supervisorFixture(waiting);
    await writeFile(startup.env.ROBOWORK_SERVICE_CHECK, 'process.exit(1);\n');
    const second = spawnLauncher(t, startup.env);
    await waitForFiles([join(waiting, 'service-ready'), join(waiting, 'agent-server-ready')]);
    await delay(100);
    const sentDuringStartup = Date.now();
    second.child.kill('SIGTERM');
    const secondResult = await second.exited;
    assert.equal(secondResult.code, 0, secondResult.stderr);
    assert.ok(secondResult.at - sentDuringStartup < 300, `startup drain took ${secondResult.at - sentDuringStartup} ms`);
});

// The watcher is exercised alone: a growing delay before TERM (0 to 12 ms, longer than the mktemp before the child's fork) moves its arrival across the span from its fork to the child's start, and the
// child traps TERM, which only works when TERM was not ignored when the child started.
test('a stop requested right after a watcher starts ends it promptly and leaves no child behind', async (t) => {
    const directory = await sandbox(t, 'robowork-sup-watcher-');
    const source = await readFile(SCRIPT, 'utf8');
    const start = source.indexOf('start_watched() {');
    assert.ok(start >= 0, 'start_watched is missing');
    const stopStart = source.indexOf('stop_watched() {');
    assert.ok(stopStart > start, 'stop_watched is missing');
    const end = source.indexOf('\n}\n', stopStart) + 3;
    const harness = await writeFixture(directory, 'harness.sh', `#!/bin/sh
${source.slice(start, end)}
exec 3>>"$NOTICES"
start_watched mcp sh "$CHILD" "$ROUND"
if [ "$DELAY" != 0 ]; then sleep "$DELAY"; fi
stop_watched "$WATCHED_DIR"
wait "$WATCHED_PID"
status=$?
rm -rf "$WATCHED_DIR"
echo "$status" > "$STATUS"
`);
    const child = await writeFixture(directory, 'child.sh', `#!/bin/sh
echo "$$" > "${directory}/child-pid-$1"
trap 'echo termed > "${directory}/child-term-$1"; exit 5' TERM
while :; do :; done
`);
    let started = 0;
    for (let round = 0; round < 81; round++) {
        const status = join(directory, `status-${round}`);
        const run = spawn(TEST_SHELL[0], [...TEST_SHELL.slice(1), harness], {
            env: { ...process.env, NOTICES: join(directory, 'notices'), CHILD: child, ROUND: String(round), STATUS: status, DELAY: round === 0 ? '0' : (round * 0.00015).toFixed(5) },
            stdio: 'ignore',
            detached: true,
        });
        // The watcher and the child share the harness's process group; remove any survivor when the test ends.
        t.after(() => { try { process.kill(-run.pid, 'SIGKILL'); } catch {} });
        const code = await new Promise((resolve) => {
            const timer = setTimeout(() => { try { process.kill(-run.pid, 'SIGKILL'); } catch {} resolve('hung'); }, 1000);
            run.once('exit', (value) => { clearTimeout(timer); resolve(value); });
        });
        assert.equal(code, 0, `round ${round} did not finish`);
        const watcherStatus = Number((await readFile(status, 'utf8')).trim());
        assert.ok([5, 143].includes(watcherStatus), `round ${round}: status ${watcherStatus}`);
        const pidFile = join(directory, `child-pid-${round}`);
        // The child may have been stopped after it created its pid file but before it wrote its pid.
        const pid = existsSync(pidFile) ? Number((await readFile(pidFile, 'utf8')).trim()) : 0;
        if (pid > 0) {
            started += 1;
            await delay(20);
            let alive = true;
            try { process.kill(pid, 0); } catch { alive = false; }
            assert.equal(alive, false, `round ${round}: the child outlived its watcher`);
        }
    }
    // A watcher that ran its child reports it; one stopped before the child started has nothing to report.
    const notices = existsSync(join(directory, 'notices')) ? (await readFile(join(directory, 'notices'), 'utf8')).split('\n').filter(Boolean) : [];
    assert.ok(notices.length >= started && notices.every((line) => line === 'mcp'), `${notices.length} notices for ${started} started children`);
});

// Ploinky accepts only exit 0 as the drain acknowledgement: TERM reaching the watcher and a child that exits 0 at once
// must not turn the child's 0 into the interrupted wait's 143.
test('a clean drain is reported as 0 when TERM reaches the child directly and through the stop request', async (t) => {
    const directory = await sandbox(t, 'robowork-sup-clean-');
    const source = await readFile(SCRIPT, 'utf8');
    const start = source.indexOf('start_watched() {');
    assert.ok(start >= 0, 'start_watched is missing');
    const stopStart = source.indexOf('stop_watched() {');
    assert.ok(stopStart > start, 'stop_watched is missing');
    const end = source.indexOf('\n}\n', stopStart) + 3;
    const harness = await writeFixture(directory, 'harness.sh', `#!/bin/sh
${source.slice(start, end)}
exec 3>>"$DIR/notices"
start_watched mcp sh "$CHILD"
n=0
while [ ! -s "$DIR/child-pid" ]; do n=$((n + 1)); if [ "$n" -gt 3000000 ]; then break; fi; done
kill -TERM "$(cat "$DIR/child-pid")"
stop_watched "$WATCHED_DIR"
wait "$WATCHED_PID"
status=$?
rm -rf "$WATCHED_DIR"
echo "$status" > "$DIR/result"
`);
    const cleanChild = await writeFixture(directory, 'child.sh', `#!/bin/sh
trap 'exit 0' TERM
echo "$$" > "$DIR/child-pid"
while :; do :; done
`);
    const statuses = {};
    for (let round = 0; round < 120; round++) {
        const roundDir = join(directory, `r${round}`);
        await mkdir(roundDir);
        const run = spawn(TEST_SHELL[0], [...TEST_SHELL.slice(1), harness], { env: { ...process.env, DIR: roundDir, CHILD: cleanChild }, stdio: 'ignore', detached: true });
        t.after(() => { try { process.kill(-run.pid, 'SIGKILL'); } catch {} });
        const code = await new Promise((resolve) => {
            const timer = setTimeout(() => { try { process.kill(-run.pid, 'SIGKILL'); } catch {} resolve('hung'); }, 2000);
            run.once('exit', (value) => { clearTimeout(timer); resolve(value); });
        });
        assert.equal(code, 0, `round ${round} did not finish`);
        const status = (await readFile(join(roundDir, 'result'), 'utf8')).trim();
        statuses[status] = (statuses[status] || 0) + 1;
    }
    assert.deepEqual(statuses, { 0: 120 });
});

test('AgentServer exiting 0 to 20 ms after readiness always ends the launcher with status 7 without hanging', async (t) => {
    for (let run = 0; run < 30; run++) {
        const directory = await sandbox(t, 'robowork-sup-window-');
        const fixture = await supervisorFixture(directory, { agentBody: `setTimeout(() => process.exit(7), ${run % 21});` });
        const { exited } = spawnLauncher(t, fixture.env);
        const result = await exited;
        assert.equal(result.code, 7, `run ${run}: ${result.stderr}`);
        assert.ok(result.at - Number(await readFile(join(directory, 'service-checked'), 'utf8')) < 1000, `run ${run} was slow`);
    }
});

test('both children dying while the launcher is paused reports the service first', async (t) => {
    const directory = await sandbox(t, 'robowork-sup-both-');
    const go = join(directory, 'go');
    const fixture = await supervisorFixture(directory, {
        serviceBody: `setInterval(() => { if (existsSync(${JSON.stringify(go)})) setTimeout(() => process.exit(5), 40); }, 5);`,
        agentBody: `setInterval(() => { if (existsSync(${JSON.stringify(go)})) process.exit(7); }, 5);`,
    });
    const { child, exited } = spawnLauncher(t, fixture.env);
    await waitForFiles(fixture.ready);
    await delay(100);
    child.kill('SIGSTOP');
    await writeFile(go, '');
    await delay(500);
    child.kill('SIGCONT');
    const result = await exited;
    assert.equal(result.code, 5, result.stderr);
    assert.match(result.stderr, /RoboWork service exited; stopping AgentServer/);
    assert.doesNotMatch(result.stderr, /AgentServer exited; stopping service/);
});

// Both children die within a few milliseconds of each other: the service is still reported first although the
// AgentServer notice arrives first.
test('AgentServer dying 0, 1 or 3 ms before the service still reports the service first', async (t) => {
    for (const offset of [0, 1, 3]) {
        for (let run = 0; run < 25; run++) {
            const directory = await sandbox(t, 'robowork-sup-near-');
            const go = join(directory, 'go');
            const fixture = await supervisorFixture(directory, {
                serviceBody: `setInterval(() => { if (existsSync(${JSON.stringify(go)})) setTimeout(() => process.exit(5), ${offset}); }, 1);`,
                agentBody: `setInterval(() => { if (existsSync(${JSON.stringify(go)})) process.exit(7); }, 1);`,
            });
            const { exited } = spawnLauncher(t, fixture.env);
            await waitForFiles(fixture.ready);
            await delay(50 + (run % 7) * 13);
            await writeFile(go, '');
            const result = await exited;
            assert.equal(result.code, 5, `offset ${offset} run ${run}: ${result.stderr}`);
            assert.match(result.stderr, /RoboWork service exited; stopping AgentServer/);
        }
    }
});

// A second TERM (the launcher's cleanup after a child died, then the restart's TERM) must not end the watcher
// while its child is still draining.
test('a second TERM does not end the launcher while the service is still draining', async (t) => {
    const directory = await sandbox(t, 'robowork-sup-term2-');
    const go = join(directory, 'go');
    const fixture = await supervisorFixture(directory, {
        agentBody: `setInterval(() => { if (existsSync(${JSON.stringify(go)})) process.exit(7); }, 2);`,
    });
    await writeFixture(directory, 'service.mjs', `
import { writeFileSync } from 'node:fs';
let draining = false;
process.on('SIGTERM', () => {
    if (draining) return;
    draining = true;
    setTimeout(() => { writeFileSync(${JSON.stringify(join(directory, 'service-drained'))}, ''); process.exit(0); }, 500);
});
writeFileSync(${JSON.stringify(join(directory, 'service-ready'))}, String(Date.now()));
setInterval(() => {}, 1000);
`);
    const { child, exited } = spawnLauncher(t, fixture.env);
    await waitForFiles(fixture.ready);
    await delay(100);
    await writeFile(go, '');
    await delay(150);
    child.kill('SIGTERM');
    await exited;
    await access(join(directory, 'service-drained'));
});
