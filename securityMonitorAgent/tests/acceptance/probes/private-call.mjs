// One signed call to the Router's private process-inventory endpoint, made from INSIDE an agent container. The driver
// feeds this file on standard input and the call as one JSON argument:
//   podman exec -i <container> node --input-type=module - '<json>' < private-call.mjs
// The assertion is signed by /Agent/lib/agentAssertion.mjs with the container's own environment, so the Router sees the
// agent that runs this program: a test agent without the grant gets 403, the Security Monitor (which holds it) gets 200.
// It prints exactly one JSON object on standard output and always exits 0 once it has an answer; a failure to answer is
// reported in the object. It reads no file other than the signer and sends nothing but this one call (twice for a replay).
//
// The call: { method, query, body, mode, maxSeconds, maxRecords, stopAfter, repeatAssertion, project, bodyCap }
//   mode "stream"  reads newline-delimited records until maxSeconds, maxRecords or stopAfter ("hello" or a record count)
//   mode "file"    reads the body as bytes, hashes it while it streams and reports size and digest (never buffers it)
//   mode "once"    reads a small JSON answer
//   repeatAssertion  sends the SAME signed assertion a second time after the first call ended (a replay)
import { pathToFileURL } from 'node:url';

const calledAsScript = !process.argv[1] || process.argv[1] === '-' || pathToFileURL(process.argv[1]).href === import.meta.url;
const PRIVATE_PATH = '/api/edge/workspace-processes';

const spec = calledAsScript ? JSON.parse(process.argv[2] || '{}') : {};
const method = spec.method === 'POST' ? 'POST' : 'GET';
const query = typeof spec.query === 'string' ? spec.query : '';
const bodyBytes = spec.body === null || spec.body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(spec.body));
const mode = ['stream', 'file', 'once'].includes(spec.mode) ? spec.mode : 'once';
const maxSeconds = Number.isFinite(spec.maxSeconds) ? Math.min(Math.max(spec.maxSeconds, 1), 3600) : 20;
const maxRecords = Number.isFinite(spec.maxRecords) ? Math.min(Math.max(spec.maxRecords, 1), 200000) : 5000;
const routerUrl = String(process.env.PLOINKY_INTERNAL_ROUTER_URL || '').replace(/\/$/, '');

export function projectProgram(program) {
    if (!program || typeof program !== 'object') return undefined;
    const reinstall = program.owner?.lastReinstall;
    return {
        pid: program.pid, start: program.start, gen: program.gen, ppid: program.ppid, name: program.name, origin: program.origin, nested: program.nested,
        owner: program.owner ? {
            kind: program.owner.kind, agent: program.owner.agent, container: program.owner.container, canary: program.owner.canary,
            instance: program.owner.instance, enableGeneration: program.owner.enableGeneration, imageRef: program.owner.imageRef,
            imageId: program.owner.imageId, codeWritableByAgents: program.owner.codeWritableByAgents,
            ...(Number.isSafeInteger(reinstall?.at) && ['admin', 'agent'].includes(reinstall.actorKind)
                ? { lastReinstall: { at: reinstall.at, actorKind: reinstall.actorKind } } : {}),
        } : undefined,
        signals: program.signals,
        cmd: program.cmd ? { text: program.cmd.text, truncated: program.cmd.truncated, rawLength: program.cmd.rawLength } : undefined,
        exe: program.exe ? { path: program.exe.path, deleted: program.exe.deleted, dirWorldWritable: program.exe.dirWorldWritable, fingerprint: program.exe.fingerprint, memory: program.exe.memory } : undefined,
        script: program.script ? { status: program.script.status, path: program.script.path, location: program.script.location, fingerprint: program.script.fingerprint } : undefined,
    };
}
function project(record) {
    if (!spec.project) return record;
    const out = { t: record.t, e: record.e, s: record.s, at: record.at };
    for (const key of ['reason', 'scope', 'from', 'to', 'asOf', 'part', 'parts', 'id', 'which', 'what', 'supported', 'holders', 'policy']) if (key in record) out[key] = record[key];
    if (record.program) out.program = projectProgram(record.program);
    if (Array.isArray(record.programs)) out.programs = record.programs.map(projectProgram);
    if (record.sha256) { out.sha256 = record.sha256; out.bytes = record.bytes; }
    if (record.unavailable) { out.unavailable = record.unavailable; out.reason = record.reason; }
    return out;
}

