import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyImage, classifyText } from '../lib/local-classifier.mjs';

function textModel(signal) {
    const tokenizer = (value, { text_pair }) => text_pair ? { size: value.length } : { input_ids: { size: 20 } };
    const model = ({ size }) => ({ logits: {
        tolist: () => Array.from({ length: size }, (_, index) => index ? [-3, 2, 0] : [signal, 1, 0]),
    } });
    model.config = { label2id: { entailment: 0 } };
    return async () => ({ tokenizer, model });
}

test('text classification preserves the neutral NLI outcome and keeps a range for review', async () => {
    const sample = 'A sample description for review.';
    assert.equal(await classifyText(sample, textModel(-3)), null);
    assert.deepEqual(await classifyText(sample, textModel(0.5)), {
        reason: 'classification-uncertain', range: { start: 0, end: sample.length },
    });
    assert.equal((await classifyText(sample, textModel(4))).reason, 'sexually_explicit');
});

test('image classification asks for review if the highest scores are too close', async () => {
    const model = async () => (_image, labels) => labels.map((label, index) => ({
        label, score: index === 0 ? 0.32 : index === 2 ? 0.31 : 0.04,
    }));
    assert.deepEqual(await classifyImage(new Blob(), model), { reason: 'visual-review-required' });
    await assert.rejects(() => classifyImage(new Blob(), async () => () => []), /Invalid classifier output/);
});
