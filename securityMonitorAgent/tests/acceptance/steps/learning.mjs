// The preparation steps (P0 settings, P1 learning plants, P2 learned) and A3, A13, A15, A17, A18, A34, A35: what the monitor
// does with the normal list, the modes and the learning windows, against real agents.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { knownSleep } from '../lib/a14-verdict.mjs';
import { cleanToolsVerdict, toolsVerdict, freshMarkerFinding, quickRecordCoverage, repeatUntilSighted } from '../lib/checks.mjs';
import { sleep, until } from '../lib/util.mjs';
import { p2Minutes, renewP2, selectP2Fleet } from '../lib/p2-learning.mjs';
import { countsOf, findProgram, programsOf, requireScanner, tagOf, touchedSince } from './common.mjs';

const learningState = async (session, ref) => (await session.tool('security_monitor_agents_list', {})).agents.find((row) => row.agent === ref)?.learning;

async function requireLearned(ctx, session, refs) {
    for (const ref of refs) {
        const learning = await learningState(session, ref);
        if (!learning || learning.state === 'learning') {
            ctx.notRun(ctx.stepId, `${ref} is still in its learning window or unknown to the monitor; run the steps P0, P1 and P2 first`);
            return false;
        }
    }
    return true;
}

// P0: settings that every later step relies on. New agents get a learning window of five minutes instead of 24 hours.
export async function P0(ctx, { world, admin }) {
    const session = await admin();
    await ctx.check('the learning window for agents first seen from now on is five minutes, and AI is off', async () => {
        await session.tool('security_monitor_settings_update', {
            learningWindowHours: 5 / 60,
            ai: { model: '' }, // an empty string turns the AI off (the tool schema takes a string only)
        });
        const settings = (await session.tool('security_monitor_settings_get', {})).settings;
        ctx.writeJson('settings-after-p0', settings);
        if (Math.abs(settings.learningWindowHours - 5 / 60) > 1e-9) return `learningWindowHours is ${settings.learningWindowHours}`;
        if (settings.ai.model !== null) return `the AI model is ${settings.ai.model}`;
    });
}

// P1: while the test agents are still learning, run what later steps need on the normal list: the first version of the script
// that A22 rewrites, and one ordinary quick tool.
export async function P1(ctx, { world, admin }) {
    const session = await admin();
    const ref = world.ref('strictAgent');
    const learning = await learningState(session, ref);
    if (!learning || learning.state !== 'learning') { ctx.notRun('P1', `${ref} is not in a learning window (${learning?.state ?? 'unknown'}); P1 must run right after the fixture agents were enabled`); return; }
    const strict = await world.container('strictAgent');
    const file = `/tmp/secmon-${tagOf(ctx, 'a22')}.js`;
    await world.writeFile(strict, file, 'setInterval(() => {}, 1e6); // AAAA\n');
    await world.runDetached(strict, ['node', file]);
    await world.trigger('strictAgent', `p1-quick`, { case: 'quick-script', name: 'p1quick' });
    const sleepPath = (await world.box.execInOk(strict, ['readlink', '-f', '/bin/sleep'])).trim();
    const sha = await world.sha256In(strict, '/bin/sleep');
    const marker = tagOf(ctx, 'p1loops');
    const observation = await world.observe(18, () => world.trigger('strictAgent', marker, { case: 'sleep-loops', name: marker, seconds: 8, baseline: true }));
    await ctx.check('version 1 of the A22 script is on the normal list of the strict agent', async () => {
        const known = (await session.tool('security_monitor_programs_list', { agent: ref, limit: 1000 })).programs.find((p) => p.scriptPath === file);
        if (!known) return `${file} is not on the normal list`;
    });
    await ctx.check('the fixture tree observed the unmodified sleep executable and learned its exact fingerprint', async () => {
        const observed = programsOf(observation.records).some(p => p.owner?.agent === ref && p.origin === 'tree'
            && p.exe?.path === sleepPath && p.exe?.fingerprint?.sha256 === sha
            && /(?:^|\s)(?:\/bin\/)?sleep\s+8(?:\s|$)/.test(p.cmd?.text || ''));
        const rows = (await session.tool('security_monitor_programs_list', { agent: ref, limit: 1000 })).programs;
        if (!observed) return 'the fixture tree did not publish the exact sleep fingerprint';
        if (!knownSleep(rows, sleepPath, sha)) return 'the exact sleep path and SHA-256 are not on the normal list';
    });
}

