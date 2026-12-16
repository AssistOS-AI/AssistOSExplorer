import { test } from 'node:test';
import assert from 'node:assert/strict';
import { train, score, calibration, replay } from './behaviorReplay.mjs';

test('challenger abstains on flat history and missing vectors', () => {
    assert.deepEqual(train(Array(1440).fill(2)), []);
    assert.equal(score([], Array(20).fill(2), 19), null);
});
test('frozen challenger flags synthetic spike and sustained change', () => {
    const normal = (i) => 2 + 0.5 * Math.sin(2 * Math.PI * i / 31) + 0.25 * Math.cos(2 * Math.PI * i / 7);
    const history = Array.from({ length: 1440 }, (_, i) => normal(i));
    const models = train(history);
    assert.equal(models.length, 4);
    const run = (change) => {
        const values = [...history, ...Array.from({ length: 12 }, (_, i) => normal(1440 + i) + change(i))];
        return Array.from({ length: 12 }, (_, i) => score(models, values, 1440 + i));
    };
    assert.deepEqual(run(() => 0), Array(12).fill(false));
    assert.deepEqual(run((i) => i === 0 ? 38 : 0), [...Array(9).fill(true), ...Array(3).fill(false)]);
    assert.deepEqual(run(() => 38), [...Array(8).fill(true), ...Array(4).fill(false)]);
});
test('calibration keeps missing denominator and excludes indirect exits', () => {
    const events = Object.freeze([{ identityResolved: true, known: false, directExit: true, continuous: true, arrivalAt: 0, exitAt: 10000, signals: { downloadTool: true } }, { initial: true }]);
    assert.deepEqual(calibration(events), { resolved: 1, unfamiliar: 1, unfamiliarFraction: 1, short: 1, excluded: 1, exclusions: { initial: 1, disappearance: 0, transfer: 0, execReplacement: 0, unavailable: 0 }, intervalsMs: [10000], signals: { downloadTool: 1, pipeToShell: 0 } });
    assert.equal(calibration([]).unfamiliarFraction, null);
});

// Synthetic labels and tuning are fixed before the holdout is scored. This is not a promotion claim.
test('chronological held-out sustained and pattern events report each detector', async () => {
    const floors = { arrivals: 5, processes: 3, cpu: 25, rss: 64 };
    for (const [key, floor] of Object.entries(floors)) {
        const normal = (i) => 100 + 0.5 * Math.sin(2 * Math.PI * i / 31) + 0.25 * Math.cos(2 * Math.PI * i / 7);
        const training = Object.freeze(Array.from({ length: 2880 }, (_, i) => normal(i)));
        const rows = [], labels = [];
        const add = (kind, change) => {
            const start = rows.length;
            for (let j = 0; j < 12; j++) rows.push(Object.freeze({ value: normal(2880 + rows.length) + change(j) }));
            labels.push(Object.freeze({ kind, start, end: rows.length - 1 }));
            for (let j = 0; j < 20; j++) rows.push(Object.freeze({ value: normal(2880 + rows.length) }));
        };
        for (let i = 0; i < 20; i++) add('sustained', () => floor + 3 + i / 10);
        for (let i = 0; i < 20; i++) add('pattern', (j) => j % 2 ? 0 : floor * 2);
        add('near-threshold', () => floor - 2);
        add('spike', (j) => j === 0 ? floor * 2 : 0);
        const result = await replay(training, Object.freeze(rows), key, Object.freeze(labels));
        assert.equal(result.reference.count, 2880);
        assert.equal(result.usableModels, 4);
        const sustained = result.outcomes.filter((x) => x.kind === 'sustained');
        assert.equal(sustained.length, 20);
        assert.ok(sustained.filter((x) => x.detections.level <= 4 && x.detections.level !== null).length >= 18);
        const patterns = result.outcomes.filter(x => x.kind === 'pattern');
        assert.equal(patterns.length, 20);
        assert.equal(patterns.filter(x => x.detections.pattern !== null).length, 20);
        assert.ok(patterns.every(x => x.detections.level === null));
        assert.equal(result.unobservable, 0);
        assert.equal(result.outcomes.find((x) => x.kind === 'spike').detections.level, null);
        assert.equal(result.outcomes.find((x) => x.kind === 'near-threshold').detections.level, null);
    }
});

test('missing minutes break persistence and calibration records exclusion reasons', async () => {
    const training = Array(1440).fill(2);
    const rows = [40, 40, null, 40, 40, 40].map((value) => ({ value }));
    const result = await replay(training, rows, 'cpu', [{ start: 0, end: 5 }]);
    assert.deepEqual(result.minutes.map((m) => m.level), [false, false, false, false, false, true]);
    assert.equal(result.minutes[2].pattern, null);
    const counters = calibration([{ disappearance: true }, { transfer: true }, { execReplacement: true }, {}]);
    assert.deepEqual(counters.exclusions, { initial: 0, disappearance: 1, transfer: 1, execReplacement: 1, unavailable: 1 });
    assert.equal(counters.unfamiliarFraction, null);
});

test('empty training history is unobservable, never a zero upper limit', async () => {
    for (const history of [[], Array(1440).fill(null)]) {
        const result = await replay(history, [{ value: 40 }, { value: 40 }, { value: 40 }], 'cpu', [{ start: 0, end: 2 }]);
        assert.equal(result.referenceReady, false);
        assert.equal(result.unobservable, 1);
        assert.equal(result.counts.level.matched, 0);
        assert.equal(result.outcomes[0].detections.level, null);
    }
});
