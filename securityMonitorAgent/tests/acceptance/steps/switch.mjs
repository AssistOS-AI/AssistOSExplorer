// A4, A5, A9 (HTTP), A16, A29 (and A39, out of scope): the per-agent switch, the grant, the stale-target refusal, attribution and reconnection,
// against the real Router. Every stream and file call is made from inside a container (see probes/private-call.mjs).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { CORE_RESTART_RISE, DS002_NOTE, duplicateIdentities, isForeignPolicyOf, newProgramsVerdict, raisedAgain, resumeVerdict, probeCurrentMonitor } from '../lib/checks.mjs';
import { sleep, until } from '../lib/util.mjs';
import { filterFixtureContainers } from '../lib/fixture-names.mjs';
import { aboutExe, aboutPath, countsOf, findProgram, fingerprintOf, idOf, programsOf, tagOf, touchedSince } from './common.mjs';

const hasAgent = (ref) => (program) => program?.owner?.agent === ref;

export function a29StreamDiagnostic(records, longPath, knownIds = []) {
    const snapshots = new Map();
    const events = [];
    for (const record of records) {
        if (record.t === 'snapshot') {
            const key = `${record.e}.${record.asOf}`;
            const group = snapshots.get(key) || { epoch: record.e, asOf: record.asOf, sequences: [], parts: record.parts, seen: [], long: [] };
            group.seen.push(record.part);
            group.sequences.push(record.s);
            if (group.parts !== record.parts) group.parts = null;
            for (const program of record.programs || []) if (program.exe?.path === longPath) group.long.push(idOf(program));
            snapshots.set(key, group);
        } else if (record.t === 'started' && record.program?.exe?.path === longPath) {
            events.push({ type: 'started', epoch: record.e, sequence: record.s, id: idOf(record.program) });
        }
    }
    const ids = knownIds.concat([...snapshots.values()].flatMap((group) => group.long), events.map((event) => event.id));
    for (const record of records) if (record.t === 'exited' && record.id && ids.some((id) => id.pid === record.id.pid && id.start === record.id.start && id.gen === record.id.gen)) events.push({ type: 'exited', epoch: record.e, sequence: record.s, id: record.id });
    return { snapshots: [...snapshots.values()].map((group) => ({ ...group, complete: Number.isInteger(group.parts) && group.parts > 0 && group.seen.length === group.parts && group.seen.every((part) => Number.isInteger(part) && part >= 1 && part <= group.parts) && new Set(group.seen).size === group.parts })), events };
}