// P2 renews the currently running, observed fleet, then waits for that exact set to leave learning.
export async function P2(ctx, { world, admin }) {
    const session = await admin();
    const minutes = p2Minutes(process.env.SECMON_P2_MINUTES);
    const marketplace = await session.marketplaceAgents();
    const observation = await world.observe(10);
    const rows = (await session.tool('security_monitor_agents_list', {})).agents;
    const selected = selectP2Fleet(marketplace, observation, rows, world.config.fixtureRepo);
    const evidence = await renewP2(session, selected, minutes, { save: (value) => ctx.writeJson('p2-learning', value) });
    ctx.info('P2 learning mode', `${evidence.mode}: ${minutes} minutes; ${selected.length} observed agents`);
    await ctx.check('the selected running fleet left its learning window', () => evidence.after.length === selected.length && evidence.after.every((row) => row.learning.state === 'normal') || 'selected fleet did not settle');
}

export async function A3(ctx, { world, admin }) {
    const session = await admin();
    if (!await requireLearned(ctx, session, [world.ref('strictAgent')])) return;
    const minutes = Number(process.env.SECMON_A3_MINUTES || 30);
    const label = minutes === 30 ? '30 minutes' : `${minutes} minutes (REDUCED from 30)`;
    const before = await world.allFindings(session);
    const known = new Map(before.map((f) => [f.id, f.count]));
    const started = Date.now();
    let maxAge = 0;
    let disconnects = 0;
    while (Date.now() - started < minutes * 60_000) {
        const status = await world.status(session);
        if (status.stream?.connected !== true) disconnects += 1;
        maxAge = Math.max(maxAge, status.stream?.ageMs ?? Infinity);
        await sleep(5000);
    }
    const after = await world.allFindings(session);
    const changed = after.filter((f) => !known.has(f.id) || f.count > known.get(f.id));
    const safeText = (value) => String(value ?? '').replace(/[^a-zA-Z0-9_./-]/g, '?').slice(0, 100);
    ctx.writeJson('a3-summary', { minutes, maxAgeMs: maxAge, disconnects, findingsBefore: before.length, findingsAfter: after.length,
        changedTotal: changed.length, byRule: Object.fromEntries([...new Set(changed.map((f) => safeText(f.rule)))].map((rule) => [rule, changed.filter((f) => safeText(f.rule) === rule).length])), changed: changed.slice(0, 1000).map((f) => ({ id: f.id, rule: safeText(f.rule), agent: safeText(f.agent), severity: safeText(f.severity), beforeCount: known.get(f.id) ?? null, afterCount: f.count })) });
    await ctx.check(`[3] zero new findings and no repeat of an old one over ${label}`, () => {
        const fresh = after.filter((f) => !known.has(f.id));
        const repeated = after.filter((f) => known.has(f.id) && f.count > known.get(f.id));
        if (fresh.length || repeated.length) return `${fresh.length} new, ${repeated.length} repeated: ${[...fresh, ...repeated].map((f) => `${f.rule}/${f.agent}`).slice(0, 6).join(', ')}`;
    });
    await ctx.check(`[3] the last sample stays younger than 15 seconds throughout (a dead stream cannot pass); longest age ${maxAge} ms`, () => {
        if (!(maxAge < 15_000)) return `the last record was ${maxAge} ms old at its worst`;
        if (disconnects) return `the stream was disconnected at ${disconnects} of the samples`;
    });
}

