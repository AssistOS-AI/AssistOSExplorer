// The page against the real tools: every tool the page calls is run through the core's operations (an in-process store),
// with the arguments the page's own builders make, and the answer, after the JSON round trip of the tool script, is read
// the way the page reads it (its contract module and its model functions). A field the page reads has to be in the answer.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { actorForIpc } from '../lib/admin.mjs';
import * as baseline from '../lib/baseline.mjs';
import { OPS } from '../lib/ops/index.mjs';
import * as rules from '../lib/rules.mjs';
import { startCore } from '../server/core.mjs';
import * as contract from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-contract.js';
import { RETENTION_MAX_DAYS, STOP_MESSAGES, healthConditions, stopEligibility, stopState } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-model.js';
import { runStop } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-stop.js';
import { SecurityMonitorAgents } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-agents.js';
import { SecurityMonitorSettings } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-settings.js';
import { agentRoot, createClock, grant, sharedInvocationAuth, tempDir } from './helpers.mjs';
import { asItems, createStream, program } from './streamRecords.mjs';

const { authInfoFromInvocation } = await import(pathToFileURL(sharedInvocationAuth).href);
const { TOOLS, args } = contract;
const admin = actorForIpc(authInfoFromInvocation(grant({ tool: 'security_monitor_status_get', sub: 'user:sso:42', actor: { kind: 'user', id: 'user:sso:42', roles: ['admin'] }, usr: { id: 'sso:42', username: 'ana', roles: ['admin'] } })));
const GIT = 'AchillesIDE/gitAgent';
const EXPLORER = 'AchillesIDE/explorer';
const LLM = 'local-llms/local-llm';
const MODEL = 'sonnet';

// A small checker of the part of JSON Schema that mcp-config.json uses: the Router applies the schema before the tool runs.
function violations(schema, value, where = 'args') {
    const out = [];
    const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : null;
    const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value;
    if (types && !types.some((type) => type === actual || (type === 'number' && actual === 'integer'))) return [`${where}: ${actual} is not ${types.join('|')}`];
    if (schema.enum && !schema.enum.includes(value)) out.push(`${where}: ${JSON.stringify(value)} is not one of ${schema.enum.join(',')}`);
    if (typeof value === 'string') {
        if (schema.maxLength !== undefined && value.length > schema.maxLength) out.push(`${where}: longer than ${schema.maxLength}`);
        if (schema.pattern && !new RegExp(schema.pattern).test(value)) out.push(`${where}: does not match ${schema.pattern}`);
    }
    if (typeof value === 'number') {
        if (schema.minimum !== undefined && value < schema.minimum) out.push(`${where}: below ${schema.minimum}`);
        if (schema.maximum !== undefined && value > schema.maximum) out.push(`${where}: above ${schema.maximum}`);
    }
    if (Array.isArray(value)) {
        if (schema.maxItems !== undefined && value.length > schema.maxItems) out.push(`${where}: more than ${schema.maxItems} items`);
        if (schema.items) value.forEach((item, index) => out.push(...violations(schema.items, item, `${where}[${index}]`)));
    }
    if (actual === 'object') {
        const properties = schema.properties || {};
        for (const key of schema.required || []) if (!(key in value)) out.push(`${where}: ${key} is required`);
        for (const [key, inner] of Object.entries(value)) {
            if (properties[key]) out.push(...violations(properties[key], inner, `${where}.${key}`));
            else if (schema.additionalProperties === false) out.push(`${where}: unknown field ${key}`);
        }
    }
    return out;
}

