// Small helpers shared by the acceptance steps. Nothing here knows about Ploinky.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
export const nowIso = () => new Date().toISOString();

// Polls `probe` until it returns something truthy. Throws with the label on timeout, so a check that waits can fail.
export async function until(label, probe, { timeoutMs = 30_000, everyMs = 500 } = {}) {
    const end = Date.now() + timeoutMs;
    for (;;) {
        const value = await probe();
        if (value) return value;
        if (Date.now() > end) throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}`);
        await sleep(everyMs);
    }
}

// Runs one program with argv, optional stdin and a hard deadline. Never uses a shell. Resolves with the outcome; it only
// rejects when the program cannot be started at all.
export function run(command, args, { input = null, timeoutMs = 60_000, cwd, env, maxBytes = 64 * 1024 * 1024 } = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { cwd, env: env || process.env, stdio: ['pipe', 'pipe', 'pipe'] });
        const out = [];
        const err = [];
        let outBytes = 0;
        let timedOut = false;
        let truncated = false;
        const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
        child.stdout.on('data', (chunk) => {
            outBytes += chunk.length;
            if (outBytes <= maxBytes) out.push(chunk); else truncated = true;
        });
        child.stderr.on('data', (chunk) => { if (err.reduce((n, c) => n + c.length, 0) < 1024 * 1024) err.push(chunk); });
        child.on('error', (error) => { clearTimeout(timer); reject(error); });
        child.on('close', (status, signal) => {
            clearTimeout(timer);
            resolve({ status, signal, timedOut, truncated, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
        });
        child.stdin.on('error', () => {});
        if (input !== null) child.stdin.end(input); else child.stdin.end();
    });
}

export function mustSucceed(result, label) {
    if (result.timedOut) throw new Error(`${label} timed out`);
    if (result.status !== 0) throw new Error(`${label} failed (exit ${result.status}${result.signal ? ` signal ${result.signal}` : ''}): ${result.stderr.trim().slice(0, 400)}`);
    return result.stdout;
}

export function parseJson(text, label) {
    try { return JSON.parse(text); } catch (error) { throw new Error(`${label} did not return JSON: ${error.message}; first bytes: ${String(text).slice(0, 120)}`); }
}

// Evidence must never carry a credential. A value that looks like one stops the write, so the failure is visible.
const SECRET_LINE = /(password|passwd|secret|csrf|assertion|bearer|authorization|api[_-]?key|token)["']?\s*[:=]\s*["']?[A-Za-z0-9+/_=.-]{12,}/i;
export function assertNoSecrets(text, label) {
    if (SECRET_LINE.test(text)) throw new Error(`${label} looks like it holds a credential; it was not written`);
}

// Strict reading of the summary that `node --test --test-reporter=tap` prints at the end ("# pass N", "# fail N", ...). Returns a
// problem text (the check fails with it) or null when the run is clean. A count that cannot be found is a problem, never a pass:
// the default spec reporter prints "ℹ pass N", which this does not read, so the callers must ask for the tap reporter.
export function tapProblem(stdout, exitStatus) {
    const count = (name) => {
        const all = [...String(stdout).matchAll(new RegExp(`^# ${name} (\\d+)\\s*$`, 'gm'))];
        return all.length ? Number(all[all.length - 1][1]) : NaN;
    };
    const counts = Object.fromEntries(['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'].map((name) => [name, count(name)]));
    const missing = Object.entries(counts).filter(([, value]) => !Number.isInteger(value)).map(([name]) => name);
    if (missing.length) return `the tap summary has no count for ${missing.join(', ')} (exit ${exitStatus}); a count that is not found is not a pass`;
    if (exitStatus !== 0) return `exit ${exitStatus}, pass ${counts.pass}, fail ${counts.fail}`;
    if (!(counts.pass > 0)) return `pass count is ${counts.pass}`;
    if (counts.fail !== 0) return `${counts.fail} tests failed`;
    if (counts.skipped !== 0) return `${counts.skipped} tests were skipped; a skip is not a pass`;
    if (counts.cancelled !== 0 || counts.todo !== 0) return `${counts.cancelled} cancelled and ${counts.todo} todo tests`;
    if (counts.pass !== counts.tests) return `${counts.pass} passed of ${counts.tests} tests`;
    return null;
}