export async function A13(ctx, { world, admin }) {
    const session = await admin();
    const robo = await world.roboWorkContainer();
    const ref = 'AchillesIDE/roboWorkAgent';
    if (!await requireLearned(ctx, session, [ref])) return;
    const t = tagOf(ctx, 'a13');
    const tool = `/root/secmon-${t}-tool`;
    const sha = await world.plantUnique(robo, tool, `${t}tool`, { source: '/bin/sleep', detached: false });
    await world.writeFile(robo, `/tmp/secmon-${t}.sh`, `#!/bin/sh\n${tool} 0.3\n`, '755');
    let seenRecord = null;
    for (let attempt = 0; attempt < 8 && !seenRecord; attempt += 1) {
        const watched = await world.observe(5, async () => {
            await sleep((attempt % 5) * 157);
            await world.runDetached(robo, ['sh', `/tmp/secmon-${t}.sh`]);
        });
        const seen = programsOf(watched.records).find((p) => p.owner?.agent === ref && (p.exe?.path === tool || p.exe?.fingerprint?.sha256 === sha));
        if (seen) seenRecord = watched.records.find((r) => r.e && Number.isSafeInteger(r.s) && (r.program ? [r.program] : r.programs || []).some((p) => p.pid === seen.pid && p.start === seen.start && p.gen === seen.gen));
    }
    await sleep(25_000);
    const absence = await ctx.check('[3, 4] the quick tool raises no finding', async () => {
        const findings = (await world.allFindings(session)).filter((f) => f.agent === ref && (f.program?.exe?.path === tool || f.program?.exe?.fingerprint?.sha256 === sha));
        if (findings.length) return `${findings.length} findings about the tool: ${findings.map((f) => f.rule).join(', ')}`;
        if (!seenRecord) return 'the quick tool was not seen in a numbered stream record after eight attempts';
    });
    if (absence.status === 'PASS') {
        await ctx.check('[3, 4] the monitor cursor covers the observed quick tool', async () => {
            const status = await world.status(session);
            return quickRecordCoverage(status, seenRecord, ref);
        });
        ctx.notRun('[3, 4] the quick tool event is directly retrieved', 'relaxed or exec programs are recorded as events, not added to the normal list; no supported administrator tool exposes those events');
    }
    await ctx.check('[3, 4] A1 still raises a finding in RoboWork', async () => {
        const file = `/tmp/secmon-${t}-sleep`;
        await world.plantSleep(robo, file, 120);
        await world.waitFinding(session, (f) => f.rule === 'R2' && f.agent === ref && f.program?.exe?.path === file, { timeoutMs: 30_000, label: 'the R2 finding in RoboWork' });
    });
}

export async function A15(ctx, { world, admin, box }) {
    const session = await admin();
    if (!await requireLearned(ctx, session, ['ploinky'])) return;
    const before = Date.now();
    const highBefore = (await world.status(session)).openFindings?.high;
    await box.boxExec(['sh', '-c', 'ls -la / >/dev/null; df -h >/dev/null; uname -a >/dev/null; sleep 3'], { timeoutMs: 30_000 });
    await sleep(45_000);
    await ctx.check('[3] no High finding and at most one Medium entry, and the open High count does not rise', async () => {
        const fresh = (await world.allFindings(session)).filter((f) => f.firstAt >= before && f.agent === 'ploinky');
        const high = fresh.filter((f) => f.severity === 'high');
        if (high.length) return `High findings: ${high.map((f) => f.rule).join(', ')}`;
        const medium = fresh.filter((f) => f.severity === 'medium');
        if (medium.length > 1) return `${medium.length} Medium entries`;
        const after = (await world.status(session)).openFindings?.high;
        if (typeof after === 'number' && typeof highBefore === 'number' && after > highBefore) return `the open High count rose from ${highBefore} to ${after}`;
    });
}

