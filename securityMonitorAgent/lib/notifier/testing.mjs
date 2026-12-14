import { createCsvMailClient, validateSendInput } from './csvMailClient.mjs';
import { createNotifier } from './notifier.mjs';
import { createMemoryRepo } from './repos.mjs';

// Test doubles for the notifier: a fake clock, a stub CSV Mail that follows contracts/csvmail-alert-tools.md (idempotent
// delivery ids, per-recipient results, a rolling allowance with a reserved share, refusals that store nothing) and an
// in-memory findings source. Used by tests/notifier*.test.mjs only; nothing here touches the network.

export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;

export function createFakeClock(start = Date.UTC(2026, 11, 11, 8, 0, 0)) {
    let current = start;
    return { now: () => current, advance(ms) { current += ms; return current; }, set(ms) { current = ms; } };
}

const routeError = (statusCode, message) => Object.assign(new Error(message), { statusCode });

// Follows contracts/csvmail-alert-tools.md including "Decisions after the 7a implementation": separate pools (alerts 40,
// summaries 10), a repeated delivery id re-attempts its deferred recipients (`replayed: true` only when nothing was
// sent), "not sent" transport failures are deferred for 15 minutes and not counted, and when every recipient of a call is
// "not sent" the answer is `not_connected` with nothing stored.
export function createStubCsvMail({ clock, alertLimit = 40, summaryLimit = 10 } = {}) {
    const stub = {
        connected: true,
        busy: false,
        stopping: false,
        routeAbsent: false,
        rejectFor: new Set(),
        uncertainFor: new Set(),
        transportFailFor: new Set(),   // recipients whose message could not be handed to the server (not sent)
        crashAfterNextAccept: false,
        toolErrors: [],       // texts of tool errors (an `isError` result) the next send calls answer with, one per call
        toolErrorAlways: null, // when set, every send call answers with this tool error
        toolErrorWhen: null,  // or a function (input) => text | null: the calls it names answer with that tool error
        wedged: false,        // every send call hangs for the whole client timeout (the fake clock moves by it) and then times out
        sendThrows: null,     // a function () => Error: every send call rejects with it
        statusFails: false,   // the status tool answers with a temporary route failure (503)
        delivered: new Map(),
        counted: [],          // { at, address, kind }: recipient deliveries inside the allowance window
        calls: [],            // every send call that reached the stub: { deliveryId, outcome }
        sent: [],             // mails really handed over: { deliveryId, kind, recipients, subject, body }
        statusCalls: 0,
        payloads: [],         // JSON text of every tool call the stub received: { name, args }
        spend(n, at = clock.now(), kind = 'alert') { for (let i = 0; i < n; i += 1) stub.counted.push({ at, address: `spent${i}@example.org`, kind }); },
    };
    const limitOf = (kind) => (kind === 'alert' ? alertLimit : summaryLimit);
    const windowed = (kind) => stub.counted.filter((row) => row.at > clock.now() - DAY && (!kind || row.kind === kind));
    const stateOf = (recipients) => {
        const values = recipients.map((entry) => entry.result);
        const accepted = values.filter((v) => v === 'accepted').length;
        const deferred = values.filter((v) => v === 'deferred').length;
        return accepted === values.length ? 'sent' : deferred === values.length ? 'deferred' : accepted === 0 && deferred === 0 ? 'failed' : 'partial';
    };
    // One recipient: 'deferred' with a reason, or a counted result.
    const attempt = (address, kind) => {
        if (stub.transportFailFor.has(address)) return { result: 'deferred', cause: 'transport' };
        if (windowed(kind).length >= limitOf(kind)) return { result: 'deferred', cause: 'allowance' };
        stub.counted.push({ at: clock.now(), address, kind });
        if (stub.rejectFor.has(address)) return { result: 'rejected' };
        if (stub.uncertainFor.has(address)) return { result: 'uncertain' };
        return { result: 'accepted' };
    };
    const deferredUntilOf = (causes, kind) => {
        if (causes.includes('transport')) return new Date(clock.now() + 15 * 60 * 1000).toISOString();
        return new Date(Math.min(...windowed(kind).map((row) => row.at)) + DAY).toISOString();
    };

    stub.handleSend = (input) => {
        const problem = validateSendInput(input || {});
        if (problem) throw new Error(`stub: ${problem}`);
        if (stub.routeAbsent) throw routeError(404, 'agent-to-agent call failed (status 404)');
        if (stub.stopping) { stub.calls.push({ deliveryId: input.deliveryId, outcome: 'stopping' }); return { ok: false, code: 'stopping', reason: 'CSV Mail is stopping.' }; }
        if (stub.busy) { stub.calls.push({ deliveryId: input.deliveryId, outcome: 'busy' }); return { ok: false, code: 'busy', reason: 'Synchronization in progress.' }; }
        if (!stub.connected) { stub.calls.push({ deliveryId: input.deliveryId, outcome: 'not_connected' }); return { ok: false, code: 'not_connected', reason: 'No connected account.' }; }
        const stored = stub.delivered.get(input.deliveryId);
        const kind = stored ? stored.kind : input.kind;
        const subject = stored ? stored.subject : input.subject;
        const body = stored ? stored.body : input.body;
        const recipients = stored ? stored.recipients : input.recipients.map((address) => ({ address, result: null }));
        const causes = [];
        let progressed = false;
        const mailed = [];
        for (const entry of recipients) {
            if (entry.result !== null && entry.result !== 'deferred') continue;
            const outcome = attempt(entry.address, kind);
            if (outcome.result === 'deferred') { causes.push(outcome.cause); entry.result = 'deferred'; } else { entry.result = outcome.result; progressed = true; mailed.push(entry.address); }
        }
        const notSent = recipients.filter((entry) => entry.result === 'deferred');
        if (!stored && notSent.length === recipients.length && causes.every((cause) => cause === 'transport')) {
            stub.calls.push({ deliveryId: input.deliveryId, outcome: 'not_connected' });
            return { ok: false, code: 'not_connected', reason: 'The message could not be handed to the mail server.' };
        }
        const result = { ok: true, deliveryId: input.deliveryId, replayed: Boolean(stored) && !progressed, state: stateOf(recipients),
            recipients: recipients.map((entry) => ({ address: entry.address, result: entry.result })) };
        if (notSent.length) result.deferredUntil = deferredUntilOf(causes, kind);
        stub.delivered.set(input.deliveryId, { kind, subject, body, recipients: structuredClone(recipients) });
        if (progressed) stub.sent.push({ deliveryId: input.deliveryId, kind, recipients: mailed, subject, body });
        stub.calls.push({ deliveryId: input.deliveryId, outcome: result.replayed ? 'replayed' : result.state });
        if (stub.crashAfterNextAccept && progressed) { stub.crashAfterNextAccept = false; throw new Error('stub: notifier stopped after the mail server accepted'); }
        return result;
    };

    stub.handleStatus = () => {
        stub.statusCalls += 1;
        if (stub.statusFails) throw routeError(503, 'agent-to-agent call failed (status 503)');
        if (stub.routeAbsent) throw routeError(404, 'agent-to-agent call failed (status 404)');
        if (stub.stopping) return { ok: false, code: 'stopping', reason: 'CSV Mail is stopping.' };
        if (stub.busy) return { ok: false, code: 'busy', reason: 'Synchronization in progress.' };
        const alerts = windowed('alert');
        const summaries = windowed('summary');
        const all = windowed();
        return {
            ok: true, connected: stub.connected, reason: stub.connected ? null : 'No connected account.',
            allowance: { windowHours: 24, limit: alertLimit + summaryLimit, reservedForSummary: summaryLimit, used: all.length,
                availableForAlerts: Math.max(0, alertLimit - alerts.length), availableForSummary: Math.max(0, summaryLimit - summaries.length),
                nextFreeAt: all.length ? new Date(Math.min(...all.map((row) => row.at)) + DAY).toISOString() : null },
            delivery: null,
        };
    };

    // The agent client the adapter sees: callTool resolves with the tool's parsed JSON, like Ploinky's real client.
    stub.createAgentClient = async (agentName) => {
        if (agentName !== 'csvMailAgent') throw new Error(`stub: unexpected agent ${agentName}`);
        return {
            async callTool(name, args, options) {
                stub.payloads.push(JSON.stringify({ name, args }));
                if (!args || typeof args !== 'object' || !('input' in args)) throw new Error('stub: arguments must carry input');
                // What Ploinky's AgentServer and the MCP SDK answer when the tool script throws: a result with `isError` and the
                // error text. CSV Mail throws its fixed texts for a forbidden caller and for invalid input, and any other text
                // comes from the runtime (a drain, a worker-pool shutdown, a closed control socket).
                if (name === 'csvmail_alert_send' && stub.wedged) {
                    clock.advance(options?.timeoutMs ?? 0);
                    stub.calls.push({ deliveryId: args.input?.deliveryId, outcome: 'timeout' });
                    throw Object.assign(new Error(`AgentMcpClient: tool call timed out after ${options?.timeoutMs}ms`), { code: 'PLOINKY_AGENT_MCP_TIMEOUT' });
                }
                if (name === 'csvmail_alert_send' && stub.sendThrows) {
                    stub.calls.push({ deliveryId: args.input?.deliveryId, outcome: 'thrown' });
                    throw stub.sendThrows();
                }
                const when = name === 'csvmail_alert_send' && typeof stub.toolErrorWhen === 'function' ? stub.toolErrorWhen(args.input) : null;
                if (when) {
                    stub.calls.push({ deliveryId: args.input?.deliveryId, outcome: 'tool_error' });
                    return { content: [{ type: 'text', text: when }], isError: true };
                }
                if (name === 'csvmail_alert_send' && (stub.toolErrors.length || stub.toolErrorAlways !== null)) {
                    const text = stub.toolErrors.length ? stub.toolErrors.shift() : stub.toolErrorAlways;
                    stub.calls.push({ deliveryId: args.input?.deliveryId, outcome: 'tool_error' });
                    return { content: [{ type: 'text', text }], isError: true };
                }
                if (name === 'csvmail_alert_send') return stub.handleSend(args.input);
                if (name === 'csvmail_alert_status') return stub.handleStatus(args.input);
                throw new Error(`stub: unknown tool ${name}`);
            },
            async close() {},
        };
    };
    return stub;
}

