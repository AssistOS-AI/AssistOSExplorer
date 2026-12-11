// B0 and B1: the data and the check around the Playwright spec tests/smoke/specs/99-security-monitor-admin.spec.mjs.
//   B0  plants the programs whose findings the browser test needs and writes browser-setup.json into the run folder
//   B1  after the spec: the agent that the spec disabled is gone, and it is brought back
import fs from 'node:fs';
import path from 'node:path';

import { ploinkyRowVerdict } from '../lib/checks.mjs';
import { until } from '../lib/util.mjs';
import { aboutPath, findProgram, programsOf, tagOf, wouldBeMasked } from './common.mjs';

const HTML_ONE = '<script>window.__xss=1</script>';
const HTML_TWO = '<img src=x onerror=window.__xss=1>';

export async function B0(ctx, { world, admin, box, ploinky }) {
    const session = await admin();
    const ref = world.ref('plainAgent');
    const t = tagOf(ctx, 'b0');
    // Every path this step looks up by name is short and lower case after the tag, and is checked against the Router's masking rule
    // before anything is planted: a masked path (`/tmp/***`) would make the finding impossible to find.
    const names = { stale: `/tmp/secmon-${t}-stale`, current: `/tmp/secmon-${t}-current`, html: `/tmp/secmon-${t}-html`, explorer: `/tmp/secmon-${t}-pexp`, userPersisto: `/tmp/secmon-${t}-pusr`, monitor: `/tmp/secmon-${t}-pmon`, ploinky: box.outsideCanaryPath('b0p').replace(/\.txt$/, '') };
    const masked = wouldBeMasked(Object.values(names));
    if (masked.length) throw new Error(`B0: planned paths the Router would mask: ${masked.join('; ')}`);
    const plain = await world.container('plainAgent');
    const staleFile = names.stale;
    await world.plantSleep(plain, staleFile, 3000);
    const stale = await world.waitFinding(session, aboutPath('R2', ref, staleFile), { timeoutMs: 40_000, label: 'the finding about the first instance' });
    const idBefore = (await box.inspectContainer(plain)).Id;
    // `ploinky restart` keeps the instance and the enable generation, so the "stale" finding would be about the current owner. Disable and
    // enable give a new container, instance and enable generation.
    await ploinky.run(['disable', 'agent', plain]);
    world.forget('plainAgent');
    await ploinky.run(['enable', 'agent', ref]);
    world.forget('plainAgent');
    const plain2 = await until('the replaced container', async () => {
        world.forget('plainAgent');
        try { const name = await world.container('plainAgent'); return (await box.inspectContainer(name)).Id !== idBefore ? name : null; } catch { return null; }
    }, { timeoutMs: 240_000, everyMs: 3000 });
    const currentFile = names.current;
    await world.plantSleep(plain2, currentFile, 3000);
    const current = await world.waitFinding(session, aboutPath('R2', ref, currentFile), { timeoutMs: 40_000, label: 'the finding about the second instance' });
    const htmlFile = names.html;
    await world.plantUnique(plain2, htmlFile, `${t}html`, { source: '/bin/sh', argv: ['-c', 'sleep 3000; :', 'sh', HTML_ONE, HTML_TWO] });
    const html = await world.waitFinding(session, aboutPath('R2', ref, htmlFile), { timeoutMs: 40_000, label: 'the finding with markup in its command line' });
    const protectedIds = {};
    const targets = [
        ['explorer', 'AchillesIDE/explorer', () => box.findContainer('AchillesIDE', 'explorer')],
        ['userPersisto', 'AchillesIDE/userPersistoAgent', () => box.findContainer('AchillesIDE', 'userPersistoAgent')],
        ['monitor', 'AchillesIDE/securityMonitorAgent', () => world.monitorContainer()],
    ];
    for (const [key, agent, find] of targets) {
        const file = names[key];
        await world.plantSleep(await find(), file, 3000);
        protectedIds[key] = (await world.waitFinding(session, aboutPath('R2', agent, file), { timeoutMs: 40_000, label: `the finding of ${agent}` })).id;
    }
    // Ploinky's own row. The program is planted INSIDE an open observation, so the stream says what the Router published, and the failure
    // message says which link is missing. The deployed Router publishes Box-exec'd processes as owner "ploinky", origin "exec": the
    // program must be in the stream with that owner and an R2 finding must follow; any other outcome FAILS B0 (no tolerance).
    const ploinkyFile = names.ploinky;
    const watched = await world.observe(45, async () => { await box.boxPlantSleep('b0p', 3000); });
    ctx.writeJson('ploinky-sighting', { path: ploinkyFile, sightings: programsOf(watched.records).filter((p) => p.exe?.path === ploinkyFile).map((p) => ({ pid: p.pid, owner: p.owner?.kind, origin: p.origin })) });
    const sighted = findProgram(watched.records, (p) => p.exe?.path === ploinkyFile);
    let found = null;
    if (sighted?.owner?.kind === 'ploinky') {
        try { found = await world.waitFinding(session, aboutPath('R2', 'ploinky', ploinkyFile), { timeoutMs: 40_000, label: 'the finding of Ploinky\'s own program' }); } catch { found = null; }
    }
    const verdict = ploinkyRowVerdict({ sighted, finding: found, file: ploinkyFile });
    ctx.record(verdict.status, 'the finding of Ploinky\'s own program', verdict.detail);
    if (found) protectedIds.ploinky = found.id;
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
    // B1 follows the browser spec, which needs the setup file that B0 wrote. Without it B0 did not run (or its run folder is another),
    // and nothing here can say whether the spec ran: that is NOT_RUN with the reason, never a pass or a failure.
    if (!fs.existsSync(path.join(ctx.config.runDir, 'browser-setup.json'))) {
        ctx.notRun('B1', `${path.join(ctx.config.runDir, 'browser-setup.json')} is absent: B0 did not run in this run folder, so the browser spec had no setup and B1 has nothing to follow up`);
        return;
    }
    await ctx.check('[5] the agent the browser test disabled is no longer running', async () => {
        const names = await box.listContainers();
        if (names.some((name) => name.startsWith(`ploinky_${repo}_plainAgent`))) return 'the fixture agent still runs: the stop button did not stop it';
    });
    await ploinky.run(['enable', 'agent', world.ref('plainAgent')]);
    world.forget('plainAgent');
    ctx.info('plainAgent', 'enabled again for the steps that follow');
}