export async function A4(ctx, { world, admin }) {
    const session = await admin();
    const plain = await world.container('plainAgent');
    const ref = world.ref('plainAgent');
    const t = tagOf(ctx, 'a4');
    const monitor = await world.monitorContainer();
    // Before the switch: one stream, to learn a program of this agent and a cursor.
    const before = await world.observe(8);
    const known = findProgram(before.records, hasAgent(ref));
    if (!known) { ctx.notRun('A4', `no program of ${ref} was seen before the switch; is the agent enabled?`); return; }
    // The stream is opened BEFORE the switch: the Router emits the `monitoring-off` gap record at the switch itself (from equal to) and
    // again when the agent is switched on again (sampler.mjs), so a stream opened after the switch never sees the first one.
    const fileA = `/tmp/secmon-${t}-off`;
    let shaOff = null;
    const off = await world.observe(40, async () => {
        await session.tool('security_monitor_agent_monitoring_set', { agent: ref, enabled: false });
        await until('the switch list to reach the Router', async () => (await world.status(session)).policy?.off?.includes(ref), { timeoutMs: 30_000 });
        shaOff = await world.plantUnique(plain, fileA, `${t}off`);
    });
    // A second, short stream that starts entirely inside the off interval: its hello names the switch list and it holds nothing of the agent.
    const inside = await world.observe(10);
    ctx.writeJson('off-interval-records', off.records.filter((r) => r.t !== 'usage').slice(0, 300));
    await ctx.check('[1] while the agent is off the stream has no program, fingerprint or snapshot entry for it, only the gap record', () => {
        const gapAt = off.records.findIndex((r) => r.t === 'gap' && r.reason === 'monitoring-off' && r.scope === ref);
        if (gapAt < 0) return 'no gap record with reason monitoring-off and the agent as scope in the stream that was open at the switch';
        // The first snapshot of the open stream still holds the agent's programs from before the switch; only what follows the gap counts.
        const after = off.records.slice(gapAt + 1);
        const leaked = programsOf(after).filter(hasAgent(ref));
        if (leaked.length) return `${leaked.length} program records of ${ref} after the gap, first: ${JSON.stringify(leaked[0]).slice(0, 200)}`;
        const leakedInside = programsOf(inside.records).filter(hasAgent(ref));
        if (leakedInside.length) return `${leakedInside.length} program records of ${ref} in a stream opened after the switch`;
        if ([...after, ...inside.records].some((r) => r.t === 'fingerprint' && r.sha256 === shaOff)) return 'a fingerprint record for the planted program';
        if (!inside.hello?.policy?.off?.includes(ref)) return `the hello policy does not list the agent: ${JSON.stringify(inside.hello?.policy)}`;
    });
    await ctx.check('[1] a file request for one of its programs is refused', async () => {
        const sha = known.exe?.fingerprint?.sha256 || fingerprintOf(before.records, idOf(known), 'exe')?.sha256;
        const answer = await world.probe(monitor, { method: 'POST', body: { action: 'file', id: idOf(known), which: 'exe', sha256: sha || '0'.repeat(64) }, mode: 'once', maxSeconds: 30 });
        const status = answer.first?.status;
        if (status === 200) return 'the Router handed over a file of a switched-off agent';
        ctx.info('refusal', `HTTP ${status} ${answer.first?.code}`);
        if (![404, 409].includes(status)) return `unexpected status ${status}`;
    });
    ctx.info('hashing queue', 'not observable from outside the Router; covered by the unit test of the switch (tests/workspaceProcessSwitch in the Ploinky worktree)');
    await ctx.check('[3] nothing is stored and no finding is raised for the planted program', async () => {
        await sleep(15_000);
        const hit = (await world.allFindings(session)).find((f) => f.agent === ref && aboutExe(f.rule, ref, shaOff)(f));
        if (hit) return `finding ${hit.id} (${hit.rule}) exists for a program planted while monitoring was off`;
    });
    await ctx.check('[5] the page data shows the agent off with the administrator\'s name', async () => {
        const row = await world.agentRow(session, ref);
        if (!row || row.monitoring?.enabled !== false) return `row ${JSON.stringify(row?.monitoring)}`;
        if (!row.monitoring.offBy) return 'no administrator name on the off row';
        ctx.info('off by', row.monitoring.offBy);
    });
    ctx.deferred('[7b] the daily summary lists the switched-off agent', 'DEFERRED by the owner (2026-12-11): there is no e-mail or summary; the page lists the off agent (checked above).');
    await session.tool('security_monitor_agent_monitoring_set', { agent: ref, enabled: true });
    await until('the switch list to be empty again', async () => !(await world.status(session)).policy?.off?.includes(ref), { timeoutMs: 30_000 });
    const afterOn = await world.observe(20, null, { query: `?follow=1&after=${before.lastCursor}` });
    await ctx.check('[1] after switching on a gap record covers the interval and a reconnecting subscriber receives nothing from it', () => {
        const gaps = afterOn.records.filter((r) => r.t === 'gap' && r.reason === 'monitoring-off' && r.scope === ref);
        if (!gaps.length) return 'no gap record for the off interval';
        // Started records only (a later snapshot may legitimately list the planted program, which is still running); the fingerprint is joined in from its own record.
        const replayedStart = programsOf(afterOn.records.filter((r) => r.t === 'started' || r.t === 'fingerprint')).find((p) => p.exe?.fingerprint?.sha256 === shaOff);
        if (replayedStart) return 'a started record from the off interval was replayed';
    });
    await ctx.check('[3] after switching on, A1 alerts again for this agent', async () => {
        const file = `/tmp/secmon-${t}-on`;
        await world.plantSleep(plain, file, 330);
        await world.waitFinding(session, (f) => f.rule === 'R2' && f.agent === ref && f.program?.exe?.path === file, { timeoutMs: 30_000, label: 'an R2 finding after switching on' });
    });
}

