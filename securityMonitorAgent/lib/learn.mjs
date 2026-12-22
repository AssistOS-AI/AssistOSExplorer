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

// The key of a program by its paths alone, whatever its fingerprints: the subject of a resource alert, and the key a finding
// has when it was stored before the fingerprints came.
export function pathKey(program, programKey) {
    const { fingerprint: _exe, ...exe } = program.exe || {};
    const { fingerprint: _script, ...script } = program.script || {};
    return programKey({ ...program, exe, script });
}

// Two files are the same when both fingerprints are known and equal, or when one is missing and the published paths are equal (a
// path that is withheld in both cannot tell them apart). As names in an index: two files are the same when `highNames` of one and
// `askNames` of the other share a name, so that no High finding has to be compared one by one.
const pathName = (file) => `${file?.pathWithheld === true ? 'withheld' : 'path'}:${file?.path ?? ''}`;
const highNames = (file) => (shaOf(file) ? [`sha:${shaOf(file)}`, `any:${pathName(file)}`] : [`any:${pathName(file)}`, `bare:${pathName(file)}`]);
const askNames = (file) => (shaOf(file) ? [`sha:${shaOf(file)}`, `bare:${pathName(file)}`] : [`any:${pathName(file)}`]);
const programNames = (program, names) => names(program.exe).flatMap((exe) => names(program.script).map((script) => `${exe}\u0000${script}`));

const processOf = (program) => (Number.isSafeInteger(program?.pid) && Number.isSafeInteger(program?.start) ? `${program.pid}:${program.start}` : null);

// The High findings not marked as a false positive (open, acknowledged or dismissed), to ask whether one of them is about the
// program of a finding. A fingerprint can arrive after a finding was stored, so its key alone is not enough: a High finding of
// the same agent is related when its key is the program's (with or without fingerprints), when its stored program has the same
// executable and script and no known fingerprint says otherwise, when it is about the same process, or when its process, still
// running, is now judged under the program's key. This may warn too often and must not miss one.
export function createHighIndex(highFindings, programKey, liveKeys = null) {
    const agents = new Map();
    for (const item of Array.isArray(highFindings) ? highFindings : []) {
        if (!isPlain(item) || typeof item.agent !== 'string' || !item.agent) continue;
        let known = agents.get(item.agent);
        if (!known) agents.set(item.agent, known = { keys: new Set(), programs: new Set(), processes: new Set() });
        // The key of a scan finding ends with the file it is about.
        if (typeof item.dedupeKey === 'string') known.keys.add(item.dedupeKey.replace(/\|(?:exe|script)$/, ''));
        if (!isPlain(item.program)) continue;
        for (const name of programNames(item.program, highNames)) known.programs.add(name);
        const id = processOf(item.program);
        if (!id || known.processes.has(id)) continue;
        known.processes.add(id);
        for (const key of liveKeys?.(item.agent, item.program.pid, item.program.start) || []) known.keys.add(key);
    }
    return {
        has(finding) {
            const known = agents.get(finding?.agent);
            if (!known) return false;
            if (typeof finding.dedupeKey === 'string' && known.keys.has(finding.dedupeKey.replace(/\|(?:exe|script)$/, ''))) return true;
            if (!isPlain(finding.program)) return false;
            const owner = isPlain(finding.owner) ? finding.owner : { kind: finding.agent === 'ploinky' ? 'ploinky' : 'agent', agent: finding.agent };
            const program = { ...finding.program, owner };
            return known.keys.has(programKey(program)) || known.keys.has(pathKey(program, programKey)) || known.processes.has(processOf(program))
                || programNames(program, askNames).some((name) => known.programs.has(name));
        },
    };
}
