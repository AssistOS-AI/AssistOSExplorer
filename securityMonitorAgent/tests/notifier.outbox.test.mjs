import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { applyNotifierMigrations } from '../lib/notifier/migrations.mjs';
import { emailStateOf } from '../lib/notifier/outbox.mjs';
import { createMemoryRepo, createSqlRepo } from '../lib/notifier/repos.mjs';
import { createHarness, DAY, HOUR, makeFinding, runFor } from '../lib/notifier/testing.mjs';

const MINUTE = 60 * 1000;
const codes = (health) => health.warnings.map((warning) => warning.code);

const REPOS = [
    ['memory', () => createMemoryRepo()],
    ['sql', () => { const db = new DatabaseSync(':memory:'); applyNotifierMigrations(db); return createSqlRepo(db); }],
];

// The outbox row, the finding's e-mail state and the health counts must tell the same story.
async function assertAgree(h) {
    const entries = await h.repo.listEntries({ limit: 1000 });
    assert.ok(entries.length > 0);
    for (const entry of entries) {
        if (entry.kind !== 'alert') continue;
        for (const id of entry.findingIds) {
            assert.equal(h.source.emailState(id), emailStateOf(entry), `finding ${id} and outbox entry ${entry.deliveryId} (${entry.state}) agree`);
            assert.equal(h.source.findings.get(id).email.deliveryId, entry.deliveryId);
        }
    }
}

