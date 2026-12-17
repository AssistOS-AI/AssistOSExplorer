// Defaults and validation of the monitor's settings and of the per-agent defaults (plan 4.3). Pure functions: the
// store keeps the values, this file decides what a valid value is.
import path from 'node:path';

import { fail } from './errors.mjs';
import { DEFAULT_ALERTS, METRIC_KEYS, METRICS } from './resourceAlerts.mjs';
import { AI_OFF, aiTarget } from './aiTarget.mjs';

export const QUALIFIED_AGENT = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// The Router accepts at most this many entries per list in the `policy` request (Phase 0 results 5.4).
export const MAX_POLICY_ENTRIES = 512;
// The largest revision held by another setter that the monitor adopts as its floor. A foreign revision above it (up to
// Number.MAX_SAFE_INTEGER, which leaves no room for a larger one) is reported, never adopted: the monitor publishes again
// once the Router has restarted and holds no list. The monitor's own revisions grow by one per publish, so they stay far
// below Number.MAX_SAFE_INTEGER (2 ** 53 - 1) even after a foreign revision at this bound was adopted.
export const POLICY_ADOPT_MAX = 2 ** 52;
// A stored floor above this was not written by this version (an earlier one adopted Number.MAX_SAFE_INTEGER): it is ignored.
export const POLICY_FLOOR_MAX = POLICY_ADOPT_MAX + 2 ** 40;
// Rows of agents the stream has never reported, which an administrator may make by configuring them ahead of time.
export const MAX_UNSEEN_AGENTS = 512;
export const SELF_AGENT = 'AchillesIDE/securityMonitorAgent';

// Relaxed mode by default (D15, 2.1), and R6 off by default where model runners are started on demand.
export const DEFAULT_RELAXED_AGENTS = Object.freeze(['AchillesIDE/roboWorkAgent', 'local-llms/local-llm']);
export const DEFAULT_R6_OFF_AGENTS = Object.freeze(['local-llms/local-llm']);

// The rules an administrator can list as exceptions for an agent.
export const EXCEPTION_RULES = Object.freeze([
    ...METRIC_KEYS.map(key => METRICS[key].rule),
    'R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'memory-executable', 'cmdline-over-limit', 'arguments-rewritten',
]);
export const MODES = Object.freeze(['strict', 'relaxed']);

export const MS_MINUTE = 60 * 1000;
export const MS_HOUR = 60 * MS_MINUTE;
export const MS_DAY = 24 * MS_HOUR;

// Size limits (plan 4.3 "Size limits"): code constants, not administrator settings.
export const LIMITS = Object.freeze({
    databaseBytes: 512 * 1024 * 1024,
    reserveBytes: 16 * 1024 * 1024,
    maxKnownProgramsPerAgent: 5000,
});

// Release switches are injected by isolated tests only. Administrators may start shadow observation.
export const BEHAVIOR_LIMITS = Object.freeze({
    agents: 32, identities: 256, pairs: 256, bytes: 32 * 1024 * 1024,
    collectHours: 72, minMinutes: 2880, minDays: 3, driftMinutes: 960, maxAgeDays: 30, rollbackDays: 7,
});

export const DEFAULT_SETTINGS = Object.freeze({
    learningWindowHours: 24,
    relearnMinutes: 60,
    retention: Object.freeze({
        recordsDays: 30,
        countersDays: 30,
        gapsDays: 403,
        findingsDays: 403,
        auditDays: 403,
        evidenceDays: 90,
    }),
    knownBad: Object.freeze([]),
    resourceAlerts: DEFAULT_ALERTS,
    ai: Object.freeze({ ...AI_OFF, dailyBudget: 200 }),
});

export function dataRoot(env = process.env) {
    return path.resolve(String(env.SECURITY_MONITOR_DATA_ROOT || '/root'));
}

export function databasePath(env = process.env) {
    return path.join(dataRoot(env), 'security-monitor.sqlite');
}

// The reference of this agent as the stream names it in `holders` (`agent:` is not part of it).
export function selfAgent(env = process.env) {
    const id = String(env.PLOINKY_AGENT_ID || '').trim().replace(/^agent:/i, '');
    return QUALIFIED_AGENT.test(id) ? id : SELF_AGENT;
}

export function agentDefaults(agent) {
    return {
        mode: DEFAULT_RELAXED_AGENTS.includes(agent) ? 'relaxed' : 'strict',
        r6Enabled: !DEFAULT_R6_OFF_AGENTS.includes(agent),
        exceptions: [],
    };
}

export function assertAgentRef(value, name = 'agent') {
    if (typeof value !== 'string' || !QUALIFIED_AGENT.test(value) || value.length > 255) {
        throw fail('invalid_agent', `${name} must be a qualified agent reference such as repo/agent.`);
    }
    return value;
}

function number(value, name, { min, max, integer = false }) {
    const parsed = typeof value === 'number' ? value : Number.NaN;
    if (!Number.isFinite(parsed) || parsed < min || parsed > max || (integer && !Number.isSafeInteger(parsed))) {
        throw fail('invalid_settings', `${name} must be ${integer ? 'an integer' : 'a number'} between ${min} and ${max}.`);
    }
    return parsed;
}

function plainObject(value, name) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('invalid_settings', `${name} must be an object.`);
    return value;
}

