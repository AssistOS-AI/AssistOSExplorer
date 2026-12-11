// P2 uses only running Marketplace entries backed by a complete Router snapshot and a real monitor row.
import { until } from './util.mjs';

export function p2Minutes(value) {
    const minutes = value === undefined ? 5 : Number(value);
    if (!Number.isInteger(minutes) || minutes < 5 || minutes > 1440) throw new Error('SECMON_P2_MINUTES must be an integer from 5 to 1440');
    return minutes;
}

export function selectP2Fleet(marketplace, observation, rows, fixtureRepo) {
    if (!Array.isArray(marketplace) || !Array.isArray(rows)) throw new Error('Marketplace or monitor listing missing');
    const refs = marketplace.filter((entry) => entry.running === true).map((entry) => entry.ref);
    if (!refs.length || refs.some((ref) => typeof ref !== 'string' || !ref.includes('/')) || new Set(refs).size !== refs.length) throw new Error('running Marketplace refs are empty, malformed or duplicated');
    if (!refs.some((ref) => ref.startsWith(`${fixtureRepo}/`))) throw new Error('running fixture absent from Marketplace');
    refs.push('ploinky');
    if (!Array.isArray(observation.hello?.policy?.off)) throw new Error('Router policy unavailable');
    const snapshots = observation.records.filter((record) => record.t === 'snapshot');
    const first = snapshots.find((record) => record.part === 1 && !record.scope);
    if (!first || !Number.isSafeInteger(first.parts) || first.parts < 1) throw new Error('unscoped Router snapshot missing');
    const parts = snapshots.filter((record) => record.e === first.e && record.asOf === first.asOf && !record.scope);
    if (parts.length !== first.parts || parts.some((record) => record.parts !== first.parts || !Number.isSafeInteger(record.part) || record.part < 1 || record.part > first.parts || !Array.isArray(record.programs)) || new Set(parts.map((part) => part.part)).size !== first.parts) throw new Error('Router snapshot incomplete or duplicated');
    const observed = new Set(parts.flatMap((part) => part.programs).map((program) => program.owner?.kind === 'ploinky' ? 'ploinky' : program.owner?.kind === 'agent' ? program.owner.agent : null));
    return refs.map((ref) => {
        const matches = rows.filter((row) => row.agent === ref);
        if (matches.length !== 1 || matches[0].firstSeenAt == null || matches[0].monitoring?.enabled !== true || !['normal', 'learning'].includes(matches[0].learning?.state) || !Number.isSafeInteger(matches[0].knownPrograms) || !observed.has(ref) || observation.hello.policy.off.includes(ref)) throw new Error(`missing, disabled, unobserved or ambiguous monitor row: ${ref}`);
        return matches[0];
    });
}

export async function renewP2(session, rows, minutes, { save, wait = until, now = Date.now } = {}) {
    const refs = rows.map((row) => row.agent);
    const before = (await session.tool('security_monitor_settings_get', {})).settings.relearnMinutes;
    const evidence = { minutes, mode: minutes === 5 ? 'standard' : 'extended', before: rows.map((row) => ({ agent: row.agent, learning: row.learning, knownPrograms: row.knownPrograms, mode: row.mode })), renewed: [], after: [] };
    save(evidence);
    let changed = false;
    try {
        if (before !== minutes) { await session.tool('security_monitor_settings_update', { relearnMinutes: minutes }); changed = true; }
        for (const row of rows) {
            const started = now();
            const answer = (await session.tool('security_monitor_agent_learn_again', { agent: row.agent })).agent;
            const ended = now();
            evidence.renewed.push({ requestedAgent: row.agent, agent: answer?.agent, learning: answer?.learning, knownPrograms: answer?.knownPrograms, shortenedFutureDeadline: Number(row.learning.until) > Number(answer?.learning?.until) });
            save(evidence);
            if (answer?.agent !== row.agent || answer.monitoring?.enabled !== true || answer.learning?.state !== 'learning' || answer.learning.reason !== 'admin-learn-again' || !Number.isFinite(answer.learning.until) || answer.learning.until < started + minutes * 60_000 || answer.learning.until > ended + minutes * 60_000 || !Number.isSafeInteger(answer.knownPrograms) || answer.knownPrograms < row.knownPrograms) throw new Error(`invalid learn again response: ${row.agent}`);
        }
        await wait(`${refs.length} selected agents to leave learning`, async () => {
            const listed = (await session.tool('security_monitor_agents_list', {})).agents;
            evidence.after = refs.map((ref) => {
                const matches = listed.filter((row) => row.agent === ref);
                if (matches.length !== 1 || matches[0].monitoring?.enabled !== true || !['normal', 'learning'].includes(matches[0].learning?.state) || !Number.isSafeInteger(matches[0].knownPrograms) || matches[0].knownPrograms < evidence.renewed.find((row) => row.agent === ref).knownPrograms) throw new Error(`selected row lost, disabled or known set shrank: ${ref}`);
                return { agent: ref, learning: matches[0].learning, knownPrograms: matches[0].knownPrograms };
            });
            save(evidence);
            return evidence.after.every((row) => row.learning.state === 'normal');
        }, { timeoutMs: (minutes + 4) * 60_000, everyMs: 10_000 });
        return evidence;
    } finally {
        if (changed) {
            const current = (await session.tool('security_monitor_settings_get', {})).settings.relearnMinutes;
            if (current !== minutes) { evidence.restoration = { state: 'refused-concurrent-change', before, current }; save(evidence); throw new Error(`relearnMinutes changed concurrently to ${current}; restoration refused`); }
            await session.tool('security_monitor_settings_update', { relearnMinutes: before });
            evidence.restoration = { state: 'restored', before };
            save(evidence);
        }
    }
}