for (const [repoName, makeRepo] of REPOS) {
    const harness = (options = {}) => createHarness({ repo: makeRepo(), ...options });

    test(`A32 [7b] (${repoName}): outbox and finding states agree through three alerts, a rejected recipient and an uncertain result`, async () => {
        const h = harness();
        h.stub.rejectFor.add('two@example.org');
        h.source.add(makeFinding({ id: 'a1', agent: 'AchillesIDE/a', firstAt: h.clock.now() }));
        await runFor(h.notifier, h.clock, 30_000);
        h.stub.rejectFor.clear();
        h.stub.uncertainFor.add('one@example.org');
        h.source.add(makeFinding({ id: 'a2', agent: 'AchillesIDE/b', firstAt: h.clock.now() }));
        await runFor(h.notifier, h.clock, 30_000);
        h.stub.uncertainFor.clear();
        h.source.add(makeFinding({ id: 'a3', agent: 'AchillesIDE/c', firstAt: h.clock.now() }));
        await runFor(h.notifier, h.clock, 30_000);
        await assertAgree(h);

        const [e1, e2, e3] = await h.repo.listEntries({});
        assert.equal(e1.state, 'partial');
        assert.deepEqual(e1.results, { 'one@example.org': 'accepted', 'two@example.org': 'rejected' });
        assert.equal(h.source.emailState('a1'), 'partial');
        assert.equal(e2.hasUncertain, true);
        assert.equal(h.source.emailState('a2'), 'uncertain');
        assert.equal(e3.state, 'sent');
        assert.equal(h.source.emailState('a3'), 'sent');

        // Nothing is resent: not the partial one, not the uncertain one.
        const callsBefore = h.stub.calls.length;
        await runFor(h.notifier, h.clock, 3 * HOUR, 5 * MINUTE);
        assert.equal(h.stub.calls.length, callsBefore, 'no automatic resend of a final or uncertain delivery');
        const health = await h.notifier.getHealth();
        assert.ok(codes(health).includes('email_uncertain'));
        await assertAgree(h);
    });

    test(`A32 [7b] (${repoName}): stopped right after the mail server accepted -> restart resubmits the same delivery id, CSV Mail replays, one mail`, async () => {
        const h = harness();
        h.stub.crashAfterNextAccept = true;
        h.source.add(makeFinding({ id: 'r1', firstAt: h.clock.now() }));
        await h.notifier.tick();
        const [stored] = await h.repo.listEntries({});
        assert.equal(stored.state, 'pending', 'no final state is stored: the answer never arrived');
        assert.equal(h.stub.sent.length, 1, 'the mail server accepted once');

        h.restart();                                        // a new process: nothing kept in memory
        h.clock.advance(1000);
        await h.notifier.tick();
        assert.deepEqual(h.stub.calls.map((call) => call.outcome), ['sent', 'replayed']);
        assert.deepEqual(new Set(h.stub.calls.map((call) => call.deliveryId)), new Set([stored.deliveryId]), 'same delivery id');
        assert.equal(h.stub.sent.length, 1, 'never sent twice');
        const [after] = await h.repo.listEntries({});
        assert.equal(after.state, 'sent');
        await assertAgree(h);
    });

    test(`A32 [7b] (${repoName}): every entry without a final state is resubmitted after a restart, not-connected ones included`, async () => {
        const h = harness();
        h.stub.connected = false;
        h.source.add(makeFinding({ id: 'p1', agent: 'AchillesIDE/a', firstAt: h.clock.now() }));
        h.source.add(makeFinding({ id: 'p2', agent: 'AchillesIDE/b', firstAt: h.clock.now() }));
        await runFor(h.notifier, h.clock, 2 * MINUTE);
        assert.equal(h.stub.sent.length, 0);
        const ids = (await h.repo.listEntries({})).map((entry) => entry.deliveryId).sort();
        h.stub.connected = true;
        h.restart();
        await h.notifier.tick();
        assert.equal(h.stub.sent.length, 2);
        assert.deepEqual(h.stub.sent.map((mail) => mail.deliveryId).sort(), ids, 'each under the id it was stored with');
        await assertAgree(h);
    });

    test(`A32 [7b] (${repoName}): allowance spent -> the alert is kept, the banner says so, it is sent after the allowance frees; the summary share is untouched`, async () => {
        const h = harness();
        h.stub.spend(40, h.clock.now() - HOUR);              // the alert pool of the rolling 24 hours is gone (40 of 40)
        h.source.add(makeFinding({ id: 'd1', firstAt: h.clock.now() }));
        await runFor(h.notifier, h.clock, 5 * MINUTE);
        const [entry] = await h.repo.listEntries({});
        assert.equal(entry.state, 'deferred');
        assert.equal(h.source.emailState('d1'), 'deferred');
        assert.ok(codes(await h.notifier.getHealth()).includes('email_allowance_exhausted'), 'health flag while deferred');
        assert.equal(h.stub.sent.length, 0);

        h.source.add(makeFinding({ id: 'd2', severity: 'medium', firstAt: h.clock.now() }));
        const summary = await h.notifier.sendSummaryNow();
        assert.equal(summary.entry.state, 'sent', 'the reserved share still serves the daily summary');
        assert.equal(h.stub.sent.length, 1);
        assert.equal(h.stub.sent[0].kind, 'summary');
        assert.ok(codes(await h.notifier.getHealth()).includes('email_allowance_exhausted'), 'still flagged while the alert waits');

        // No loop while waiting: one deferred answer, then silence until the allowance frees (23 hours later).
        await runFor(h.notifier, h.clock, 22 * HOUR, 10 * MINUTE);
        assert.equal(h.stub.calls.filter((call) => call.outcome === 'deferred').length, 1);
        assert.equal(h.stub.sent.length, 1);

        await runFor(h.notifier, h.clock, 2 * HOUR, 10 * MINUTE);
        assert.equal(h.stub.sent.length, 2, 'the kept alert went out');
        const [done] = await h.repo.listEntries({ kind: 'alert' });
        assert.equal(done.state, 'sent');
        assert.equal(h.stub.sent[1].deliveryId, done.deliveryId, 'the retry is a repeat of the same delivery id; CSV Mail re-attempts the deferred recipients');
        assert.deepEqual(h.stub.calls.filter((call) => call.deliveryId === done.deliveryId).map((call) => call.outcome), ['deferred', 'sent']);
        assert.equal(h.source.emailState('d1'), 'sent');
        assert.ok(!codes(await h.notifier.getHealth()).includes('email_allowance_exhausted'), 'flag cleared');
        await assertAgree(h);
    });

    test(`A32 [7b] (${repoName}): half of the recipients deferred -> only those are sent again later, the result is merged per recipient`, async () => {
        const h = harness();
        h.stub.spend(39, h.clock.now() - HOUR);              // one delivery left in the alert pool
        h.source.add(makeFinding({ id: 'q1', firstAt: h.clock.now() }));
        await runFor(h.notifier, h.clock, 2 * MINUTE);
        let [entry] = await h.repo.listEntries({});
        assert.equal(entry.state, 'deferred');
        assert.deepEqual(entry.results, { 'one@example.org': 'accepted', 'two@example.org': 'deferred' });
        await runFor(h.notifier, h.clock, 24 * HOUR, 10 * MINUTE);
        [entry] = await h.repo.listEntries({});
        assert.equal(entry.state, 'sent');
        assert.deepEqual(entry.results, { 'one@example.org': 'accepted', 'two@example.org': 'accepted' });
        // (the scheduled summary of the next morning is a separate mail and is left out here)
        assert.deepEqual(h.stub.sent.filter((mail) => mail.kind === 'alert').map((mail) => mail.recipients), [['one@example.org'], ['two@example.org']]);
    });

    test(`A32 [7b] (${repoName}): a restart while deferred does not lose the entry or hammer CSV Mail`, async () => {
        const h = harness();
        h.stub.spend(40, h.clock.now() - HOUR);
        h.source.add(makeFinding({ id: 'w1', firstAt: h.clock.now() }));
        await runFor(h.notifier, h.clock, 2 * MINUTE);
        h.restart();
        await runFor(h.notifier, h.clock, 2 * MINUTE);
        assert.equal(h.stub.sent.length, 0);
        const deferredCalls = h.stub.calls.filter((call) => call.outcome === 'deferred' || call.outcome === 'replayed');
        assert.ok(deferredCalls.length <= 2, `at most one answer per process: ${deferredCalls.length}`);
        await runFor(h.notifier, h.clock, DAY, 10 * MINUTE);
        assert.equal(h.stub.sent.filter((mail) => mail.kind === 'alert').length, 1);
        assert.equal(h.source.emailState('w1'), 'sent');
    });
}

