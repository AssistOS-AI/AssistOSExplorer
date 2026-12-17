// Learning from a finding (DS004 "Learning from a finding"): whether the program of one stored finding may be added to its
// agent's normal list, and the entry it would become. Pure: the finding and the key function arrive as arguments, and nothing
// is read or written here. `security_monitor_finding_update` with `learn` applies it, and every tool answer shows its result.
//
// Only normal-list findings qualify, and only when the stored program is bound to its bytes: the key of the entry is the key of
// the finding, so a later program with another executable or script fingerprint is not covered by it.

export const LEARNABLE_RULES = Object.freeze(['new-program', 'ploinky-new-program', 'program-changed', 'code-script-low']);
export const SUGGESTABLE_RULES = Object.freeze(['new-program', 'ploinky-new-program']);

export const LEARN_REASONS = Object.freeze({
    RULE: 'rule-not-learnable',
    OWNER: 'owner-not-learnable',
    PROGRAM: 'no-program',
    EXECUTABLE: 'executable-not-fingerprinted',
    EXECUTABLE_STATE: 'executable-not-on-disk',
    SCRIPT: 'script-not-fingerprinted',
    KEY: 'key-mismatch',
});

const SHA256 = /^[0-9a-f]{64}$/;
const isPlain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const shaOf = (file) => (isPlain(file?.fingerprint) && typeof file.fingerprint.sha256 === 'string' && SHA256.test(file.fingerprint.sha256) ? file.fingerprint.sha256 : null);
const refuse = (reason) => ({ eligible: false, reason });

// `finding` is a stored finding (lib/store.mjs findingFrom, with its `dedupeKey`); `programKey` is lib/baseline.mjs programKey.
// Answers `{ eligible: true, agent, key, program, exeSha256, scriptSha256 }` or `{ eligible: false, reason }`.
export function learnPlan(finding, programKey) {
    if (!isPlain(finding) || !LEARNABLE_RULES.includes(finding.rule)) return refuse(LEARN_REASONS.RULE);
    const owner = isPlain(finding.owner) ? finding.owner : null;
    const ownerRef = owner?.kind === 'agent' ? owner.agent : owner?.kind === 'ploinky' ? 'ploinky' : null;
    if (typeof ownerRef !== 'string' || !ownerRef || ownerRef !== finding.agent || finding.agent === 'unknown') return refuse(LEARN_REASONS.OWNER);
    const stored = isPlain(finding.program) ? finding.program : null;
    if (!stored || !isPlain(stored.exe)) return refuse(LEARN_REASONS.PROGRAM);
    const exeSha256 = shaOf(stored.exe);
    if (!exeSha256) return refuse(LEARN_REASONS.EXECUTABLE);
    if (stored.exe.deleted === true || stored.exe.memory === true) return refuse(LEARN_REASONS.EXECUTABLE_STATE);
    const script = isPlain(stored.script) ? stored.script : { status: 'none' };
    const scriptSha256 = script.status === 'found' ? shaOf(script) : null;
    if (script.status !== 'none' && !scriptSha256) return refuse(LEARN_REASONS.SCRIPT);
    const program = { ...stored, owner: { kind: owner.kind, agent: owner.agent ?? null } };
    const key = programKey(program);
    if (typeof finding.dedupeKey !== 'string' || key !== finding.dedupeKey) return refuse(LEARN_REASONS.KEY);
    return { eligible: true, agent: finding.agent, key, program, exeSha256, scriptSha256 };
}

// A stored AI answer that rates a never-seen-program finding low risk and that a rule or the model has not since overtaken.
// Replaced scripts and changed programs (`program-changed`, `code-script-low`) are never labelled benign or suggested.
export function aiLikelyBenign(finding) {
    return isPlain(finding) && SUGGESTABLE_RULES.includes(finding.rule)
        && isPlain(finding.ai) && finding.ai.status === 'ok' && finding.ai.risk === 'low' && finding.severity !== 'high';
}

export function isAiSuggested(finding, { hasHigh = false, scanClean = false } = {}) {
    return finding?.status === 'open' && aiLikelyBenign(finding) && scanClean === true && hasHigh !== true;
}

// Keys of every program that has a High finding not marked as a false positive (open, acknowledged, or dismissed).
// Per-process resource alerts (`process:...`) are resolved to program keys from their stored program and any live state.
export function highProgramKeys(highFindings, programKey, liveKeysForProcess = null) {
    const keys = new Set();
    for (const item of Array.isArray(highFindings) ? highFindings : []) {
        if (!isPlain(item) || typeof item.agent !== 'string' || !item.agent) continue;
        if (typeof item.dedupeKey === 'string' && item.dedupeKey && !item.dedupeKey.startsWith('process:')) {
            keys.add(`${item.agent}\u0000${item.dedupeKey}`);
            continue;
        }
        if (typeof item.dedupeKey === 'string' && item.dedupeKey.startsWith('process:') && isPlain(item.program)) {
            const owner = isPlain(item.owner)
                ? item.owner
                : { kind: item.agent === 'ploinky' ? 'ploinky' : 'agent', agent: item.agent };
            const computed = programKey({ ...item.program, owner });
            if (typeof computed === 'string' && computed) keys.add(`${item.agent}\u0000${computed}`);
            if (typeof liveKeysForProcess === 'function' && Number.isSafeInteger(item.program.pid) && Number.isSafeInteger(item.program.start)) {
                for (const liveKey of liveKeysForProcess(item.agent, item.program.pid, item.program.start) || []) {
                    if (typeof liveKey === 'string' && liveKey) keys.add(`${item.agent}\u0000${liveKey}`);
                }
            }
        }
    }
    return keys;
}