export function makeFinding(overrides = {}) {
    const firstAt = overrides.firstAt ?? Date.UTC(2026, 11, 11, 8, 0, 0);
    return {
        id: 'f1', agent: 'AchillesIDE/roboWorkAgent', rule: 'R3', severity: 'high', status: 'open', title: 'Known miner name',
        count: 1, firstAt, lastAt: firstAt,
        program: { pid: 10, start: 1, gen: 1, name: 'xmrig', cmd: { text: 'xmrig --url stratum+tcp://pool.example:3333', rawLength: 44, args: 2, truncated: false },
            exe: { path: '/tmp/xmrig' }, script: null, uid: 1000, origin: 'tree', nested: false },
        owner: { kind: 'agent', agent: 'AchillesIDE/roboWorkAgent', container: 'c1', instance: 'i1', enableGeneration: 1, imageRef: 'img', imageId: 'id', canary: null },
        scan: null, ai: null, email: null, notes: [], stop: null,
        ...overrides,
    };
}

export function createMemoryFindingsSource() {
    const findings = new Map();
    const source = {
        findings,
        offAgents: [],
        gaps: [],
        history: [],
        failSetState: false,
        add(finding) { findings.set(finding.id, finding); return finding; },
        async listNewFindings({ since }) {
            return [...findings.values()].filter((f) => (f.notifyAt ?? f.firstAt) >= since).map((f) => structuredClone(f));
        },
        async listHighFindings() { return [...findings.values()].filter((f) => f.severity === 'high' && f.status === 'open').map((f) => structuredClone(f)); },
        async getFinding(id) { return findings.has(id) ? structuredClone(findings.get(id)) : null; },
        // The store's `raiseFindingSeverity` (lib/store.mjs): raise only, and a raise is news again from `at` (`notifyAt`).
        raiseSeverity(id, severity, at) {
            const rank = { low: 1, medium: 2, high: 3 };
            const finding = findings.get(id);
            if (!finding || !(rank[severity] > rank[finding.severity])) return false;
            finding.severity = severity;
            finding.notifyAt = at;
            return true;
        },
        async listOffAgents() { return structuredClone(source.offAgents); },
        async listGaps({ from, to }) { return structuredClone(source.gaps.filter((gap) => gap.to >= from && gap.from <= to)); },
        async setEmailState(id, status) {
            if (source.failSetState) throw new Error('store unavailable');
            source.history.push({ id, status: structuredClone(status) });
            const finding = findings.get(id);
            if (finding) finding.email = structuredClone(status);
        },
        emailState: (id) => findings.get(id)?.email?.state ?? null,
    };
    return source;
}

// Runs passes every `step` ms of fake time for `ms` of fake time, leaving the clock at the end.
export async function runFor(notifier, clock, ms, step = 15_000) {
    for (let elapsed = 0; elapsed < ms; elapsed += step) {
        await notifier.tick();
        clock.advance(step);
    }
}

// Everything a notifier test needs. `restart()` builds a new notifier over the same stored outbox, source and stub, which
// is what a process restart looks like (nothing kept in memory survives).
export function createHarness({ settings = {}, repo = createMemoryRepo(), stubOptions = {}, options = {}, start } = {}) {
    const clock = createFakeClock(start);
    const stub = createStubCsvMail({ clock, ...stubOptions });
    const source = createMemoryFindingsSource();
    const config = { email: { recipients: ['one@example.org', 'two@example.org'], summaryHourUtc: 7, ...settings } };
    const logs = [];
    const csvMail = createCsvMailClient({ createAgentClient: stub.createAgentClient });
    const build = () => createNotifier({ findingsSource: source, csvMail, repo, getSettings: () => config, clock, options, log: (line) => logs.push(line) });
    const harness = { clock, stub, source, repo, config, logs, csvMail, notifier: build() };
    harness.restart = () => { harness.notifier = build(); return harness.notifier; };
    return harness;
}
