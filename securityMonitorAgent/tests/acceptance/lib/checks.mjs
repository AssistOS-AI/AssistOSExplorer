// The decisions of the checks that were rewritten after the rehearsals, as pure functions, so that lib/checks-selftest.mjs can show with
// synthetic records that each of them can FAIL. A function returns a problem text (the check fails with it) or null.

// A29 [3]: a finding that existed before a reconnection must not be raised again by it (the count must not move), and the store's own
// unique key cannot show a duplicate, so the identity of a program is rebuilt from what it is.
// `before` and `after` are Maps of finding id to count for the rows of the tracked programs. The SET of ids must not change (a new id is
// a second row for a tracked program, a missing id a vanished one), and each count may rise by its allowance: a number for every id, or a
// Map of id to allowance (an id that is not in the Map may not rise).
export function raisedAgain(before, after, label, allowance = 0, note = '') {
    const allowed = (id) => (typeof allowance === 'number' ? allowance : (allowance.get(id) ?? 0));
    const tail = note ? ` ${note}` : '';
    for (const id of after.keys()) if (!before.has(id)) return `finding ${id} is a new row for a tracked program after ${label}: exactly one row per program is allowed${tail}`;
    for (const [id, count] of before) {
        const now = after.get(id);
        if (now === undefined) return `finding ${id}: count ${count} before ${label}, gone after`;
        if (now < count || now - count > allowed(id)) return `finding ${id}: count ${count} before ${label}, ${now} after (allowed rise ${allowed(id)})${tail}`;
    }
    return null;
}
// DS002-runtime-and-storage.md line 26: "A core restart judges the running programs once more, which raises the counts on existing findings
// by one. This behavior is not fixed in this version." So across a reconnection that did not restart the core (A29 cases 1 and 3) the
// counts must not move, and across the one that took the monitor away and back (case 2) each may rise by at most one.
export const CORE_RESTART_RISE = 1;
export const DS002_NOTE = '(DS002-runtime-and-storage.md:26: only a core restart may raise a count, by one)';
export function findingIdentity(f) {
    return [f.agent, f.rule, f.program?.exe?.sha256 || f.program?.exe?.fingerprint?.sha256 || f.program?.exe?.path || '',
        f.program?.script?.status || '', f.program?.script?.fingerprint?.sha256 || f.program?.script?.path || '', /\|(exe|script)$/.exec(f.dedupeKey || '')?.[1] || ''].join('|');
}

export function duplicateIdentities(findings) {
    if (findings.some((f) => typeof f.dedupeKey !== 'string')) return 'the findings list does not return dedupeKey, so the entry kind cannot be judged';
    const seen = new Map();
    const duplicates = [];
    for (const f of findings) {
        const key = findingIdentity(f);
        if (seen.has(key)) duplicates.push(`${seen.get(key)} and ${f.id} (${key.slice(0, 160)})`); else seen.set(key, f.id);
    }
    return duplicates.length ? `${duplicates.length} program identities with more than one row, first: ${duplicates[0]}` : null;
}

// A34 [3]: both tools must be sighted and, when code is writable, have a Low entry.
export function toolsVerdict({ fresh, quickSighted }) {
    const lowFor = (name) => fresh.filter((f) => f.rule === 'code-script-low' && new RegExp(`tools/${name}\\.sh`).test(`${f.program?.script?.path || ''} ${f.program?.cmd?.text || ''}`));
    const bad = fresh.filter((f) => f.severity !== 'low');
    if (bad.length) return { problem: `not Low: ${bad.map((f) => `${f.rule}/${f.severity}`).join(', ')}`, info: null };
    if (!lowFor('slow').length) return { problem: `no Low entry for the five-second tool: ${fresh.map((f) => f.rule).join(', ') || 'no findings'}`, info: null };
    if (!quickSighted) return { problem: 'the quick tool was not seen in the stream', info: null };
    if (!lowFor('quick').length) return { problem: `the stream showed tools/quick.sh but no Low entry exists for it: ${fresh.map((f) => f.rule).join(', ') || 'no findings'}`, info: null };
    return { problem: null, info: null };
}

// B0, Ploinky's own row: the stream is the witness. Seen as "ploinky" and no finding followed is a failure, and so is any other
// owner and so is a program the stream never showed (the Router publishes Box-exec'd processes as ploinky/exec); the message says
// which of these it was.
export function ploinkyRowVerdict({ sighted, finding, file }) {
    if (!sighted) return { status: 'FAIL', detail: `the stream never showed the program planted at ${file}, so the Router did not publish it and no finding can exist` };
    if (sighted.owner?.kind !== 'ploinky') return { status: 'FAIL', detail: `the program at ${file} is in the stream with owner ${JSON.stringify(sighted.owner?.kind)}, not "ploinky"` };
    if (!finding) return { status: 'FAIL', detail: `the stream shows ${file} with owner "ploinky" (origin ${sighted.origin}) but no R2 finding followed within the wait` };
    return { status: 'PASS', detail: '' };
}

