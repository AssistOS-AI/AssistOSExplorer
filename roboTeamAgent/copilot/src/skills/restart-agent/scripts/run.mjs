import http from 'node:http';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as sleepFor } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const DEFAULT_DIRECTORY = '/workspace/ploinky-runtime';
export const DEFAULT_WAIT_SECONDS = 90;
export const MAX_WAIT_SECONDS = 600;
// At most one signed request per interval and run; the Router keeps a bounded replay cache per caller.
export const POLL_MS = 3000;

const MAX_RESPONSE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60000;
const AGENT_REF = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/u;
const OPERATION_ID = /^[a-f0-9-]{36}$/u;
const KEYS = { list: ['op'], restart: ['op', 'agent', 'alias', 'waitSeconds'], reinstall: ['op', 'agent', 'alias', 'waitSeconds'],
    status: ['op', 'operation', 'waitSeconds'] };

const MANUAL = 'This agent must be restarted by a person from the Marketplace.';
// These refusals can arrive after the agent's route was withdrawn, so the agent may be down.
const MANUAL_MAYBE_DOWN = 'This agent must be restarted by a person from the Marketplace. The refusal can arrive after its route was withdrawn, so the agent may be down.';
const NOT_ALLOWED = 'Not allowed here. Do not look for another way.';
const NEXT_STEPS = new Map([
    ['PLOINKY_READINESS_FAILED', 'Fix the code, then run restart again. The agent stays down until a restart succeeds.'],
    ['marketplace_action_failed', 'Fix the code, then run restart again. The agent stays down until a restart succeeds.'],
    ['agent_draining', 'The last restart did not finish. Run restart, not reinstall.'],
    ['PLOINKY_AGENT_DRAINING', 'Stop. Tell the user that a person must act on the host.'],
    ['TARGETED_DRAIN_FAILED', 'Stop. Tell the user that a person must act on the host.'],
    ['edge_targeted_publication_refused', 'Stop. Tell the user that a person must act on the host.'],
    ['agent_operation_in_progress', 'Another restart of this agent is running. Wait, run list, then retry.'],
    ['still_running', 'Run status with the operation id.'],
    ['operation_expired', 'The result is no longer kept. Run list to see the agent\'s state.'],
    ['host_hook_refused', MANUAL_MAYBE_DOWN],
    ['runtime_privilege_refused', MANUAL_MAYBE_DOWN],
    ['runtime_unsupported', MANUAL],
    ['agent_source_changed', 'Stop editing, then retry once. Files changed while the restart was starting, and the agent may be down; if it fails again, a person can restart it from the Marketplace.'],
    ['agent_outside_working_folder', NOT_ALLOWED],
    ['agent_lifecycle_refused', NOT_ALLOWED],
    ['disabled_in_production', NOT_ALLOWED],
    ['agent_lifecycle_unavailable', NOT_ALLOWED],
]);
const DEFAULT_NEXT_STEP = 'Report the code and message to the user.';

// A failure that asks for workspace recovery wins over the code of the failure.
export function nextStepFor({ error, recoveryRequired } = {}) {
    if (recoveryRequired === true) return 'Stop. Tell the user that workspace recovery is needed.';
    return (typeof error === 'string' && NEXT_STEPS.get(error)) || DEFAULT_NEXT_STEP;
}

class InputError extends Error {}