export async function A5(ctx, { world, admin, box, ploinky }) {
    const session = await admin();
    const strict = await world.container('strictAgent');
    const monitor = await world.monitorContainer();
    await ctx.check('[1] without the grant the stream and the file request are refused with 403', async () => {
        const stream = await world.probe(strict, { method: 'GET', query: '?follow=1', mode: 'stream', maxSeconds: 10, stopAfter: 1 });
        const file = await world.probe(strict, { method: 'POST', body: { action: 'file', id: { pid: 1, start: 0, gen: 1 }, which: 'exe', sha256: '0'.repeat(64) }, mode: 'once' });
        ctx.writeJson('without-grant', { stream: stream.first?.status, file: file.first?.status, code: stream.first?.code });
        if (stream.first?.status !== 403) return `stream answered ${stream.first?.status} ${stream.first?.code || stream.error || ''}`;
        if (file.first?.status !== 403) return `file request answered ${file.first?.status}`;
    });
    await ctx.check('[1] with the grant the stream is accepted, and a replayed assertion is refused with 401', async () => {
        const answer = await world.probe(monitor, { method: 'GET', query: '?follow=1', mode: 'stream', maxSeconds: 10, stopAfter: 'hello', repeatAssertion: true });
        ctx.writeJson('with-grant-and-replay', { first: answer.first?.status, second: answer.second?.status, secondCode: answer.second?.code });
        if (answer.first?.status !== 200) return `the grant holder got ${answer.first?.status} ${answer.first?.code || ''}`;
        if (answer.second?.status !== 401) return `the replayed assertion got ${answer.second?.status}, not 401`;
    });
    // The grant is not obtained through the path an agent can trigger. The Marketplace `restart_agent` always runs targeted
    // (cli/server/marketplaceEnableWorkerThread.js, `targetedOnly: true`), and a manifest that changes the routing of other agents is
    // refused: 409 edge_targeted_publication_refused, "(process inventory access)", the container unchanged. The CLI `ploinky restart`
    // is the operator's whole-workspace path and republishes manifest grants by design, so it is not used here.
    const manifest = path.join(ctx.config.workspace, ctx.config.fixtureRepo, 'strictAgent', 'manifest.json');
    if (!fs.existsSync(manifest)) {
        ctx.notRun('[1] the grant is not obtained through a targeted restart of the agent that wrote it', `needs the fixture as a workspace folder at ${manifest}`);
    } else {
        const original = fs.readFileSync(manifest, 'utf8');
        await ctx.check('[1] the grant is not obtained through a targeted restart of the agent that wrote it', async () => {
            const edited = JSON.parse(original);
            edited.routerAccess = { ...(edited.routerAccess || {}), workspaceProcesses: true };
            const idBefore = (await box.inspectContainer(strict)).Id;
            try {
                fs.writeFileSync(manifest, `${JSON.stringify(edited, null, 2)}\n`);
                const answer = await session.marketplace({ action: 'restart_agent', agentRef: world.ref('strictAgent') });
                const text = JSON.stringify(answer.body?.message ?? answer.body?.error ?? '');
                ctx.writeJson('targeted-restart-answer', { status: answer.status, error: answer.body?.error, message: String(answer.body?.message || '').slice(0, 300) });
                if (answer.status !== 409) return `the Marketplace restart answered ${answer.status}, not 409: ${JSON.stringify(answer.body).slice(0, 200)}`;
                if (answer.body?.error !== 'edge_targeted_publication_refused') return `error code ${answer.body?.error}, not edge_targeted_publication_refused`;
                if (!/process inventory access/i.test(text)) return `the refusal does not name process inventory access: ${text.slice(0, 200)}`;
                const idAfter = (await box.inspectContainer(strict)).Id;
                if (idBefore !== idAfter) return 'the container was replaced although the restart was refused';
                const probe = await world.probe(strict, { method: 'GET', query: '?follow=1', mode: 'stream', maxSeconds: 10, stopAfter: 1 });
                if (probe.first?.status !== 403) return `after the refused restart the agent got ${probe.first?.status}, not 403`;
            } finally {
                fs.writeFileSync(manifest, original);
            }
        });
    }
    // [3] a second holder, and a switch list that is not the monitor's.
    if ((await world.status(session)).policy?.off?.length) { ctx.notRun('[3] foreign holder and foreign policy', 'an agent is switched off: a foreign policy would switch its monitoring on for a moment'); return; }
    const holder = world.ref('grantAgent');
    await ctx.check('[3] when another holder appears the monitor raises a High finding', async () => {
        // This run's finding: new, or one an earlier run raised that this enable updated (a later lastAt and a higher count).
        const prior = countsOf(await world.allFindings(session));
        const since = Date.now();
        await ploinky.run(['enable', 'agent', holder]);
        world.forget('grantAgent');
        const mine = touchedSince(since, prior);
        const finding = await world.waitFinding(session, (f) => f.rule === 'foreign-grant-holder' && f.agent === holder && mine(f), { timeoutMs: 120_000, label: 'the foreign-grant-holder finding' });
        if (finding.severity !== 'high') return `severity ${finding.severity}`;
    });
    await ctx.check('[3] a switch list that is not the monitor\'s raises a High finding', async () => {
        const grantContainer = await world.container('grantAgent');
        // The finding is keyed by the revision, so the revision is read from the monitor's own hello and raised by a run-unique step;
        // `off` and `scanPrivateHome` are copied from it, so nothing but the holder differs from the monitor's own list.
        const hello = (await world.probe(monitor, { method: 'GET', query: '?follow=1', mode: 'stream', maxSeconds: 10, stopAfter: 'hello' })).first?.hello;
        const current = hello?.policy;
        if (!Number.isSafeInteger(current?.revision)) return `the hello carries no policy revision: ${JSON.stringify(hello?.policy)}`;
        const unique = 1 + (parseInt(crypto.createHash('sha256').update(String(ctx.config.runId)).digest('hex').slice(0, 6), 16) % 100_000);
        const revision = current.revision + unique;
        ctx.info('foreign policy revision', `${revision} (current ${current.revision})`);
        const answer = await world.probe(grantContainer, { method: 'POST', body: { action: 'policy', revision, off: current.off || [], scanPrivateHome: current.scanPrivateHome || [] }, mode: 'once' });
        ctx.writeJson('foreign-policy-answer', { status: answer.first?.status, code: answer.first?.code });
        if (answer.first?.status !== 200) return `the foreign holder's list was answered ${answer.first?.status} ${answer.first?.code || ''}`;
        const finding = await world.waitFinding(session, (f) => isForeignPolicyOf(f, revision), { timeoutMs: 180_000, label: `the foreign-policy finding of revision ${revision}` });
        if (finding.severity !== 'high') return `severity ${finding.severity}`;
    });
    // The extra holder is this run's own agent: it goes away again.
    await ploinky.run(['disable', 'agent', await world.container('grantAgent')]);
    world.forget('grantAgent');
}

