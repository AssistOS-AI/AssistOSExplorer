// Normal list (baseline) decisions of the Security Monitor (plan 4.3 "Normal list (D10)"). Pure functions: the clock, the
// known programs and every agent setting arrive in `state`; nothing is read or written here.
//
// state = { now, learningUntil /* ms or null */, mode, ownerKind, nested, origin,
//           known: { exact(key), byExe(exeKey), byName(name) -> [{ key, exePath, exeSha256, scriptPath, scriptSha256 }] },
//           codeWritableByAgents, scriptLocation, scriptLocationByPath, scriptStatus }
// A known-program entry returned by `byName` may leave any field out or null; an entry without a fingerprint cannot
// show that a file changed.
//
// A file's fingerprint is one of: absent (still awaited), `{ sha256 }`, or `{ unavailable, reason }`. Every `unavailable`
// answer the Router sends is final (too large, budget, queue full, restricted, refused): it never becomes a fingerprint.

const ENTRY = Object.freeze({
    'new-program': 'medium',
    'program-changed': 'medium',
    'code-script-low': 'low',
    'ploinky-new-program': 'medium',
    'unknown-owner': 'medium',
    'program-unverifiable': 'medium',
});

function fingerprintOf(file) {
    const fingerprint = file?.fingerprint;
    const value = typeof fingerprint === 'string' ? fingerprint : fingerprint?.sha256;
    return typeof value === 'string' && value !== '' ? value : null;
}

function pathOf(file) {
    return typeof file?.path === 'string' && file.path !== '' ? file.path : null;
}

// The published path of the script, whatever its status: a script that was found and then could not be read (for example
// `exited-before-read`) keeps the path it was found at. Statuses without a script have none.
export function scriptPathOf(program) {
    const script = program?.script;
    if (!script || script.status === 'none') return null;
    return pathOf(script);
}

// True when the Router answered for this file that no fingerprint will come.
function fingerprintFinal(file) {
    const fingerprint = file?.fingerprint;
    return Boolean(fingerprint) && typeof fingerprint === 'object' && typeof fingerprint.unavailable === 'string' && !fingerprintOf(file);
}

// Key part of the executable: the fingerprint, else the path; a withheld path falls back to the published name.
export function exeKey(program) {
    const exe = program?.exe;
    const fingerprint = fingerprintOf(exe);
    if (fingerprint) return `exe=sha256:${fingerprint}`;
    if (exe?.memory === true) return 'exe=memory';
    const path = pathOf(exe);
    if (path) return `exe=path:${path}`;
    return `exe=name:${program?.name ?? ''}`;
}

function scriptKey(program) {
    const script = program?.script;
    if (!script || script.status !== 'found') {
        // A status that carries the published path keeps it in the key: a learned `exited-before-read` of one script never
        // makes another script of the same executable known. A withheld path is its own key, distinct from any path.
        const status = script?.status ?? 'none';
        const path = pathOf(script);
        if (path) return `script=${status}:path:${path}`;
        if (script?.pathWithheld) return `script=${status}:withheld`;
        return `script=${status}`;
    }
    const fingerprint = fingerprintOf(script);
    if (fingerprint) return `script=sha256:${fingerprint}`;
    const path = pathOf(script);
    return path ? `script=path:${path}` : 'script=withheld';
}

// The key a store written before the script part carried the path gave this program, as the migration
// `core-006-legacy-script-keys` marked it; null for a program that key format did not change.
export function legacyKeyOf(program) {
    const script = program?.script;
    const status = script?.status;
    if (!script || status === 'found' || status === 'none' || (!pathOf(script) && !script.pathWithheld)) return null;
    const owner = program?.owner;
    const agent = owner?.kind === 'agent' ? (owner.agent ?? '') : (owner?.kind ?? 'unknown');
    return `${agent}|${exeKey(program)}|script=${status}:legacy`;
}

// Stable key of a program inside its agent: executable fingerprint (else path), script fingerprint (else path).
export function programKey(program) {
    const owner = program?.owner;
    const agent = owner?.kind === 'agent' ? (owner.agent ?? '') : (owner?.kind ?? 'unknown');
    return `${agent}|${exeKey(program)}|${scriptKey(program)}`;
}

function entry(kind, reason) {
    return { action: 'finding', entry: { kind, severity: ENTRY[kind] }, reason };
}

// The agent already knows a program at the same executable path (and the same script path, or none), but a file
// fingerprint differs: the file changed.
function changedAgainst(program, known) {
    const exePath = pathOf(program?.exe);
    if (exePath === null) return false;
    const exeSha = fingerprintOf(program.exe);
    const scriptPath = scriptPathOf(program);
    const scriptSha = program?.script?.status === 'found' ? fingerprintOf(program.script) : null;
    return known.some((item) => {
        if (item?.exePath !== exePath) return false;
        if (exeSha && item.exeSha256 && item.exeSha256 !== exeSha) return true;
        return scriptPath !== null && item.scriptPath === scriptPath && scriptSha !== null && Boolean(item.scriptSha256) && item.scriptSha256 !== scriptSha;
    });
}

