import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { getEventListeners } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { runLogMaintenance, wait } from '../server/logMaintenance.mjs';

const script = fileURLToPath(new URL('../server/logMaintenance.mjs', import.meta.url));
const OBSERVATION_MS = 1_500;
const START_TIMEOUT_MS = 10_000;
const SHUTDOWN_TIMEOUT_MS = 1_000;

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// The supervisor starts this file as its own process, so only a real process shows whether the wait between
// runs keeps it alive. An unreferenced wait timer lets Node exit with code 13 (unsettled top-level await),
// which the supervisor then answers with an endless series of restarts.
test('the log maintenance process stays alive between runs and stops cleanly on SIGTERM', async (t) => {
    const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-monitor-maintenance-'));
    t.after(() => fs.rm(dataRoot, { recursive: true, force: true }));
    // Without a Router address the first maintenance call fails, which puts the process into its retry wait.
    const env = { ...process.env, WORKSPACE_MONITOR_DATA_ROOT: dataRoot };
    delete env.PLOINKY_INTERNAL_ROUTER_URL;

    const child = spawn(process.execPath, [script], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    t.after(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    let exit = null;
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => {
        exit = { code, signal };
        resolve(exit);
    }));

    const deadline = Date.now() + START_TIMEOUT_MS;
    while (!exit && !stderr.includes('log maintenance failed') && Date.now() < deadline) await delay(25);
    assert.match(stderr, /log maintenance failed/, 'the first maintenance attempt must be reported before the wait');

    await Promise.race([exited, delay(OBSERVATION_MS)]);
    assert.equal(exit, null, `the process exited during its wait: ${JSON.stringify(exit)}\n${stderr}`);
    assert.doesNotMatch(stderr, /unsettled top-level await/);

    // The stop must end the wait itself. A wait that ignored the signal would only end about 1.5 s later,
    // when the current retry timer fires.
    child.kill('SIGTERM');
    const stopped = await Promise.race([exited, delay(SHUTDOWN_TIMEOUT_MS).then(() => 'timeout')]);
    assert.deepEqual(stopped, { code: 0, signal: null });
});

test('a stop that arrives during the maintenance call does not start the wait until the next day', async () => {
    const controller = new AbortController();
    let calls = 0;
    const finished = runLogMaintenance({
        signal: controller.signal,
        readSettingsImpl: async () => ({ logRetentionDays: 7 }),
        // The call resolves normally although the stop arrived while it was running.
        maintainImpl: async () => { calls += 1; controller.abort(); return {}; },
    }).then(() => 'finished');
    assert.equal(await Promise.race([finished, delay(500).then(() => 'timeout')]), 'finished');
    assert.equal(calls, 1);
});

test('the wait returns at once for a fired signal and leaves no listener behind', async () => {
    const fired = new AbortController();
    fired.abort();
    assert.equal(await Promise.race([wait(60_000, fired.signal).then(() => 'returned'), delay(500).then(() => 'timeout')]), 'returned');
    assert.equal(getEventListeners(fired.signal, 'abort').length, 0);

    const idle = new AbortController();
    for (let index = 0; index < 5; index += 1) await wait(1, idle.signal);
    assert.equal(getEventListeners(idle.signal, 'abort').length, 0);

    const stopping = new AbortController();
    const pending = wait(60_000, stopping.signal).then(() => 'returned');
    assert.equal(getEventListeners(stopping.signal, 'abort').length, 1);
    stopping.abort();
    assert.equal(await Promise.race([pending, delay(500).then(() => 'timeout')]), 'returned');
    assert.equal(getEventListeners(stopping.signal, 'abort').length, 0);
});