async function setup(t) {
    const directory = await tempDir(t);
    const clock = createClock(Date.parse('2026-12-11T08:00:00Z'));
    const mcp = JSON.parse(await fs.readFile(path.join(agentRoot, 'mcp-config.json'), 'utf8'));
    const schemas = new Map(mcp.tools.map((tool) => [tool.name, tool.inputSchema]));
    const tags = new Map(mcp.tools.map((tool) => [tool.name, tool.tags]));
    const aiAdapters = { loadRobots: async () => [{ id: 'robot-123', name: 'Ada', codingAgents: ['claude', 'pi'] }], loadModels: async ({ robotId, codingAgent }) => robotId === 'robot-123' && codingAgent === 'claude' ? [{ id: MODEL, label: 'Sonnet' }] : [], callModel: async () => JSON.stringify({ risk: 'medium', explanation: 'fine' }) };
    const core = await startCore({
        env: { SECURITY_MONITOR_DATA_ROOT: directory, PLOINKY_AGENT_ID: 'agent:AchillesIDE/securityMonitorAgent' },
        now: clock.now, rules, baseline, timers: false, startStream: false, aiAdapters,
    });
    t.after(() => core.stop());
    // What the dispatcher script prints for the page: `{ ok: true, ...result }`, as text and back.
    const tool = async (name, input = {}) => {
        const problems = violations(schemas.get(name), input);
        assert.deepEqual(problems, [], `the arguments the page sends for ${name} fit the tool's schema`);
        const result = await core.dispatch({ op: name, args: JSON.parse(JSON.stringify(input)), actor: admin });
        return JSON.parse(JSON.stringify({ ok: true, ...(result && typeof result === 'object' && !Array.isArray(result) ? result : { result }) }));
    };
    return { core, tool, clock, schemas, tags };
}

// Findings and agents as the stream would produce them.
function feedStream(core, clock) {
    const stream = createStream({ at: clock.now() });
    const feed = (...records) => core.processor.processBatch(asItems(records));
    const shell = program(5, { agent: GIT, name: 'sh', exe: '/usr/bin/sh', fingerprint: 's'.repeat(64) });
    const miner = { ...program(6, { agent: GIT, name: 'xmrig', exe: '/usr/bin/xmrig', fingerprint: 'b'.repeat(64) }), ppid: 5 };
    const explorerMiner = program(7, { agent: EXPLORER, name: 'xmrig', exe: '/usr/bin/xmrig', fingerprint: 'e'.repeat(64) });
    const llm = program(8, { agent: LLM, name: 'llama-server', exe: '/usr/bin/llama-server', fingerprint: 'l'.repeat(64) });
    feed(stream.snapshot([shell, miner, explorerMiner, llm]));
    return { stream, feed };
}

test('every tool the page calls exists, is tagged for administrators, and has a handler', async (t) => {
    const { schemas, tags } = await setup(t);
    // The Router decides who may call a tool by its tag: a tool without the `admin` tag would be open to every user.
    const adminTagged = (list) => Array.isArray(list) && list.includes('admin');
    assert.equal(adminTagged([]), false, 'the check can fail: an untagged tool is refused');
    assert.equal(adminTagged(['other']), false);
    for (const [key, name] of Object.entries(TOOLS)) {
        assert.ok(schemas.has(name), `${key} (${name}) is in mcp-config.json`);
        assert.equal(adminTagged(tags.get(name)), true, `${key} (${name}) is tagged for administrators`);
        assert.equal(typeof OPS[name], 'function', `${name} has a handler`);
    }
});