export async function A9http(ctx, { world, admin, user, ploinky, box }) {
    const session = await admin();
    const ordinary = await user();
    const ref = world.ref('plainAgent');
    const observed = await world.observe(8);
    const program = findProgram(observed.records, hasAgent(ref));
    if (!program) { ctx.notRun('A9 [1b]', `no program of ${ref} was seen; is the agent enabled?`); return; }
    const owner = program.owner;
    const body = (instance, id, generation) => ({ action: 'disable_agent', agentRef: ref, instance, expectedInstanceId: id, expectedEnableGeneration: String(generation) });
    await ctx.check('non-administrator: the Marketplace call is refused with 403 (bogus expected values, so nothing could be disabled)', async () => {
        const answer = await ordinary.marketplace(body(owner.container, 'secmon-not-an-instance', 'secmon-not-a-generation'));
        ctx.writeJson('non-admin-marketplace', { status: answer.status, error: answer.body?.error });
        if (answer.status !== 403) return `status ${answer.status} ${JSON.stringify(answer.body).slice(0, 200)}`;
    });
    await ctx.check('non-administrator: the monitor tools answer an access refusal', async () => {
        const outcome = await ordinary.toolOutcome('security_monitor_findings_list', { status: 'open' });
        if (outcome.ok) return 'a non-administrator received the findings list';
        const outcome2 = await ordinary.toolOutcome('security_monitor_agent_monitoring_set', { agent: ref, enabled: true });
        if (outcome2.ok) return 'a non-administrator reached the switch tool';
        ctx.info('refusal text', outcome.error.slice(0, 200));
    });
    await ctx.check('[1b] with values of an earlier instance Ploinky answers 409 stale_target and the running instance keeps running', async () => {
        const early = { container: owner.container, instance: String(owner.instance), generation: owner.enableGeneration };
        // `ploinky restart` keeps the instance and the enable generation, so it does not make the earlier values stale. Disabling and
        // enabling the agent again does: a new container, a new instance and a new enable generation.
        const oldId = (await box.inspectContainer(await world.container('plainAgent'))).Id;
        await ploinky.run(['disable', 'agent', await world.container('plainAgent')]);
        world.forget('plainAgent');
        await ploinky.run(['enable', 'agent', ref]);
        world.forget('plainAgent');
        const container = await until('a running container with a new id', async () => {
            try {
                const name = await world.container('plainAgent');
                const inspected = await box.inspectContainer(name);
                return inspected.State?.Running === true && inspected.Id !== oldId ? name : null;
            } catch { return null; }
        }, { timeoutMs: 180_000, everyMs: 3000 });
        const idBefore = (await box.inspectContainer(container)).Id;
        // The new values must really differ, or the "stale" call below would be a call with the current values.
        const renewed = await until('the new instance in the stream', async () => {
            const seen = findProgram((await world.observe(8)).records, hasAgent(ref));
            return seen && (String(seen.owner.instance) !== early.instance || seen.owner.enableGeneration !== early.generation) ? seen.owner : null;
        }, { timeoutMs: 120_000, everyMs: 2000 });
        ctx.writeJson('owner-values', { early: { instance: early.instance, generation: early.generation }, current: { instance: String(renewed.instance), generation: renewed.enableGeneration } });
        const answer = await session.marketplace(body(early.container, early.instance, early.generation));
        ctx.writeJson('stale-target', { status: answer.status, error: answer.body?.error });
        const alive = (await box.inspectContainer(container)).State?.Running === true && (await box.inspectContainer(container)).Id === idBefore;
        if (answer.status !== 409 || !['stale_target', 'agent_instance_not_found'].includes(answer.body?.error)) return `status ${answer.status} ${JSON.stringify(answer.body).slice(0, 200)}`;
        if (answer.body.error === 'agent_instance_not_found') ctx.info('stale code', 'agent_instance_not_found: the earlier key is gone; the contract reports stale_target when another instance of the agent is registered');
        if (!alive) return 'the running instance did not keep running';
    });
    await ctx.check('[1b] with matching expected values the agent is disabled', async () => {
        const fresh = await world.observe(8);
        const current = findProgram(fresh.records, hasAgent(ref));
        if (!current) return 'the restarted agent was not seen';
        const answer = await session.marketplace(body(current.owner.container, String(current.owner.instance), current.owner.enableGeneration));
        ctx.writeJson('disable-current', { status: answer.status, error: answer.body?.error });
        if (answer.status !== 200 || answer.body?.ok === false) return `status ${answer.status} ${JSON.stringify(answer.body).slice(0, 200)}`;
        await until('the container to be gone', async () => !(await box.listContainers()).some((name) => name.startsWith(`ploinky_${ctx.config.fixtureRepo}_plainAgent`)), { timeoutMs: 120_000, everyMs: 3000 });
    });
    await ploinky.run(['enable', 'agent', ref]);
    world.forget('plainAgent');
}