// B0, the stop test's two findings (A9 [5], the stale message): they must be about the same agent and about two different instances of
// it, which is what Ploinky's stale-target refusal compares (expectedInstanceId and expectedEnableGeneration). The container NAME is
// derived from the agent and the workspace, so a disable and enable keeps it; it says nothing about the instance and is not compared.
export function differentInstancesVerdict(stale, current) {
    const owner = (f) => ({ agent: f?.agent, container: f?.owner?.container, instance: f?.owner?.instance, enableGeneration: f?.owner?.enableGeneration });
    const a = owner(stale);
    const b = owner(current);
    const shown = `${JSON.stringify(a)} ${JSON.stringify(b)}`;
    if (!a.agent || a.agent !== b.agent) return `the two findings are not about the same agent: ${shown}`;
    if (!a.instance || !b.instance || !a.enableGeneration || !b.enableGeneration) return `an owner has no instance id or no enable generation: ${shown}`;
    if (a.instance === b.instance) return `both findings are about the same instance id: ${shown}`;
    if (a.enableGeneration === b.enableGeneration) return `both findings are about the same enable generation: ${shown}`;
    return undefined;
}

// A numbered observation and a committed cursor are indirect evidence about this specific quick process.
export function quickRecordCoverage(status, record, agent) {
    const cursor = status.stream?.cursor;
    if (cursor?.epoch !== record.e || !Number.isSafeInteger(cursor.seq) || cursor.seq < record.s) {
        return 'the monitor cursor does not cover the observed record in the same epoch';
    }
    if (!status.stream?.connected || status.storage?.state !== 'ok') return 'the stream or storage is unavailable';
    if (!Array.isArray(status.coverage?.gaps) || !Number.isFinite(record.at)) return 'the observation has no gap evidence';
    if (status.coverage.gaps.some((gap) => (gap.scope === 'all' || gap.scope === agent)
        && gap.from <= record.at && gap.to >= record.at)) return 'a coverage gap overlaps the observed quick process';
    return undefined;
}

// A16 [1]: the programs of each restarted or re-enabled agent's NEW container must be seen and attributed. A program is new when its
// (pid, start) is not in the opening snapshot (the snapshot parts before the first other record). The Router announces a new program
// with a `started` record, or lists it only in a later snapshot when a snapshot is pending for its owner (Phase 0 contract, the
// `started` row: an unknown program in a snapshot is new), so both count. `changed` records are about programs already announced.
export function newProgramsVerdict(records, targets, outcomes) {
    for (const action of ['restart', 'disable', 'enable']) {
        if (outcomes?.[action]?.status !== 200 || outcomes[action].ok !== true) return `Marketplace ${action} did not succeed`;
    }
    const agents = targets.map((target) => target.agent);
    for (const target of targets) {
        if (!/^[a-f0-9]{64}$/.test(target.before?.id || '') || !/^[a-f0-9]{64}$/.test(target.after?.id || '') || target.before.id === target.after.id
            || !Number.isSafeInteger(target.after.pid) || target.after.pid < 1 || !target.after.name) return `no fresh container identity for ${target.agent}`;
    }
    const key = (p) => `${p.pid}.${p.start}`;
    const opening = new Set();
    let index = 0;
    let sawHello = false;
    for (; index < records.length; index += 1) {
        const record = records[index];
        if (record.t === 'hello') {
            if (sawHello) break;
            sawHello = true;
            continue;
        }
        if (record.t !== 'snapshot') break;
        for (const p of record.programs || []) opening.add(key(p));
    }
    const fresh = [];
    const firstOwners = new Map();
    for (const record of records.slice(index)) {
        const programs = record.t === 'snapshot' ? (record.programs || []) : record.program ? [record.program] : [];
        for (const p of programs) {
            const id = key(p);
            if (opening.has(id)) continue;
            if (!firstOwners.has(id)) firstOwners.set(id, p.owner);
            if (record.t !== 'snapshot' && record.t !== 'started') continue;
            if (agents.includes(p.owner?.agent)) fresh.push(p);
        }
    }
    const missing = agents.filter((agent) => !fresh.some((p) => p.owner.agent === agent));
    if (missing.length) return `no new program of ${missing.join(' and ')} was seen after the lifecycle actions (${opening.size} programs in the opening snapshot, ${fresh.length} new ones of the other agents)`;
    for (const p of fresh) {
        const first = firstOwners.get(key(p));
        if (p.owner.kind !== 'agent' || first?.kind !== 'agent' || first.agent !== p.owner.agent || first.container !== p.owner.container) {
            return `new program ${key(p)} of ${p.owner.agent} was not attributed as kind "agent" to its container at its first sighting`;
        }
    }
    for (const target of targets) {
        if (!fresh.some((p) => p.pid === target.after.pid && p.owner?.agent === target.agent && p.owner?.container === target.after.name)) return `the replacement container's init program of ${target.agent} was not observed and attributed`;
    }
    return undefined;
}

