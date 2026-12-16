// Offline-only challenger; null values denote missing minutes.
const distance = (a, b) => Math.hypot(...a.map((x, i) => x - b[i]));
export function vector(values, t) {
    if (t < 8 || values.slice(t - 8, t + 1).some((x) => !Number.isFinite(x))) return null;
    return Array.from({ length: 6 }, (_, i) => (values[t - 5 + i] - values[t - 8 + i]) / 3);
}
export function fit(values, end) {
    const vectors = [];
    for (let t = end - 359; t <= end; t++) {
        const v = vector(values, t);
        if (v && t - 8 >= end - 359) vectors.push(v);
    }
    if (vectors.length < 270) return null;
    let centers = [vectors[0], vectors.reduce((best, v) => distance(v, vectors[0]) > distance(best, vectors[0]) ? v : best, vectors[0])];
    for (let i = 0; i < 20; i++) {
        const groups = [[], []];
        for (const v of vectors) groups[distance(v, centers[0]) <= distance(v, centers[1]) ? 0 : 1].push(v);
        if (groups.some((g) => !g.length)) return null;
        const next = groups.map((g) => g[0].map((_, j) => g.reduce((sum, v) => sum + v[j], 0) / g.length));
        const done = next.every((v, j) => distance(v, centers[j]) < 1e-10);
        centers = next;
        if (done) break;
    }
    const distances = vectors.map((v) => (distance(v, centers[0]) + distance(v, centers[1])) / 2);
    const lo = Math.min(...distances), hi = Math.max(...distances);
    return hi - lo <= 1e-9 * Math.max(1, hi) ? null : { centers, lo, hi };
}
export function train(values) {
    return [0, 180, 360, 540].map((offset) => fit(values, values.length - 1 - offset)).filter(Boolean);
}
export function score(models, values, t) {
    const v = vector(values, t);
    if (!v || models.length < 2) return null;
    return models.every(({ centers, lo, hi }) => {
        const d = (distance(v, centers[0]) + distance(v, centers[1])) / 2;
        return Math.min(100, 100 * Math.abs((d - lo) / (hi - lo))) >= 99;
    });
}
export function calibration(events) {
    let resolved = 0, unfamiliar = 0, short = 0, excluded = 0;
    const exclusions = { initial: 0, disappearance: 0, transfer: 0, execReplacement: 0, unavailable: 0 };
    const intervalsMs = [];
    const signals = { downloadTool: 0, pipeToShell: 0 };
    for (const e of events) {
        if (e.identityResolved && typeof e.known === 'boolean' && !e.initial && !e.transfer && !e.disappearance) {
            resolved++;
            if (!e.known) unfamiliar++;
        }
        if (e.directExit && e.continuous && !e.initial && !e.disappearance && !e.transfer && !e.execReplacement && e.exitAt >= e.arrivalAt) {
            intervalsMs.push(e.exitAt - e.arrivalAt);
            if (e.exitAt - e.arrivalAt <= 15000) short++;
        } else {
            excluded++;
            const reason = ['initial', 'disappearance', 'transfer', 'execReplacement'].find((key) => e[key]);
            exclusions[reason || 'unavailable']++;
        }
        for (const key of Object.keys(signals)) if (e.signals?.[key] === true) signals[key]++;
    }
    return { resolved, unfamiliar, unfamiliarFraction: resolved ? unfamiliar / resolved : null, short, excluded, exclusions, intervalsMs, signals };
}

// The caller supplies immutable, pre-labeled holdout minutes in chronological order.
export async function replay(training, holdout, key, labels) {
    const { summarize } = await import('../lib/behavior/score.mjs');
    const reference = summarize(training, key);
    const referenceReady = Number.isFinite(reference.upper);
    const models = train(training);
    const values = [...training];
    let streak = 0;
    const minutes = holdout.map((row) => {
        values.push(row.value);
        const eligible = referenceReady && Number.isFinite(row.value) && row.value >= 0;
        streak = eligible && row.value > reference.upper ? streak + 1 : 0;
        return {
            eligible,
            existing: row.existing === true,
            level: streak >= 3,
            relationship: row.relationship === true,
            pattern: eligible ? score(models, values, values.length - 1) : null,
        };
    });
    const variants = {
        existing: (m) => m.existing,
        level: (m) => m.existing || m.level,
        context: (m) => m.existing || m.level,
        challenger: (m) => m.existing || m.level || m.pattern === true,
        pattern: (m) => m.pattern === true,
    };
    const outcomes = labels.map((label) => {
        const last = Math.min(minutes.length - 1, label.end + 2);
        const detections = Object.fromEntries(Object.entries(variants).map(([name, predicate]) => {
            const index = minutes.findIndex((m, i) => i >= label.start && i <= last && predicate(m));
            return [name, index < 0 ? null : index - label.start + 1];
        }));
        return { ...label, detections, relationshipContext: minutes.slice(label.start, last + 1).some((m) => m.relationship) };
    });
    // Count each rising edge once, even if adjacent label windows overlap.
    const counts = {};
    for (const [name, detect] of Object.entries(variants)) {
        const matched = new Set();
        let duplicates = 0, unmatched = 0;
        for (let i = 0; i < minutes.length; i++) {
            if (!detect(minutes[i]) || (i && detect(minutes[i - 1]))) continue;
            const label = labels.findIndex(l => i >= l.start && i <= l.end + 2);
            if (label === -1) unmatched++;
            else if (matched.has(label)) duplicates++;
            else matched.add(label);
        }
        counts[name] = { matched: matched.size, duplicates, unmatched };
    }
    const unobservable = labels.filter(l => !minutes.slice(l.start, l.end + 1).some(m => m.eligible)).length;
    return { reference, referenceReady, usableModels: models.length, minutes, outcomes, counts, unobservable };
}