// The executable has a path and no answer for its fingerprint yet (a final `unavailable` answer is an answer).
function awaited(program) {
    return (!program?.exe?.fingerprint && pathOf(program?.exe) !== null)
        || (program?.script?.status === 'found' && !program.script.fingerprint && pathOf(program.script) !== null);
}

function samePaths(program, item) {
    const exePath = pathOf(program?.exe);
    return exePath !== null && item?.exePath === exePath && (item.scriptPath ?? null) === scriptPathOf(program);
}

// Same executable path and the same script path (or no script) as a known program, while this program's executable
// fingerprint is still awaited (the settle window). Treated as known until the answer arrives; the processor judges the
// program again then. A final "unavailable" answer is not "awaited" (see `unverifiable`).
function knownByPath(program, known) {
    if (!awaited(program)) return false;
    const exeSha = fingerprintOf(program?.exe);
    const scriptSha = fingerprintOf(program?.script);
    return known.some((item) => samePaths(program, item)
        && !(exeSha && item.exeSha256 && exeSha !== item.exeSha256)
        && !(scriptSha && item.scriptSha256 && scriptSha !== item.scriptSha256));
}

// Same paths as a known program that has a fingerprint, while the Router said that this executable will never get one:
// the file may have been replaced, and nothing can show it was not.
function unverifiable(program, known) {
    return known.some((item) => samePaths(program, item)
        && ((fingerprintFinal(program?.exe) && Boolean(item.exeSha256))
            || (fingerprintFinal(program?.script) && Boolean(item.scriptSha256))));
}

// A known program learned before its executable had a fingerprint (an entry with the same paths and no executable
// fingerprint, where this program has one, and no script fingerprint that differs). Its entry is upgraded with this
// program's fingerprints instead of raising. An entry that has an executable fingerprint is never replaced.
function upgradable(program, known) {
    const exeSha = fingerprintOf(program?.exe);
    const scriptSha = fingerprintOf(program?.script);
    return known.find((item) => samePaths(program, item)
        && (program?.script?.status !== 'found' || !item.key || item.key.includes('|script=path:') || item.key.includes('|script=sha256:'))
        && !(exeSha && item.exeSha256 && item.exeSha256 !== exeSha)
        && !(scriptSha && item.scriptSha256 && item.scriptSha256 !== scriptSha)
        && ((exeSha && !item.exeSha256) || (scriptSha && !item.scriptSha256))) || null;
}

// Where the scan entries are a finding (plan 4.3 "Further entries"): a strict agent's own process tree.
function ownStrictTree(state, program) {
    const ownerKind = state?.ownerKind ?? program?.owner?.kind;
    return ownerKind === 'agent' && state?.mode === 'strict' && (state?.origin ?? program?.origin) === 'tree' && (state?.nested ?? program?.nested) === false;
}

function lenient(state, program) {
    return state?.mode === 'relaxed' || (state?.nested ?? program?.nested) === true || (state?.origin ?? program?.origin) === 'exec';
}

