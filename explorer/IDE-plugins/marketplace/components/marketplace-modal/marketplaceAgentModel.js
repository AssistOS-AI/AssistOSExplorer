// Presentation rules of one Marketplace agent row. Ploinky decides what an agent can do; these
// functions only turn its catalog entry into groups, labels and reasons.

export const AGENT_STATUS_LABELS = Object.freeze({
    disabled: 'Disabled',
    starting: 'Starting up',
    running: 'Running',
    stopped: 'Stopped',
    failed: 'Failed',
    paused: 'Paused',
    unknown: 'Unknown',
});

export const AGENT_GROUPS = Object.freeze([
    Object.freeze({key: 'running', title: 'Running', hint: ''}),
    Object.freeze({key: 'stopped', title: 'Stopped', hint: 'Enabled agents that are not running.'}),
    Object.freeze({key: 'available', title: 'Available', hint: 'Enable an agent before you restart or reinstall it.'}),
]);

export const AGENT_ACTIONS = Object.freeze({
    restart_agent: Object.freeze({
        field: 'restart', permission: 'canRestart', label: 'Restart', noun: 'restart',
        pending: 'Restarting…', done: 'Restarted.',
        hint: 'Restart this agent. Its runtime starts again with the code that is on disk now.',
    }),
    reinstall_agent: Object.freeze({
        field: 'reinstall', permission: 'canReinstall', label: 'Reinstall', noun: 'reinstall',
        pending: 'Reinstalling…', done: 'Reinstalled.',
        hint: 'Reinstall this agent. Its runtime is recreated and its dependencies are installed again.',
    }),
});

// Reasons the page already states in one place, so a row does not repeat them in visible text.
const REASONS_STATED_ONCE = new Set(['disabled_in_production', 'not_enabled', 'action_pending']);

export function agentLifecycleStatus(agent) {
    if (agent?.active !== true) return 'disabled';
    if (agent?.running === true) return 'running';
    const status = String(agent?.status || '').trim().toLowerCase();
    if (status === 'running') return agent?.running === false ? 'stopped' : 'running';
    if (Object.hasOwn(AGENT_STATUS_LABELS, status) && status !== 'disabled') return status;
    return 'unknown';
}

export function agentStatusPresentation(agent) {
    const status = agentLifecycleStatus(agent);
    return {status, label: AGENT_STATUS_LABELS[status], detail: String(agent?.statusDetail || '').trim()};
}

export function agentGroupKey(agent) {
    const status = agentLifecycleStatus(agent);
    if (status === 'disabled') return 'available';
    return status === 'running' || status === 'starting' ? 'running' : 'stopped';
}

export function agentInstances(agent) {
    if (agent?.active !== true || !Array.isArray(agent.instances)) return [];
    return agent.instances
        .filter(instance => instance && typeof instance === 'object')
        .map(instance => ({...instance, alias: String(instance.alias || ''), active: true}));
}

export function agentInstanceLabel(instance) {
    return instance?.alias || 'Default instance';
}

// The state of one action on one instance: what Ploinky says about the instance, then what this
// session may do. `instance` is null for an agent that is not enabled or has several instances.
export function agentActionState(action, agent, instance, permissions = {}) {
    const definition = AGENT_ACTIONS[action];
    const unavailable = (code, message) => ({available: false, pending: false, code, reason: message});
    if (!definition) return unavailable('unknown_action', 'This action is not available.');
    if (permissions.production === true) {
        return unavailable('disabled_in_production', `${definition.label} is off in production. Agent code changes only through the deploy workflow.`);
    }
    if (permissions[definition.permission] !== true) {
        return unavailable('not_permitted', `You cannot ${definition.noun} agents from here.`);
    }
    const pending = instance?.pendingAction || '';
    if (pending) {
        return {...unavailable('action_pending', `A ${AGENT_ACTIONS[pending]?.noun || 'change'} of this agent is already in progress.`), pending: pending === action};
    }
    const eligibility = instance ? instance[definition.field] : agent?.[definition.field];
    if (!eligibility || typeof eligibility !== 'object') {
        return unavailable('not_supported', `This workspace's Ploinky does not offer ${definition.label} in Marketplace.`);
    }
    if (eligibility.available !== true) {
        return unavailable(String(eligibility.reason?.code || 'unavailable'), String(eligibility.reason?.message || `This agent cannot be ${definition.noun}ed now.`));
    }
    return {available: true, pending: false, code: '', reason: ''};
}

export function rowReason(states) {
    const reasons = states.filter(state => !state.available && !REASONS_STATED_ONCE.has(state.code)).map(state => state.reason);
    return [...new Set(reasons)].join(' ');
}

export function agentMatchesQuery(agent, repository, query) {
    if (!query) return true;
    return [
        agent?.ref, agent?.repo, agent?.name, `${agent?.repo || ''}/${agent?.name || ''}`,
        ...agentInstances(agent).map(instance => instance.alias),
        repository?.displayName, repository?.name, repository?.url, repository?.description, repository?.kind,
    ].some(value => String(value || '').toLowerCase().includes(query));
}