test('A32 [7b]: the summary pool is separate: a spent alert pool does not defer a summary, and a spent summary pool does not defer an alert', async () => {
    const h = createHarness();
    h.stub.spend(10, h.clock.now() - HOUR, 'summary');
    h.source.add(makeFinding({ id: 'sp1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 30_000);
    assert.equal(h.source.emailState('sp1'), 'sent');
    h.source.add(makeFinding({ id: 'sp2', severity: 'medium', firstAt: h.clock.now() }));
    const summary = await h.notifier.sendSummaryNow();
    assert.equal(summary.entry.state, 'deferred', 'the summary pool is spent');
    assert.ok(codes(await h.notifier.getHealth()).includes('email_allowance_exhausted'));
});

test('a message CSV Mail could not hand to the mail server is deferred for 15 minutes under the same id, and is not called an allowance problem', async () => {
    const h = createHarness();
    h.stub.transportFailFor.add('two@example.org');
    h.source.add(makeFinding({ id: 'tf1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 2 * MINUTE);
    let [entry] = await h.repo.listEntries({});
    assert.equal(entry.state, 'deferred');
    assert.equal(entry.note, 'transport');
    assert.deepEqual(entry.results, { 'one@example.org': 'accepted', 'two@example.org': 'deferred' });
    const health = await h.notifier.getHealth();
    assert.ok(!codes(health).includes('email_allowance_exhausted'));
    assert.ok(codes(health).includes('csvmail_error'));
    h.stub.transportFailFor.clear();
    await runFor(h.notifier, h.clock, 20 * MINUTE);
    [entry] = await h.repo.listEntries({});
    assert.equal(entry.state, 'sent');
    assert.deepEqual(h.stub.calls.map((call) => call.deliveryId).filter((id, i, all) => all.indexOf(id) === i), [entry.deliveryId]);
});

test('a thrown tool refusal (invalid input) is not retried: the entry fails, the page shows a configuration problem', async () => {
    const h = createHarness();
    const original = h.stub.createAgentClient;
    let calls = 0;
    h.stub.createAgentClient = async (name) => {
        const client = await original(name);
        return { ...client, async callTool(tool, args) {
            // What Ploinky answers when CSV Mail throws its fixed invalid-input text. (This test threw a JSON-RPC -32602 before
            // review N1; that is a tool-not-found or schema error now handled as temporary, see notifier.client.test.mjs.)
            if (tool === 'csvmail_alert_send') { calls += 1; return { content: [{ type: 'text', text: 'MCP error -32603: Invalid alert input: recipients.' }], isError: true }; }
            return client.callTool(tool, args);
        } };
    };
    const { createCsvMailClient } = await import('../lib/notifier/csvMailClient.mjs');
    const { createNotifier } = await import('../lib/notifier/notifier.mjs');
    const notifier = createNotifier({ findingsSource: h.source, csvMail: createCsvMailClient({ createAgentClient: h.stub.createAgentClient }),
        repo: h.repo, getSettings: () => h.config, clock: h.clock });
    h.source.add(makeFinding({ id: 'cf1', firstAt: h.clock.now() }));
    await runFor(notifier, h.clock, 30 * MINUTE);
    assert.equal(calls, 1, 'no retry');
    const [entry] = await h.repo.listEntries({});
    assert.equal(entry.state, 'failed');
    assert.match(entry.note, /^rejected/);
    assert.equal(h.source.emailState('cf1'), 'failed');
    assert.ok(codes(await notifier.getHealth()).includes('csvmail_config_error'));
});

test('a failed e-mail-state update on a finding is retried on the next pass and flagged meanwhile', async () => {
    const h = createHarness();
    h.source.failSetState = true;
    h.source.add(makeFinding({ id: 'z1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 30_000);
    assert.ok(codes(await h.notifier.getHealth()).includes('email_state_sync_failed'));
    assert.equal(h.stub.sent.length, 1);
    h.source.failSetState = false;
    await runFor(h.notifier, h.clock, 30_000);
    assert.equal(h.source.emailState('z1'), 'sent');
    assert.ok(!codes(await h.notifier.getHealth()).includes('email_state_sync_failed'));
});

test('an outbox entry is stored before the call (the send sees it already in the outbox)', async () => {
    const h = createHarness();
    let seenInOutbox = null;
    const original = h.stub.handleSend;
    h.stub.handleSend = (input) => {
        seenInOutbox = [...h.repo.entries.values()].map((entry) => entry.submitId);
        return original(input);
    };
    h.source.add(makeFinding({ id: 'o1', firstAt: h.clock.now() }));
    await h.notifier.tick();
    assert.equal(seenInOutbox.length, 1);
    assert.equal(seenInOutbox[0], h.stub.sent[0].deliveryId);
});

test('delivery ids carry an instance token so a rebuilt database cannot collide with ids CSV Mail already stored', async () => {
    const a = createHarness();
    const b = createHarness();
    for (const h of [a, b]) {
        h.source.add(makeFinding({ id: 'same', firstAt: h.clock.now() }));
        await h.notifier.tick();
    }
    assert.notEqual(a.stub.sent[0].deliveryId, b.stub.sent[0].deliveryId);
    assert.match(a.stub.sent[0].deliveryId, /^[A-Za-z0-9._:-]{1,128}$/);
});
