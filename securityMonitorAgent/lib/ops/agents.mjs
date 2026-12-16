// Per-agent tools: the monitoring switch (D17), mode and rule exceptions (D15), "learn again" (D19). A change that
// concerns the Router (the switch, the private-home setting) is sent to it after it is stored and audited.
import { fail } from '../errors.mjs';
import { MAX_POLICY_ENTRIES, MAX_UNSEEN_AGENTS, MODES, MS_MINUTE, agentDefaults, assertAgentRef, normalizeExceptions } from '../settings.mjs';

// The rule for rows (A1): an administrator may configure an agent the stream has not reported yet (a qualified reference,
// for example before it is installed), but at most MAX_UNSEEN_AGENTS such rows exist at once; a row of an agent the stream
// reported, and Ploinky's own row, is always allowed. A request that would pass the bound is refused before any write.
export function assertRowAllowed(ctx, agents) {
    const missing = [...new Set(agents)].filter((agent) => agent !== 'ploinky' && !ctx.processor.agents.get(agent));
    if (!missing.length) return;
    const unseen = ctx.processor.agents.list().filter((row) => row.agent !== 'ploinky' && (row.firstSeen === null || row.firstSeen === undefined)).length;
    if (unseen + missing.length > MAX_UNSEEN_AGENTS) {
        throw fail('too_many_unseen_agents', `At most ${MAX_UNSEEN_AGENTS} agents that the monitor has never seen can be configured.`);
    }
}

// The Router accepts at most MAX_POLICY_ENTRIES entries in each list; a change that would pass it is refused before it is
// stored, so the stream can always be opened (a longer switch-off list would stop the monitor from opening it).
export function assertPolicyFits(list, name) {
    if (list.length > MAX_POLICY_ENTRIES) throw fail('policy_too_large', `At most ${MAX_POLICY_ENTRIES} agents can be in the ${name} list.`);
}

// `ploinky` names Ploinky's own programs: it has a normal list and exceptions but no switch and no mode.
function requireAgent(args, { ploinky = false } = {}) {
    if (ploinky && args?.agent === 'ploinky') return 'ploinky';
    return assertAgentRef(args?.agent);
}

function present(row, { knownCount, at }) {
    const learningNow = Number(row.learningUntil) > at;
    return {
        agent: row.agent,
        kind: row.agent === 'ploinky' ? 'ploinky' : 'agent',
        monitoring: { enabled: row.monitoring, offSince: row.monitoring ? null : row.monitoringChangedAt, offBy: row.monitoring ? '' : (row.monitoringChangedBy || '') },
        mode: row.mode,
        exceptions: row.exceptions,
        r6Enabled: row.r6Enabled,
        scanPrivateHome: row.scanPrivateHome,
        learning: { state: learningNow ? 'learning' : 'normal', until: row.learningUntil ?? null, reason: learningNow ? (row.learningReason || '') : '' },
        knownPrograms: knownCount,
        firstSeenAt: row.firstSeen ?? null,
        lastSeenAt: row.lastSeen ?? null,
        image: { ref: row.imageRef ?? null, id: row.imageId ?? null },
    };
}

export function agentsList(_args, ctx) {
    const at = ctx.now();
    const rows = ctx.processor.agents.list();
    // Ploinky's own row has no switch and is always watched.
    if (!rows.some((row) => row.agent === 'ploinky')) {
        rows.push({ agent: 'ploinky', monitoring: true, mode: 'strict', exceptions: [], r6Enabled: true, scanPrivateHome: false, learningUntil: null });
    }
    const agents = rows.sort((a, b) => a.agent.localeCompare(b.agent)).map((row) => present(row, { knownCount: ctx.processor.known.count(row.agent), at }));
    return { agents };
}

