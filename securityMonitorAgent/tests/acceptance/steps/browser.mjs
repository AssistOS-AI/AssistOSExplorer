// B0 and B1: the data and the check around the Playwright spec tests/smoke/specs/99-security-monitor-admin.spec.mjs.
//   B0  plants the programs whose findings the browser test needs and writes browser-setup.json into the run folder
//   B1  after the spec: the agent that the spec disabled is gone, and it is brought back
import fs from 'node:fs';
import path from 'node:path';

import { until } from '../lib/util.mjs';
import { aboutPath, tagOf } from './common.mjs';

const HTML_ONE = '<script>window.__xss=1</script>';
const HTML_TWO = '<img src=x onerror=window.__xss=1>';

export async function B0(ctx, { world, admin, box, ploinky }) {
    const session = await admin();
    const ref = world.ref('plainAgent');
    const t = tagOf(ctx, 'b0');
    const plain = await world.container('plainAgent');
    const staleFile = `/tmp/secmon-${t}-stale`;
    await world.plantSleep(plain, staleFile, 3000);
    const stale = await world.waitFinding(session, aboutPath('R2', ref, staleFile), { timeoutMs: 40_000, label: 'the finding about the first instance' });
    const idBefore = (await box.inspectContainer(plain)).Id;
    await ploinky.run(['restart', 'plainAgent']);
    world.forget('plainAgent');
    const plain2 = await until('the replaced container', async () => {
        world.forget('plainAgent');
        try { const name = await world.container('plainAgent'); return (await box.inspectContainer(name)).Id !== idBefore ? name : null; } catch { return null; }
    }, { timeoutMs: 240_000, everyMs: 3000 });
    const currentFile = `/tmp/secmon-${t}-current`;
    await world.plantSleep(plain2, currentFile, 3000);
    const current = await world.waitFinding(session, aboutPath('R2', ref, currentFile), { timeoutMs: 40_000, label: 'the finding about the second instance' });
    const htmlFile = `/tmp/secmon-${t}-html`;
    await world.plantUnique(plain2, htmlFile, `${t}html`, { source: '/bin/sh', argv: ['-c', 'sleep 3000; :', 'sh', HTML_ONE, HTML_TWO] });
    const html = await world.waitFinding(session, aboutPath('R2', ref, htmlFile), { timeoutMs: 40_000, label: 'the finding with markup in its command line' });
    const protectedIds = {};
    const targets = [
        ['explorer', 'AchillesIDE/explorer', () => box.findContainer('AchillesIDE', 'explorer')],
        ['userPersisto', 'AchillesIDE/userPersistoAgent', () => box.findContainer('AchillesIDE', 'userPersistoAgent')],
        ['monitor', 'AchillesIDE/securityMonitorAgent', () => world.monitorContainer()],
    ];
    for (const [key, agent, find] of targets) {
        const file = `/tmp/secmon-${t}-prot${key}`;
        await world.plantSleep(await find(), file, 3000);
        protectedIds[key] = (await world.waitFinding(session, aboutPath('R2', agent, file), { timeoutMs: 40_000, label: `the finding of ${agent}` })).id;
    }
    const ploinkyFile = await box.boxPlantSleep(`${t}ploinky`, 3000);
    protectedIds.ploinky = (await world.waitFinding(session, aboutPath('R2', 'ploinky', ploinkyFile), { timeoutMs: 40_000, label: 'the finding of Ploinky\'s own program' })).id;
    const setup = {
        runId: ctx.config.runId, agentRef: ref, staleFindingId: stale.id, currentFindingId: current.id, htmlFindingId: html.id,
        protectedFindingIds: protectedIds, htmlStrings: [HTML_ONE, HTML_TWO],
        staleOwner: { container: stale.owner?.container, instance: stale.owner?.instance, enableGeneration: stale.owner?.enableGeneration },
        currentOwner: { container: current.owner?.container, instance: current.owner?.instance, enableGeneration: current.owner?.enableGeneration },
    };
    const file = path.join(ctx.config.runDir, 'browser-setup.json');
    fs.writeFileSync(file, `${JSON.stringify(setup, null, 2)}\n`, { mode: 0o600 });
    ctx.writeJson('browser-setup', setup);
    await ctx.check('the two findings of the stop test are about different instances of the same agent', () => {
        if (stale.owner?.instance === current.owner?.instance || stale.owner?.container === current.owner?.container) return `the owners are the same: ${JSON.stringify(setup.staleOwner)} ${JSON.stringify(setup.currentOwner)}`;
    });
    await ctx.check('the status counts the open High findings that the account-menu indicator shows (openFindings.high equals the open High findings of the list)', async () => {
        const status = await world.status(session);
        const listed = (await world.findings(session, 'open')).filter((f) => f.severity === 'high').length;
        if (!(status.openFindings?.high >= 1) || status.openFindings.high !== listed) return `status ${JSON.stringify(status.openFindings)}, list ${listed}`;
        setup.openHigh = status.openFindings.high;
        fs.writeFileSync(file, `${JSON.stringify(setup, null, 2)}\n`, { mode: 0o600 });
    });
    ctx.info('browser setup written', `export SMOKE_SECURITY_MONITOR_SETUP=${file}`);
}

export async function B1(ctx, { world, ploinky, box }) {
    const repo = ctx.config.fixtureRepo;
    await ctx.check('[5] the agent the browser test disabled is no longer running', async () => {
        const names = await box.listContainers();
        if (names.some((name) => name.startsWith(`ploinky_${repo}_plainAgent`))) return 'the fixture agent still runs: the stop button did not stop it';
    });
    await ploinky.run(['enable', 'agent', world.ref('plainAgent')]);
    world.forget('plainAgent');
    ctx.info('plainAgent', 'enabled again for the steps that follow');
}
