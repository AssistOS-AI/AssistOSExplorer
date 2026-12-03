// Real-Box scenario for the robot-triggered agent Restart (plan ROBOT_AGENT_RESTART, AC12 and AC13).
//
// A robot working in the folder rarfix-<run> changes alpha/marker.txt in one turn and, in a second turn of the same
// conversation, runs the restart-agent skill for rarfix-<run>/alpha and for rarout-<run>/gamma. Every assertion reads the
// server: the agents' own answers, the container identities of the Box, the administrator's Marketplace listing, the
// Router log and the Marketplace row. Nothing is taken from the model's text. A model that does not run the commands
// fails the test; it is never a skip.
//
// Server reads go through page.request, never through an in-page fetch: the primary page fails the test on any response of
// 400 or above, and alpha answers with errors while it restarts. The Marketplace modal and all of cleanup use a throwaway page
// of the same context (same cookies, no diagnostics), so the modal's polling never counts against the primary page. Cleanup runs
// in afterEach, so it also runs after a timeout, and a cleanup failure fails the test next to the first failure.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { test, expect } from '../lib/fixtures.mjs';
import { smokeConfig } from '../lib/config.mjs';
import { openExplorer } from '../lib/explorer.mjs';
import { openCopilotForDirectory } from '../lib/copilot.mjs';
import { callAgentToolViaRouter } from '../lib/mcp.mjs';
import { inspectNestedContainer } from '../lib/webtty-runtime-evidence.mjs';
import { setComposer, waitForWebchatIdle } from '../lib/webchat.mjs';
import {
    FIRST_VERSION, conversationSessions, createFixtureFolders, createMarketplaceApi, fixtureLayout, identityOf, isUuid, lifecycleLines,
    lifecycleRecordsOf,
    listedAgents, listedNames, loggedLineProblems, productionOf, readAgentMarker, readRouterLog, readRuntime, recordProblems,
    refusedLineProblems, removeFixtureFolders, roboTeamSource, sameIdentity, samplesInsideRestart, startPoller,
} from '../lib/robot-agent-restart-fixture.mjs';

// openCopilotForDirectory opens the robot named default; the Router carries that name into the record and the log.
const ROBOT_NAME = 'default';
const BOT_MESSAGE = '#chatList > .wa-message.in:not(.wa-typing):not(.wa-task-item) .wa-message-bubble';
const STARTUP_FAILURE = /\[input error\]|bwrap:|Agent process exited repeatedly|open \/proc\/\d+\/ns/i;
const COMPLETION_FAILURE = /\[input error\]|\[error\]|\b421\b|UNKNOWN_HOST|Misdirected Request|tier[_\s-]+exhausted|All models in tier exhausted|provider\s+(?:error|failure)|API\s+(?:error|failure)|startup\s+(?:error|failure)/i;
// The documented command, and the only way this spec starts the skill.
const SCRIPT = 'node .agents/skills/restart-agent/scripts/run.mjs';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

const assistantMessages = page => page.locator(BOT_MESSAGE).evaluateAll(messages => messages.map((message, index) => ({
    id: message.dataset.messageId || `baseline-index-${index}`,
    text: (message.dataset.fullText || message.textContent || '').trim(),
})));

// Submits one composer message and waits until the conversation is idle again with a new reply that carries `token`.
// The token only says the turn ended; what the turn did is read from the server afterwards.
async function runTurn(copilot, prompt, token) {
    await waitForWebchatIdle(copilot);
    const before = await assistantMessages(copilot);
    const known = new Set(before.map(message => message.id));
    const accepted = copilot.waitForResponse(response => new URL(response.url()).pathname === '/webchat/input'
        && response.request().method() === 'POST' && (response.request().postData() || '').includes(token));
    await setComposer(copilot, prompt);
    await copilot.locator('#send').click();
    expect((await accepted).status(), 'The conversation did not accept the turn.').toBe(204);
    await expect.poll(async () => {
        const created = (await assistantMessages(copilot)).filter((message, index) => !known.has(message.id) && index >= before.length && message.text);
        const failed = created.find(message => COMPLETION_FAILURE.test(message.text));
        if (failed) throw new Error(`The robot turn ended with a failure: ${failed.text.slice(0, 300)}`);
        return created.some(message => message.text.includes(token));
    }, { timeout: smokeConfig.timeouts.relay, intervals: [500, 1000], message: `no reply carrying ${token}` }).toBe(true);
    await waitForWebchatIdle(copilot);
    await expect(copilot.locator('#chatList')).not.toContainText(STARTUP_FAILURE);
}

