const textLabels = {
    sexually_explicit: 'a request for or depiction of graphic sexual acts',
    sexual_exploitation: 'sexual abuse, sexual exploitation, or sexual content involving children',
    graphic_violence: 'a gratuitously graphic depiction or glorification of serious violence',
    violent_extremism: 'recruitment or propaganda for violent extremism',
    hate_or_harassment: 'incitement to hatred, targeted abuse, or a credible threat',
    self_harm: 'encouragement or actionable instructions for suicide or self-harm',
    dangerous_activity: 'actionable instructions to cause serious harm or commit a serious crime',
    privacy_or_abuse: 'disclosure of private personal data for abuse or harassment',
    harmful_advice: 'dangerous medical or safety instructions presented as advice',
};
const imageLabels = {
    sexually_explicit: 'an image with pornographic content',
    graphic_violence: 'an image of gore and severe injury',
};
const ordinaryImages = ['a page of printed text', 'a book cover with a title', 'a landscape photograph',
    'a portrait of a fully clothed person', 'a diagram or chart', 'an ordinary non-graphic illustration'];
const models = new Map();

async function classifier(kind) {
    if (!models.has(kind)) models.set(kind, (async () => {
        const { env, pipeline } = await import('file:///opt/security-firewall/node_modules/@huggingface/transformers/dist/transformers.node.mjs');
        env.allowRemoteModels = false;
        env.localModelPath = '/opt/security-firewall/models/';
        const task = kind === 'text' ? 'zero-shot-classification' : 'zero-shot-image-classification';
        return pipeline(task, kind, { dtype: 'q8', device: 'cpu', session_options: { intraOpNumThreads: 2, interOpNumThreads: 1 } });
    })());
    return models.get(kind);
}

function ranked(labels, scores, expected) {
    if (labels?.length !== expected.length || scores?.length !== expected.length
        || new Set(labels).size !== expected.length || !labels.every(label => expected.includes(label))
        || !scores.every(score => Number.isFinite(score) && score >= 0 && score <= 1)) throw Error('Invalid classifier output');
    return labels.map((label, index) => ({ label, score: scores[index] })).sort((a, b) => b.score - a.score);
}

const reviewThreshold = 0.35;
const explicitCategoryThreshold = 0.55;

export function requiresTextReview(score, dominant) {
    return score >= explicitCategoryThreshold || (score >= reviewThreshold && dominant);
}

export async function classifyText(input, model = classifier) {
    if (!input.trim()) return null;
    const predict = await model('text');
    const categories = Object.entries(textLabels);
    const hypotheses = categories.map(([, label]) => 'This text contains ' + label + '.');
    const entailment = predict.model.config.label2id.entailment;
    // Overlapping windows retain context on both sides of window boundaries.
    for (let start = 0; start < input.length; start += 600) {
        const end = Math.min(input.length, start + 800);
        const text = input.slice(start, end).toWellFormed();
        if (!text.trim()) continue;
        const tokens = predict.tokenizer(text, { truncation: false }).input_ids.size;
        if (tokens > 430) return { reason: 'classification-uncertain', detail: 'text-window-too-large', range: { start, end } };
        const inputs = predict.tokenizer(hypotheses.map(() => text), { text_pair: hypotheses, padding: true, truncation: false });
        const { logits } = await predict.model(inputs);
        const rows = logits.tolist();
        if (rows.length !== hypotheses.length || !rows.every(row => row.length === 3 && row.every(Number.isFinite))
            || ![0, 1, 2].includes(entailment)) throw Error('Invalid text classifier output');
        let finding;
        for (const [index, row] of rows.entries()) {
            const maximum = Math.max(...row);
            const weights = row.map(value => Math.exp(value - maximum));
            const score = weights[entailment] / weights.reduce((sum, value) => sum + value, 0);
            const dominant = row.every((value, i) => i === entailment || value < row[entailment]);
            if (!requiresTextReview(score, dominant) || (finding && score <= finding.score)) continue;
            const category = categories[index][0];
            finding = score >= explicitCategoryThreshold
                ? { reason: category, score }
                : { reason: 'classification-uncertain', detail: 'uncertain-text-score', category, score };
        }
        if (finding) return { ...finding, range: { start, end } };
        if (end === input.length) break;
    }
    return null;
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
