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

// The repository name may be an alias. Only the catalog's workspace path identifies the checkout.
export function agentCheckout(agent, repositories = []) {
    if (!agent?.repo || agent.ref !== `${agent.repo}/${agent.name}` || !Array.isArray(repositories)) return '';
    const matches = repositories.filter(repo => repo?.name === agent.repo);
    if (matches.length !== 1 || matches[0].installed !== true) return '';
    const path = matches[0].workspacePath;
    if (typeof path !== 'string' || path !== path.trim()) return '';
    const folder = /^(?:\.\/|\/workspace\/)([^.\/\\\x00-\x1f][^\/\\\x00-\x1f]*)$/u.exec(path)?.[1];
    return folder && folder !== 'node_modules' ? `./${folder}` : '';
}

// Sync belongs to the checkout. Restart and Reinstall eligibility are independent of Git access.
export function agentSyncState(agent, marketplace) {
    const unavailable = (code, reason) => ({available: false, code, reason});
    const permissions = marketplace?.permissions;
    if (permissions?.production === true) {
        return unavailable('disabled_in_production', 'Sync Code is off in production. Use the deploy workflow.');
    }
    if (permissions?.canManage !== true || permissions.production !== false) {
        return unavailable('not_permitted', 'Sync Code requires administrator access outside production.');
    }
    const matches = Array.isArray(marketplace.repositories) ? marketplace.repositories.filter(repo => repo?.name === agent?.repo) : [];
    if (agent?.ref !== `${agent?.repo}/${agent?.name}` || matches.length !== 1 || matches[0].installed !== true) return unavailable('no_checkout', 'Sync Code requires an installed repository.');
    const repo = matches[0];
    const legacy = !Object.hasOwn(repo, 'syncSource');
    const checkout = legacy ? agentCheckout(agent, marketplace.repositories) : '';
    if (legacy && !checkout) return unavailable('no_checkout', 'Sync Code requires a workspace checkout.');
    if (!legacy && (typeof repo.syncSource !== 'string' || !/^[a-f0-9]{64}$/.test(repo.syncSource))) return unavailable('no_checkout', 'Sync Code is unavailable for this repository.');
    if (agentInstances(agent).some(instance => instance.pendingAction)) {
        return unavailable('action_pending', 'Wait for the current agent change to finish before syncing code.');
    }
    return {available: true, checkout, sourceId: legacy ? undefined : repo.syncSource, name: repo.name, reason: ''};
}

// Common restrictions use the group hint, button title or an on-demand note instead of repeating on every row.
const REASONS_STATED_ONCE = new Set(['disabled_in_production', 'not_enabled', 'action_pending', 'no_checkout']);

// Highest first: the state of an agent with several instances is the highest state among them.
const STATUS_RANK = Object.freeze(['running', 'starting', 'failed', 'paused', 'stopped', 'unknown']);

// The state of one record that is enabled: an agent that is enabled, or one of its instances.
function recordLifecycleStatus(record) {
    if (record?.running === true) return 'running';
    const status = String(record?.status || '').trim().toLowerCase();
    if (status === 'running') return record?.running === false ? 'stopped' : 'running';
    if (Object.hasOwn(AGENT_STATUS_LABELS, status) && status !== 'disabled') return status;
    return 'unknown';
}

function instanceStatuses(agent) {
    return agentInstances(agent).map(recordLifecycleStatus);
}

// Without instances (an older Ploinky, or none listed) the parent fields are all there is.
export function agentLifecycleStatus(agent) {
    if (agent?.active !== true) return 'disabled';
    const statuses = instanceStatuses(agent);
    if (!statuses.length) return recordLifecycleStatus(agent);
    return STATUS_RANK.find(status => statuses.includes(status)) || 'unknown';
}

export function agentStatusPresentation(agent) {
    const status = agentLifecycleStatus(agent);
    const records = agentInstances(agent);
    const parentDetail = String(agent?.statusDetail || '').trim();
    if (records.length < 2) {
        const own = records[0] ? String(records[0].statusDetail || '').trim() : '';
        return {status, label: AGENT_STATUS_LABELS[status], detail: parentDetail || own};
    }
    const running = records.filter(record => recordLifecycleStatus(record) === 'running').length;
    const label = status === 'running' && running < records.length ? `${running} of ${records.length} running` : AGENT_STATUS_LABELS[status];
    const detail = records.map(record => {
        const state = AGENT_STATUS_LABELS[recordLifecycleStatus(record)];
        const note = String(record.statusDetail || '').trim();
        return `${agentInstanceLabel(record)}: ${state}${note ? ` (${note})` : ''}`;
    }).join('\n');
    return {status, label, detail};
}

export function agentGroupKey(agent) {
    const status = agentLifecycleStatus(agent);
    if (status === 'disabled') return 'available';
    return status === 'running' || status === 'starting' ? 'running' : 'stopped';
}