// Returns the normalized input or throws InputError. Nothing is sent before the input is valid.
export function parseInput(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InputError('The input must be a JSON object.');
    const { op } = value;
    if (typeof op !== 'string' || !Object.hasOwn(KEYS, op)) throw new InputError('op must be list, restart, reinstall or status.');
    for (const key of Object.keys(value)) if (!KEYS[op].includes(key)) throw new InputError(`${key} is not accepted for ${op}.`);
    const input = { op };
    if (op === 'list') return input;
    if (op === 'status') {
        if (typeof value.operation !== 'string' || !OPERATION_ID.test(value.operation)) throw new InputError('operation must be the operation id the script printed.');
        input.operation = value.operation;
    } else {
        if (typeof value.agent !== 'string' || !AGENT_REF.test(value.agent) || value.agent.length > 256
            || value.agent.split('/').some(part => part === '.' || part === '..')) throw new InputError('agent must be repository/agent.');
        input.agent = value.agent;
        const { alias = '' } = value;
        if (typeof alias !== 'string' || (alias !== '' && (!ALIAS.test(alias) || alias.length > 128))) throw new InputError('alias is invalid.');
        input.alias = alias;
    }
    const { waitSeconds = DEFAULT_WAIT_SECONDS } = value;
    if (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > MAX_WAIT_SECONDS) {
        throw new InputError(`waitSeconds must be an integer from 0 to ${MAX_WAIT_SECONDS}.`);
    }
    input.waitSeconds = waitSeconds;
    return input;
}

function post(directory, token, body) {
    const payload = JSON.stringify(body);
    return new Promise((resolve, reject) => {
        const req = http.request({ socketPath: path.join(directory, 'request.sock'), path: '/agent-lifecycle', method: 'POST',
            headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'x-task-capability': token } }, res => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { text += chunk; if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) req.destroy(new Error('Callback response is too large')); });
            res.on('error', reject);
            res.once('end', () => {
                let value = null;
                try { value = JSON.parse(text); } catch { /* A non-JSON answer is reported by its status. */ }
                resolve({ status: res.statusCode, body: value });
            });
        });
        req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error('Task callback timed out')));
        req.once('error', reject);
        req.end(payload);
    });
}

const text = (value, limit = 2000) => (typeof value === 'string' && value ? value.slice(0, limit) : undefined);

// The one error shape, with the step the robot should take.
function failure(source, extra = {}) {
    const error = text(source.error, 200) || 'agent_lifecycle_failed';
    const recoveryRequired = source.recoveryRequired === true;
    const cause = typeof source.cause === 'string' ? text(source.cause) : (source.cause && typeof source.cause === 'object' && !Array.isArray(source.cause) ? source.cause : undefined);
    return { ok: false, error, ...(text(source.message) ? { message: text(source.message) } : {}),
        ...(cause !== undefined ? { cause } : {}), ...(recoveryRequired ? { recoveryRequired } : {}),
        ...extra, nextStep: extra.nextStep || nextStepFor({ error, recoveryRequired }) };
}

// A callback answer that is not a well-formed reply: the channel refused it, or the relay is too old.
function channelFailure({ status, body }) {
    const refused = status === 403;
    return failure({ error: refused ? 'agent_lifecycle_refused' : 'agent_lifecycle_failed',
        message: refused ? (text(body?.error) || 'The task callback is not permitted.') : `The task callback answered HTTP ${status}.` });
}

const NOT_SUPPORTED = { available: false, reason: 'not_supported' };