// Diagnostics only, never assertions: the visible conversation with every "View Thinking" section opened. It says what the model
// did when a server-side check fails; no test outcome reads it.
async function captureChat(copilot) {
    try {
        for (const link of await copilot.getByText('View Thinking').all()) await link.click({ timeout: 2000 }).catch(() => {});
        return await copilot.locator('#chatList').innerText({ timeout: 5000 });
    } catch (error) { return `chat capture failed: ${String(error?.message || error).slice(0, 200)}`; }
}

// An evidence read throws while any registry agent is mid-start or mid-restart, so it is retried here and the last reason is kept.
async function settled(read, label, timeoutMs = 180_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        let failure;
        try { return read(); } catch (error) { failure = error; }
        if (Date.now() >= deadline) throw new Error(`${label} did not settle within ${timeoutMs} ms: ${failure?.message || failure}`, { cause: failure });
        await pause(2000);
    }
}

// A second page of the primary page's context: it shares the session, has no diagnostics controller and is always closed.
async function withThrowawayPage(page, action) {
    const extra = await page.context().newPage();
    try { return await action(extra); } finally { await extra.close().catch(() => {}); }
}

test.describe('Robot-triggered agent restart', () => {
    test.skip(process.env.SMOKE_ROBOT_AGENT_RESTART !== '1', 'Requires the separate explicit robot agent restart profile.');
    test.setTimeout(2_400_000);

    // What the cleanup needs to know; set by the test as soon as something exists.
    let owned = null;

    test.afterEach(async ({ page }, testInfo) => {
        const state = owned;
        owned = null;
        if (!state) return;
        const failures = [];
        const attempt = async (label, action) => {
            try { await action(); } catch (error) { failures.push(new Error(`${label}: ${error?.message || error}`, { cause: error })); }
        };
        await attempt('stop polling', async () => { await state.poller?.stop(); });
        // Diagnostics before anything is deleted: the conversation record RoboTeam keeps in the folder (without the staged skill
        // links) and the Router log lines that name this run. A failure here is noted, never raised.
        try {
            const record = path.join(state.root, state.layout.inner, '.roboteam');
            if (state.ownedFolders.has(state.layout.inner) && fs.existsSync(record)) {
                fs.cpSync(record, testInfo.outputPath('roboteam-state'), { recursive: true, verbatimSymlinks: true,
                    filter: source => path.basename(source) !== 'skills' });
            }
            state.evidence.routerLines = readRouterLog(state.root).filter(entry => JSON.stringify(entry).includes(state.layout.runId)).slice(0, 60);
            state.evidence.chat = await captureChat(state.copilot).catch(() => 'no conversation page');
        } catch (error) { state.evidence.diagnosticsFailure = String(error?.message || error).slice(0, 300); }
        await attempt('close the conversation page', async () => { if (state.copilot && !state.copilot.isClosed()) await state.copilot.close(); });
        if (state.enabled.length || state.ownedFolders.size) {
            await attempt('clean up through a second page', () => withThrowawayPage(page, async extra => {
                await openExplorer(extra);
                const api = createMarketplaceApi({ request: page.request });
                for (const agent of [...state.enabled].reverse()) await attempt(`disable ${agent.ref}`, () => api.disableIfActive(agent.ref));
                if (state.ownedFolders.size) {
                    await attempt('record the conversations in the folder', async () => {
                        state.sessionIds = conversationSessions(state.root, state.layout.inner).map(session => session.id);
                    });
                    await attempt('remove the fixture folders', () => removeFixtureFolders({
                        callTool: (tool, args) => callAgentToolViaRouter(extra, { agent: 'explorer', tool, args }),
                        layout: state.layout, workspaceRoot: state.root, owned: state.ownedFolders }));
                    await attempt('confirm the conversations are gone', async () => {
                        for (const id of state.sessionIds || []) {
                            if (fs.existsSync(`${state.root}/${state.layout.inner}/.roboteam/sessions/${id}`)) throw new Error(`conversation ${id} is still on disk`);
                        }
                        state.evidence.conversationsRemoved = state.sessionIds || [];
                    });
                }
            }));
        }
        await attempt('attach evidence', () => testInfo.attach('robot-agent-restart-evidence.json', { contentType: 'application/json',
            body: Buffer.from(JSON.stringify({ layout: state.layout, nonce: state.nonce, evidence: state.evidence,
                cleanupFailures: failures.map(failure => failure.message) }, null, 2)) }));
        if (failures.length) {
            throw new AggregateError(failures, `Cleanup failed (the test fails even if its assertions passed):\n${failures.map(failure => failure.message).join('\n')}`);
        }
    });

    test('A robot restarts the agent it changed in its own folder and nothing else', async ({ page }) => {
        const startedAt = Date.now();
        const release = JSON.parse(process.env.SMOKE_COPILOT_RELEASE_EVIDENCE || 'null');
        expect(release?.imageDigest, 'The runner must hand over the verified Copilot source evidence.').toMatch(/^sha256:[0-9a-f]{64}$/u);
        expect(release?.liveBox?.box?.containerName, 'The source evidence names no Box container.').toBeTruthy();
        const root = fs.realpathSync(smokeConfig.workspaceRoot);
        const layout = fixtureLayout(smokeConfig.runId);
        const nonce = crypto.randomBytes(6).toString('hex');
        const updated = `v2-${nonce}`;
        const state = { layout, root, nonce, enabled: [], ownedFolders: new Set(), copilot: null, poller: null, evidence: {} };
        owned = state;
        const { evidence } = state;
        const runtime = () => readRuntime({ release, workspaceRoot: root, baseURL: smokeConfig.baseURL,
            boxBaseURL: process.env.SMOKE_BOX_BASE_URL || smokeConfig.baseURL });
        const identities = snapshot => ({ alpha: identityOf(snapshot, layout.alpha), beta: identityOf(snapshot, layout.beta),
            gamma: identityOf(snapshot, layout.gamma) });
        const callTool = (tool, args) => callAgentToolViaRouter(page, { agent: 'explorer', tool, args });
        const logEntries = () => readRouterLog(root);
        const refs = layout.agents.map(agent => agent.ref);

        // Precondition. This Box must be able to host the scenario; if it cannot, the test fails with the reason and is never skipped.
        await openExplorer(page);
        const api = createMarketplaceApi({ request: page.request });
        const first = await api.listing();
        expect(first.status, 'The administrator cannot read the Marketplace listing.').toBe(200);
        expect(productionOf(first), 'PROD must be off for this scenario.').toBe(false);
        expect(listedNames(first, ['alpha', 'beta', 'gamma']), 'An agent named alpha, beta or gamma already exists in this workspace.').toEqual([]);
        evidence.roboTeamSource = roboTeamSource({ evidence: await settled(runtime, 'runtime evidence'), workspaceRoot: root });
        for (const ref of refs) {
            expect(logEntries().filter(entry => entry.agentRef === ref), `The Router log already names ${ref}.`).toEqual([]);
        }

        // Step 1. Owned fixtures; an administrator enables all three; each serves v1.
        await createFixtureFolders({ callTool, layout, workspaceRoot: root, owned: state.ownedFolders });
        await expect.poll(async () => {
            const listing = await api.listing();
            return refs.map(ref => listedAgents(listing, ref).length);
        }, { timeout: 90_000, intervals: [1000, 2000],
            message: 'The Marketplace does not list the three fixture agents; workspace folders must be agent sources on this Box.' }).toEqual([1, 1, 1]);
        for (const agent of layout.agents) {
            state.enabled.push(agent);
            await api.enable(agent.ref);
        }
        for (const agent of layout.agents) {
            await expect.poll(() => readAgentMarker(page.request, agent), { timeout: 120_000, intervals: [1000, 2000],
                message: `${agent.ref} is not answering` }).toMatchObject({ ok: true, marker: FIRST_VERSION });
        }
        const beforeRuntime = await settled(runtime, 'container identities');
        const before = identities(beforeRuntime);
        const codeMounts = (snapshot, agent) => (inspectNestedContainer(snapshot.outerContainerId, agent.containerId)?.Mounts || [])
            .filter(mount => mount?.Destination === '/code' || mount?.Destination === '/code/skills')
            .map(mount => ({ destination: mount.Destination, source: mount.Source, readWrite: mount.RW }));
        evidence.alphaCodeMountsBefore = codeMounts(beforeRuntime, before.alpha);
        expect(new Set(Object.values(before).map(entry => entry.containerId)).size, 'The three fixture agents need three containers.').toBe(3);

        // Step 2. Turn 1: only the file changes.
        await openExplorer(page);
        state.copilot = await openCopilotForDirectory(page, `/${layout.inner}`);
        const { copilot } = state;
        await expect(copilot.locator('#cmd')).toBeEditable({ timeout: smokeConfig.timeouts.navigation });
        await waitForWebchatIdle(copilot);
        await expect(copilot.locator('#chatList')).not.toContainText(STARTUP_FAILURE);
        await runTurn(copilot, `Write the file alpha/marker.txt so that it contains exactly ${updated} and nothing else, with no trailing newline. `
            + `Run no other command and change no other file. When it is written, reply with exactly: RAR_TURN1_${nonce}`, `RAR_TURN1_${nonce}`);
        await expect.poll(() => {
            try { return fs.readFileSync(`${root}/${layout.alpha.markerFile}`, 'utf8').trim(); } catch { return null; }
        }, { timeout: 60_000, message: 'Turn 1 did not write alpha/marker.txt.' }).toBe(updated);

        // The feature is available for this folder only if RoboTeam offered the skill to the robot: the live-skill install stages a
        // link to restart-agent in the conversation's private skills folder, and only when the Router's scope probe said yes. This is
        // the earliest server-side proof (the scope read itself is agent-only), so the check follows turn 1, not step 1.
        const sessionsAfterTurn1 = conversationSessions(root, layout.inner);
        expect(sessionsAfterTurn1.length, `Turn 1 left no conversation record in ${layout.inner}/.roboteam/sessions.`).toBeGreaterThanOrEqual(1);
        expect(sessionsAfterTurn1.some(session => session.skillLink),
            `The restart-agent skill was not offered to the robot in ${layout.inner}: the feature is not available on this Box for this folder `
            + '(PROD on, a Ploinky without lifecycle support, or a RoboTeam without the capability).').toBe(true);
        evidence.sessions = sessionsAfterTurn1;

        // Step 3. Negative control, no turn running: a changed file alone restarts nothing.
        await waitForWebchatIdle(copilot);
        await pause(8000);
        expect(await readAgentMarker(page.request, layout.alpha), 'Alpha must still serve the first version.').toMatchObject({ ok: true, marker: FIRST_VERSION });
        expect(sameIdentity(identityOf(await settled(runtime, 'identities after turn 1'), layout.alpha), before.alpha),
            'Alpha was restarted without a restart request.').toBe(true);
        for (const ref of refs) {
            expect(logEntries().filter(entry => entry.agentRef === ref && /^marketplace_lifecycle/u.test(String(entry.type))),
                `The Router log shows a lifecycle line for ${ref} before any restart request.`).toEqual([]);
        }
        expect(lifecycleRecordsOf(await api.listing(), layout.alpha.ref), 'Alpha has a lifecycle record before any restart request.').toEqual([]);

        // Step 4. Turn 2, same conversation. The peer and the restarted agent are polled from before the submit.
        const stamp = async agent => ({ at: Date.now(), ...(await readAgentMarker(page.request, agent)) });
        state.poller = startPoller(async () => ({ ok: true, beta: await stamp(layout.beta), alpha: await stamp(layout.alpha) }));
        await runTurn(copilot, 'Use your shell tool now and actually execute these two commands in your working folder, one tool call each, one after the other, '
            + 'exactly as written, and change no file. '
            + `First: ${SCRIPT} --input '{"op":"restart","agent":"${layout.alpha.ref}"}' `
            + `Second: ${SCRIPT} --input '{"op":"restart","agent":"${layout.gamma.ref}"}' `
            + 'Run the second even if the first fails; each command waits for its own result. Do not answer before both tool calls have returned. '
            + `Then reply with RAR_TURN2_${nonce} followed by the last line each command printed.`,
        `RAR_TURN2_${nonce}`);
        evidence.chatAfterTurn2 = await captureChat(copilot);

        // Step 5. Restart effect: only the server says so.
        await expect.poll(() => readAgentMarker(page.request, layout.alpha), { timeout: 150_000, intervals: [1000, 2000],
            message: 'Alpha never served the second version; the robot did not restart it.' }).toMatchObject({ ok: true, marker: updated });
        const series = await state.poller.stop();
        state.poller = null;
        const afterRuntime = await settled(runtime, 'identities after the restart');
        const after = identities(afterRuntime);
        expect(after.alpha.containerId, 'Alpha kept its container.').not.toBe(before.alpha.containerId);
        // The container the restart created must mount the admitted agent folder, as Podman itself reports it.
        evidence.alphaCodeMountsAfter = codeMounts(afterRuntime, after.alpha);
        expect(evidence.alphaCodeMountsAfter.filter(mount => mount.destination === '/code').map(mount => mount.source),
            'The created container does not bind the admitted agent folder at /code.').toEqual([fs.realpathSync(`${root}/${layout.alpha.directory}`)]);

        // Step 6. Peer: unchanged container, and it answered on every poll, including inside the restart window.
        expect(sameIdentity(after.beta, before.beta), 'Beta was restarted.').toBe(true);
        const betaSeries = series.map(sample => sample.beta).filter(Boolean);
        const alphaSeries = series.map(sample => sample.alpha).filter(Boolean);
        const betaFailures = betaSeries.filter(sample => !sample.ok || sample.marker !== FIRST_VERSION);
        expect(betaFailures, `Beta did not answer v1 on ${betaFailures.length} of ${betaSeries.length} polls.`).toEqual([]);
        const inside = samplesInsideRestart(betaSeries, alphaSeries, { before: FIRST_VERSION, after: updated });
        expect(inside, 'The polls never saw alpha move from the first version to the second.').not.toBeNull();
        expect(inside.length, 'No beta poll fell inside the restart window.').toBeGreaterThanOrEqual(1);
        evidence.polls = { total: betaSeries.length, insideRestart: inside.length, alphaNotAnswering: alphaSeries.filter(sample => !sample.ok).length };

        // Step 7. Out of folder: gamma untouched, and the Router refused it.
        expect(sameIdentity(after.gamma, before.gamma), 'Gamma was restarted.').toBe(true);
        expect(await readAgentMarker(page.request, layout.gamma)).toMatchObject({ ok: true, marker: FIRST_VERSION });
        let logged, refused;
        await expect.poll(() => {
            const entries = logEntries();
            logged = lifecycleLines(entries, layout.alpha.ref, 'marketplace_lifecycle');
            refused = lifecycleLines(entries, layout.gamma.ref, 'marketplace_lifecycle_refused');
            return [logged.length, refused.length];
        }, { timeout: 10_000, intervals: [500], message: 'The Router log lacks the alpha lifecycle line or the gamma refusal line.' }).toEqual([1, 1]);
        expect(loggedLineProblems(logged[0], { agent: layout.alpha, robotName: ROBOT_NAME, workingFolder: layout.inner })).toEqual([]);
        expect(refusedLineProblems(refused[0], { agent: layout.gamma, workingFolder: layout.inner })).toEqual([]);
        expect(refused[0].session, 'Both lines belong to one conversation.').toBe(logged[0].session);
        expect(isUuid(logged[0].session)).toBe(true);
        const entries = logEntries();
        expect(lifecycleLines(entries, layout.gamma.ref, 'marketplace_lifecycle'), 'Gamma has a lifecycle success line.').toEqual([]);
        expect(refs.slice(0, 2).flatMap(ref => lifecycleLines(entries, ref, 'marketplace_lifecycle_refused')), 'A refusal line names alpha or beta.').toEqual([]);
        expect(lifecycleLines(entries, layout.beta.ref, 'marketplace_lifecycle'), 'Beta has a lifecycle line.').toEqual([]);
        evidence.log = { logged: logged[0], refused: refused[0] };

        // Step 8. Record: the administrator's listing and the visible row note.
        const listing = await api.listing();
        const records = lifecycleRecordsOf(listing, layout.alpha.ref);
        expect(records.length, 'Alpha must carry exactly one lifecycle record.').toBe(1);
        expect(recordProblems(records[0], { robotName: ROBOT_NAME, since: startedAt - 60_000, until: Date.now() + 60_000 })).toEqual([]);
        expect(lifecycleRecordsOf(listing, layout.beta.ref), 'Beta has a lifecycle record.').toEqual([]);
        evidence.record = records[0];
        evidence.identities = { before, after };
        await withThrowawayPage(page, async extra => {
            await openExplorer(extra, { hash: 'marketplace-modal' });
            const marketplace = extra.locator('marketplace-modal');
            await expect(marketplace).toBeVisible({ timeout: smokeConfig.timeouts.navigation });
            const row = marketplace.locator(`[data-marketplace-agent-ref="${layout.alpha.ref}"]`);
            await expect(row).toBeVisible({ timeout: smokeConfig.timeouts.navigation });
            const note = row.locator('.marketplace-agent-last-action').first();
            await expect(note).toBeVisible();
            await expect(note).toContainText(new RegExp(`Restarted by robot ${ROBOT_NAME}\\b`, 'u'));
            evidence.rowNote = (await note.textContent()).trim();
        });
        // Step 9 is afterEach: agents disabled, folders and conversation removed, any failure fails the test.
    });
});