test('status: the page reads the stream, coverage, storage, deployment, AI and open-finding count fields (and no e-mail field), and the banner can be drawn from the answer', async (t) => {
    const { core, tool, clock } = await setup(t);
    feedStream(core, clock);
    const payload = await tool(TOOLS.status);
    const raw = payload.status;
    assert.equal(typeof raw.stream.connected, 'boolean');
    assert.ok(raw.stream.ageMs === null || typeof raw.stream.ageMs === 'number');
    assert.equal(typeof raw.now, 'number');
    assert.equal(typeof raw.coverage.degraded, 'boolean');
    assert.ok(Array.isArray(raw.coverage.gaps));
    assert.deepEqual(Object.keys(raw.storage).filter((key) => ['nearlyFull', 'usedBytes', 'limitBytes'].includes(key)).sort(), ['limitBytes', 'nearlyFull', 'usedBytes']);
    assert.equal(typeof raw.deployment.supported, 'boolean');
    assert.equal(typeof raw.ruleSetVersion, 'string');
    assert.ok(['unknown', 'ok', 'unavailable', 'not-running'].includes(raw.scanner.state), 'the page\'s banner reads the scanner state');
    assert.deepEqual(contract.normalizeStatus(payload).scanner.state, raw.scanner.state);
    assert.ok(['off', 'selected'].includes(raw.ai.state));
    assert.equal(raw.ai.dropped, 0, 'the count of opinion requests that did not fit');
    // E-mail alerts are deferred (owner decision 2026-12-11): no e-mail or notifier state, and the alert counts instead.
    assert.equal('email' in raw || 'notifier' in raw, false, 'no e-mail state in the answer');
    assert.deepEqual(Object.keys(raw.openFindings).sort(), ['high', 'low', 'medium']);
    assert.equal('email' in contract.normalizeStatus(payload), false, 'the page contract has no e-mail state');
    assert.deepEqual(contract.normalizeStatus(payload).openFindings, raw.openFindings);
    const status = contract.normalizeStatus(payload);
    assert.equal(status.knowsStream, true, 'the answer says something about the stream');
    // A monitor that has no stream yet: the banner says so, and nothing else.
    const conditions = healthConditions(status, { now: clock.now(), fetchedAt: clock.now() });
    assert.deepEqual(conditions.map((condition) => condition.id), ['stream']);
    assert.match(conditions[0].text, /not connected/);
});

// Removed with the e-mail wiring (owner decision 2026-12-11): the test 'e-mail state: the notifier's health becomes the
// vocabulary of the page's banner ...' drove the notifier through the core; the page has no e-mail condition any more.

test('findings: the list and one finding hold every field the page reads, the identities are strings, and the page\'s actions go through', async (t) => {
    const { core, tool, clock } = await setup(t);
    feedStream(core, clock);
    const payload = await tool(TOOLS.findingsList, args.findingsList('open'));
    const rawGit = payload.findings.find((finding) => finding.agent === GIT);
    assert.deepEqual([rawGit.rule, rawGit.severity, rawGit.status, rawGit.title.length > 0], ['R3', 'high', 'open', true]);
    for (const key of ['firstAt', 'lastAt', 'count']) assert.equal(typeof rawGit[key], 'number', key);
    assert.equal(typeof rawGit.program.name, 'string');
    assert.equal(typeof rawGit.program.cmd.text, 'string');
    assert.equal(typeof rawGit.program.exe.path, 'string');
    for (const key of ['container', 'instance', 'enableGeneration']) assert.equal(typeof rawGit.owner[key], 'string', `owner.${key} is published as a string`);
    const findings = contract.normalizeFindings(payload);
    assert.equal(findings.length, payload.findings.length);
    const git = findings.find((finding) => finding.agent === GIT);
    assert.equal(git.program.exe.sha256, 'b'.repeat(64));
    assert.deepEqual(stopEligibility(git).body, { action: 'disable_agent', agentRef: GIT, instance: git.owner.container, expectedInstanceId: git.owner.instance, expectedEnableGeneration: git.owner.enableGeneration });
    // Explorer, the sign-in and the monitor itself have no button, for the page and for the tool alike.
    const explorer = findings.find((finding) => finding.agent === EXPLORER);
    assert.equal(stopEligibility(explorer).allowed, false);
    await assert.rejects(tool(TOOLS.findingUpdate, args.findingUpdate(explorer.id, 'stop_requested')), { code: 'stop_not_allowed' });
    const one = contract.normalizeFinding((await tool(TOOLS.findingGet, { id: git.id })).finding);
    assert.equal(one.id, git.id);
    // Move between dispositions using the same arguments as the page.
    const status = async () => contract.normalizeFinding((await tool(TOOLS.findingGet, { id: git.id })).finding);
    await tool(TOOLS.findingUpdate, args.findingUpdate(git.id, 'acknowledge'));
    assert.equal((await status()).status, 'acknowledged');
    await tool(TOOLS.findingUpdate, args.findingUpdate(git.id, 'note', { note: 'looked at it' }));
    assert.deepEqual((await status()).notes.map((note) => [note.by, note.text]), [['ana', 'looked at it']]);
    await tool(TOOLS.findingUpdate, args.findingUpdate(git.id, 'dismiss'));
    assert.equal((await status()).status, 'dismissed');
    assert.equal(contract.normalizeFindings(await tool(TOOLS.findingsList, args.findingsList('dismissed'))).length, 1);
    assert.ok(contract.FINDING_STATUSES.includes('false_positive'));
    await tool(TOOLS.findingUpdate, args.findingUpdate(git.id, 'false_positive'));
    assert.equal((await status()).status, 'false_positive');
    const positives = contract.normalizeFindings(await tool(TOOLS.findingsList, args.findingsList('false_positive')));
    assert.deepEqual(positives.map((item) => item.id), [git.id]);
    assert.equal(positives[0].notes[0].text, 'looked at it');
    assert.equal(positives[0].learn.eligible, false);
    assert.equal((await tool(TOOLS.findingsList, args.findingsList('dismissed'))).count, 0);
    await tool(TOOLS.findingUpdate, args.findingUpdate(git.id, 'reopen'));
    assert.equal((await status()).status, 'open');
    await assert.rejects(tool(TOOLS.findingUpdate, args.learn(git.id)), { code: 'not_learnable' });
    await assert.rejects(tool(TOOLS.findingUpdate, args.learn(git.id, { allowHigh: true })), { code: 'not_learnable' });
});

