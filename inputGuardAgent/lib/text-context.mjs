import heads from './text-classifiers.json' with { type: 'json' };

const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);

// Both neighbors must independently support the passage. Never smooth a cluster
// of alerts, a document edge, a gap in the source, or a request field.
export function needsReview(current, left, right, head = heads.document) {
    if (current.score < head.threshold) return false;
    if (!head.contextCutoff || !left || !right || left.score >= head.threshold || right.score >= head.threshold
        || left.end <= current.start || right.start >= current.end) return true;
    const similarity = Math.min(1, dot(left.vector, current.vector), dot(right.vector, current.vector));
    return similarity * (1 - current.score) <= head.contextCutoff;
}

// One-window lookahead across inference batches. Keep at most two prior vectors.
export function textReview(head) {
    let left, current, finding;
    function advance(right) {
        if (current && (!finding || current.score > finding.score) && needsReview(current, left, right, head)) {
            const { start, end, score } = current;
            finding = { reason: 'classification-uncertain', detail: 'e5-text-review', score, range: { start, end } };
        }
        left = current;
        current = right;
    }
    return {
        add(vector, { start, end }) {
            if (vector.length !== head.weights.length || !vector.every(Number.isFinite)
                || Math.abs(dot(vector, vector) - 1) > 0.01) throw Error('Invalid embedding');
            const score = 1 / (1 + Math.exp(-(head.bias + dot(head.weights, vector))));
            advance({ vector, start, end, score });
        },
        finish() {
            if (!current) throw Error('E5 produced no text tokens');
            advance();
            return finding ?? null;
        },
    };
}