export async function A16(ctx, { world, admin, user }) {
    const session = await admin();
    const ref = world.ref('plainAgent');
    const before = Date.now();
    const highBefore = (await world.status(session)).openFindings?.high;
    const identity = async (agent) => {
        const name = await world.container(agent);
        const info = await world.box.inspectContainer(name);
        return { name, id: info.Id, pid: info.State?.Pid };
    };
    const targets = [
        { agent: world.ref('strictAgent'), before: await identity('strictAgent') },
        { agent: ref, before: await identity('plainAgent') },
    ];
    let outcomes;
    const obs = await world.observeResuming(150, async () => {
        const restart = await session.marketplace({ action: 'restart_agent', agentRef: world.ref('strictAgent') });
        if (restart.status === 200 && restart.body?.ok === true) targets[0].after = await identity('strictAgent');
        await sleep(20_000);
        const disable = await session.marketplace({ action: 'disable_agent', agentRef: ref });
        await sleep(20_000);
        const enable = await session.marketplace({ action: 'enable_agent', agentRef: ref });
        if (enable.status === 200 && enable.body?.ok === true) targets[1].after = await identity('plainAgent');
        outcomes = Object.fromEntries(Object.entries({ restart, disable, enable }).map(([action, answer]) => [action, { status: answer.status, ok: answer.body?.ok === true }]));
        return outcomes;
    });
    world.forget('strictAgent'); world.forget('plainAgent');
    ctx.writeJson('marketplace-statuses', outcomes || {});
    ctx.writeJson('container-identities', targets.map(({ agent, before, after }) => ({ agent, before: before?.id, after: after?.id })));
    await ctx.check('[1] no program is ever reported with owner "unknown", and every program of a new container is attributed from its first sighting', () => {
        const unknown = programsOf(obs.records).filter((p) => p.owner?.kind === 'unknown');
        if (unknown.length) return `${unknown.length} programs with owner unknown, first: ${JSON.stringify(unknown[0]).slice(0, 200)}`;
        return newProgramsVerdict(obs.records, targets, outcomes);
    });
    await ctx.check('[3] zero High findings appear during the lifecycle actions, and the open High count of the status does not rise', async () => {
        const newHigh = (await world.allFindings(session)).filter((f) => f.severity === 'high' && f.firstAt >= before);
        if (newHigh.length) return `${newHigh.length} High findings since the start: ${newHigh.map((f) => `${f.rule}/${f.agent}`).join(', ')}`;
        const after = (await world.status(session)).openFindings?.high;
        if (typeof after === 'number' && typeof highBefore === 'number' && after > highBefore) return `the open High count rose from ${highBefore} to ${after}`;
    });
}

