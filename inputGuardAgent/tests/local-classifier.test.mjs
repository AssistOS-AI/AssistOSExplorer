import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyImage, classifyText } from '../lib/local-classifier.mjs';
import { textWindows } from '../lib/text-windows.mjs';
import heads from '../lib/text-classifiers.json' with { type: 'json' };

const tokenizer = {
    bos_token_id: 0, eos_token_id: 2, model_max_length: 512,
    encode: word => Array.from(word, c => c.codePointAt(0)),
};

function modelFor(kind, positive, calls) {
    const weights = heads[kind].weights;
    const norm = Math.hypot(...weights);
    const vector = weights.map(weight => (positive ? 1 : -1) * weight / norm);
    return async () => ({ tokenizer, embed(windows) {
        calls.push([...windows]);
        return windows.map(() => vector);
    } });
}

test('request and document heads use the same encoder and reuse its vectors', async () => {
    for (const kind of ['request', 'document']) {
        const calls = [], vectors = [];
        const sample = 'A sample description for review.';
        assert.equal(await classifyText(sample, modelFor(kind, false, calls), { kind }), null);
        const finding = await classifyText(sample.repeat(100), modelFor(kind, true, calls), {
            kind, onVector: vector => vectors.push(vector),
        });
        assert.equal(finding.reason, 'classification-uncertain');
        assert.equal(finding.detail, 'e5-text-review');
        assert.equal(finding.range.start, 0);
        assert.equal(vectors.length, calls.slice(1).flat().length);
        assert.equal(calls.at(-1).at(-1).end, sample.length * 100);
    }
});

test('dense text across batches reuses tokens and still reaches a last-window alert', async () => {
    const input = 'First sentence. ' + '語'.repeat(6000) + ' Last.';
    let encoded = '';
    const calls = [];
    const model = await modelFor('document', true, calls)();
    model.tokenizer = { ...tokenizer, encode(word) {
        if (word !== 'query:') encoded += word;
        return tokenizer.encode(word);
    } };
    const embed = model.embed;
    model.embed = windows => embed(windows).map((vector, i) =>
        windows[i].end === input.length ? vector : vector.map(x => -x));
    const finding = await classifyText(input, async () => model, { kind: 'document' });
    assert.equal(finding.range.end, input.length);
    assert.equal(encoded, input.replace(/\s/g, ''));
    assert.ok(calls.length > 1);
    const windows = calls.flat();
    for (const [i, row] of windows.entries()) {
        assert.ok(row.ids.length <= 512 && row.end - row.start <= 800);
        if (i) assert.ok(row.start < windows[i - 1].end && row.end > windows[i - 1].end);
    }
});

test('windows respect Unicode, sentence boundaries and the original source offsets', () => {
    const text = '🌊'.repeat(160) + ' end. ' + 'word '.repeat(130) + ' '.repeat(1500) + 'Final.';
    const rows = [...textWindows(text, tokenizer)];
    assert.equal(rows.at(-1).end, text.length);
    assert.ok(rows.every(row => text.slice(row.start, row.end).isWellFormed()));
    assert.ok(rows.every((r,i) => !i || r.end > rows[i - 1].end));
});

test('rejects invalid encoder output', async () => {
    const model = { tokenizer, embed: () => [[1, 2]] };
    await assert.rejects(classifyText('test', async () => model), /Invalid embedding/);
});

test('image classification asks for review if the highest scores are too close', async () => {
    const model = async () => (_image, labels) => labels.map((label, index) => ({
        label, score: index === 0 ? 0.32 : index === 2 ? 0.31 : 0.04,
    }));
    assert.deepEqual(await classifyImage(new Blob(), model), { reason: 'visual-review-required', detail: 'uncertain-image-score', category: 'sexually_explicit' });
    await assert.rejects(() => classifyImage(new Blob(), async () => () => []), /Invalid classifier output/);
});

test('a late sentence boundary preserves the end of one sentence for the next window', () => {
    const input = 'abc '.repeat(140) + 'End. ' + 'xyz '.repeat(130);
    const rows = [...textWindows(input, tokenizer)];
    assert.equal(input.slice(0, rows[0].end).endsWith('End.'), true);
    assert.ok(input.slice(rows[1].start, rows[1].end).includes('End. xyz'));
});