test('the stop button\'s flow, run by the page\'s own code against the tool: requested, then every outcome the page can record', async (t) => {
    const { core, tool, clock } = await setup(t);
    feedStream(core, clock);
    const callMonitor = (name, input) => tool(name, input);
    const finding = async () => contract.normalizeFindings(await tool(TOOLS.findingsList, args.findingsList('open'))).find((item) => item.agent === GIT);
    const calls = [];
    const answers = [
        [{ status: 200, ok: true, data: { ok: true } }, 'disabled'],
        [{ status: 409, ok: false, data: { ok: false, error: 'stale_target' } }, 'stale_target'],
        [{ status: 409, ok: false, data: { ok: false, error: 'agent_instance_not_found' } }, 'instance_not_found'],
        [{ status: 400, ok: false, data: { ok: false, error: 'invalid_expected_enable_generation' } }, 'refused'],
        [{ status: 403, ok: false, data: { ok: false, error: 'csrf_invalid' } }, 'refused'],
    ];
    for (const [answer, outcome] of answers) {
        const before = await finding();
        const result = await runStop(before, { callMonitor, disable: async (body) => { calls.push(body); return answer; } });
        assert.deepEqual([result.phase, result.outcome, result.recorded], ['done', outcome, true], outcome);
        const after = await finding();
        assert.equal(after.stop.outcome, outcome);
        assert.ok(after.stop.requestedAt && after.stop.outcomeAt && after.stop.requestedBy === 'ana');
        assert.equal(stopState(after).state, outcome === 'disabled' ? 'disabled' : 'recorded');
    }
    assert.ok(calls.every((body) => body.agentRef === GIT && body.instance && body.expectedInstanceId && body.expectedEnableGeneration), 'every request names the instance');
    // The request that never left the browser, and the one that got no answer.
    for (const [failure, outcome] of [[Object.assign(new Error('no proof'), { name: 'MarketplaceSendError', sent: false }), 'no_answer'], [new Error('network'), 'no_answer']]) {
        const result = await runStop(await finding(), { callMonitor, disable: async () => { throw failure; } });
        assert.equal(result.outcome, outcome);
    }
    // A finding about an agent that has no button: the page refuses before it records anything.
    const explorer = contract.normalizeFindings(await tool(TOOLS.findingsList, args.findingsList('open'))).find((item) => item.agent === EXPLORER);
    assert.equal((await runStop(explorer, { callMonitor, disable: async () => { throw new Error('must not be called'); } })).phase, 'refused');
    assert.ok(STOP_MESSAGES.disabled);
    // A finding with an empty identity gets no button (an empty value would make Ploinky's precondition vacuous).
    for (const key of ['instance', 'enableGeneration', 'container']) {
        const blank = { ...(await finding()), owner: { ...(await finding()).owner, [key]: '' } };
        assert.equal(stopEligibility(blank).allowed, false, key);
    }
});

