// Offline test of the two allow-lists that keep this material from touching anything it did not create: the Ploinky command list
// (lib/ploinky.mjs) and the container list of lib/box.mjs. Pure: it builds both objects, calls no program and starts no container.
import assert from 'node:assert/strict';
import test from 'node:test';

import { createBox } from './box.mjs';
import { createPloinky } from './ploinky.mjs';

const config = {
    box: 'ploinky-box-secmon-acceptance-r1-0123456789ab', workspace: '/Users/example/work/secmon-acceptance-r1', baseUrl: 'http://localhost:18091',
    fixtureRepo: 'secmonFixture', ploinkyBin: '/usr/local/bin/ploinky', runId: 'r1',
};
const ploinky = createPloinky(config);
const box = createBox(config);

test('Ploinky: only the fixture agents may be enabled, restarted or disabled', () => {
    for (const ok of [['enable', 'agent', 'secmonFixture/strictAgent'], ['enable', 'agent', 'secmonFixture/grantAgent', 'global'], ['restart', 'plainAgent'],
        ['disable', 'agent', 'ploinky_secmonFixture_plainAgent_abc123'], ['status'],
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
