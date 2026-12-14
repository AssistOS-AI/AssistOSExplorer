import { sameId } from './world.mjs';

const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const knownSleep = (rows, path, sha) => validHash(sha) && rows.some(row => row.exePath === path && row.exeSha256 === sha);
export function storageBytes(output) {
    const match = /^(\d+) (\d+)$/.exec(output.trim());
    if (!match || Number(match[1]) <= 0 || !Number.isSafeInteger(Number(match[1])) || !Number.isSafeInteger(Number(match[2]))) throw new Error('missing or invalid database size metadata');
    return Number(match[1]) + Number(match[2]);
}
export function workload(records, agent, marker, path, started, seconds) {
    const seen = records.flatMap(record => (record.programs || (record.program ? [record.program] : [])).map(program => ({ at: record.at, program })));
    const owned = seen.filter(({ program }) => program.owner?.agent === agent && program.origin === 'tree');
    const parents = [];
    for (const { program } of owned) {
        if (String(program.cmd?.text || '').split(/\s+/).includes(marker) && !parents.some(p => sameId(p, program))) parents.push(program);
    }
    if (parents.length !== 2) return { problem: `observed ${parents.length} run-specific loop parents, expected two`, parents, children: [] };
    const children = owned.filter(({ program }) => parents.some(parent => parent.pid === program.ppid) && program.exe?.path === path);
    for (const parent of parents) {
        const firstAt = owned.find(({ program }) => sameId(program, parent))?.at;
        const exits = records.filter(record => record.t === 'exited' && record.id && sameId(record.id, parent));
        const exitAt = exits[0]?.at;
        // The shell rounds its end time down to whole seconds. A sampled start can also lag process creation;
        // allow up to four seconds for these effects, limited to 20% for short diagnostic runs.
        const durationTolerance = Math.min(4000, seconds * 200);
        const lateWindow = Math.min(8000, seconds * 200);
        if (!Number.isSafeInteger(firstAt) || exits.length !== 1 || !Number.isSafeInteger(exitAt)
            || exitAt - firstAt < seconds * 1000 - durationTolerance || exitAt > started + seconds * 1000 + 5000) {
            return { problem: `loop parent ${parent.pid} lacks an exact exit at the requested duration`, parents, children: children.map(c => c.program) };
        }
        const times = children.filter(({ program }) => program.ppid === parent.pid).map(({ at }) => at);
        if (!times.some(at => at >= firstAt && at <= firstAt + seconds * 250)
            || !times.some(at => at >= exitAt - lateWindow && at <= exitAt)) {
            return { problem: `loop parent ${parent.pid} lacks early and near-exit child observations`, parents, children: children.map(c => c.program) };
        }
    }
    return { parents, children: children.map(c => c.program) };
}
export function loopFindings(findings, trace, agent, started, prior, path) {
    const identities = [...trace.parents, ...trace.children];
    return findings.filter(f => f.agent === agent && (f.firstAt >= started || (f.lastAt >= started && f.count > (prior.get(f.id) ?? 0)))
        && (identities.some(program => sameId(program, f.program || {}))
            || f.program?.exe?.path === path));
}