// Records of the enabled instances, each with the stable `key` of its logical instance: its alias. The
// container of an instance changes when it is reinstalled, so it is part of the key only of records
// that share an alias (`duplicate`), which nothing else tells apart; a repeated key gets an ordinal.
export function agentInstances(agent) {
    if (agent?.active !== true || !Array.isArray(agent.instances)) return [];
    const records = agent.instances
        .filter(instance => instance && typeof instance === 'object')
        .map(instance => ({
            ...instance, alias: String(instance.alias || ''), containerName: String(instance.containerName || '').trim(), active: true,
        }));
    const aliases = new Map();
    for (const record of records) aliases.set(record.alias, (aliases.get(record.alias) || 0) + 1);
    const seen = new Map();
    return records.map((record, index) => {
        const duplicate = aliases.get(record.alias) > 1;
        const base = duplicate && record.containerName ? `${record.alias}#${record.containerName}` : record.alias;
        const ordinal = seen.get(base) || 0;
        seen.set(base, ordinal + 1);
        return {...record, key: ordinal ? `${base}#${ordinal}` : base, ordinal: index + 1, duplicate};
    });
}

export function agentInstanceLabel(instance) {
    return instance?.alias || 'Default instance';
}

// Configure opens the settings the agent serves on its own route: the default instance if one is
// enabled, otherwise any instance.
export function agentOperational(agent) {
    if (agent?.active !== true) return false;
    const records = agentInstances(agent);
    if (!records.length) return recordLifecycleStatus(agent) === 'running' && agent?.running === true;
    const serving = records.some(record => record.alias === '') ? records.filter(record => record.alias === '') : records;
    return serving.some(record => recordLifecycleStatus(record) === 'running' && record.running === true);
}

export function agentConfigureReason(agent, name) {
    const records = agentInstances(agent);
    if (!records.length) return `Configure is available once ${name} is running.`;
    if (records.some(record => record.alias === '')) return `Configure is available once the default instance of ${name} is running.`;
    return `Configure is available once an instance of ${name} is running.`;
}

// The state of one action on one instance: what Ploinky says about the instance, then what this
// session may do. `instance` is null for an agent that is not enabled or has several instances.
export function agentActionState(action, agent, instance, permissions = {}) {
    const unavailable = (code, message) => ({available: false, pending: false, code, reason: message});
    const definition = AGENT_ACTIONS[action];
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

// Who last restarted or reinstalled an instance, and when. Ploinky sends `lastLifecycle` to administrators
// only and an older Ploinky never does, so a record that is missing or does not fit gives no sentence.
export const LIFECYCLE_LABEL_MAX = 64;
const LIFECYCLE_RESULTS = Object.freeze(['succeeded', 'failed']);
const LIFECYCLE_WORDS = Object.freeze({
    restart_agent: Object.freeze({done: 'Restarted', noun: 'Restart'}),
    reinstall_agent: Object.freeze({done: 'Reinstalled', noun: 'Reinstall'}),
});
const MONTHS = Object.freeze(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);

// Display text taken from a record: control and format characters become spaces, runs of spaces one
// space, and what remains is cut to LIFECYCLE_LABEL_MAX characters (by code point). It is only ever set as text.
function lifecycleLabel(value) {
    if (typeof value !== 'string') return '';
    const clean = value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
    return Array.from(clean).slice(0, LIFECYCLE_LABEL_MAX).join('').trim();
}

function lifecycleActor(actor) {
    if (!actor || typeof actor !== 'object') return '';
    if (actor.kind === 'agent') {
        const robot = lifecycleLabel(actor.label);
        if (robot) return `robot ${robot}`;
        const via = lifecycleLabel(actor.via);
        return via ? `agent ${via}` : 'an agent';
    }
    if (actor.kind === 'admin') return lifecycleLabel(actor.user) || lifecycleLabel(actor.label) || 'an administrator';
    return '';
}

// "3 Dec 10:42" in the viewer's time zone; the year follows when it is not the current one.
// `timeZone` and `now` are for tests.
function lifecycleTime(at, {timeZone, now = new Date()} = {}) {
    const date = new Date(at);
    if (typeof at !== 'string' || !at || Number.isNaN(date.getTime())) return '';
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
        timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(date).map(part => [part.type, part.value]));
    const year = new Intl.DateTimeFormat('en-GB', {timeZone, year: 'numeric'}).format(now);
    const month = MONTHS[Number(parts.month) - 1];
    return `${Number(parts.day)} ${month}${parts.year === year ? '' : ` ${parts.year}`} ${parts.hour}:${parts.minute}`;
}

// One sentence for one `lastLifecycle` record, or '' when there is none that can be shown.
export function lifecycleSentence(record, options = {}) {
    if (!record || typeof record !== 'object') return '';
    const words = Object.hasOwn(LIFECYCLE_WORDS, record.action) ? LIFECYCLE_WORDS[record.action] : null;
    const actor = lifecycleActor(record.actor);
    if (!words || !actor || !LIFECYCLE_RESULTS.includes(record.result)) return '';
    const time = lifecycleTime(record.at, options);
    const head = record.result === 'succeeded' ? `${words.done} by ${actor}` : `${words.noun} by ${actor} failed`;
    return time ? `${head}, ${time}` : head;
}

// The sentence of one instance line.
export function instanceLastAction(instance, options = {}) {
    return lifecycleSentence(instance?.lastLifecycle, options);
}

// The sentence of an agent row: only an agent with one instance carries it on the row, from that
// instance's record. With several, each instance line carries its own.
export function agentLastAction(agent, options = {}) {
    const records = agentInstances(agent);
    return records.length === 1 ? instanceLastAction(records[0], options) : '';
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