export function decide(program, state) {
    const ownerKind = state?.ownerKind ?? program?.owner?.kind ?? 'unknown';
    const known = state?.known;
    const key = programKey(program);
    if (ownerKind === 'pending') return { action: 'record', reason: 'owner-pending' };
    // A program matched by a key made from its path alone, while its executable fingerprint is still awaited, is judged again
    // when the late answer arrives: the entry then takes the fingerprint (or the file is found to have changed).
    const sameName = program?.name && program.name !== '***' ? (known?.byName?.(program.name) || []) : [];
    if (known?.exact?.(key) && (fingerprintFinal(program.exe) || fingerprintFinal(program.script))) {
        // A path-only entry learned while the answer was awaited: the Router's final reason is recorded on it, so that a later
        // fingerprint of that path is judged as for any entry learned for a final reason.
        const item = sameName.find((candidate) => candidate.key === key && ((fingerprintFinal(program.exe) && !candidate.exeSha256 && !candidate.exeUnavailable) || (fingerprintFinal(program.script) && !candidate.scriptSha256 && !candidate.scriptUnavailable)));
        if (item) return { action: 'known', reason: 'known-final-reason-recorded', upgrade: { key }, provisional: awaited(program) };
    }
    if (known?.exact?.(key)) return awaited(program) ? { action: 'known', reason: 'known', provisional: true } : { action: 'known', reason: 'known' };
    // An entry from before the script part carried the path: the first run that matches it gives it its path (D4).
    const legacy = legacyKeyOf(program);
    if (legacy && known?.exact?.(legacy)) return { action: 'known', reason: 'legacy-key-rewritten', upgrade: { key: legacy } };
    if (ownerKind === 'unknown') return entry('unknown-owner', 'owner-not-determined');
    if (Number.isFinite(state?.learningUntil) && Number.isFinite(state?.now) && state.now < state.learningUntil) {
        // The Router sends a boot-time program's fingerprint some seconds after the settle time. A program with the same paths
        // as a known one is that program; otherwise it is learned by its path and judged again when the fingerprint arrives,
        // and the entry then takes it (no second entry is left behind). An entry learned for a final reason is not replaced.
        if (knownByPath(program, sameName)) return { action: 'known', reason: 'known-by-path', provisional: true };
        const provisional = awaited(program);
        const upgrade = upgradable(program, sameName);
        if (upgrade && !(fingerprintOf(program.exe) && upgrade.exeUnavailable)
            && !(fingerprintOf(program.script) && upgrade.scriptUnavailable)) {
            return { action: 'learn', reason: 'learning', upgrade: { key: upgrade.key ?? null }, provisional };
        }
        return provisional ? { action: 'learn', reason: 'learning', provisional: true } : { action: 'learn', reason: 'learning' };
    }
    if (knownByPath(program, sameName)) return { action: 'known', reason: 'known-by-path', provisional: true };
    if (unverifiable(program, sameName)) {
        // "Program changed or unverifiable": the scan-entry treatment decides between a finding and a record.
        return ownStrictTree(state, program) ? entry('program-unverifiable', 'known-path-fingerprint-unavailable') : { action: 'record', reason: 'known-path-unverifiable' };
    }
    if (changedAgainst(program, sameName)) return entry('program-changed', 'file-fingerprint-changed');
    const upgrade = upgradable(program, sameName);
    if (upgrade && ((fingerprintOf(program.exe) && upgrade.exeUnavailable) || (fingerprintOf(program.script) && upgrade.scriptUnavailable))) {
        // Learned path-only because the Router said it would never fingerprint the file (too large, budget, queue full):
        // a fingerprint now means the file may have been replaced. The entry is still updated, so later runs are quiet (D1).
        const reason = 'known-path-unavailable-now-fingerprinted';
        return ownStrictTree(state, program)
            ? { ...entry('program-unverifiable', reason), upgrade: { key: upgrade.key ?? null } }
            : { action: 'record', reason, upgrade: { key: upgrade.key ?? null } };
    }
    if (upgrade) return { action: 'known', reason: 'known-by-path-upgraded', upgrade: { key: upgrade.key ?? null } };
    if (ownerKind === 'ploinky') return entry('ploinky-new-program', 'ploinky-program-never-seen');
    const scriptStatus = state?.scriptStatus ?? program?.script?.status;
    const scriptLocation = state?.scriptLocation ?? program?.script?.location;
    // A script that exited before it was read has a location only where the Router proved the mount by path; an unflagged
    // location (`other` included) is never taken as the code mount.
    const byPath = state?.scriptLocationByPath ?? program?.script?.locationByPath;
    const codeScript = scriptLocation === 'code' && (scriptStatus === 'found' || (scriptStatus === 'exited-before-read' && byPath === true));
    if (codeScript && known?.byExe?.(exeKey(program))) {
        if (state?.codeWritableByAgents === true) {
            if (lenient(state, program)) return { action: 'record', reason: 'lenient-code-script' };
            return entry('code-script-low', 'code-mount-script-first-seen-writable-mount');
        }
        return { action: 'record', reason: 'code-mount-script-known-executable' };
    }
    if (lenient(state, program)) return { action: 'record', reason: state?.mode === 'relaxed' ? 'relaxed-agent' : 'nested-or-exec' };
    return entry('new-program', 'never-seen-program-strict-agent');
}

// Learning opens only on something an agent cannot cause: an admin's Reinstall newer than the stored one, or the same
// image reference with a different image id. Instance ids, restarts and agent-run Reinstalls never count. A changed
// image reference never opens learning by itself and yields one `agent-image-changed` entry.
export function learningTrigger(previous, owner, ctx) {
    const entries = [];
    if (!previous || !owner) return { learn: false, reason: 'no-previous-state', entries };
    const refChanged = Boolean(previous.imageRef) && Boolean(owner.imageRef) && previous.imageRef !== owner.imageRef;
    if (refChanged) entries.push({ kind: 'agent-image-changed', severity: 'medium' });
    const reinstall = ctx?.lastReinstall ?? owner.lastReinstall;
    const storedAt = Number(previous.lastReinstallAt) || 0;
    if (reinstall && reinstall.actorKind === 'admin' && Number(reinstall.at) > storedAt) {
        return { learn: true, reason: 'admin-reinstall', entries };
    }
    if (!refChanged && previous.imageRef && previous.imageRef === owner.imageRef
        && previous.imageId && owner.imageId && previous.imageId !== owner.imageId) {
        return { learn: true, reason: 'image-id-changed', entries };
    }
    return { learn: false, reason: refChanged ? 'image-reference-changed' : 'none', entries };
}

// The three scan entries (not shown to a script in a private data location, could not be scanned, scan unavailable)
// are a Medium finding only for a program outside the normal list in a strict agent's own process tree.
export function scanEntryTreatment(program, state) {
    if (!ownStrictTree(state, program)) return 'record';
    if (state?.known?.exact?.(programKey(program))) return 'record';
    if (Number.isFinite(state?.learningUntil) && Number.isFinite(state?.now) && state.now < state.learningUntil) return 'record';
    return 'finding';
}
