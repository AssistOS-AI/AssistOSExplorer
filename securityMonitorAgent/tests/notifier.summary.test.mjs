import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHarness, DAY, HOUR, makeFinding, runFor } from '../lib/notifier/testing.mjs';

const MINUTE = 60 * 1000;

function seedA19(h) {
    const now = h.clock.now();
    h.source.add(makeFinding({ id: 'm1', severity: 'medium', rule: 'R4', title: 'Download and run', agent: 'AchillesIDE/gitAgent', firstAt: now - 2 * HOUR }));
    h.source.add(makeFinding({ id: 'm2', severity: 'medium', rule: 'new-program', title: 'New program', agent: 'AchillesIDE/dpuAgent', firstAt: now - HOUR }));
    h.source.offAgents.push({ agent: 'AchillesIDE/webmeetAgent', since: now - 3 * HOUR });
    h.source.gaps.push({ agent: 'AchillesIDE/gitAgent', from: now - 5 * HOUR, to: now - 4 * HOUR, reason: 'stream reconnect' });
}

test('A19 [7b]: two Medium findings, one agent switched off, one gap, trigger the summary -> one summary lists all three kinds', async () => {
    const h = createHarness({ start: Date.UTC(2026, 11, 11, 3, 0, 0) });
    await h.notifier.tick();                       // first pass: the window starts here
    h.clock.advance(5 * HOUR);
    seedA19(h);
    h.clock.advance(HOUR);
    const result = await h.notifier.sendSummaryNow();
    assert.ok(result.entry, 'a summary entry was stored');
    assert.equal(h.stub.sent.length, 1, 'one send');
    const mail = h.stub.sent[0];
    assert.equal(mail.kind, 'summary');
    assert.match(mail.body, /Findings \(2\)/);
    assert.match(mail.body, /Download and run/);
    assert.match(mail.body, /New program/);
    assert.match(mail.body, /Monitoring switched off \(1\)[\s\S]*webmeetAgent/);
    assert.match(mail.body, /Coverage gaps \(1\)[\s\S]*gitAgent[\s\S]*stream reconnect/);
    assert.match(mail.subject, /2 findings, 1 agent off, 1 coverage gap/);
    assert.equal(h.source.emailState('m1'), 'in_summary');
    assert.equal(h.source.emailState('m2'), 'in_summary');
    assert.equal(h.source.findings.get('m1').email.summaryState, 'sent');
});

test('A4 [7b]: the daily summary lists the switched-off agent even when nothing else happened', async () => {
    const h = createHarness({ start: Date.UTC(2026, 11, 11, 3, 0, 0) });
    h.source.offAgents.push({ agent: 'AchillesIDE/roboWorkAgent', since: h.clock.now() - 2 * HOUR });
    await runFor(h.notifier, h.clock, 6 * HOUR, 5 * MINUTE);   // 03:00 to 09:00, the summary hour is 07:00
    assert.equal(h.stub.sent.length, 1);
    assert.match(h.stub.sent[0].body, /Monitoring switched off \(1\)[\s\S]*roboWorkAgent/);
    assert.match(h.stub.sent[0].body, /Findings \(0\)[\s\S]*None\./);
});

test('the scheduled summary goes out once a day, at the configured hour (UTC)', async () => {
    const h = createHarness({ start: Date.UTC(2026, 11, 11, 3, 0, 0), settings: { summaryHourUtc: 6 } });
    h.source.offAgents.push({ agent: 'AchillesIDE/roboWorkAgent', since: h.clock.now() });
    await runFor(h.notifier, h.clock, 2 * HOUR, 5 * MINUTE);
    assert.equal(h.stub.sent.length, 0, 'before the summary hour');
    await runFor(h.notifier, h.clock, 2 * HOUR, 5 * MINUTE);
    assert.equal(h.stub.sent.length, 1, 'at the hour');
    await runFor(h.notifier, h.clock, 20 * HOUR, 10 * MINUTE);
    assert.equal(h.stub.sent.length, 1, 'not again the same day');
    await runFor(h.notifier, h.clock, 6 * HOUR, 10 * MINUTE);
    assert.equal(h.stub.sent.length, 2, 'once more the next day');
    assert.notEqual(h.stub.sent[0].deliveryId, h.stub.sent[1].deliveryId);
});

test('an empty period sends no summary, and the window moves on', async () => {
    const h = createHarness({ start: Date.UTC(2026, 11, 11, 3, 0, 0) });
    await runFor(h.notifier, h.clock, 30 * HOUR, 30 * MINUTE);
    assert.equal(h.stub.sent.length, 0);
    assert.equal(h.stub.calls.length, 0);
});