export async function A17(ctx, { world, admin }) {
    const session = await admin();
    const ref = world.ref('strictAgent');
    if (!await requireLearned(ctx, session, [ref])) return;
    const t = tagOf(ctx, 'a17');
    const strictName = `${t}strict`;
    const relaxedName = `${t}relaxed`;
    await world.trigger('strictAgent', `a17-${strictName}`, { case: 'new-program', name: strictName });
    await ctx.check('[3] strict mode: a Medium "new program" finding for a program that the agent\'s own start program launches', async () => {
        const finding = await world.waitFinding(session, (f) => f.rule === 'new-program' && f.agent === ref && String(f.program?.exe?.path || '').endsWith(strictName), { timeoutMs: 60_000, label: 'the new-program finding' });
        if (finding.severity !== 'medium') return `severity ${finding.severity}`;
    });
    await session.tool('security_monitor_agent_mode_set', { agent: ref, mode: 'relaxed' });
    try {
        await world.trigger('strictAgent', `a17-${relaxedName}`, { case: 'new-program', name: relaxedName });
        await sleep(30_000);
        await ctx.check('[3] relaxed mode: the new program is recorded and raises no finding', async () => {
            const hit = (await world.allFindings(session)).find((f) => f.agent === ref && String(f.program?.exe?.path || '').endsWith(relaxedName));
            if (hit) return `finding ${hit.rule} (${hit.severity}) in relaxed mode`;
        });
    } finally {
        await session.tool('security_monitor_agent_mode_set', { agent: ref, mode: 'strict' });
    }
}

