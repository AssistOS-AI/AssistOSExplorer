import { target } from './robotFixtures.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import {
    DEFAULT_SETTINGS, EXCEPTION_RULES, LIMITS, MS_DAY, SELF_AGENT, agentDefaults, assertAgentRef, databasePath, dataRoot, normalizeExceptions, normalizeSettings, selfAgent,
} from '../lib/settings.mjs';
import { openStore } from '../lib/store.mjs';
import { tempDir } from './helpers.mjs';

test('defaults follow the plan: learning 24 h then 1 h, retention periods, no AI model, the stated size limits', () => {
    assert.equal(DEFAULT_SETTINGS.learningWindowHours, 24);
    assert.equal(DEFAULT_SETTINGS.relearnMinutes, 60);
    assert.deepEqual({ ...DEFAULT_SETTINGS.retention }, { recordsDays: 30, countersDays: 30, gapsDays: 403, findingsDays: 403, auditDays: 403, evidenceDays: 90 });
    assert.equal(DEFAULT_SETTINGS.retention.gapsDays, 13 * 31);
    assert.deepEqual({ ...DEFAULT_SETTINGS.ai }, { robotId: null, codingAgent: null, model: null, dailyBudget: 200 });
    assert.equal('email' in DEFAULT_SETTINGS, false, 'e-mail alerts are deferred: no e-mail settings');
    assert.deepEqual({ ...LIMITS }, { databaseBytes: 512 * 1024 * 1024, reserveBytes: 16 * 1024 * 1024, maxKnownProgramsPerAgent: 5000 });
    assert.ok(Object.isFrozen(DEFAULT_SETTINGS));
    assert.equal(MS_DAY, 86_400_000);
});

test('per-agent defaults: relaxed for robot work and the local model, and the high-CPU rule off for the local model only', () => {
    assert.deepEqual(agentDefaults('AchillesIDE/roboWorkAgent'), { mode: 'relaxed', r6Enabled: true, exceptions: [] });
    assert.deepEqual(agentDefaults('local-llms/local-llm'), { mode: 'relaxed', r6Enabled: false, exceptions: [] });
    assert.deepEqual(agentDefaults('AchillesIDE/explorer'), { mode: 'strict', r6Enabled: true, exceptions: [] });
    assert.deepEqual(agentDefaults('ploinky'), { mode: 'strict', r6Enabled: true, exceptions: [] });
});

test('a database created for a new agent takes those defaults', async (t) => {
    const directory = await tempDir(t);
    const store = openStore({ path: path.join(directory, 'm.sqlite') });
    t.after(() => store.close());
    assert.deepEqual(['mode', 'r6Enabled'].map((key) => store.ensureAgent('local-llms/local-llm', 1)[key]), ['relaxed', false]);
    assert.deepEqual(['mode', 'r6Enabled'].map((key) => store.ensureAgent('AchillesIDE/gitAgent', 1)[key]), ['strict', true]);
});

test('the agent\'s own reference comes from the identity Ploinky sets, with or without the agent: prefix', () => {
    assert.equal(selfAgent({ PLOINKY_AGENT_ID: 'agent:AchillesIDE/securityMonitorAgent' }), 'AchillesIDE/securityMonitorAgent');
    assert.equal(selfAgent({ PLOINKY_AGENT_ID: 'Other/name' }), 'Other/name');
    assert.equal(selfAgent({}), SELF_AGENT);
    assert.equal(selfAgent({ PLOINKY_AGENT_ID: 'garbage' }), SELF_AGENT);
});

test('the data root and the database path come from the manifest\'s environment variable', () => {
    assert.equal(dataRoot({ SECURITY_MONITOR_DATA_ROOT: '/var/data' }), '/var/data');
    assert.equal(dataRoot({}), '/root');
    assert.equal(databasePath({ SECURITY_MONITOR_DATA_ROOT: '/var/data' }), path.join('/var/data', 'security-monitor.sqlite'));
});

test('settings are validated field by field and a patch only changes what it names', () => {
    const base = normalizeSettings({});
    assert.deepEqual(base, { ...DEFAULT_SETTINGS, retention: { ...DEFAULT_SETTINGS.retention }, knownBad: [], ai: { ...DEFAULT_SETTINGS.ai } });
    const next = normalizeSettings({ retention: { evidenceDays: 30 }, learningWindowHours: 5 / 60, ai: target }, base);
    assert.equal(next.retention.evidenceDays, 30);
    assert.equal(next.retention.recordsDays, 30);
    assert.equal(next.learningWindowHours, 5 / 60, 'five minutes, as the acceptance run uses');
    assert.deepEqual(next.ai, { ...target, dailyBudget: 200 });
    assert.deepEqual(normalizeSettings({ ai: { dailyBudget: 7 } }, next).ai, { ...target, dailyBudget: 7 });
    assert.equal(base.ai.model, null, 'the input is not changed');
    assert.equal(normalizeSettings({ ai: { model: '' } }, next).ai.model, null);
    const refused = [
        { learningWindowHours: 0.001 }, { learningWindowHours: 721 }, { learningWindowHours: Number.NaN }, { relearnMinutes: 1.5 }, { retention: { recordsDays: 3651 } },
        { retention: { recordsDays: 1.5 } }, { retention: [] }, { retention: { bogus: 5 } }, { knownBad: 'x' }, { knownBad: ['g'.repeat(64)] }, { knownBad: Array(10_001).fill('a'.repeat(64)) },
        { ai: { model: 'soul_gateway/old' } }, { ai: { robotId: 'abc' } }, { ai: { ...target, robotId: '../abc' } },
        { ai: { ...target, model: '-bad' } }, { ai: { ...target, model: 'auto' } }, { ai: { ...target, model: 'bad\n' } },
        { ai: { ...target, codingAgent: 'pi', model: 'soul-gateway/fast' } }, { ai: { ...target, model: 'x'.repeat(265) } },
        { ai: { model: 5 } }, { ai: { dailyBudget: -1 } }, { ai: { unknown: 1 } }, { email: { recipients: ['a@b.com'] } }, { email: { enabled: true } }, { email: {} }, { email: null }, null, [], { extra: 1 },
    ];
    for (const patch of refused) {
        if (patch === null) { assert.doesNotThrow(() => normalizeSettings(patch, base)); continue; }
        assert.throws(() => normalizeSettings(patch, base), (error) => error.code === 'invalid_settings', JSON.stringify(patch)?.slice(0, 60));
    }
});

test('agent references and exception lists are checked the way the Router checks them', () => {
    assert.equal(assertAgentRef('AchillesIDE/explorer'), 'AchillesIDE/explorer');
    for (const bad of ['explorer', 'a/b/c', '', 'a b/c', '../x/y', 5, null, `a/${'b'.repeat(300)}`]) assert.throws(() => assertAgentRef(bad), (error) => error.code === 'invalid_agent', String(bad));
    assert.deepEqual(normalizeExceptions(['R9', 'R1', 'R1']), ['R1', 'R9']);
    assert.deepEqual(normalizeExceptions([]), []);
    for (const bad of [['R11'], 'R1', [5], ['r1'], Array(40).fill('R1')]) assert.throws(() => normalizeExceptions(bad), (error) => error.code === 'invalid_exceptions');
    for (const rule of ['R1', 'R10', 'memory-executable', 'cmdline-over-limit', 'arguments-rewritten']) assert.ok(EXCEPTION_RULES.includes(rule));
});
