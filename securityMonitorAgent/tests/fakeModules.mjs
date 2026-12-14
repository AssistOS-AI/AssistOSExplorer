// Fake rule and baseline functions for the processor tests: the processor takes them by injection, so its own pipeline
// (order, dedupe, counters, switch, settle, cursor) is tested apart from the rules.
export function createFakes() {
    const calls = [];
    const hitsFor = new Map();
    const fingerprintHits = new Map();
    const busy = new Set();
    const forgotten = [];
    const rules = {
        evaluateRecordRules(program, ctx) {
            calls.push(['record', program.name, ctx.mode, ctx.ownerKind, [...ctx.exceptions]]);
            return hitsFor.get(program.name) || [];
        },
        evaluateFingerprintRules(program, which, sha, ctx) {
            calls.push(['fingerprint', program.name, which, sha, ctx.knownByName(program.name).length]);
            return fingerprintHits.get(`${program.name}:${which}`) || [];
        },
        evaluateChangedRules(record, ctx) {
            calls.push(['changed', record.what, record.count]);
            return record.what === 'arguments' && record.count > 10 ? [{ rule: 'arguments-rewritten', severity: 'medium', title: 'rewrites', facts: { count: record.count } }] : [];
        },
        evaluateCpuRule(program, ctx, facts) {
            calls.push(['cpu', program.name, ctx.r6Enabled]);
            return ctx.r6Enabled ? [{ rule: 'R6', severity: 'high', title: 'cpu', facts }] : [];
        },
        createCpuWindow() {
            return {
                add(samples, at) { calls.push(['cpu-add', samples.length, at]); },
                busy: (id) => busy.has(`${id.pid}:${id.start}`),
                forget: (id) => { forgotten.push(`${id.pid}:${id.start}`); },
            };
        },
    };
    const baseline = {
        programKey: (program) => `${program.owner.kind === 'agent' ? program.owner.agent : program.owner.kind}|${program.exe.fingerprint?.sha256 ?? program.exe.path}|${program.script?.fingerprint?.sha256 ?? program.script?.path ?? program.script?.status}`,
        exeKey: (program) => `exe=${program.exe.fingerprint?.sha256 ?? program.exe.path}`,
        decide(program, state) {
            calls.push(['decide', program.name, state.learningUntil, state.now]);
            if (state.known.exact(baseline.programKey(program))) return { action: 'known', reason: 'known' };
            if (Number.isFinite(state.learningUntil) && state.now < state.learningUntil) return { action: 'learn', reason: 'learning' };
            if (state.mode === 'relaxed') return { action: 'record', reason: 'relaxed' };
            return { action: 'finding', entry: { kind: 'new-program', severity: 'medium' }, reason: 'new' };
        },
        learningTrigger(previous, owner, ctx) {
            calls.push(['trigger', previous, owner.imageRef, owner.imageId]);
            const entries = previous.imageRef && previous.imageRef !== owner.imageRef ? [{ kind: 'agent-image-changed', severity: 'medium' }] : [];
            if (ctx.lastReinstall?.actorKind === 'admin' && ctx.lastReinstall.at > (previous.lastReinstallAt || 0)) return { learn: true, reason: 'admin-reinstall', entries };
            if (previous.imageRef === owner.imageRef && previous.imageId !== owner.imageId) return { learn: true, reason: 'image-id-changed', entries };
            return { learn: false, reason: 'none', entries };
        },
    };
    return { rules, baseline, calls, hitsFor, fingerprintHits, busy, forgotten };
}