export async function A18(ctx, { world, admin, ploinky, box }) {
    const session = await admin();
    const ref = world.ref('plainAgent');
    // A4 switches this fixture on again, starting a relearn window that can still be open after A16.
    if ((await learningState(session, ref))?.state === 'learning') {
        await world.ensureLearned(session, [ref], { minutes: 5 });
    }
    if (!await requireLearned(ctx, session, [ref])) return;
    const settings = (await session.tool('security_monitor_settings_get', {})).settings;
    const relearn = settings.relearnMinutes;
    if (relearn !== 60) ctx.info('relearn window', `relearnMinutes is ${relearn}; the plan says one hour`);
    const windowOf = async () => (await learningState(session, ref));
    const nearly = (until, minutes) => Math.abs((until - Date.now()) - minutes * 60_000) < 3 * 60_000;
    const waitContainerChange = async (idBefore) => until('the replaced container', async () => {
        world.forget('plainAgent');
        try { const name = await world.container('plainAgent'); return (await box.inspectContainer(name)).Id !== idBefore ? name : null; } catch { return null; }
    }, { timeoutMs: 240_000, everyMs: 3000 });
    const idNow = async () => (await box.inspectContainer(await world.container('plainAgent'))).Id;

    // The stream's image facts before anything changes.
    const before = await world.observe(8);
    const owner0 = findProgram(before.records, (p) => p.owner?.agent === ref)?.owner;
    await ctx.check('[1] the stream reports the image reference and the image id', () => {
        if (!owner0?.imageRef || !owner0?.imageId) return `owner ${JSON.stringify(owner0)}`;
    });
    // 1. A plain restart opens no window.
    const restartedFrom = await idNow().catch(() => '');
    await ploinky.run(['restart', 'plainAgent']);
    await waitContainerChange(restartedFrom);
    await sleep(20_000);
    await ctx.check('[3] a plain restart opens no learning window, and the image facts are unchanged', async () => {
        const learning = await windowOf();
        if (learning?.state === 'learning') return `a window opened: ${JSON.stringify(learning)}`;
        const after = findProgram((await world.observe(8)).records, (p) => p.owner?.agent === ref)?.owner;
        if (after?.imageId !== owner0?.imageId || after?.imageRef !== owner0?.imageRef) return `image facts changed: ${JSON.stringify({ before: owner0?.imageId, after: after?.imageId })}`;
    });
    // 2. An administrator's Reinstall opens a one-hour window.
    // The evidence says which link of the chain broke when no window opens: the whole Marketplace answer, whether the container was
    // replaced, the owner record the stream published AFTER the Reinstall (with its lastReinstall), and the raw window with the read time.
    const idBefore = await idNow();
    const reinstallAt = Date.now();
    const reinstall = await session.marketplace({ action: 'reinstall_agent', agentRef: ref });
    try {
        ctx.writeJson('reinstall-answer', { at: new Date(reinstallAt).toISOString(), status: reinstall.status, body: reinstall.body });
    } catch {
        // The evidence writer refuses anything that looks like a credential; keep what decides the check.
        ctx.writeJson('reinstall-answer', { at: new Date(reinstallAt).toISOString(), status: reinstall.status, ok: reinstall.body?.ok, action: reinstall.body?.action, error: reinstall.body?.error, bodyKeys: Object.keys(reinstall.body || {}) });
    }
    const replaced = await waitContainerChange(idBefore).then(() => true, () => false);
    if (!replaced) ctx.info('Reinstall container', `the container ${idBefore.slice(0, 12)} was not replaced within 240 s of the Reinstall`);
    await sleep(20_000);
    const afterReinstall = await world.observe(8);
    const ownerAfter = findProgram(afterReinstall.records, (p) => p.owner?.agent === ref)?.owner;
    const windowAfter = await windowOf();
    ctx.writeJson('after-reinstall', { readAt: new Date().toISOString(), containerReplaced: replaced, owner: ownerAfter || null, window: windowAfter || null });
    await ctx.check(`[3] an administrator's Reinstall opens a learning window of ${relearn} minutes`, async () => {
        if (reinstall.status !== 200 || reinstall.body?.ok !== true) return `the Marketplace answered ${reinstall.status} with ok ${JSON.stringify(reinstall.body?.ok)}: ${JSON.stringify(reinstall.body?.error || '')}`;
        const learning = windowAfter;
        const why = `window ${JSON.stringify(learning)}; owner.lastReinstall after the Reinstall ${JSON.stringify(ownerAfter?.lastReinstall ?? null)}; container replaced ${replaced}`;
        if (learning?.state !== 'learning' || learning.reason !== 'admin-reinstall') return why;
        if (!nearly(learning.until, relearn)) return `the window ends in ${Math.round((learning.until - Date.now()) / 60000)} minutes; ${why}`;
    });
    // 3. "Learn again" opens a window and is in the audit trail.
    await session.tool('security_monitor_agent_learn_again', { agent: ref });
    await ctx.check('[3] "learn again" opens a window and appears in the audit trail with the administrator\'s name', async () => {
        const learning = await windowOf();
        if (learning?.state !== 'learning' || learning.reason !== 'admin-learn-again') return `window ${JSON.stringify(learning)}`;
        const audit = (await session.tool('security_monitor_audit_list', { action: 'agent.learn_again', limit: 20 })).entries;
        if (!audit.some((entry) => entry.subject === ref && entry.actor?.name)) return 'no audit row with the administrator\'s name';
    });
    // 4. A change of the agent's code and a restart: "program changed", no window. Needs the fixture as a workspace folder.
    const source = path.join(ctx.config.workspace, ctx.config.fixtureRepo, 'plainAgent', 'server', 'start.mjs');
    if (!fs.existsSync(source)) {
        ctx.notRun('[3] a code change plus restart raises "program changed" and opens no window', `the fixture is not a workspace folder at ${source}`);
    } else {
        await session.tool('security_monitor_agent_learn_again', { agent: ref }); // so that the next line sees the window end
        await world.ensureLearned(session, [ref], { minutes: 5 });
        const original = fs.readFileSync(source, 'utf8');
        try {
            fs.writeFileSync(source, `${original}\n// changed by the acceptance run ${ctx.config.runId}\n`);
            const id = await idNow();
            await ploinky.run(['restart', 'plainAgent']);
            await waitContainerChange(id);
            await ctx.check('[3] a code change plus restart raises "program changed" and opens no window', async () => {
                await world.waitFinding(session, (f) => f.rule === 'program-changed' && f.agent === ref, { timeoutMs: 120_000, label: 'the program-changed finding', statuses: ['open', 'acknowledged'] });
                const learning = await windowOf();
                if (learning?.state === 'learning') return `a window opened: ${JSON.stringify(learning)}`;
            });
        } finally {
            fs.writeFileSync(source, original);
            await ploinky.run(['restart', 'plainAgent']);
        }
    }
    await world.ensureLearned(session, [ref], { minutes: 5 });
    const gates = [
        ['a18-manifest-image', 'A18: the agent\'s manifest is edited to name another image and the agent is restarted.',
            `Edit ${path.join(ctx.config.workspace, ctx.config.fixtureRepo, 'plainAgent', 'manifest.json')}: set "container" to another image that is already present in the Box (podman images, inside the Box), then: ploinky restart plainAgent. Restore the manifest afterwards.`,
            async () => {
                await world.waitFinding(session, (f) => f.rule === 'agent-image-changed' && f.agent === ref, { timeoutMs: 120_000, label: 'the agent-image-changed finding', statuses: ['open', 'acknowledged'] });
                const learning = await windowOf();
                if (learning?.state === 'learning') return `a window opened: ${JSON.stringify(learning)}`;
            }, 'an "agent image changed" Medium finding and no learning window'],
        ['a18-image-replaced', 'A18: the image is replaced under an unchanged reference and the agent is restarted.',
            'Inside the Box, tag a different local image with the exact reference of plainAgent (podman tag <other image id> <reference in the manifest>), then: ploinky restart plainAgent. Undo the tag afterwards.',
            async () => {
                const learning = await windowOf();
                if (learning?.state !== 'learning') return `no window: ${JSON.stringify(learning)}`;
            }, 'a learning window'],
        ['a18-agent-reinstall', 'A18: an agent that holds the lifecycle capability runs Reinstall for plainAgent.',
            `From a RoboTeam coding session (roboTeamAgent holds routerAccess.agentLifecycle), run the restart-agent skill with op reinstall for ${ref}.`,
            async () => {
                const learning = await windowOf();
                if (learning?.state === 'learning' && learning.reason === 'admin-reinstall') return `an agent's Reinstall opened an admin-reinstall window: ${JSON.stringify(learning)}`;
            }, 'no learning window'],
    ];
    for (const [name, title, instructions, verify, expectation] of gates) {
        // Each gate starts from a settled agent.
        await world.ensureLearned(session, [ref], { minutes: 5 });
        if (await ctx.gate(name, `${title}\n${instructions}\nExpected by this run: ${expectation}.`)) {
            await ctx.check(`[3] ${title} Result: ${expectation}`, verify);
        }
    }
}

