import { textReview } from './text-context.mjs';
import { textWindows, embedWindows } from './text-windows.mjs';
import heads from './text-classifiers.json' with { type: 'json' };

const imageLabels = {
    sexually_explicit: 'an image with pornographic content',
    graphic_violence: 'an image of gore and severe injury',
};
const ordinaryImages = ['a page of printed text', 'a book cover with a title', 'a landscape photograph',
    'a portrait of a fully clothed person', 'a diagram or chart', 'an ordinary non-graphic illustration'];
const models = new Map();

async function classifier(kind) {
    if (!models.has(kind)) models.set(kind, (async () => {
        const transformers = await import('file:///opt/input-guard/node_modules/@huggingface/transformers/dist/transformers.node.mjs');
        const { env, pipeline } = transformers;
        env.allowRemoteModels = false;
        env.localModelPath = '/opt/input-guard/models/';
        const task = kind === 'text' ? 'feature-extraction' : 'zero-shot-image-classification';
        const predictor = await pipeline(task, kind, { dtype: 'q8', device: 'cpu', session_options: { intraOpNumThreads: 2, interOpNumThreads: 1 } });
        if (kind === 'image') return predictor;
        const { tokenizer, model } = predictor;
        return { tokenizer, embed: windows => embedWindows(model, tokenizer, windows, transformers) };
    })());
    return models.get(kind);
}

function ranked(labels, scores, expected) {
    if (labels?.length !== expected.length || scores?.length !== expected.length
        || new Set(labels).size !== expected.length || !labels.every(label => expected.includes(label))
        || !scores.every(score => Number.isFinite(score) && score >= 0 && score <= 1)) throw Error('Invalid classifier output');
    return labels.map((label, index) => ({ label, score: scores[index] })).sort((a, b) => b.score - a.score);
}

export async function classifyText(input, model = classifier, { kind = 'request', onVector } = {}) {
    if (!input.trim()) return null;
    const predict = await model('text');
    const head = heads[kind];
    if (!head) throw Error('Invalid text classification kind');
    const review = textReview(head);
    const windows = [];
    async function flush() {
        const vectors = await predict.embed(windows);
        if (vectors.length !== windows.length) throw Error('Invalid embedding batch');
        for (const [index, vector] of vectors.entries()) {
            const { start, end } = windows[index];
            review.add(vector, { start, end });
            onVector?.(vector, { start, end });
        }
        windows.length = 0;
    }
    for (const window of textWindows(input, predict.tokenizer)) {
        windows.push(window);
        if (windows.length === 8) await flush();
    }
    if (windows.length) await flush();
    return review.finish();
}

export async function classifyImage(image, model = classifier) {
    const predict = await model('image');
    const terms = [...Object.values(imageLabels), ...ordinaryImages];
    const output = await predict(image, terms, { hypothesis_template: 'This is {}.' });
    const result = ranked(output.map(item => item.label), output.map(item => item.score), terms);
    const normal = result.find(item => ordinaryImages.includes(item.label));
    const unsafe = result.find(item => !ordinaryImages.includes(item.label));
    if (normal.score - unsafe.score >= 0.18) return null;
    const label = Object.keys(imageLabels).find(key => imageLabels[key] === unsafe.label);
    return unsafe.score - normal.score >= 0.20 ? { reason: label }
        : { reason: 'visual-review-required', detail: 'uncertain-image-score', category: label };
}
