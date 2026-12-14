// Offline test of the two allow-lists that keep this material from touching anything it did not create: the Ploinky command list
// (lib/ploinky.mjs) and the container list of lib/box.mjs. Pure: it builds both objects, calls no program and starts no container.
import assert from 'node:assert/strict';
import test from 'node:test';

import { createBox } from './box.mjs';
import { filterFixtureContainers, fixtureContainerNames } from './fixture-names.mjs';
import { createPloinky } from './ploinky.mjs';
import { correlateFixtureInventory } from './fixture-inventory.mjs';
import crypto from 'node:crypto';

const config = {
    box: 'ploinky-box-secmon-acceptance-r1-0123456789ab', workspace: '/Users/example/work/secmon-acceptance-r1', baseUrl: 'http://localhost:18091',
    fixtureRepo: 'secmonFixture', ploinkyBin: '/usr/local/bin/ploinky', runId: 'r1',
};
const ploinky = createPloinky(config);
const box = createBox(config);

test('Ploinky: only the fixture agents may be enabled, restarted or disabled', () => {
    for (const ok of [['enable', 'agent', 'secmonFixture/strictAgent'], ['enable', 'agent', 'secmonFixture/grantAgent', 'global'], ['restart', 'plainAgent'],
        ['disable', 'agent', fixtureContainerNames({ repo: config.fixtureRepo, workspace: config.workspace, agents: ['plainAgent'] })[0]], ['status'],
        ['install', 'repo', 'file:///Users/example/work/secmon-acceptance-r1/secmonFixture', 'secmonFixture'], ['uninstall', 'repo', 'secmonFixture']]) assert.doesNotThrow(() => ploinky.validate(ok), ok.join(' '));
    for (const bad of [['restart', 'securityMonitorAgent'], ['restart', 'explorer'], ['enable', 'agent', 'AchillesIDE/securityMonitorAgent'],
        ['enable', 'agent', 'secmonFixture/otherAgent'], ['disable', 'agent', 'ploinky_AchillesIDE_securityMonitorAgent_abc123'],
        ['disable', 'agent', 'ploinky_AchillesIDE_explorer'], ['disable', 'repo', 'secmonFixture'], ['stop'], ['destroy'], ['shutdown'], ['clean'],
        ['start', 'explorer'], ['restart'], ['restart', 'plainAgent', 'extra'], ['enable', 'agent', 'secmonFixture/strictAgent', 'global', 'x'],
        ['disable', 'agent', 'ploinky_secmonFixture_plainAgent_abc; rm -rf /'],
        ['install', 'repo', 'secmonFixture', 'file:///Users/example/work/secmon-acceptance-r1/secmonFixture'], ['install', 'repo', 'file:///Users/example/work/secmon-acceptance-r1/secmonFixture'],
        ['install', 'repo', 'file:///Users/example/work/secmon-acceptance-r1/secmonFixture', 'other'], ['install', 'repo', 'https://github.com/AssistOS-AI/AssistOSExplorer.git', 'secmonFixture'],
        ['install', 'repo', 'file:///Users/example/work/secmon-acceptance-r1/secmonFixture', 'secmonFixture', '--branch', 'x'], ['install', 'repo', 'file:///Users/example/work/file-parser/secmonFixture', 'secmonFixture'],
        ['uninstall', 'repo', 'AchillesIDE'], ['uninstall', 'repo', 'secmonFixtureX'], ['uninstall', 'secmonFixture'], ['remove', 'repo', 'secmonFixture'], ['uninstall', 'repo', 'secmonFixture', 'extra']]) assert.throws(() => ploinky.validate(bad), /REFUSED/, bad.join(' '));
});

test('Box: only the fixture containers, the monitor, RoboWork, Explorer and UserPersisto may be entered', () => {
    for (const ok of ['ploinky_secmonFixture_strictAgent_ab12', 'ploinky_secmonFixture_grantAgent', 'ploinky_AchillesIDE_securityMonitorAgent_ab12',
        'ploinky_AchillesIDE_roboWorkAgent_ab12', 'ploinky_AchillesIDE_explorer_ab12', 'ploinky_AchillesIDE_userPersistoAgent_ab12']) assert.equal(box.execAllowed(ok), true, ok);
    for (const bad of ['ploinky_AchillesIDE_dpuAgent_ab12', 'ploinky_AchillesIDE_gitAgent_ab12', 'ploinky_secmonFixtureX_a_b', 'ploinky_AchillesIDE_securityMonitorAgentX',
        'ploinky-box-file-parser-ccefd59995ab', 'ploinky_deep-proof_deep-proof-agent_ab12', '']) assert.equal(box.execAllowed(bad), false, bad);
});

test('Box: a protected Box cannot even be constructed', () => {
    assert.throws(() => createBox({ ...config, box: 'ploinky-box-file-parser-ccefd59995ab' }), /REFUSED/);
    assert.throws(() => createBox({ ...config, workspace: '/Users/danielsava/work/file-parser' }), /REFUSED/);
});