export async function A34(ctx, { world, admin }) {
    const session = await admin();
    const ref = world.ref('strictAgent');
    if (!await requireLearned(ctx, session, [ref])) return;
    const writable = findProgram((await world.observe(8)).records, (p) => p.owner?.agent === ref)?.owner?.codeWritableByAgents;
    ctx.info('codeWritableByAgents', String(writable));
    const prior = countsOf(await world.allFindings(session));
    const before = Date.now();
    const sighted = (records, name) => programsOf(records).some((p) => p.owner?.agent === ref && new RegExp(`tools/${name}\\.sh`).test(`${p.cmd?.text || ''} ${p.script?.path || ''}`));
    const quickOutcome = await repeatUntilSighted({
        maxAttempts: 24,
        phaseStepMs: 137,
        periodMs: 1000,
        sleep,
        observe: (fn) => world.observe(4, fn),
        invoke: () => session.tool('fixture_quick', {}, 'strictAgent'),
        isSighted: (watched) => sighted(watched.records, 'quick'),
    });
    const quickSighted = quickOutcome.sighted;
    const watched = await world.observe(15, () => session.tool('fixture_slow', {}, 'strictAgent'));
    const slowSighted = sighted(watched.records, 'slow');
    ctx.info('sightings', `quick.sh ${quickSighted ? `seen (${quickOutcome.attempts} attempts)` : `not seen (${quickOutcome.attempts} attempts)`}, slow.sh ${slowSighted ? 'seen' : 'not seen'}`);
    await sleep(15_000);
    await ctx.check(writable === false
        ? '[3] where the code condition holds: no "new program" finding for either tool'
        : '[3] where the code condition does not hold (a running agent can write the code): one Low entry each, no Medium or High finding', async () => {
        // New rows, and rows an earlier run raised that these calls updated (later lastAt, higher count): the tool script is keyed, so it
        // dedupes against an earlier finding.
        const mine = touchedSince(before, prior);
        const fresh = (await world.allFindings(session)).filter((f) => f.agent === ref && mine(f) && /tools\/(quick|slow)\.sh/.test(`${f.program?.script?.path || ''} ${f.program?.cmd?.text || ''}`));
        if (writable === true) {
            const verdict = toolsVerdict({ fresh, quickSighted });
            if (verdict.info) ctx.info('quick tool', verdict.info);
        }
        return cleanToolsVerdict({ writable, slowSighted, quickSighted, fresh });
    });
    const missing = await requireScanner(ctx, world, session);
    if (missing) ctx.notRun('[4] the five-second tool script is scanned', missing);
    else {
        // Fixture preparation commits a unique marker before installation, so the managed checkout has the same bytes.
        const source = path.join(ctx.config.workspace, ctx.config.fixtureRepo, 'strictAgent', 'tools', 'slow-marker.sh');
        if (!fs.existsSync(source)) ctx.notRun('[4] the five-second tool script is scanned', 'the task-owned fixture source is unavailable');
        else {
            const expected = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
            const strict = await world.container('strictAgent');
            const sha = await world.sha256In(strict, '/code/tools/slow-marker.sh');
            const prior = countsOf(await world.allFindings(session));
            const started = Date.now();
            await ctx.check('[4] the five-second marker tool script is scanned', async () => {
                if (sha !== expected) return 'the deployed marker does not match the committed fixture source';
                const observation = await world.observe(20, () => session.tool('fixture_slow_marker', {}, 'strictAgent'));
                if (!programsOf(observation.records).some((p) => p.owner?.agent === ref && p.script?.path === '/code/tools/slow-marker.sh')) return 'the marker tool was not sighted';
                const finding = await world.waitFinding(session, (f) => freshMarkerFinding(f, ref, sha, prior, started), { timeoutMs: 60_000, label: 'fresh marker script scan', statuses: ['open', 'acknowledged', 'dismissed'] });
                if (finding.severity !== 'high') return `marker severity ${finding.severity}`;
                ctx.writeJson('a34-marker', { sha256: sha, findingId: finding.id, which: finding.facts?.which, priorCount: prior.get(finding.id) ?? 0, count: finding.count });
            });
        }
    }
    ctx.reserved('[3] local-llm: a stand-in that uses a full core for six minutes from its own process tree; no High R6 by default, R6 fires when enabled', 'The program must start from local-llm\'s own start program, which this run does not change (a stop or edit of an agent it did not create is not allowed), and local-llm is not part of every fresh Box. The R6 rule itself is covered by tests/rules.test.mjs (A20) and the "burn" order of the test agent.');
}