export async function agentMonitoringSet(args, ctx) {
    if (args?.agent === 'ploinky' || args?.agent === 'unknown') throw fail('no_switch', 'Ploinky\'s own programs are always watched and have no switch.');
    const agent = requireAgent(args);
    if (typeof args.enabled !== 'boolean') throw fail('bad_request', 'enabled must be true or false.');
    const at = ctx.now();
    const by = ctx.identity(ctx.actor);
    const before = ctx.processor.agents.get(agent);
    if (before && before.monitoring === args.enabled) return { agent: present(before, { knownCount: ctx.processor.known.count(agent), at }), changed: false, policy: ctx.policyState() };
    // Switching on an agent that has no row changes nothing: it is watched already. No row is made for it.
    if (!before && args.enabled) {
        const defaults = { agent, monitoring: true, ...agentDefaults(agent), scanPrivateHome: false, firstSeen: null, lastSeen: null, learningUntil: null, imageRef: null, imageId: null };
        return { agent: present(defaults, { knownCount: 0, at }), changed: false, policy: ctx.policyState() };
    }
    if (!args.enabled) assertPolicyFits([...new Set([...ctx.store.offAgents(), agent])], 'switch-off');
    assertRowAllowed(ctx, [agent]);
    const row = ctx.store.transaction(() => {
        ctx.processor.agents.ensure(agent, at);
        const patch = { monitoring: args.enabled, monitoringChangedAt: at, monitoringChangedBy: by.name };
        // Switching back on: a learning window absorbs what changed while nothing was collected.
        if (args.enabled) patch.learningUntil = Math.max(Number(ctx.processor.agents.get(agent)?.learningUntil) || 0, at + ctx.processor.settings.relearnMinutes * MS_MINUTE);
        if (args.enabled) patch.learningReason = 'monitoring-switched-on';
        const updated = ctx.processor.agents.update(agent, patch);
        if (!args.enabled) ctx.processor.behavior?.switchOff(agent);
        ctx.audit(ctx.actor, args.enabled ? 'agent.monitoring_on' : 'agent.monitoring_off', { subject: agent, agent });
        return updated;
    });
    ctx.processor.behavior?.afterChange(agent, true);
    if (!args.enabled) ctx.processor.agentSwitchedOff(agent);
    else ctx.processor.agentSwitchedOn(agent);
    const policy = await ctx.publishPolicy();
    return { agent: present(row, { knownCount: ctx.processor.known.count(agent), at }), changed: true, policy };
}

export function agentModeSet(args, ctx) {
    const agent = requireAgent(args, { ploinky: true });
    const patch = {};
    if (args.mode !== undefined) {
        if (!MODES.includes(args.mode)) throw fail('bad_request', 'mode must be strict or relaxed.');
        if (agent === 'ploinky') throw fail('invalid_agent', 'Ploinky\'s own programs have no mode.');
        patch.mode = args.mode;
    }
    if (args.exceptions !== undefined) patch.exceptions = normalizeExceptions(args.exceptions);
    if (args.r6Enabled !== undefined) {
        if (typeof args.r6Enabled !== 'boolean') throw fail('bad_request', 'r6Enabled must be true or false.');
        patch.r6Enabled = args.r6Enabled;
    }
    if (!Object.keys(patch).length) throw fail('bad_request', 'Nothing to change.');
    assertRowAllowed(ctx, [agent]);
    const at = ctx.now();
    const prior = ctx.processor.agents.get(agent);
    const affectsProfile = (patch.mode !== undefined && prior?.mode !== patch.mode) ||
        (patch.exceptions !== undefined && JSON.stringify(prior?.exceptions) !== JSON.stringify(patch.exceptions));
    const row = ctx.store.transaction(() => {
        ctx.processor.agents.ensure(agent, at);
        const updated = ctx.processor.agents.update(agent, patch);
        if (affectsProfile) ctx.processor.behavior?.controlsChanged(agent);
        ctx.audit(ctx.actor, 'agent.mode_set', { subject: agent, agent, ...patch });
        return updated;
    });
    if (affectsProfile) ctx.processor.behavior?.afterChange(agent);
    return { agent: present(row, { knownCount: ctx.processor.known.count(agent), at }) };
}

export function agentLearnAgain(args, ctx) {
    const agent = requireAgent(args, { ploinky: true });
    assertRowAllowed(ctx, [agent]);
    const at = ctx.now();
    const row = ctx.store.transaction(() => {
        ctx.processor.agents.ensure(agent, at);
        const until = at + ctx.processor.settings.relearnMinutes * MS_MINUTE;
        const updated = ctx.processor.agents.update(agent, { learningUntil: until, learningReason: 'admin-learn-again' });
        ctx.processor.behavior?.controlsChanged(agent);
        ctx.audit(ctx.actor, 'agent.learn_again', { subject: agent, agent, until });
        return updated;
    });
    ctx.processor.behavior?.afterChange(agent);
    return { agent: present(row, { knownCount: ctx.processor.known.count(agent), at }) };
}

export const agentsOps = Object.freeze({
    security_monitor_agents_list: agentsList,
    security_monitor_agent_monitoring_set: agentMonitoringSet,
    security_monitor_agent_mode_set: agentModeSet,
    security_monitor_agent_learn_again: agentLearnAgain,
});