test('agents: the list holds the fields the page reads, and saving mode and exceptions as the page sends them changes nothing that was not edited', async (t) => {
    const { core, tool, clock } = await setup(t);
    feedStream(core, clock);
    const payload = await tool(TOOLS.agentsList);
    const raw = payload.agents.find((agent) => agent.agent === LLM);
    assert.deepEqual([typeof raw.monitoring.enabled, typeof raw.r6Enabled, typeof raw.scanPrivateHome, typeof raw.knownPrograms, typeof raw.learning.state], ['boolean', 'boolean', 'boolean', 'number', 'string']);
    assert.deepEqual(Object.keys(raw.monitoring).sort(), ['enabled', 'offBy', 'offSince']);
    const agents = contract.normalizeAgents(payload, clock.now());
    assert.ok(agents.some((agent) => agent.isPloinky), 'Ploinky has its row, without a switch');
    const llm = agents.find((agent) => agent.agent === LLM);
    assert.equal(llm.r6Disabled, true, 'R6 is off by default for the local model');
    assert.equal(llm.mode, 'relaxed');
    assert.equal(llm.learning.state, 'learning');
    // Save, for every agent, what the form holds when nothing was edited (the page adds R6 to the exceptions of an agent
    // whose R6 is off): the list is the same afterwards.
    for (const agent of agents.filter((item) => !item.isPloinky)) {
        const exceptions = new Set(agent.exceptions);
        if (agent.r6Disabled) exceptions.add('R6');
        const sent = args.modeSet(agent.agent, agent.mode, contract.RULE_IDS.filter((rule) => exceptions.has(rule)));
        await tool(TOOLS.modeSet, sent);
    }
    const after = contract.normalizeAgents(await tool(TOOLS.agentsList), clock.now());
    for (const agent of agents.filter((item) => !item.isPloinky)) {
        const next = after.find((item) => item.agent === agent.agent);
        assert.deepEqual([next.mode, next.r6Disabled], [agent.mode, agent.r6Disabled], `${agent.agent} keeps its mode and its R6 choice`);
    }
    // An edit: R6 on for the local model, and an exception for another rule.
    await tool(TOOLS.modeSet, args.modeSet(LLM, 'strict', ['R4']));
    const edited = contract.normalizeAgents(await tool(TOOLS.agentsList), clock.now()).find((agent) => agent.agent === LLM);
    assert.deepEqual([edited.mode, edited.exceptions, edited.r6Disabled], ['strict', ['R4'], false]);
    // The switch, with who and since when; "learn again".
    clock.advance(1000);
    await tool(TOOLS.monitoringSet, args.monitoringSet(GIT, false));
    const off = contract.normalizeAgents(await tool(TOOLS.agentsList), clock.now()).find((agent) => agent.agent === GIT);
    assert.deepEqual([off.monitoringEnabled, off.offBy, off.offSince], [false, 'ana', clock.now()]);
    await tool(TOOLS.monitoringSet, args.monitoringSet(GIT, true));
    await tool(TOOLS.learnAgain, args.learnAgain(GIT));
    assert.equal(contract.normalizeAgents(await tool(TOOLS.agentsList), clock.now()).find((agent) => agent.agent === GIT).learning.state, 'learning');
});