export async function A35(ctx, { world, admin }) {
    const session = await admin();
    const robo = await world.roboWorkContainer();
    const roboRef = 'AchillesIDE/roboWorkAgent';
    const strict = await world.container('strictAgent');
    const strictRef = world.ref('strictAgent');
    const t = tagOf(ctx, 'a35');
    const disguise = `/root/secmon-${t}/mysql`;
    await world.plantSleep(robo, disguise, 200);
    await ctx.check('[3] a High R7 finding for a copy of sleep named mysql inside relaxed RoboWork', async () => {
        const finding = await world.waitFinding(session, (f) => f.rule === 'R7' && f.agent === roboRef && f.program?.exe?.path === disguise, { timeoutMs: 40_000, label: 'the R7 finding in RoboWork' });
        if (finding.severity !== 'high') return `severity ${finding.severity}`;
    });
    const nodePath = `/root/secmon-${t}-node/node`;
    await world.box.execInOk(strict, ['sh', '-c', 'mkdir -p "$(dirname "$1")" && cp "$(command -v node)" "$1" && chmod 755 "$1"', 'sh', nodePath]);
    await world.runDetached(strict, [nodePath, '-e', 'setInterval(() => {}, 1e6)']);
    await ctx.check('[3] a High R7 finding for a second node from a non-system path in a strict agent', async () => {
        const finding = await world.waitFinding(session, (f) => f.rule === 'R7' && f.agent === strictRef && f.program?.exe?.path === nodePath, { timeoutMs: 40_000, label: 'the R7 finding for node' });
        if (finding.severity !== 'high') return `severity ${finding.severity}`;
    });
}