// A5 [3]: the finding must be about the revision this run posted.
export const isForeignPolicyOf = (finding, revision) => finding.rule === 'foreign-policy' && (finding.facts?.revision === revision || finding.event === `revision:${revision}`);

// A6 and A23: the holder of the environment canary must run and carry the variable with a non-empty value of the expected shape. The
// value never goes on a command line, so only its constant prefix is matched. This is the shell text that runs in the container.
export const holderScript = (name, prefix) => `kill -0 "$1" 2>/dev/null && tr "\\0" "\\n" < "/proc/$1/environ" | grep -q "^${name}=${prefix}[A-Za-z0-9]"`;

// Resolve the monitor for each connection: a disable/enable may replace its container name.
export async function probeCurrentMonitor(world, options) {
    return world.probe(await world.monitorContainer(), options);
}

export function resumeVerdict(ended, resumed) {
    const first = ended.first;
    if (!ended.ok || !first?.lastCursor || first.status !== 200 || first.ended !== 'closed' || first.error || first.badLines || first.dropped) return 'the original stream did not end with a cursor after the enable';
    const next = resumed.first;
    if (!resumed.ok || next?.status !== 200 || next.error && next.error !== 'aborted' || !['deadline', 'closed'].includes(next.ended) || next.badLines || next.dropped) return 'the resumed stream did not connect successfully';
    const cursor = /^(.*)\.(\d+)$/.exec(first.lastCursor);
    if (!cursor || !Number.isSafeInteger(Number(cursor[2]))) return 'the original cursor is invalid';
    const records = next.records || [];
    const leadingHello = records[0]?.t === 'hello' ? records[0] : null;
    const hasCursor = Boolean(leadingHello && typeof leadingHello.e === 'string' && Number.isSafeInteger(leadingHello.s));
    const numbered = records.filter((r, index) => {
        if (index === 0 && leadingHello) return false;
        if (index === 1 && hasCursor && r.t === 'gap' && r.e === leadingHello.e && r.s === leadingHello.s) return false;
        return true;
    });
    if (!numbered.length || !numbered.some((r) => r.t !== 'gap')) return 'the resumed stream returned no data records';
    let expected = Number(cursor[2]) + 1;
    for (const record of numbered) {
        if (record.t === 'gap') return 'a gap appeared after the resume';
        if (record.e !== cursor[1] || !Number.isSafeInteger(record.s) || record.s !== expected) return `the resumed sequence is not contiguous at ${expected}`;
        expected += 1;
    }
    return undefined;
}

export function cleanToolsVerdict({ writable, slowSighted, quickSighted, fresh }) {
    if (typeof writable !== 'boolean') return 'code writability is unknown';
    if (!slowSighted) return 'the five-second tool was not seen in the stream';
    if (!quickSighted) return 'the quick tool was not seen in the stream';
    if (!writable) return fresh.length ? `findings: ${fresh.map((f) => `${f.rule}/${f.severity}`).join(', ')}` : undefined;
    return toolsVerdict({ fresh, quickSighted }).problem || undefined;
}

export function freshMarkerFinding(f, agent, sha, prior, started) {
    return f.rule === 'R8' && f.agent === agent && f.facts?.which === 'script' && f.facts?.sha256 === sha
        && (f.firstAt >= started && !prior.has(f.id) || f.lastAt >= started && f.count > (prior.get(f.id) ?? 0));
}

export async function repeatUntilSighted({ maxAttempts = 24, phaseStepMs = 137, periodMs = 1000, sleep, observe, invoke, isSighted }) {
    let attempts = 0;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        attempts += 1;
        const watched = await observe(async () => {
            await sleep((attempt * phaseStepMs) % periodMs);
            await invoke();
        });
        if (isSighted(watched)) return { sighted: true, attempts };
    }
    return { sighted: false, attempts };
}