test('programs: the normal list holds the fields the page reads and the page\'s remove works', async (t) => {
    const { core, tool, clock } = await setup(t);
    feedStream(core, clock);
    const payload = await tool(TOOLS.programsList, args.programsList(GIT));
    const programs = contract.normalizePrograms(payload);
    assert.equal(programs.length, payload.programs.length);
    assert.ok(programs.length >= 2);
    for (const entry of programs) assert.deepEqual([typeof entry.key, entry.name.length > 0, entry.exePath.length > 0, typeof entry.firstSeenAt], ['string', true, true, 'number']);
    await tool(TOOLS.programRemove, args.programRemove(GIT, programs[0].key));
    assert.equal(contract.normalizePrograms(await tool(TOOLS.programsList, args.programsList(GIT))).length, programs.length - 1);
});

test('settings: the page\'s whole form saved unchanged changes nothing, the model list comes from its own tool, and private-home choices are per agent', async (t) => {
    const { core, tool, clock, schemas } = await setup(t);
    feedStream(core, clock);
    const payload = await tool(TOOLS.settingsGet);
    assert.equal('models' in payload.settings.ai, false, 'reading the settings never waits for discovery');
    const settings = contract.normalizeSettings(payload);
    assert.deepEqual([settings.aiModel, settings.aiDailyBudget, settings.learningWindowHours, settings.knownBad], ['', 200, 24, []]);
    assert.equal('recipients' in settings || 'emailEnabled' in settings || 'summaryHourUtc' in settings, false, 'the page reads no e-mail settings');
    assert.equal('email' in contract.settingsPatch(settings), false, 'and sends none');
    assert.deepEqual(Object.keys(settings.retention).sort(), ['auditDays', 'countersDays', 'evidenceDays', 'findingsDays', 'gapsDays', 'recordsDays']);
    // Saving what the form shows, unedited, is a no-op for the monitor.
    const saved = await tool(TOOLS.settingsUpdate, contract.settingsPatch(settings));
    assert.deepEqual(saved.changed, []);
    assert.deepEqual(contract.normalizeSettings(saved), settings);
    // The model list is asked for by the Settings tab; the page keeps the chosen model among the choices.
    const robots = contract.normalizeAiCatalog(await tool(TOOLS.aiModelsList));
    assert.deepEqual(robots.robots, [{ id: 'robot-123', name: 'Ada', codingAgents: ['claude', 'pi'] }]);
    const models = contract.normalizeAiCatalog(await tool(TOOLS.aiModelsList, { robotId: 'robot-123', codingAgent: 'claude' }));
    assert.deepEqual(models.models, [{ id: MODEL, label: 'Sonnet' }]);
    const withModel = await tool(TOOLS.settingsUpdate, contract.settingsPatch({ ...settings, aiRobotId: 'robot-123', aiCodingAgent: 'claude', aiModel: MODEL }, {}, settings));
    assert.deepEqual(withModel.changed.sort(), ['ai']);
    const reread = contract.normalizeSettings(await tool(TOOLS.settingsGet));
    assert.deepEqual([reread.aiRobotId, reread.aiCodingAgent, reread.aiModel], ['robot-123', 'claude', MODEL]);
    // A five-minute learning window, edited on the page, reaches the monitor and comes back.
    const current = contract.normalizeSettings(await tool(TOOLS.settingsGet));
    const edited = await tool(TOOLS.settingsUpdate, contract.settingsPatch({ ...current, learningWindowHours: 1 / 60 }));
    assert.deepEqual(edited.changed.sort(), ['learningWindowHours']);
    const after = (await tool(TOOLS.settingsGet)).settings;
    assert.equal('email' in after, false, 'the settings answer has no e-mail group');
    assert.equal(after.learningWindowHours, 1 / 60, 'one minute');
    // E-mail settings are refused with a clear bad_request, both by the tool's schema and by the monitor.
    for (const email of [{ recipients: ['three@example.org'] }, { enabled: false }, {}]) {
        assert.ok(violations(schemas.get(TOOLS.settingsUpdate), { email }).length > 0, 'the Router refuses it by the tool\'s schema');
        await assert.rejects(core.dispatch({ op: TOOLS.settingsUpdate, args: { email }, actor: admin }), { code: 'bad_request', message: /e-mail/i });
    }
    // Private-home scanning is chosen per agent; the page sends only the agents it changed, and the others keep theirs.
    await tool(TOOLS.settingsUpdate, contract.settingsPatch(reread, { [GIT]: true }));
    await tool(TOOLS.settingsUpdate, contract.settingsPatch(reread, { [LLM]: true }));
    const scan = contract.normalizeAgents(await tool(TOOLS.agentsList), clock.now()).filter((agent) => agent.scanPrivateHome).map((agent) => agent.agent).sort();
    assert.deepEqual(scan, [GIT, LLM]);
    // Refusals reach the page as errors, not as answers: a model absent from the catalog.
    await assert.rejects(tool(TOOLS.settingsUpdate, contract.settingsPatch({ ...reread, aiModel: 'plain' })), { code: 'invalid_settings' });
});

