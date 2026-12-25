import test from 'node:test';
import assert from 'node:assert/strict';
import { needsReview, textReview } from '../lib/text-context.mjs';
import heads from '../lib/text-classifiers.json' with { type: 'json' };

const left = { score: 0.1, vector: [1, 0], start: 0, end: 800 };
const center = { score: 0.53, vector: [1, 0], start: 600, end: 1400 };
const right = { score: 0.2, vector: [1, 0], start: 1200, end: 2000 };

test('only an isolated borderline document alert with two similar neighbors can be discounted', () => {
    assert.equal(needsReview(center, left, right), false);
    assert.equal(needsReview(center, left, right, heads.request), true);
    assert.equal(needsReview(center, null, right), true);
    assert.equal(needsReview(center, left, null), true);
    assert.equal(needsReview(center, left, { ...right, vector: [0, 1] }), true);
    assert.equal(needsReview(center, { ...left, end: 600 }, right), true);
    assert.equal(needsReview(center, left, { ...right, score: 0.6 }), true);
    assert.equal(needsReview({ ...center, score: 0.7 }, left, right), true);
});

test('one-window lookahead retains edge alerts and chooses the strongest surviving passage', () => {
    const review = textReview({ weights: [1, 0], bias: 0, threshold: 0.527, contextCutoff: 0.44 });
    const vector = x => [x, Math.sqrt(1 - x*x)];
    for (const [i, x] of [-0.05, 0.12, -0.05, 0.11].entries()) {
        review.add(vector(x), { start: i*600, end: i*600 + 800 });
    }
    assert.deepEqual(review.finish().range, { start: 1800, end: 2600 });
});
