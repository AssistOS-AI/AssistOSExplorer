import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHarness, HOUR, makeFinding, runFor } from '../lib/notifier/testing.mjs';

const MINUTE = 60 * 1000;
const codes = (health) => health.warnings.map((warning) => warning.code);

test('A10a [7b]: one High finding, a second for the same agent within the hour -> exactly one send within 90 s, then none', async () => {
    const h = createHarness();
    h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 90_000);
    assert.equal(h.stub.sent.length, 1, 'one e-mail within 90 seconds');
    assert.equal(h.stub.sent[0].kind, 'alert');
    assert.deepEqual(h.stub.sent[0].recipients, ['one@example.org', 'two@example.org']);

    h.source.add(makeFinding({ id: 'f2', rule: 'R7', title: 'Disguise', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 50 * MINUTE);
    assert.equal(h.stub.sent.length, 1, 'the second High finding of the same agent is held');
    assert.equal(h.source.emailState('f2'), 'held');
    assert.equal(h.source.emailState('f1'), 'sent');
    assert.ok(h.source.findings.has('f2'), 'the held finding is still on the page');
});

test('A10a [7b]: another agent is not held, and the hold ends after one hour', async () => {
    const h = createHarness();
    h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 30_000);
    h.source.add(makeFinding({ id: 'f2', agent: 'AchillesIDE/gitAgent', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 30_000);
    assert.equal(h.stub.sent.length, 2, 'a different agent gets its own alert');

    h.source.add(makeFinding({ id: 'f3', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 30_000);
    assert.equal(h.stub.sent.length, 2, 'held inside the hour');
    await runFor(h.notifier, h.clock, HOUR);
    h.source.add(makeFinding({ id: 'f4', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 30_000);
    assert.equal(h.stub.sent.length, 3, 'after the hour a new High finding of the first agent alerts again');
    assert.equal(h.source.emailState('f3'), 'held');
    assert.equal(h.source.emailState('f4'), 'sent');
});

test('"Disabled agent is running again" goes out immediately, even while the agent\'s hold is running', async () => {
    const h = createHarness();
    h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 30_000);
    h.source.add(makeFinding({ id: 'f2', rule: 'disabled-agent-running', title: 'Disabled agent is running again', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 30_000);
    assert.equal(h.stub.sent.length, 2);
    assert.match(h.stub.sent[1].subject, /Disabled agent is running again/);
    assert.equal(h.source.emailState('f2'), 'sent');
});

test('Medium and Low findings never send an immediate e-mail', async () => {
    const h = createHarness();
    h.source.add(makeFinding({ id: 'm1', severity: 'medium', firstAt: h.clock.now() }));
    h.source.add(makeFinding({ id: 'l1', severity: 'low', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 5 * MINUTE);
    assert.equal(h.stub.sent.length, 0);
    assert.equal(h.stub.calls.length, 0);
});

test('a finding reported again with a raised rating (notifyAt) alerts once, a repeat does not', async () => {
    const h = createHarness();
    h.source.add(makeFinding({ id: 'f1', severity: 'medium', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 30_000);
    assert.equal(h.stub.sent.length, 0);
    const finding = h.source.findings.get('f1');
    finding.severity = 'high';
    finding.notifyAt = h.clock.now();
    await runFor(h.notifier, h.clock, 5 * MINUTE);
    assert.equal(h.stub.sent.length, 1);
    await runFor(h.notifier, h.clock, 5 * MINUTE);
    assert.equal(h.stub.sent.length, 1, 'the same finding is never sent twice');
});

test('a rating raised later by a path that moves no time stamp (the AI opinion) still alerts, once', async () => {
    const h = createHarness();
    h.source.add(makeFinding({ id: 'ai1', severity: 'medium', firstAt: h.clock.now() }));
    h.source.add(makeFinding({ id: 'other', severity: 'low', firstAt: h.clock.now() + 1000 }));
    await runFor(h.notifier, h.clock, 30_000);
    h.source.findings.get('ai1').severity = 'high';          // firstAt and lastAt are older than the notifier's cursor
    await runFor(h.notifier, h.clock, 2 * MINUTE);
    assert.equal(h.stub.sent.length, 1);
    assert.equal(h.source.emailState('ai1'), 'sent');
    await runFor(h.notifier, h.clock, 5 * MINUTE);
    assert.equal(h.stub.sent.length, 1);
});

test('A10a [7b]: not connected -> a page warning and no retry loop', async () => {
    const h = createHarness();
    h.stub.connected = false;
    h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 10 * MINUTE);
    const sendCalls = h.stub.calls.filter((call) => call.outcome === 'not_connected');
    assert.equal(sendCalls.length, 1, 'one attempt, no loop');
    assert.equal(h.stub.sent.length, 0);
    assert.equal(h.stub.statusCalls, 1, 'one status probe in ten minutes');
    const health = await h.notifier.getHealth();
    assert.ok(codes(health).includes('csvmail_not_connected'));
    assert.ok(!codes(health).includes('csvmail_busy'));
    assert.equal(h.source.emailState('f1'), 'not_connected');
    assert.equal((await h.repo.getEntry([...h.repo.entries.keys()][0])).state, 'not_connected');
});

test('A10a [7b]: not connected, then connected -> the slow probe releases the kept alert', async () => {
    const h = createHarness();
    h.stub.connected = false;
    h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 5 * MINUTE);
    h.stub.connected = true;
    await runFor(h.notifier, h.clock, 5 * MINUTE);
    assert.equal(h.stub.sent.length, 0, 'not before the probe interval');
    await runFor(h.notifier, h.clock, 10 * MINUTE);
    assert.equal(h.stub.sent.length, 1, 'sent after the next probe found CSV Mail connected');
    const ids = h.stub.calls.map((call) => call.deliveryId);
    assert.equal(new Set(ids).size, 1, 'resubmitted with the same delivery id, not abandoned');
    assert.deepEqual(h.stub.calls.map((call) => call.outcome), ['not_connected', 'sent']);
    assert.ok(h.stub.statusCalls <= 2, `status re-checked at most every 15 minutes (${h.stub.statusCalls} calls in 20 minutes)`);
    assert.equal(h.source.emailState('f1'), 'sent');
    assert.ok(!codes(await h.notifier.getHealth()).includes('csvmail_not_connected'));
});

test('A10a [7b]: no route (CSV Mail absent) is "not connected", not a loop and not an error storm', async () => {
    const h = createHarness();
    h.stub.routeAbsent = true;
    h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 10 * MINUTE);
    assert.equal(h.stub.sent.length, 0);
    assert.ok(codes(await h.notifier.getHealth()).includes('csvmail_not_connected'));
    assert.equal(h.source.emailState('f1'), 'not_connected');
});

test('A10a [7b]: busy -> retried with a growing delay, never reported as not connected', async () => {
    const h = createHarness();
    h.stub.busy = true;
    h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
    const attemptTimes = [];
    for (let elapsed = 0; elapsed < 20 * MINUTE; elapsed += 5000) {
        const before = h.stub.calls.length;
        await h.notifier.tick();
        if (h.stub.calls.length > before) attemptTimes.push(h.clock.now());
        h.clock.advance(5000);
    }
    assert.ok(attemptTimes.length >= 4, `retried several times (${attemptTimes.length})`);
    assert.ok(attemptTimes.length <= 8, 'but not hammered');
    const gaps = attemptTimes.slice(1).map((time, i) => time - attemptTimes[i]);
    for (let i = 1; i < gaps.length; i += 1) assert.ok(gaps[i] >= gaps[i - 1], `delays grow: ${gaps.join(',')}`);
    assert.ok(gaps[gaps.length - 1] > gaps[0]);
    const health = await h.notifier.getHealth();
    assert.ok(codes(health).includes('csvmail_busy'));
    assert.ok(!codes(health).includes('csvmail_not_connected'));
    assert.equal(h.source.emailState('f1'), 'queued');

    h.stub.busy = false;
    await runFor(h.notifier, h.clock, 20 * MINUTE);
    assert.equal(h.stub.sent.length, 1, 'sent once CSV Mail is free again');
    assert.ok(!codes(await h.notifier.getHealth()).includes('csvmail_busy'));
});

test('stopping -> retried later, not "not connected"', async () => {
    const h = createHarness();
    h.stub.stopping = true;
    h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 3 * MINUTE);
    assert.ok(h.stub.calls.length >= 1 && h.stub.calls.length <= 3);
    assert.ok(!codes(await h.notifier.getHealth()).includes('csvmail_not_connected'));
    h.stub.stopping = false;
    await runFor(h.notifier, h.clock, 10 * MINUTE);
    assert.equal(h.stub.sent.length, 1);
});

test('an unexpected failure is retried with a growing delay under the same delivery id', async () => {
    const h = createHarness();
    h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
    h.stub.crashAfterNextAccept = true;
    await runFor(h.notifier, h.clock, 5 * MINUTE);
    const ids = new Set(h.stub.calls.map((call) => call.deliveryId));
    assert.equal(ids.size, 1, 'the retry reuses the delivery id');
    assert.equal(h.stub.sent.length, 1, 'CSV Mail sent once; the retry was a replay');
    assert.deepEqual(h.stub.calls.map((call) => call.outcome), ['sent', 'replayed']);
    assert.equal(h.source.emailState('f1'), 'sent');
});

test('e-mail off or no recipient: nothing is sent, findings are marked, no flood when it is switched on later', async () => {
    const h = createHarness({ settings: { enabled: false } });
    h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 2 * MINUTE);
    assert.equal(h.stub.calls.length, 0);
    assert.equal(h.source.emailState('f1'), 'skipped');
    h.config.email.enabled = true;
    await runFor(h.notifier, h.clock, 2 * MINUTE);
    assert.equal(h.stub.sent.length, 0, 'the old finding does not send afterwards');

    h.config.email.recipients = [];
    const health = await h.notifier.getHealth();
    assert.ok(codes(health).includes('email_no_recipients'));
});

// ---- review fix batch 1: N1 (tool errors), the hold, N2 (seen records), nits ------------------------------------------

const alertMails = (h) => h.stub.sent.filter((mail) => mail.kind === 'alert');
const alertEntries = async (h) => (await h.repo.listEntries({ kind: 'alert' }));
const DAY_MS = 24 * HOUR;

test('N1: a tool error from the runtime (a CSV Mail restart or drain) is temporary: the same delivery id is resubmitted and the alert goes out', async () => {
    const h = createHarness();
    h.stub.toolErrors.push('connect ECONNREFUSED /dev/shm/csvmail-runtime-x/control.sock');
    h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 20_000);
    let [entry] = await alertEntries(h);
    assert.equal(entry.state, 'pending', 'kept, not failed');
    assert.equal(entry.note, 'error');
    assert.equal(entry.attempts, 1);
    assert.ok(codes(await h.notifier.getHealth()).includes('csvmail_error'), 'the banner says CSV Mail could not be reached');
    assert.ok(!codes(await h.notifier.getHealth()).includes('csvmail_config_error'), 'and not that the message was invalid');
    assert.equal(h.source.emailState('f1'), 'queued');
    await runFor(h.notifier, h.clock, 5 * MINUTE);
    [entry] = await alertEntries(h);
    assert.equal(entry.state, 'sent');
    assert.equal(h.stub.sent.length, 1, 'one e-mail');
    assert.deepEqual(h.stub.calls.map((call) => call.outcome), ['tool_error', 'sent']);
    assert.equal(new Set(h.stub.calls.map((call) => call.deliveryId)).size, 1, 'the retry reuses the delivery id');
    assert.equal(h.source.emailState('f1'), 'sent');
    assert.ok(!codes(await h.notifier.getHealth()).includes('csvmail_error'));
});

test('N1: a tool error that keeps coming is retried with a growing delay, never ended as failed, and always under one delivery id', async () => {
    const h = createHarness();
    h.stub.toolErrorAlways = "tool worker pool 'csvMailAgent' is shutting down";
    h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
    const attempts = [];
    for (let elapsed = 0; elapsed < 3 * HOUR; elapsed += 15_000) {
        const before = h.stub.calls.length;
        await h.notifier.tick();
        if (h.stub.calls.length > before) attempts.push(h.clock.now());
        h.clock.advance(15_000);
    }
    const [entry] = await alertEntries(h);
    assert.equal(entry.state, 'pending');
    assert.ok(attempts.length >= 5 && attempts.length <= 12, `retried, not hammered (${attempts.length})`);
    const gaps = attempts.slice(1).map((time, i) => time - attempts[i]);
    for (let i = 1; i < gaps.length; i += 1) assert.ok(gaps[i] >= gaps[i - 1], `delays grow: ${gaps.join(',')}`);
    assert.equal(new Set(h.stub.calls.map((call) => call.deliveryId)).size, 1);
    assert.equal(h.stub.sent.length, 0);
    h.stub.toolErrorAlways = null;
    await runFor(h.notifier, h.clock, HOUR);
    assert.equal((await alertEntries(h))[0].state, 'sent', 'delivered once CSV Mail answers again');
});

test('N1: only CSV Mail\'s own invalid-input texts end an entry as failed, and the page says it needs a configuration fix', async () => {
    for (const text of ['Invalid alert input: body.', 'Invalid tool arguments.']) {
        const h = createHarness();
        h.stub.toolErrors.push(text);
        h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
        await runFor(h.notifier, h.clock, 5 * MINUTE);
        const [entry] = await alertEntries(h);
        assert.equal(entry.state, 'failed', text);
        assert.match(entry.note, /^rejected/);
        assert.equal(h.stub.calls.length, 1, 'not resubmitted');
        assert.ok(codes(await h.notifier.getHealth()).includes('csvmail_config_error'));
    }
});

test('N1: "Access denied." keeps the entry (not_connected, access_denied), warns, and is re-checked only by the slow probe', async () => {
    const h = createHarness();
    h.stub.toolErrors.push('Access denied.');
    h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 10 * MINUTE);
    const [entry] = await alertEntries(h);
    assert.equal(entry.state, 'not_connected');
    assert.equal(entry.note, 'access_denied');
    assert.equal(h.stub.calls.length, 1, 'no retry loop');
    assert.ok(codes(await h.notifier.getHealth()).includes('csvmail_access_denied'));
    await runFor(h.notifier, h.clock, 20 * MINUTE);
    assert.equal((await alertEntries(h))[0].state, 'sent', 'the slow status probe found CSV Mail answering and the kept alert went out');
});

test('N1 (hold-and-raise a): an entry that ended with nothing sent never starts a hold, so the agent\'s next High finding still alerts', async () => {
    const h = createHarness();
    h.stub.toolErrors.push('Invalid alert input: recipients.');      // the final case: the entry fails, nothing is sent
    h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 10 * MINUTE);
    assert.equal((await alertEntries(h))[0].state, 'failed');
    h.source.add(makeFinding({ id: 'f2', rule: 'R10', title: 'Remote shell pattern', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 2 * MINUTE);
    assert.equal(h.source.emailState('f2'), 'sent', 'not held behind an e-mail that never left');
    assert.equal(h.stub.sent.length, 1);
    assert.match(h.stub.sent[0].subject, /Remote shell pattern/);
});

test('N1: an alert the mail server refused for every recipient sent nothing, so it starts no hold; one accepted (or uncertain) recipient does', async () => {
    const refused = createHarness();
    refused.stub.rejectFor.add('one@example.org');
    refused.stub.rejectFor.add('two@example.org');
    refused.source.add(makeFinding({ id: 'f1', firstAt: refused.clock.now() }));
    await runFor(refused.notifier, refused.clock, 2 * MINUTE);
    assert.equal((await alertEntries(refused))[0].state, 'failed');
    refused.stub.rejectFor.clear();
    refused.source.add(makeFinding({ id: 'f2', rule: 'R10', firstAt: refused.clock.now() }));
    await runFor(refused.notifier, refused.clock, 2 * MINUTE);
    assert.equal(refused.source.emailState('f2'), 'sent');

    for (const setup of [(stub) => stub.rejectFor.add('one@example.org'), (stub) => stub.uncertainFor.add('one@example.org'), () => {}]) {
        const h = createHarness();
        setup(h.stub);
        h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
        await runFor(h.notifier, h.clock, 2 * MINUTE);
        h.source.add(makeFinding({ id: 'f2', rule: 'R10', firstAt: h.clock.now() }));
        await runFor(h.notifier, h.clock, 2 * MINUTE);
        assert.equal(h.source.emailState('f2'), 'held', 'something left, so the hour\'s hold applies');
    }
});

test('N1: a failed entry does not extend a hold that a sent alert started', async () => {
    const h = createHarness();
    h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 30_000);                       // sent, the hold runs for one hour from here
    await runFor(h.notifier, h.clock, 40 * MINUTE);
    h.source.add(makeFinding({ id: 'f2', rule: 'disabled-agent-running', title: 'Disabled agent is running again', firstAt: h.clock.now() }));
    h.stub.toolErrors.push('Invalid alert input: subject.');         // the immediate alert is refused for good, 40 minutes in
    await runFor(h.notifier, h.clock, 2 * MINUTE);
    assert.deepEqual((await alertEntries(h)).map((entry) => entry.state).sort(), ['failed', 'sent']);
    await runFor(h.notifier, h.clock, 20 * MINUTE);                  // the sent alert's hour is over; the failed one would hold to 1 h 40
    h.source.add(makeFinding({ id: 'f3', rule: 'R7', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 2 * MINUTE);
    assert.equal(h.source.emailState('f3'), 'sent', 'the hold ended an hour after the alert that was sent');
});

test('N2 (prune-realert case 1): a skipped High finding that is still open is not alerted after its record is 90 days old', async () => {
    const h = createHarness({ settings: { enabled: false } });
    h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 2 * MINUTE);
    h.config.email.enabled = true;
    await runFor(h.notifier, h.clock, 2 * MINUTE);
    assert.equal(h.stub.sent.length, 0);
    h.clock.advance(91 * DAY_MS);
    for (let i = 0; i < 4; i += 1) { await h.notifier.tick(); h.clock.advance(15_000); }
    assert.equal(alertMails(h).length, 0, 'the open finding is not e-mailed 91 days later (a daily summary may go out)');
    assert.equal((await alertEntries(h)).length, 0, 'no alert entry was stored');
    assert.equal((await h.repo.getSeen(['f1'])).f1.disposition, 'skipped', 'its record is still kept');
});

test('N2 (prune-realert case 2): a held finding that is still open is not alerted when an acknowledged one is pruned; only the closed finding\'s record goes', async () => {
    const h = createHarness();
    h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 60_000);
    h.source.add(makeFinding({ id: 'f2', rule: 'R10', title: 'Remote shell pattern', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 60_000);
    assert.equal(h.stub.sent.length, 1);
    assert.equal(h.source.emailState('f2'), 'held');
    h.source.findings.get('f1').status = 'acknowledged';
    h.clock.advance(91 * DAY_MS);
    for (let i = 0; i < 4; i += 1) { await h.notifier.tick(); h.clock.advance(15_000); }
    assert.equal(alertMails(h).length, 1, 'still one alert mail (a daily summary may go out)');
    const seen = await h.repo.getSeen(['f1', 'f2']);
    assert.deepEqual(Object.keys(seen), ['f2'], 'the closed finding\'s record is pruned, the open one\'s is kept');
});

test('N2: a record whose finding is gone is pruned after 90 days, a younger one is kept, and a failing findings source prunes no record', async () => {
    const h = createHarness();
    h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 60_000);
    assert.deepEqual(Object.keys(await h.repo.getSeen(['f1'])), ['f1']);
    h.source.findings.delete('f1');
    h.clock.advance(30 * DAY_MS);
    await h.notifier.tick();
    assert.deepEqual(Object.keys(await h.repo.getSeen(['f1'])), ['f1'], 'not yet 90 days old');
    h.clock.advance(61 * DAY_MS);
    const readable = h.source.listHighFindings;
    let reads = 0;
    h.source.listHighFindings = async () => { reads += 1; if (reads % 2 === 0) throw new Error('core unavailable'); return readable(); };   // the scan reads it, the pruning cannot
    await h.notifier.tick();
    assert.equal(reads, 2, 'the pruning asked, and could not be answered');
    assert.deepEqual(Object.keys(await h.repo.getSeen(['f1'])), ['f1'], 'nothing is pruned while the open findings cannot be read');
    h.source.listHighFindings = readable;
    h.clock.advance(15_000);
    await h.notifier.tick();
    assert.deepEqual(Object.keys(await h.repo.getSeen(['f1'])), [], 'pruned once the finding is known to be gone');
});

test('nit: when the status cannot be read, a deferral is taken as a transport problem, not as a spent allowance', async () => {
    const h = createHarness();
    h.stub.transportFailFor.add('two@example.org');         // one recipient accepted, one not handed to the mail server
    h.stub.statusFails = true;
    h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 2 * MINUTE);
    const [entry] = await alertEntries(h);
    assert.equal(entry.state, 'deferred');
    assert.equal(entry.note, 'transport');
    const health = await h.notifier.getHealth();
    assert.ok(!codes(health).includes('email_allowance_exhausted'));
    assert.ok(codes(health).includes('csvmail_error'));
    h.stub.transportFailFor.clear();
    h.stub.statusFails = false;
    await runFor(h.notifier, h.clock, 20 * MINUTE);
    assert.equal((await alertEntries(h))[0].state, 'sent', 'the deferred recipient was re-attempted after deferredUntil');
});

// ---- follow-up: an unexpected error on one entry holds nobody else back -----------------------------------------------

const RUNTIME_ERROR = 'connect ECONNREFUSED /dev/shm/csvmail-runtime-x/control.sock';
const poison = (stub) => { stub.toolErrorWhen = (input) => (/Known miner name/.test(input.subject) ? RUNTIME_ERROR : null); };
const callsFor = (h, deliveryId) => h.stub.calls.filter((call) => call.deliveryId === deliveryId);

test('follow-up: entry A fails with a runtime error for good while entry B (another agent\'s High alert) and the daily summary are sent on schedule', async () => {
    const h = createHarness({ start: Date.UTC(2026, 11, 11, 6, 30, 0) });
    poison(h.stub);
    h.source.add(makeFinding({ id: 'a1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 2 * MINUTE);
    const [a] = await alertEntries(h);
    assert.deepEqual([a.state, a.note], ['pending', 'error']);
    assert.ok(a.attempts >= 1);
    h.source.add(makeFinding({ id: 'b1', agent: 'AchillesIDE/gitAgent', rule: 'R10', title: 'Remote shell pattern', firstAt: h.clock.now() }));
    const addedAt = h.clock.now();
    await runFor(h.notifier, h.clock, 30_000);
    assert.equal(h.source.emailState('b1'), 'sent', 'B went out within one pass, not behind A\'s backoff');
    assert.ok(h.clock.now() - addedAt <= 30_000);
    await runFor(h.notifier, h.clock, 45 * MINUTE);                     // past 07:00: the daily summary is due
    assert.equal(h.stub.sent.filter((mail) => mail.kind === 'summary').length, 1, 'the summary was sent while A kept failing');
    const [entryA] = (await alertEntries(h)).filter((entry) => entry.agent === 'AchillesIDE/roboWorkAgent');
    assert.equal(entryA.state, 'pending');
    assert.ok(entryA.attempts >= 4 && entryA.attempts <= 9, `A backs off on its own: ${entryA.attempts} attempts in 47 minutes`);
    assert.equal(new Set(callsFor(h, entryA.deliveryId).map((call) => call.deliveryId)).size, 1);
    assert.equal(h.stub.sent.filter((mail) => mail.kind === 'alert').length, 1, 'only B\'s mail');
    // The delays grow and stop at 30 minutes: 30 s, 60 s, 2 min, 4 min ... (stored on the entry as nextAttemptAt).
    assert.equal(entryA.nextAttemptAt - entryA.updatedAt, Math.min(30 * MINUTE, 30_000 * 2 ** (entryA.attempts - 1)));
});

test('follow-up: an entry that keeps failing with runtime errors gives up after 50 attempts: failed, "gave up ...", banner, and it starts no hold', async () => {
    const h = createHarness();
    h.stub.toolErrorAlways = RUNTIME_ERROR;
    h.source.add(makeFinding({ id: 'a1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 40 * HOUR, 30_000);
    const [entry] = await alertEntries(h);
    assert.equal(entry.state, 'failed');
    assert.equal(entry.note, 'gave up after repeated CSV Mail errors');
    assert.equal(entry.attempts, 50);
    assert.equal(callsFor(h, entry.deliveryId).length, 50, 'exactly 50 attempts, all under one delivery id');
    assert.equal(h.stub.sent.length, 0);
    const health = await h.notifier.getHealth();
    assert.ok(codes(health).includes('csvmail_gave_up'));
    assert.ok(!codes(health).includes('email_failed'), 'and it is not reported as a mail-server rejection');
    assert.equal(h.source.emailState('a1'), 'failed');
    h.stub.toolErrorAlways = null;
    h.source.add(makeFinding({ id: 'a2', rule: 'R10', title: 'Remote shell pattern', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 2 * MINUTE);
    assert.equal(h.source.emailState('a2'), 'sent', 'the agent\'s next High finding is not held behind an alert that was never sent');
});

test('follow-up: giving up starts no hold even right after it (cap of 3)', async () => {
    const h = createHarness({ options: { maxErrorAttempts: 3 } });
    h.stub.toolErrorAlways = RUNTIME_ERROR;
    h.source.add(makeFinding({ id: 'a1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 5 * MINUTE);
    assert.equal((await alertEntries(h))[0].state, 'failed');
    h.stub.toolErrorAlways = null;
    h.source.add(makeFinding({ id: 'a2', rule: 'R10', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, MINUTE);
    assert.equal(h.source.emailState('a2'), 'sent');
});

test('follow-up: service-wide states still gate every entry: not_connected, busy and stopping send one request, not one per entry', async () => {
    for (const state of ['connected', 'busy', 'stopping']) {
        const h = createHarness();
        poison(h.stub);
        h.source.add(makeFinding({ id: 'a1', firstAt: h.clock.now() }));
        await runFor(h.notifier, h.clock, MINUTE);                      // A is erroring on its own backoff
        h.stub.toolErrorWhen = null;
        if (state === 'connected') h.stub.connected = false; else h.stub[state] = true;
        const before = h.stub.calls.length;
        h.source.add(makeFinding({ id: 'b1', agent: 'AchillesIDE/gitAgent', rule: 'R10', firstAt: h.clock.now() }));
        h.source.add(makeFinding({ id: 'c1', agent: 'AchillesIDE/dpuAgent', rule: 'R7', firstAt: h.clock.now() }));
        await h.notifier.tick();
        assert.equal(h.stub.calls.length - before, 1, `${state}: one request answered the whole pass`);
        assert.equal(h.stub.sent.length, 0);
        const entries = await alertEntries(h);
        if (state === 'connected') assert.ok(entries.filter((entry) => entry.agent !== 'AchillesIDE/roboWorkAgent').every((entry) => entry.state === 'not_connected'));
        else assert.ok(entries.every((entry) => entry.state === 'pending'));
    }
});

// ---- follow-up 2: a wedged CSV Mail, tool-not-found and Router refusals, the prune bookkeeping ---------------------------

test('wedged CSV Mail (case c): 12 due entries, every call ends in the 115 s client timeout: at most one call per pass, health stays fresh with csvmail_error, backoff applies', async () => {
    const h = createHarness();
    h.stub.wedged = true;
    for (let i = 0; i < 12; i += 1) h.source.add(makeFinding({ id: `w${i}`, agent: `A/agent${i}`, firstAt: h.clock.now() }));
    let totalCalls = 0;
    for (let pass = 0; pass < 6; pass += 1) {
        const startedAt = h.clock.now();
        const before = h.stub.calls.length;
        const { health } = await h.notifier.tick();
        const calls = h.stub.calls.length - before;
        totalCalls += calls;
        assert.ok(calls <= 1, `pass ${pass}: ${calls} calls`);
        assert.ok(h.clock.now() - startedAt <= 2 * 60_000, `pass ${pass} took ${(h.clock.now() - startedAt) / 1000} s`);
        assert.ok(h.clock.now() - health.at <= 2 * 60_000, 'the published health is not older than one call');
        assert.ok(codes(health).includes('csvmail_error'), 'the banner says CSV Mail could not be reached');
        const stored = await h.repo.kvGet('health');
        assert.ok(h.clock.now() - stored.at <= 2 * 60_000);
        const tried = (await alertEntries(h)).find((entry) => entry.deliveryId === h.stub.calls.at(-1).deliveryId);
        assert.ok(tried.nextAttemptAt > h.clock.now(), 'the backoff runs from the end of the attempt, not from the start of the pass');
        assert.equal(tried.updatedAt, h.clock.now(), 'and the entry records when the attempt ended');
        h.clock.advance(15_000);
    }
    assert.equal(totalCalls, 6, 'one entry tried per pass');
    assert.equal(new Set(h.stub.calls.map((call) => call.deliveryId)).size, 6, 'a different entry each time: one entry\'s backoff holds back no other');
    // CSV Mail comes back: a healthy entry is sent within a few passes.
    h.stub.wedged = false;
    h.source.add(makeFinding({ id: 'healthy', agent: 'A/healthy', rule: 'R10', firstAt: h.clock.now() }));
    for (let pass = 0; pass < 3 && h.source.emailState('healthy') !== 'sent'; pass += 1) { await h.notifier.tick(); h.clock.advance(15_000); }
    assert.equal(h.source.emailState('healthy'), 'sent');
});

const notFoundError = (message = 'MCP error -32602: Tool csvmail_alert_send not found') => () => Object.assign(new Error(message), { code: -32602 });
const routerRefusal = (statusCode = 200) => () => Object.assign(new Error('Access denied'), { code: -32003, data: { code: 'AGENT_POLICY_DENIED' }, statusCode });

test('follow-up 2: a CSV Mail without the alert tools (tool not found or disabled, or a Router refusal) is "not connected": entry kept, re-checked every 15 minutes, never given up', async () => {
    for (const thrown of [notFoundError(), notFoundError('MCP error -32602: Tool csvmail_alert_send disabled'), routerRefusal(200), routerRefusal(403)]) {
        const h = createHarness();
        h.stub.sendThrows = thrown;
        h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
        await runFor(h.notifier, h.clock, 20 * HOUR, 60_000);
        const [entry] = (await alertEntries(h));
        assert.equal(entry.state, 'not_connected', thrown().message);
        assert.equal(h.stub.sent.length, 0);
        const sends = h.stub.calls.filter((call) => call.outcome === 'thrown').length;
        assert.ok(sends >= 70 && sends <= 85, `one send per 15-minute probe, not a loop (${sends} in 20 hours)`);
        assert.ok(h.stub.statusCalls <= 85);
        assert.ok(codes(await h.notifier.getHealth()).includes('csvmail_not_connected'));
        h.stub.sendThrows = null;
        await runFor(h.notifier, h.clock, 20 * MINUTE, 60_000);
        assert.equal((await alertEntries(h))[0].state, 'sent', 'sent after the next probe once the tools exist');
    }
});

test('follow-up 2: a schema mismatch (-32602) is not "not connected": it stays a temporary error', async () => {
    const h = createHarness();
    h.stub.sendThrows = notFoundError('MCP error -32602: Invalid arguments for tool csvmail_alert_send: required');
    h.source.add(makeFinding({ id: 'f1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 5 * MINUTE);
    const [entry] = await alertEntries(h);
    assert.deepEqual([entry.state, entry.note], ['pending', 'error']);
});

test('follow-up 2: pruning is recorded as done when the open High list is at its cap, so the findings are not fetched on every pass', async () => {
    const h = createHarness({ options: { highListCap: 2 } });
    h.source.add(makeFinding({ id: 'a', agent: 'A/a', firstAt: h.clock.now() }));
    h.source.add(makeFinding({ id: 'b', agent: 'A/b', firstAt: h.clock.now() }));
    let reads = 0;
    const read = h.source.listHighFindings;
    h.source.listHighFindings = async () => { reads += 1; return read(); };
    await runFor(h.notifier, h.clock, 10 * MINUTE);                 // 40 passes
    assert.equal(reads, 40 + 1, 'one read per pass for the scan, and one for the pruning on the first pass only');
    assert.ok(await h.repo.kvGet('lastPruneAt'));
    assert.ok(Object.keys(await h.repo.getSeen(['a', 'b'])).length === 2);
});