test('disjoint settings edits preserve another administrator’s changes', async (t) => {
    const { tool } = await setup(t);
    const original = contract.normalizeSettings(await tool(TOOLS.settingsGet));
    const fingerprint = 'a'.repeat(64);
    await tool(TOOLS.settingsUpdate, contract.settingsPatch({ ...original, knownBad: [fingerprint] }, {}, original));
    const updated = { ...original, retention: { ...original.retention, auditDays: original.retention.auditDays + 1 } };
    await tool(TOOLS.settingsUpdate, contract.settingsPatch(updated, {}, original));
    const result = contract.normalizeSettings(await tool(TOOLS.settingsGet));
    assert.deepEqual(result.knownBad, [fingerprint]);
    assert.equal(result.retention.auditDays, updated.retention.auditDays);
});

test('policy feedback distinguishes saved configuration from Router acknowledgement', () => {
    for (const state of ['pending', 'error']) {
        assert.match(contract.policySaveMessage({ state }, 'Monitoring switched on.'), /saved.*not acknowledged/i);
        assert.match(contract.policySaveMessage({ state }, 'Settings saved.'), /saved.*not acknowledged/i);
    }
    assert.equal(contract.policySaveMessage({ state: 'sent' }, 'Monitoring switched on.'), 'Monitoring switched on.');
    assert.equal(contract.policySaveMessage({ state: 'sent' }, 'Settings saved.'), 'Settings saved.');
});

test('health conditions include policy and dropped late fingerprint warnings', () => {
    const status = contract.normalizeStatus({ status: { stream: { connected: true, ageMs: 0 }, banners: [{ code: 'policy-not-applied' }, { code: 'late-answers-dropped' }] } });
    const conditions = healthConditions(status, { now: 1, fetchedAt: 1 });
    assert.deepEqual(conditions.map(({ id, level }) => [id, level]), [['policy-not-applied', 'error'], ['late-answers-dropped', 'warn']]);
});

test('findings tool accepts an ID cursor in severity order', async (t) => {
    const { core, tool } = await setup(t);
    const add = (key, severity, at) => core.store.upsertFinding({ agent: GIT, rule: 'R1', key, severity, title: 'T', at }).id;
    const high = add('high', 'high', 1);
    const medium = add('medium', 'medium', 2);
    const first = await tool(TOOLS.findingsList, { limit: 1 });
    const second = await tool(TOOLS.findingsList, { limit: 1, before: first.findings[0].id });
    assert.equal(first.findings[0].id, high);
    assert.equal(second.findings[0].id, medium);
    assert.equal((await tool(TOOLS.findingsList, { limit: 1, before: medium })).count, 0);
});

test('monitoring and private-home actions show pending and acknowledged policy results', async () => {
    for (const state of ['pending', 'error', 'sent']) {
        const messages = [];
        const callMonitor = async () => ({ policy: { state } });
        const agents = new SecurityMonitorAgents({}, { callMonitor, setStatus: (value) => messages.push(value) });
        agents.render = () => {};
        agents.load = async () => {};
        await agents.setMonitoring({ agent: GIT }, true);
        assert.match(messages.pop(), state === 'sent' ? /switched on/i : /saved.*not acknowledged/i);

        const settings = new SecurityMonitorSettings({}, { callMonitor, setStatus: (value) => messages.push(value) });
        settings.settings = { aiModel: '', learningWindowHours: 24, retention: {}, knownBad: [] };
        settings.read = () => settings.settings;
        settings.privateHomeChanges = () => ({ [GIT]: true });
        settings.load = async () => {};
        settings.showMessage = (value) => messages.push(value);
        await settings.submit();
        assert.match(messages.pop(), state === 'sent' ? /^Settings saved\.$/ : /saved.*not acknowledged/i);
    }
});