async function boundedText(response) {
    try { return (await response.text()).slice(0, 4096); } catch { return ''; }
}
function codeOf(text) {
    try {
        const body = JSON.parse(text);
        return String(body?.code || (typeof body?.error === 'string' ? body.error : body?.error?.code) || '');
    } catch { return ''; }
}

export function armDeadline(controller, state, milliseconds) {
    return setTimeout(() => {
        if (!state.ended) state.ended = 'deadline';
        controller.abort();
    }, milliseconds);
}

export async function readStream(response, controller, state, options = {}) {
    const recordLimit = options.maxRecords ?? maxRecords;
    const stopAfter = options.stopAfter ?? spec.stopAfter;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
        let chunk;
        try { chunk = await reader.read(); } catch { state.ended = state.ended || 'read-error'; return; }
        if (chunk.done) { state.ended = state.ended || 'closed'; return; }
        buffer += decoder.decode(chunk.value, { stream: true });
        let at = buffer.indexOf('\n');
        while (at >= 0) {
            const line = buffer.slice(0, at);
            buffer = buffer.slice(at + 1);
            at = buffer.indexOf('\n');
            if (!line.trim()) continue;
            let record;
            try { record = JSON.parse(line); } catch { state.badLines += 1; continue; }
            state.received += 1;
            state.counts[record.t] = (state.counts[record.t] || 0) + 1;
            if (record.t === 'hello' && !state.hello) state.hello = project(record);
            if (state.records.length < recordLimit) state.records.push(project(record)); else state.dropped += 1;
            if (record.e && record.s > 0) state.lastCursor = `${record.e}.${record.s}`;
            const stop = (stopAfter === 'hello' && record.t === 'hello') || (Number.isFinite(stopAfter) && state.received >= stopAfter);
            if (stop || state.received >= recordLimit) { state.ended = 'stopped'; controller.abort(); return; }
        }
    }
}

async function readFileBody(response, state) {
    const { createHash } = await import('node:crypto');
    const hash = createHash('sha256');
    let bytes = 0;
    state.peakRss = process.memoryUsage().rss;
    const reader = response.body.getReader();
    for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        hash.update(chunk.value);
        bytes += chunk.value.length;
        state.peakRss = Math.max(state.peakRss, process.memoryUsage().rss);
    }
    state.bytes = bytes;
    state.sha256 = hash.digest('hex');
}

async function send(header) {
    const controller = new AbortController();
    const state = { status: null, code: '', received: 0, counts: {}, hello: null, records: [], dropped: 0, badLines: 0, lastCursor: null, ended: null, startedAt: Date.now() };
    const timer = armDeadline(controller, state, maxSeconds * 1000);
    try {
        const headers = { 'ploinky-agent-assertion': header };
        const init = { method, headers, signal: controller.signal };
        if (method === 'GET') headers.accept = 'application/x-ndjson';
        else { headers['content-type'] = 'application/json'; init.body = bodyBytes; }
        const response = await fetch(`${routerUrl}${PRIVATE_PATH}${query}`, init);
        state.status = response.status;
        if (!response.ok || !response.body) {
            const text = await boundedText(response);
            state.code = codeOf(text);
            state.body = text.slice(0, 300);
        } else if (mode === 'stream') {
            await readStream(response, controller, state);
        } else if (mode === 'file') {
            await readFileBody(response, state);
        } else {
            const text = await boundedText(response);
            state.code = codeOf(text);
            state.body = text.slice(0, 2000);
        }
    } catch (error) {
        state.error = String(error?.name || '') === 'AbortError' ? 'aborted' : String(error?.message || error).slice(0, 200);
    } finally {
        clearTimeout(timer);
        controller.abort();
    }
    state.ms = Date.now() - state.startedAt;
    return state;
}

async function main() {
    if (!routerUrl) return { ok: false, error: 'PLOINKY_INTERNAL_ROUTER_URL is not set in this container' };
    let sign;
    try {
        ({ signPrivateRouterAssertion: sign } = await import('/Agent/lib/agentAssertion.mjs'));
    } catch (error) {
        return { ok: false, error: `the assertion signer is unavailable: ${String(error?.message || error).slice(0, 200)}` };
    }
    const header = sign({ method, path: PRIVATE_PATH, query, body: bodyBytes, env: process.env });
    const first = await send(header);
    const result = { ok: true, first };
    if (spec.repeatAssertion) result.second = await send(header);
    return result;
}

const finish = (value) => process.stdout.write(`${JSON.stringify(value)}\n`, () => process.exit(0));
if (calledAsScript) main().then(finish, (error) => finish({ ok: false, error: String(error?.message || error).slice(0, 300) }));
