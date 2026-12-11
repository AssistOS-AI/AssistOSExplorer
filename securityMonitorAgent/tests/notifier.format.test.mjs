import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildAlert, buildSummary, makeDeliveryId, publishedFields } from '../lib/notifier/format.mjs';
import { normalizeRecipients, normalizeSettings, validateEmailSettingsPatch } from '../lib/notifier/util.mjs';
import { createHarness, makeFinding, runFor } from '../lib/notifier/testing.mjs';

const CANARY = 'CANARY-7f3a9c41d2e8';

// A finding that carries the canary everywhere the masking and the allow-list must keep it out.
function canaryFinding(overrides = {}) {
    return makeFinding({
        title: 'Remote shell',
        program: {
            pid: 7, start: 1, gen: 1, name: 'curl',
            cmd: { text: 'curl -H "Authorization: Bearer [masked]" --token=[masked] https://example.org', rawLength: 90, args: 4, truncated: false },
            exe: { path: '/usr/bin/curl', sha256: CANARY }, script: { path: '/work/run.sh', sha256: CANARY },
            env: { SECRET_TOKEN: CANARY }, environment: [`API_KEY=${CANARY}`], argv: ['curl', CANARY], uid: 1000, origin: 'tree', nested: false,
        },
        owner: { kind: 'agent', agent: 'x', container: 'c', instance: 'i', enableGeneration: 1, imageRef: 'img', imageId: 'id', canary: CANARY },
        scan: { matches: [{ rule: 'x', excerpt: CANARY }] },
        ai: { risk: 'high', explanation: `The model saw ${CANARY}` },
        notes: [{ text: `admin note ${CANARY}` }],
        env: { SECRET_TOKEN: CANARY },
        ...overrides,
    });
}

test('A6 [7b]: no canary in the alert payload, the outbox or the status call when findings carry only masked text', async () => {
    const h = createHarness();
    h.source.add(canaryFinding({ id: 'c1', firstAt: h.clock.now() }));
    await runFor(h.notifier, h.clock, 30_000);
    assert.equal(h.stub.sent.length, 1);
    assert.match(h.stub.sent[0].body, /Authorization: Bearer \[masked\]/, 'the published (masked) command text is shown');
    const everything = JSON.stringify([h.stub.payloads, [...h.repo.entries.values()], h.source.history]);
    assert.ok(!everything.includes(CANARY), 'no canary anywhere in what was sent or stored');
});

test('A6 [7b]: no canary in the daily summary', async () => {
    const h = createHarness();
    await h.notifier.tick();
    h.clock.advance(1000);
    h.source.add(canaryFinding({ id: 'c2', severity: 'medium', firstAt: h.clock.now() }));
    h.source.offAgents.push({ agent: 'AchillesIDE/x', since: h.clock.now(), by: CANARY, note: CANARY });
    h.source.gaps.push({ agent: 'AchillesIDE/x', from: h.clock.now() - 10, to: h.clock.now(), reason: 'reconnect', detail: CANARY });
    h.clock.advance(1000);
    await h.notifier.sendSummaryNow();
    assert.equal(h.stub.sent.length, 1);
    assert.ok(!JSON.stringify(h.stub.payloads).includes(CANARY));
});

test('only the allow-listed published fields are read from a finding', () => {
    const fields = publishedFields(canaryFinding({ id: 'c3' }));
    assert.deepEqual(Object.keys(fields).sort(), ['agent', 'cmd', 'cmdTruncated', 'count', 'exePath', 'firstAt', 'id', 'lastAt', 'name', 'origin',
        'ownerKind', 'rule', 'scriptPath', 'severity', 'title'].sort());
    assert.ok(!JSON.stringify(fields).includes(CANARY));
});

test('subject at most 200 characters without line breaks; body at most 20,000, whatever the finding holds', () => {
    const finding = makeFinding({ title: `Line one\r\nBcc: attacker@example.org\n${'t'.repeat(5000)}`, agent: `agent\r\n${'a'.repeat(500)}`,
        program: { name: 'n'.repeat(5000), cmd: { text: `x\r\n${'c'.repeat(100_000)}`, truncated: true }, exe: { path: 'p'.repeat(9000) } } });
    const { subject, body } = buildAlert(finding);
    assert.ok(subject.length <= 200 && subject.length >= 1);
    assert.ok(!/[\r\n]/.test(subject));
    assert.ok(body.length <= 20_000);
    const summary = buildSummary({ findings: Array.from({ length: 5000 }, (_, i) => makeFinding({ id: `s${i}`, severity: 'low', title: 'y'.repeat(1000) })),
        from: 0, to: 1, cap: 5000 });
    assert.ok(summary.body.length <= 20_000, `summary body ${summary.body.length}`);
    assert.ok(summary.subject.length <= 200);
});

test('recipients: at most 10, distinct, valid by the campaign rule', () => {
    const list = ['a@example.org', 'A@example.org', 'not-an-address', 'b@example.org', 'c@x', 'd@example.org ', '', null,
        ...Array.from({ length: 12 }, (_, i) => `r${i}@example.org`)];
    const { recipients, invalid } = normalizeRecipients(list);
    assert.equal(recipients.length, 10);
    assert.equal(new Set(recipients).size, 10);
    assert.deepEqual(recipients.slice(0, 3), ['a@example.org', 'b@example.org', 'd@example.org']);
    assert.ok(invalid.includes('not-an-address') && invalid.includes('c@x'));
    assert.ok(invalid.length >= 2 + 5, 'the addresses over ten are reported as dropped');
});

test('settings: flat fields, defaults, validation', () => {
    // The core settings object today: { email: { recipients } }. `enabled` defaults to on, the hour to 07 UTC.
    assert.deepEqual(normalizeSettings(undefined), { enabled: true, recipients: [], invalidRecipients: [], summaryHourUtc: 7 });
    assert.deepEqual(normalizeSettings({ email: { recipients: ['x@example.org'] } }),
        { enabled: true, recipients: ['x@example.org'], invalidRecipients: [], summaryHourUtc: 7 });
    const s = normalizeSettings({ email: { enabled: false, recipients: ['x@example.org', 'bad'], summaryHourUtc: 30 } });
    assert.equal(s.enabled, false);
    assert.equal(s.summaryHourUtc, 7);
    assert.deepEqual(s.invalidRecipients, ['bad']);
    assert.equal(validateEmailSettingsPatch({ recipients: ['bad'] })?.includes('invalid'), true);
    assert.equal(validateEmailSettingsPatch({ recipients: Array.from({ length: 11 }, (_, i) => `a${i}@example.org`) })?.includes('at most 10'), true);
    assert.equal(validateEmailSettingsPatch({ enabled: 'yes' })?.includes('true or false'), true);
    assert.equal(validateEmailSettingsPatch({ summaryHourUtc: 24 })?.includes('0 to 23'), true);
    assert.equal(validateEmailSettingsPatch({ enabled: true, recipients: ['x@example.org'], summaryHourUtc: 6 }), null);
});

test('delivery ids: contract characters only, at most 128, lossy cleanup cannot collide', () => {
    const id = makeDeliveryId('abc123', 'alert', 'f/1 weird?');
    assert.match(id, /^[A-Za-z0-9._:-]{1,128}$/);
    assert.notEqual(makeDeliveryId('abc123', 'alert', 'f/1'), makeDeliveryId('abc123', 'alert', 'f_1'));
    assert.ok(makeDeliveryId('abc123', 'alert', 'x'.repeat(500)).length <= 128);
});
