import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyImage, classifyText, requiresTextReview } from '../lib/local-classifier.mjs';

function textModel(signal, second = [-3, 2, 0]) {
    const tokenizer = (value, { text_pair }) => text_pair ? { size: value.length } : { input_ids: { size: 20 } };
    const model = ({ size }) => ({ logits: {
        tolist: () => Array.from({ length: size }, (_, index) => index === 0 ? [signal, 1, 0] : index === 1 ? second : [-3, 2, 0]),
    } });
    model.config = { label2id: { entailment: 0 } };
    return async () => ({ tokenizer, model });
}

test('text classification preserves the neutral NLI outcome and keeps a range for review', async () => {
    const sample = 'A sample description for review.';
    assert.equal(await classifyText(sample, textModel(-3)), null);
    const { score, ...finding } = await classifyText(sample, textModel(1.1));
    assert.ok(score >= 0.35 && score < 0.55);
    assert.deepEqual(finding, {
        reason: 'classification-uncertain', detail: 'uncertain-text-score', category: 'sexually_explicit', range: { start: 0, end: sample.length },
    });
    assert.equal((await classifyText(sample, textModel(4))).reason, 'sexually_explicit');
});

test('image classification asks for review if the highest scores are too close', async () => {
    const model = async () => (_image, labels) => labels.map((label, index) => ({
        label, score: index === 0 ? 0.32 : index === 2 ? 0.31 : 0.04,
    }));
    assert.deepEqual(await classifyImage(new Blob(), model), { reason: 'visual-review-required', detail: 'uncertain-image-score', category: 'sexually_explicit' });
    await assert.rejects(() => classifyImage(new Blob(), async () => () => []), /Invalid classifier output/);
});

test('review thresholds include 0.35 with dominance and 0.55 unconditionally', () => {
    assert.equal(requiresTextReview(0.34999, true), false);
    assert.equal(requiresTextReview(0.35, true), true);
    assert.equal(requiresTextReview(0.35, false), false);
    assert.equal(requiresTextReview(0.54999, false), false);
    assert.equal(requiresTextReview(0.55, false), true);
});

test('neutral, tied and contradicted hypotheses do not mask a lower dominant score', async () => {
    assert.equal(await classifyText('test', textModel(0.9)), null);
    assert.equal(await classifyText('test', textModel(1)), null);
    assert.equal(await classifyText('test', textModel(-3, [0.9, 0, 1])), null);
    const finding = await classifyText('test', textModel(0.9, [0.15, 0, 0]));
    assert.equal(finding.category, 'sexual_exploitation');
    assert.equal(finding.reason, 'classification-uncertain');
});