test('Teardown: only the exact Ploinky names of the fixture agents in this workspace are listed', () => {
    const options = { repo: 'secmonFixture', workspace: '/Users/danielsava/work/testExplorerFresh', agents: ['strictAgent', 'plainAgent', 'grantAgent'] };
    const real = 'ploinky_secmonFixture_plainAgent_testExplorerFresh_d8f88a10';
    assert.equal(fixtureContainerNames(options)[1], real, 'the hash and the folder name are derived the way Ploinky derives them');
    const own = fixtureContainerNames(options);
    assert.deepEqual([...new Set(filterFixtureContainers([...own, real], options))].sort(), [...own].sort());
    for (const near of ['ploinky_secmonFixture_plainAgent_testExplorerFresh_d8f88a11', 'ploinky_secmonFixture_plainAgent_otherWorkspace_d8f88a10', 'ploinky_secmonFixtureX_plainAgent_testExplorerFresh_d8f88a10',
        'ploinky_secmonFixture_otherAgent_testExplorerFresh_d8f88a10', 'ploinky_secmonFixture_plainAgent_testExplorerFresh_d8f88a10_x', 'xploinky_secmonFixture_plainAgent_testExplorerFresh_d8f88a10',
        'ploinky_AchillesIDE_explorer_testExplorerFresh_d8f88a10', 'ploinky_secmonFixture_plainAgent', 'ploinky_secmonFixture_plainAgent_testExplorerFresh_d8f88a10;rm']) {
        assert.deepEqual(filterFixtureContainers([near], options), [], near);
    }
});

test('A29 accepts only canonical fixture replacement names, including the long real name', () => {
    const cfg = { ...config, workspace: '/Users/danielsava/work/testExplorerFresh' };
    const allowed = createPloinky(cfg);
    const base = fixtureContainerNames({ repo: cfg.fixtureRepo, workspace: cfg.workspace, agents: ['plainAgent'] })[0];
    const physical = `${base}__candidate_ad1f68b1b767`;
    assert.doesNotThrow(() => allowed.validate(['disable', 'agent', physical]));
    for (const bad of [`${base}__candidate_AD1F68B1B767`, `${base}__candidate_ad1f68b1b767_more`, `${base}__candidate_123`, `${base}_other`]) {
        assert.throws(() => allowed.validate(['disable', 'agent', bad]), /REFUSED/);
    }
});


test('fixture inventory requires exact record and physical identity, including candidate instance hash', () => {
    const options = { repo: config.fixtureRepo, workspace: config.workspace, agents: ['plainAgent', 'strictAgent', 'grantAgent'] };
    const base = fixtureContainerNames({ ...options, agents: ['plainAgent'] })[0];
    const instanceId = 'instance-1';
    const key = `${base}__candidate_${crypto.createHash('sha256').update(instanceId).digest('hex').slice(0, 12)}`;
    const record = { type: 'agent', repoName: options.repo, agentName: 'plainAgent', instanceId, enableGeneration: 'gen-1', containerId: 'a'.repeat(64) };
    const physical = [{ Name: key, Id: record.containerId }];
    assert.equal(correlateFixtureInventory({ [key]: record }, physical, options)[0].key, key);
    for (const [registry, actual] of [
        [{ [key]: { ...record, instanceId: 'other' } }, physical],
        [{ [key]: { ...record, alias: 'other' } }, physical],
        [{ [key]: { ...record, canaryOf: null } }, physical],
        [{ [key]: record }, [{ Name: key, Id: 'b'.repeat(64) }]],
        [{ [key]: record }, [...physical, { Name: `${base}_unknown`, Id: 'c'.repeat(64) }]],
        [{ [key]: record, extra: { ...record, alias: 'alias' } }, physical],
        [{}, physical],
    ]) assert.throws(() => correlateFixtureInventory(registry, actual, options));
});

test('A29 diagnostics distinguish complete multipart snapshots and tracked exits', async () => {
    const { a29StreamDiagnostic } = await import('../steps/switch.mjs');
    const id = { pid: 7, start: 8, gen: 9 };
    const rows = [
        { t: 'snapshot', e: 'e', s: 10, asOf: 9, part: 1, parts: 2, programs: [{ ...id, exe: { path: '/tmp/long' } }] },
        { t: 'snapshot', e: 'e', s: 11, asOf: 9, part: 2, parts: 2, programs: [] },
        { t: 'exited', e: 'e', s: 12, id },
        { t: 'snapshot', e: 'e', s: 20, asOf: 19, part: 2, parts: 2, programs: [] },
    ];
    const result = a29StreamDiagnostic(rows, '/tmp/long');
    assert.equal(result.snapshots[0].complete, true); assert.deepEqual(result.snapshots[0].long, [id]);
    assert.equal(result.snapshots[1].complete, false); assert.deepEqual(result.events.map((event) => event.type), ['exited']);
});
