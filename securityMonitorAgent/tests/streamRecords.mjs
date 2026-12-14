// Builders of stream-shaped records for the processor tests (the shapes are those of Phase 0 results 5.1, as the sampler
// publishes them; the fixtures in tests/fixtures hold records that the real sampler produced).
export const EPOCH = 'e0e0e0e0e0e0e0e0';

export function owner(agent = 'AchillesIDE/explorer', extra = {}) {
    if (agent === 'ploinky') return { kind: 'ploinky', ...extra };
    return {
        kind: 'agent', agent, container: `ploinky_${agent.replace('/', '_')}`, instance: 'inst-1', enableGeneration: '1',
        imageRef: `image/${agent}`, imageId: `sha256:image-${agent}`, canary: false, codeWritableByAgents: false, ...extra,
    };
}

export function program(pid, { agent = 'AchillesIDE/explorer', name = 'prog', exe = '/usr/bin/prog', gen = 1, script = null, ownerExtra = {}, signals = {}, exeExtra = {}, origin = 'tree', nested = false, fingerprint = undefined } = {}) {
    return {
        pid, ppid: 1, start: pid * 10, gen, owner: owner(agent, ownerExtra), nested, origin, name,
        cmd: { text: `${exe} run`, rawLength: exe.length + 4, args: 1, truncated: false },
        signals: { uriSchemes: [], otherScheme: false, pipeToShell: false, downloadTool: false, base64Decode: false, devTcpRedirect: false, inlineCode: false, execListener: false, masked: 0, overLimit: false, ...signals },
        exe: { path: exe, deleted: false, dirWorldWritable: false, location: 'agent-root', ...exeExtra, ...(fingerprint ? { fingerprint: { sha256: fingerprint, bytes: 10 } } : {}) },
        script: script || { status: 'none' },
        uid: 1000,
    };
}

export const idOf = (prog) => ({ pid: prog.pid, start: prog.start, gen: prog.gen });

// A stream of numbered records in one epoch, with a clock the test moves.
export function createStream({ epoch = EPOCH, at = 1_700_000_000_000 } = {}) {
    let seq = 0;
    let clock = at;
    const api = {
        epoch,
        get seq() { return seq; },
        get at() { return clock; },
        advance(ms) { clock += ms; return api; },
        set(next) { clock = next; return api; },
        rec(t, fields = {}) { seq += 1; return { t, e: epoch, s: seq, at: clock, ...fields }; },
        // The first hello of a connection is not numbered: its `s` is the position the replay continues after.
        firstHello(fields = {}) { return { t: 'hello', e: epoch, s: seq, at: clock, schema: 1, inlineKey: 'abcd1234', supported: true, holders: ['AchillesIDE/securityMonitorAgent'], policy: null, intervalMs: 1000, ...fields }; },
        hello(fields = {}) { return api.rec('hello', { schema: 1, inlineKey: 'abcd1234', supported: true, holders: ['AchillesIDE/securityMonitorAgent'], policy: null, intervalMs: 1000, ...fields }); },
        started: (prog) => api.rec('started', { program: prog }),
        exited: (prog, extra = {}) => api.rec('exited', { id: idOf(prog), ...extra }),
        fingerprint: (prog, which, sha256) => api.rec('fingerprint', { id: idOf(prog), which, sha256, bytes: 10 }),
        unavailable: (prog, which, unavailable = 'restricted') => api.rec('fingerprint', { id: idOf(prog), which, unavailable, reason: 'test' }),
        usage: (samples, sampledAt = clock) => api.rec('usage', { samples, sampledAt }),
        changed: (prog, what, extra = {}) => api.rec('changed', { id: idOf(prog), what, program: prog, ...extra }),
        gap: (fields) => api.rec('gap', { from: clock - 1000, to: clock, reason: 'overrun', scope: 'all', ...fields }),
        snapshot: (programs, { part = 1, parts = 1, asOf = seq, scope } = {}) => api.rec('snapshot', { asOf, part, parts, programs, ...(scope ? { scope } : {}) }),
    };
    return api;
}

export const asItems = (records, { firstUnnumbered = false } = {}) => records.map((record, index) => ({ record, unnumbered: firstUnnumbered && index === 0 }));