export async function A29(ctx, { world, admin, ploinky }) {
    const session = await admin();
    const strict = await world.container('strictAgent');
    const monitor = await world.monitorContainer();
    const first = await world.probe(monitor, { method: 'GET', query: '?follow=1', mode: 'stream', maxSeconds: 10, project: true, maxRecords: 100000 });
    const cursor = first.first?.lastCursor;
    if (!cursor) { ctx.notRun('A29', 'the first connection returned no cursor'); return; }
    const names = [1, 2, 3].map((n) => `/tmp/secmon-${tagOf(ctx, 'a29')}-${n}`);
    for (const name of names) await world.plantUnique(strict, name, name, { argv: ['3'] });
    // One program that keeps running across the reconnections of cases 1 and 2.
    const longPath = `/tmp/secmon-${tagOf(ctx, 'a29')}-long`;
    await world.plantUnique(strict, longPath, longPath, { argv: ['1500'] });
    // The findings of these programs, and their counts before any reconnection: a program that is seen again after a reconnection must
    // not raise its finding a second time (the replayed or re-snapshotted sighting is the same program).
    const agentRef = world.ref('strictAgent');
    const tracked = [...names, longPath];
    for (const file of tracked) await world.waitFinding(session, aboutPath('R2', agentRef, file), { timeoutMs: 60_000, label: `the R2 finding of ${file}`, statuses: ['open', 'acknowledged', 'dismissed'] });
    // The rows of the tracked programs: every R2 row of the strict agent whose executable path is one of the planted paths. Each path must
    // keep EXACTLY one row (a second row, for example a path-keyed row after a sha-keyed one, shows as a new id).
    const trackedRows = async () => (await world.allFindings(session)).filter((f) => f.agent === agentRef && f.rule === 'R2' && tracked.includes(f.program?.exe?.path));
    const countsOfTracked = async () => new Map((await trackedRows()).map((f) => [f.id, f.count]));
    const countsBefore = await countsOfTracked();
    if (countsBefore.size !== tracked.length) { ctx.record('FAIL', 'A29 setup', `${countsBefore.size} findings for ${tracked.length} planted programs`); return; }
    ctx.writeJson('a29-counts-before', [...countsBefore].map(([id, count]) => ({ id, count })));
    const beforeRows = await trackedRows();
    const longRow = beforeRows.find((f) => f.program?.exe?.path === longPath);
    // DS002-runtime-and-storage.md:26 speaks of RUNNING programs: only the long program still runs in case 2, so only its finding may rise
    // by one; the three `sleep 3` programs have exited and may not rise at all.
    const case2Allowance = new Map([[longRow?.id, CORE_RESTART_RISE]]);
    await sleep(20_000);
    const replay = await world.probe(monitor, { method: 'GET', query: `?follow=1&after=${cursor}`, mode: 'stream', maxSeconds: 20, project: true, maxRecords: 100000 });
    await ctx.check('[1] case 1: after a 20 second disconnect every record arrives exactly once, in order and without a gap', () => {
        const records = replay.first?.records || [];
        const hello = records.find((r) => r.t === 'hello');
        const numbered = records.filter((r) => r.t !== 'hello' && !(r.t === 'gap' && hello && r.e === hello.e && r.s === hello.s));
        if (!numbered.length) return 'no records after the cursor';
        const [epoch, seq] = cursor.split('.');
        if (numbered[0].e !== epoch) return `the epoch changed from ${epoch} to ${numbered[0].e}: not a continuation`;
        let expected = Number(seq) + 1;
        for (const r of numbered) {
            if (r.s !== expected) return `expected sequence ${expected}, got ${r.s} (${r.t})`;
            expected += 1;
        }
        if (numbered.some((r) => r.t === 'gap' && r.to - r.from > 5000)) return 'a gap record appeared in a continuation';
        const sawStarts = names.filter((name) => numbered.some((r) => r.t === 'started' && r.program?.exe?.path === name));
        if (sawStarts.length !== names.length) return `only ${sawStarts.length} of ${names.length} planted programs were replayed as started`;
    });
    await ctx.check('[3] case 1: counts stay stable while a second subscriber reconnects (the monitor\'s own core does not reconnect here, so this is not replay evidence), one row per planted program', async () => {
        const problem = raisedAgain(countsBefore, await countsOfTracked(), 'the reconnection', 0, DS002_NOTE);
        if (problem) return problem;
    });
    // Case 2: every subscriber away for two minutes. The monitor is a subscriber that this run did not create.
    const lastBefore = replay.first?.lastCursor || cursor;
    const done = await ctx.gate('a29-all-subscribers-away', [
        'A29 case 2 needs every subscriber of the Router stream to be away for two minutes, and the Security Monitor is one of them.',
        'It is not stopped by this driver. Do this, in this order, from the test workspace (lsof guard first on PATH):',
        `  1. ploinky disable agent <the registry key of the Security Monitor in ${ctx.config.workspace}>   (see: ploinky status)`,
        '  2. wait 120 seconds',
        '  3. ploinky enable agent AchillesIDE/securityMonitorAgent   (the same mode it had)',
        '  4. wait until the Security Monitor is ready again (status page shows the stream connected)',
        `Cursor to check: ${lastBefore}`,
    ].join('\n'));
    // Counts across case 2: the monitor was taken away and back, which restarts its core, and DS002-runtime-and-storage.md:26 documents that
    // a core restart judges the running programs once more and raises the counts on existing findings by one (not fixed in this
    // version). So each tracked finding may rise by AT MOST one here, never more; cases 1 and 3 allow no rise at all.
    let countsAfterCase2 = await countsOfTracked();
    if (done) {
        const after = await world.probe(await world.monitorContainer(), { method: 'GET', query: `?follow=1&after=${lastBefore}`, mode: 'stream', maxSeconds: 20, project: true, maxRecords: 100000 });
        await ctx.check('[1] case 2: a gap record with the real interval, then a fresh snapshot', () => {
            const records = after.first?.records || [];
            const gap = records.find((r) => r.t === 'gap');
            const snapshot = records.findIndex((r) => r.t === 'snapshot');
            if (!gap) return 'no gap record';
            if (!(gap.to - gap.from >= 100_000)) return `the gap covers ${gap.to - gap.from} ms, expected about two minutes`;
            if (snapshot < 0 || snapshot < records.indexOf(gap)) return 'no snapshot after the gap';
        });
        // Read after the 20 s stream above, so the monitor has had time to judge the running programs again after it came back.
        countsAfterCase2 = await countsOfTracked();
        ctx.writeJson('a29-counts-case2', [...countsAfterCase2].map(([id, count]) => ({ id, count })));
        const rises = [...countsBefore].map(([id, count]) => (countsAfterCase2.get(id) ?? NaN) - count);
        ctx.info('case 2 core restart', `${rises.some((r) => r > 0) ? 'counts rose by one: the core was restarted and judged the running programs again (DS002:26)' : 'counts did not move: no evidence that the core judged the programs again'}; rises ${JSON.stringify(rises)}`);
        await ctx.check(`[3] case 2: only the still-running long program's finding may rise, by at most ${CORE_RESTART_RISE} (a core restart, DS002-runtime-and-storage.md:26); the exited programs' counts stay, and no tracked program gets a second row`, () => raisedAgain(countsBefore, countsAfterCase2, 'case 2', case2Allowance, DS002_NOTE) || undefined);
    }
    // Case 3: enabling another agent while the stream is open ends the stream and it resumes from the cursor with no gap.
    const diagnosticIds = [];
    const case3Diagnostic = async (label) => {
        try {
            const container = await world.container('strictAgent');
            const inspected = await world.box.inspectContainer(container);
            const plainNames = filterFixtureContainers(await world.box.listContainers(), { repo: ctx.config.fixtureRepo, workspace: ctx.config.workspace, agents: ['plainAgent'] });
            const plain = plainNames.length === 1 ? { name: plainNames[0], id: (await world.box.inspectContainer(plainNames[0])).Id } : { count: plainNames.length };
            const monitorName = await world.monitorContainer();
            const core = await world.box.execIn(monitorName, ['node', '-e', `const fs=require('fs');const rows=[];for(const p of fs.readdirSync('/proc')){if(!/^\\d+$/.test(p))continue;try{const cmd=fs.readFileSync('/proc/'+p+'/cmdline','utf8').split('\\0');if(!cmd.some(x=>x.endsWith('/server/core.mjs')))continue;const stat=fs.readFileSync('/proc/'+p+'/stat','utf8');rows.push({pid:Number(p),start:stat.slice(stat.lastIndexOf(')')+2).split(' ')[19]});}catch{}}console.log(JSON.stringify(rows));`]);
            const observation = await world.observe(5);
            const stream = a29StreamDiagnostic(observation.records, longPath, diagnosticIds);
            diagnosticIds.push(...stream.snapshots.flatMap((snapshot) => snapshot.long), ...stream.events.filter((event) => event.type === 'started').map((event) => event.id));
            ctx.writeJson(`a29-case3-${label}`, { counts: [...await countsOfTracked()].map(([id, count]) => ({ id, count })), fixture: { strict: { name: container, id: inspected.Id }, plain }, core: core.status === 0 ? JSON.parse(core.stdout) : null, hello: { epoch: observation.hello?.e ?? null, sequence: observation.hello?.s ?? null }, cursor: observation.lastCursor, ...stream });
        } catch {
            ctx.info(`case 3 ${label} diagnostic`, 'unavailable');
        }
    };
    await case3Diagnostic('before-disable');
    await ploinky.run(['disable', 'agent', await world.container('plainAgent')]);
    world.forget('plainAgent');
    await case3Diagnostic('after-disable');
    const open = probeCurrentMonitor(world, { method: 'GET', query: '?follow=1', mode: 'stream', maxSeconds: 60, project: true, maxRecords: 100000 });
    await sleep(8000);
    await ploinky.run(['enable', 'agent', world.ref('plainAgent')]);
    const ended = await open;
    await case3Diagnostic('after-enable');
    await ctx.check('[1] case 3: the stream ends when another agent is enabled and resumes from the cursor with no gap', async () => {
        if (!ended.first?.lastCursor) return 'the ended stream returned no cursor';
        const resumed = await probeCurrentMonitor(world, { method: 'GET', query: `?follow=1&after=${ended.first.lastCursor}`, mode: 'stream', maxSeconds: 10, project: true, maxRecords: 100000 });
        return resumeVerdict(ended, resumed);
    });
    await ctx.check('[3] no duplicate rows, no raise after the reconnections, and the gap of case 2 is stored and shown', async () => {
        const status = await world.status(session);
        const gapsShown = status.coverage?.gaps?.length ?? 0;
        ctx.info('gaps in the last 24 hours', String(gapsShown));
        if (done && gapsShown < 1) return 'the status shows no coverage gap although case 2 caused one';
        // (1) Counts: after case 2 (where DS002-runtime-and-storage.md:26 allows one core-restart rise, checked above) case 3 must not move
        // any count, so the final counts must equal the counts after case 2.
        const finalCounts = await countsOfTracked();
        ctx.writeJson('a29-counts-case3', [...finalCounts].map(([id, count]) => ({ id, count })));
        const rise = raisedAgain(countsAfterCase2, finalCounts, 'case 3', 0, DS002_NOTE);
        if (rise) return rise;
        // (2) The store's UNIQUE (agent, rule, dedupe_key) cannot show a duplicate, so the identity is rebuilt from what the program is:
        // agent, rule, executable (sha256, else path), script (status, sha256, else path) and, for a refusal entry, which of the two
        // (exe or script) the entry is about, as the suffix of the dedupe key says. Two rows with the same identity are a duplicate.
        // Scoped to the rows of this step's own programs: other rows of the store are legitimately distinct (a stop per `disabled-agent-running`,
        // an `agent-image-changed` per change, name-only executables) and are not this check's subject.
        return duplicateIdentities(await trackedRows()) || undefined;
    });
}

// A39 is OUT OF SCOPE by the owner's decision of 2026-12-11: the agent canary branch is parked indefinitely. It is not in `all`
// (lib/matrix.mjs), and run by name it only records that, with no gate, no Ploinky command and no stream read. The gate version of
// this step is in commit ce17646b.
export async function A39(ctx) {
    ctx.info('out of scope', 'OUT OF SCOPE (owner, 2026-12-11): agent canary rollouts are parked indefinitely; nothing was run and nothing is asserted');
}
