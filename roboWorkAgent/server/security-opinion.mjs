import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOGIN_EXIT_CODE } from './opinion-sandbox.mjs';
import { fail, homeTarget } from './robot-paths.mjs';
import { validateSecurityOpinion } from './security-opinion-input.mjs';

const helper = fileURLToPath(new URL('./opinion-sandbox.mjs', import.meta.url));
const unavailable = () => fail('OPINION_UNAVAILABLE', 'Security opinion unavailable', 503);
const notLoggedIn = () => fail('CODING_AGENT_NOT_LOGGED_IN', 'The robot needs a new login', 409);

// Cache preparation is shared with ordinary runs. Release this caller without cancelling their download.
async function prepare(toolCache, agent, signal) {
    signal.throwIfAborted();
    let stop;
    const cancelled = new Promise((_, reject) => {
        stop = () => reject(unavailable());
        signal.addEventListener('abort', stop, { once: true });
    });
    try { return await Promise.race([toolCache.prepareCodingAgent(agent), cancelled]); }
    finally { signal.removeEventListener('abort', stop); }
}

export async function opinionLaunch(input, robots, signal) {
    const { robotId, agent, model, deadline } = input;
    const tools = await prepare(robots.toolCache, agent, signal);
    // Only the exact immutable generation and its own npm dependencies are mounted. Its collection waits longer than a deadline.
    const generation = await fs.realpath(tools.path);
    const root = await fs.realpath(robots.toolCache.root);
    const binary = await fs.realpath(path.join(tools.binPath, agent));
    if (path.dirname(generation) !== path.join(root, agent, 'generations') || !/^[a-f0-9]{64}$/u.test(path.basename(generation))
        || !binary.startsWith(generation + path.sep)) throw unavailable();
    signal.throwIfAborted();
    if (deadline <= Date.now()) throw unavailable();
    const options = { agent, model, deadline, generation, binary, home: robots.paths.home(robotId), visibleHome: homeTarget(robotId) };
    return captureOpinion('/usr/bin/pasta', ['--netns-only', '--runas', '0:0', '--config-net', '--no-map-gw',
        '-t', 'none', '-u', 'none', '-T', 'none', '-U', 'none', '--', process.execPath, helper, JSON.stringify(options)], input.prompt, signal);
}

export function captureOpinion(command, args, prompt, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { detached: true, cwd: '/', stdio: ['pipe', 'pipe', 'ignore'],
            env: { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' } });
        let bytes = 0, stopped = false, force;
        const chunks = [];
        const kill = reason => {
            if (!child.pid) return;
            try { process.kill(-child.pid, reason); } catch { /* Already gone. */ }
        };
        const stop = () => {
            if (stopped) return;
            stopped = true;
            kill('SIGTERM');
            force = setTimeout(() => kill('SIGKILL'), 250);
        };
        signal.addEventListener('abort', stop, { once: true });
        child.once('error', stop);
        child.stdin.on('error', stop);
        child.stdout.on('error', stop);
        child.stdout.on('data', chunk => {
            bytes += chunk.length;
            if (bytes > 16000) stop();
            else chunks.push(chunk);
        });
        child.once('close', code => {
            clearTimeout(force);
            signal.removeEventListener('abort', stop);
            const outputText = Buffer.concat(chunks).toString('utf8');
            if (!stopped && code === LOGIN_EXIT_CODE) reject(notLoggedIn());
            else if (stopped || code !== 0 || !outputText || outputText.length > 4000) reject(unavailable());
            else resolve({ outputText });
        });
        child.stdin.end(prompt);
    });
}

export class SecurityOpinions {
    constructor(robots, launch = opinionLaunch) {
        this.robots = robots;
        this.launch = launch;
        this.shutdown = new AbortController();
        this.active = new Set();
    }

    async request(input, response) {
        validateSecurityOpinion(input);
        // Do not queue behind a robot deletion, migration or another opinion.
        if (this.active.size >= 2 || this.robots.operations.has(input.robotId) || this.shutdown.signal.aborted || response.destroyed) {
            throw unavailable();
        }
        const disconnected = new AbortController();
        const abort = () => disconnected.abort();
        response.once('close', abort);
        const signal = AbortSignal.any([disconnected.signal, this.shutdown.signal, AbortSignal.timeout(Math.max(1, input.deadline - Date.now()))]);
        const pending = this.robots.serialized(input.robotId, async () => {
            signal.throwIfAborted();
            await this.robots.require(input.robotId);
            signal.throwIfAborted();
            const result = await this.launch(input, this.robots, signal);
            signal.throwIfAborted();
            return result;
        });
        this.active.add(pending);
        try { return await pending; }
        catch (error) { throw error?.code === 'CODING_AGENT_NOT_LOGGED_IN' ? notLoggedIn() : unavailable(); }
        finally {
            response.off('close', abort);
            this.active.delete(pending);
        }
    }

    async close() {
        this.shutdown.abort();
        await Promise.allSettled(this.active);
    }
}