test('a High finding that was e-mailed or held is still in the summary, marked as such', async () => {
    const h = createHarness({ start: Date.UTC(2026, 11, 11, 6, 0, 0) });
    await h.notifier.tick();
    h.source.add(makeFinding({ id: 'h1', firstAt: h.clock.now(), title: 'First miner' }));
    await runFor(h.notifier, h.clock, 2 * MINUTE);
    h.source.add(makeFinding({ id: 'h2', rule: 'R7', title: 'Second finding', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 5 * MINUTE);
    assert.equal(h.stub.sent.length, 1);
    await runFor(h.notifier, h.clock, 2 * HOUR, 5 * MINUTE);   // past 07:00
    assert.equal(h.stub.sent.length, 2);
    const body = h.stub.sent[1].body;
    assert.match(body, /Findings \(2\)/);
    assert.match(body, /First miner.*\(e-mailed at once\)/);
    assert.match(body, /Second finding.*\(held after an earlier alert\)/);
    assert.equal(h.source.emailState('h1'), 'sent', 'the alerted finding keeps the state of its own e-mail');
    assert.equal(h.source.emailState('h2'), 'in_summary');
});

test('a large summary stays within 20,000 characters and says how much was left out', async () => {
    const h = createHarness({ start: Date.UTC(2026, 11, 11, 3, 0, 0) });
    await h.notifier.tick();
    h.clock.advance(HOUR);
    for (let i = 0; i < 400; i += 1) {
        h.source.add(makeFinding({ id: `m${i}`, severity: 'medium', title: `Finding number ${i} ${'x'.repeat(150)}`, firstAt: h.clock.now() }));
        h.source.gaps.push({ agent: `agent-${i}`, from: h.clock.now() - 1000, to: h.clock.now(), reason: 'gap '.repeat(40) });
        h.source.offAgents.push({ agent: `AchillesIDE/off${i}`, since: h.clock.now() });
    }
    await h.notifier.sendSummaryNow();
    assert.equal(h.stub.sent.length, 1);
    const { body, subject } = h.stub.sent[0];
    assert.ok(body.length <= 20_000, `body length ${body.length}`);
    assert.ok(subject.length <= 200);
    assert.match(body, /and 340 more findings/);
    assert.match(body, /Findings \(400\)/);
});

test('a manual summary with e-mail off is refused, and a scheduled one does not accumulate while off', async () => {
    const h = createHarness({ start: Date.UTC(2026, 11, 11, 3, 0, 0), settings: { enabled: false } });
    h.source.offAgents.push({ agent: 'AchillesIDE/roboWorkAgent', since: h.clock.now() });
    assert.deepEqual(await h.notifier.sendSummaryNow(), { skipped: 'not_configured' });
    await runFor(h.notifier, h.clock, 30 * HOUR, 30 * MINUTE);
    assert.equal(h.stub.calls.length, 0);
    h.config.email.enabled = true;
    await runFor(h.notifier, h.clock, DAY, 30 * MINUTE);
    assert.equal(h.stub.sent.length, 1, 'the next scheduled summary goes out once e-mail is on');
});

test('N3 (hold-and-raise b): a Medium finding raised to High by the AI while the agent is held is in the next summary, marked as held', async () => {
    const h = createHarness({ start: Date.UTC(2026, 11, 11, 6, 0, 0) });
    h.source.add(makeFinding({ id: 'm1', severity: 'medium', rule: 'R4', title: 'Download and run', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 2 * HOUR);                                     // the 07:00 summary lists m1 as Medium
    assert.equal(h.stub.sent.filter((mail) => mail.kind === 'summary').length, 1);
    h.clock.set(Date.UTC(2026, 11, 12, 9, 0, 0));
    h.source.add(makeFinding({ id: 'h1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, MINUTE);                                       // h1 alerts: the agent is held for an hour
    assert.equal(h.stub.sent.filter((mail) => mail.kind === 'alert').length, 1);
    assert.ok(h.source.raiseSeverity('m1', 'high', h.clock.now()), 'the opinion raises it as the store does: severity and notifyAt');
    await runFor(h.notifier, h.clock, MINUTE);
    assert.equal(h.source.emailState('m1'), 'held', 'no second mail inside the hour');
    assert.equal(h.stub.sent.filter((mail) => mail.kind === 'alert').length, 1);
    h.clock.set(Date.UTC(2026, 11, 13, 7, 0, 30));
    await runFor(h.notifier, h.clock, MINUTE);
    const summaries = h.stub.sent.filter((mail) => mail.kind === 'summary');
    assert.equal(summaries.length, 3, 'one per day');
    assert.match(summaries.at(-1).body, /Download and run/, 'the raised finding is in the summary');
    assert.match(summaries.at(-1).body, /held after an earlier alert/);
    assert.equal(h.source.findings.get('m1').email.summaryState, 'sent');
});

test('N3: the fake source follows the store\'s contract: a raise moves notifyAt, a lower or equal rating changes nothing', async () => {
    const h = createHarness();
    h.source.add(makeFinding({ id: 'm1', severity: 'medium', firstAt: 5 }));
    assert.equal(h.source.raiseSeverity('m1', 'low', 100), false);
    assert.equal(h.source.raiseSeverity('m1', 'medium', 100), false);
    assert.equal(h.source.findings.get('m1').notifyAt, undefined);
    assert.equal(h.source.raiseSeverity('m1', 'high', 100), true);
    assert.deepEqual([h.source.findings.get('m1').severity, h.source.findings.get('m1').notifyAt], ['high', 100]);
    assert.equal(h.source.raiseSeverity('nope', 'high', 100), false);
});