// Runs one invocation and returns the exit code. `write` receives one JSON line at a time.
export async function runRestartAgent(rawInput, { directory = DEFAULT_DIRECTORY, write = line => process.stdout.write(`${line}\n`),
    pollMs = POLL_MS, now = Date.now, sleep = ms => sleepFor(ms) } = {}) {
    const emit = value => write(JSON.stringify(value));
    let input;
    try { input = parseInput(rawInput); }
    catch (error) {
        if (!(error instanceof InputError)) throw error;
        emit({ ok: false, error: 'invalid_input', message: error.message, nextStep: 'Correct the input and run the command again.' });
        return 2;
    }
    let token;
    try {
        token = JSON.parse(await fs.readFile(path.join(directory, 'context.json'), 'utf8')).token;
        if (typeof token !== 'string' || !token) throw new Error('missing token');
    } catch {
        emit(failure({ error: 'agent_lifecycle_unavailable', message: 'Agent restart is not available for this execution.' }));
        return 1;
    }
    const request = async body => {
        try { return await post(directory, token, body); } catch { return null; }
    };
    let operation = input.operation;
    const fail = (source, extra = {}) => {
        emit(failure(source, { ...(operation ? { operation } : {}), ...extra }));
        return 1;
    };
    const lost = extra => fail({ error: 'agent_lifecycle_request_failed',
        message: 'The request to the task callback failed before an answer arrived.' }, extra);
    // A reply to this skill is a JSON object with HTTP 200; anything else is the channel refusing or an old relay.
    const wellFormed = reply => reply.status === 200 && reply.body && typeof reply.body === 'object' && !Array.isArray(reply.body);
    const outputInfo = input.op === 'list' ? {} : { output: NOT_SUPPORTED };

    if (input.op === 'list') {
        const reply = await request({ op: 'list' });
        if (!reply) return lost();
        if (!wellFormed(reply)) return fail(channelFailure(reply));
        if (reply.body.ok !== true) return fail(reply.body);
        emit(reply.body);
        return 0;
    }

    if (input.op !== 'status') {
        const reply = await request({ op: input.op, agent: input.agent, ...(input.alias ? { alias: input.alias } : {}) });
        if (!reply) return lost(outputInfo);
        if (!wellFormed(reply)) return fail(channelFailure(reply), outputInfo);
        if (reply.body.ok !== true) return fail(reply.body, outputInfo);
        const given = reply.body.operation;
        const id = typeof given === 'string' ? given : given?.id;
        if (typeof id !== 'string' || !OPERATION_ID.test(id)) {
            return fail({ error: 'agent_lifecycle_unavailable', message: 'The Router did not return an operation id.' }, outputInfo);
        }
        operation = id;
        emit({ ok: true, state: 'started', operation });
    }

    const deadline = now() + input.waitSeconds * 1000;
    let immediate = input.op === 'status';
    for (;;) {
        if (!immediate) {
            const remaining = deadline - now();
            if (remaining <= 0) break;
            await sleep(Math.min(pollMs, remaining));
        }
        immediate = false;
        const reply = await request({ op: 'status', operation });
        if (!reply) return lost(outputInfo);
        if (!wellFormed(reply)) return fail(channelFailure(reply), outputInfo);
        const { body } = reply;
        if (body.ok !== true) return fail(body, outputInfo);
        if (body.state === 'succeeded') {
            const shown = input.op === 'status' ? body : { action: input.op, agent: input.agent, alias: input.alias };
            emit({ ok: true, ...(text(shown.action, 64) ? { action: shown.action } : {}), ...(text(shown.agent, 256) ? { agent: shown.agent } : {}),
                ...(typeof shown.alias === 'string' ? { alias: shown.alias } : {}), state: 'succeeded' });
            return 0;
        }
        if (body.state !== 'pending') {
            return fail({ error: 'agent_lifecycle_failed', message: 'The operation reported an unexpected state.' }, outputInfo);
        }
    }
    emit({ ok: false, error: 'still_running', operation, nextStep: nextStepFor({ error: 'still_running' }) });
    return 3;
}

export async function main(argv = process.argv.slice(2), options = {}) {
    let raw;
    try {
        const { values } = parseArgs({ args: argv, options: { input: { type: 'string' } }, allowPositionals: false });
        raw = JSON.parse(values.input);
    } catch {
        (options.write || (line => process.stdout.write(`${line}\n`)))(JSON.stringify({ ok: false, error: 'invalid_input',
            message: 'Pass one JSON object with --input.', nextStep: 'Correct the input and run the command again.' }));
        return 2;
    }
    return runRestartAgent(raw, options);
}

// True when this file is the program Node was started with. The skill folder reaches a robot through a symlink, and Node
// resolves the real path for `import.meta.url` but not for `argv[1]`, so both sides are compared by real path. A path that
// cannot be resolved is compared as given. A false answer only means "imported", as the tests do.
const realPath = file => { try { return realpathSync(file); } catch { return path.resolve(file); } };
export function startedAsScript(entry = process.argv[1], moduleUrl = import.meta.url) {
    return typeof entry === 'string' && entry !== '' && realPath(entry) === realPath(fileURLToPath(moduleUrl));
}

if (startedAsScript()) process.exitCode = await main();