function onlyKeys(value, allowed, name) {
    for (const key of Object.keys(value)) {
        if (!allowed.includes(key)) throw fail('invalid_settings', `${name} has an unknown field: ${key.slice(0, 40)}.`);
    }
}

function resourceAlerts(patch, current = DEFAULT_ALERTS) {
    onlyKeys(plainObject(patch, 'resourceAlerts'), METRIC_KEYS, 'resourceAlerts');
    const result = {};
    for (const key of METRIC_KEYS) {
        const name = `resourceAlerts.${key}`;
        const change = Object.hasOwn(patch, key) ? plainObject(patch[key], name) : {};
        const defaults = DEFAULT_ALERTS[key];
        onlyKeys(change, Object.keys(defaults), name);
        const item = { ...defaults, ...current[key], ...change };
        if (typeof item.enabled !== 'boolean') throw fail('invalid_settings', `${name}.enabled must be a boolean.`);
        if (!['medium', 'high'].includes(item.severity)) throw fail('invalid_settings', `${name}.severity must be medium or high.`);
        const runtime = key === 'runtime';
        number(item.threshold, `${name}.threshold`, {
            min: runtime ? 1 : 0.01, max: runtime ? 5256000 : key === 'cpu' ? 1000000 : 1000000000, integer: runtime,
        });
        if ('sustainSeconds' in defaults) number(item.sustainSeconds, `${name}.sustainSeconds`, { min: 0, max: 86400, integer: true });
        result[key] = item;
    }
    return result;
}

const SHA256 = /^[0-9a-f]{64}$/;

// Applies a patch of administrator settings to the current ones and returns the complete, validated result. A field
// that is not in the patch keeps its value; a field that is in it is replaced as a whole (lists) or per key (retention).
export function normalizeSettings(patch, current = DEFAULT_SETTINGS) {
    const input = plainObject(patch ?? {}, 'settings');
    onlyKeys(input, ['learningWindowHours', 'relearnMinutes', 'retention', 'knownBad', 'ai', 'resourceAlerts'], 'settings');
    const next = {
        learningWindowHours: current.learningWindowHours,
        relearnMinutes: current.relearnMinutes,
        retention: { ...current.retention },
        knownBad: [...current.knownBad],
        resourceAlerts: resourceAlerts('resourceAlerts' in input ? input.resourceAlerts : {}, current.resourceAlerts),
        // An older database can contain just a gateway model. Never infer a robot from it.
        ai: { ...(aiTarget(current.ai) || AI_OFF), dailyBudget: current.ai.dailyBudget },
    };
    if ('learningWindowHours' in input) next.learningWindowHours = number(input.learningWindowHours, 'learningWindowHours', { min: 1 / 60, max: 24 * 30 });
    if ('relearnMinutes' in input) next.relearnMinutes = number(input.relearnMinutes, 'relearnMinutes', { min: 1, max: 24 * 60, integer: true });
    if ('retention' in input) {
        const retention = plainObject(input.retention, 'retention');
        onlyKeys(retention, Object.keys(DEFAULT_SETTINGS.retention), 'retention');
        for (const [key, value] of Object.entries(retention)) next.retention[key] = number(value, `retention.${key}`, { min: 1, max: 3650, integer: true });
    }
    if ('knownBad' in input) {
        if (!Array.isArray(input.knownBad) || input.knownBad.length > 10_000) throw fail('invalid_settings', 'knownBad must be a list of at most 10000 SHA-256 digests.');
        const seen = new Set();
        for (const entry of input.knownBad) {
            const digest = typeof entry === 'string' ? entry.trim().toLowerCase() : '';
            if (!SHA256.test(digest)) throw fail('invalid_settings', 'knownBad entries must be 64 hexadecimal characters.');
            seen.add(digest);
        }
        next.knownBad = [...seen].sort();
    }
    if ('ai' in input) {
        const ai = plainObject(input.ai, 'ai');
        onlyKeys(ai, ['robotId', 'codingAgent', 'model', 'dailyBudget'], 'ai');
        if ('robotId' in ai || 'codingAgent' in ai || 'model' in ai) {
            // The tool schema uses empty strings for Off. Also accept model: null from older callers.
            const off = 'model' in ai && [ai.model, ai.robotId, ai.codingAgent].every(value => value == null || value === '');
            const target = off ? AI_OFF : aiTarget(ai);
            if (!target) throw fail('invalid_settings', 'Choose a robot, coding agent and model together, or turn AI off.');
            Object.assign(next.ai, target);
        }
        if ('dailyBudget' in ai) next.ai.dailyBudget = number(ai.dailyBudget, 'ai.dailyBudget', { min: 0, max: 100_000, integer: true });
    }
    return next;
}

// The exception list of an agent: known rule ids, unique, sorted.
export function normalizeExceptions(value) {
    if (!Array.isArray(value) || value.length > EXCEPTION_RULES.length) throw fail('invalid_exceptions', 'exceptions must be a list of rule ids.');
    const seen = new Set();
    for (const rule of value) {
        if (typeof rule !== 'string' || !EXCEPTION_RULES.includes(rule)) throw fail('invalid_exceptions', 'exceptions holds an unknown rule id.');
        seen.add(rule);
    }
    return [...seen].sort();
}