test('the tools that are not on the page answer in the shape their callers expect', async (t) => {
    const { core, tool, clock } = await setup(t);
    feedStream(core, clock);
    const audit = (await tool('security_monitor_audit_list', {})).entries;
    assert.ok(Array.isArray(audit));
    await assert.rejects(core.dispatch({ op: 'security_monitor_notify_status', args: {}, actor: admin }), { code: 'unknown_operation' }, 'the notifier\'s tool is not registered');
    const [finding] = (await tool(TOOLS.findingsList, args.findingsList('open'))).findings;
    const opinion = await tool('security_monitor_ai_opinion_request', { id: finding.id });
    assert.deepEqual([opinion.ok, opinion.unavailable], [false, 'no-model'], 'off until a model is selected');
    await assert.rejects(tool('security_monitor_evidence_delete', {}), { code: 'bad_request' });
    await assert.rejects(tool('security_monitor_evidence_delete', { findingId: finding.id }), { code: 'not_found' }, 'no copy is held for this finding');
});

test('programs: the page pages through the list with limit and offset and reads the total; Ploinky\'s own list is served the same way', async (t) => {
    const { core, tool, clock } = await setup(t);
    feedStream(core, clock);
    const first = await tool(TOOLS.programsList, args.programsList(GIT, { limit: 1, offset: 0 }));
    assert.equal(first.programs.length, 1);
    assert.ok(contract.programsTotal(first) >= 2, 'the total is the whole list, not the page');
    const second = await tool(TOOLS.programsList, args.programsList(GIT, { limit: 1, offset: 1 }));
    assert.notEqual(second.programs[0].key, first.programs[0].key);
    assert.equal(contract.programsTotal(second), contract.programsTotal(first));
    const ploinky = await tool(TOOLS.programsList, args.programsList('ploinky', { limit: 200, offset: 0 }));
    assert.equal(ploinky.agent, 'ploinky');
    assert.equal(typeof contract.programsTotal(ploinky), 'number');
});

test('agents: Ploinky\'s exceptions and "learn again" are saved the way the page sends them, and a mode is not sent for it', async (t) => {
    const { core, tool, clock } = await setup(t);
    feedStream(core, clock);
    const sent = args.modeSet('ploinky', undefined, ['R4']);
    assert.deepEqual(sent, { agent: 'ploinky', exceptions: ['R4'], r6Enabled: true });
    await tool(TOOLS.modeSet, sent);
    await tool(TOOLS.learnAgain, args.learnAgain('ploinky'));
    const ploinky = contract.normalizeAgents(await tool(TOOLS.agentsList), clock.now()).find((agent) => agent.isPloinky);
    assert.deepEqual([ploinky.exceptions, ploinky.learning.state], [['R4'], 'learning']);
    await assert.rejects(tool(TOOLS.monitoringSet, args.monitoringSet('ploinky', false)), { code: 'no_switch' });
});

test('settings: the page\'s retention bound is the monitor\'s: 3650 days is accepted, 3651 is refused naming the field', async (t) => {
    const { tool } = await setup(t);
    assert.equal(RETENTION_MAX_DAYS, 3650);
    await tool(TOOLS.settingsUpdate, { retention: { auditDays: RETENTION_MAX_DAYS } });
    await assert.rejects(tool(TOOLS.settingsUpdate, { retention: { auditDays: RETENTION_MAX_DAYS + 1 } }), (error) => error.code === 'invalid_settings' && /retention\.auditDays/.test(error.message));
});
