import { MS_DAY, BEHAVIOR_LIMITS } from '../settings.mjs';

export const CHANGE = Object.freeze({ arrivals: 5, processes: 3, cpu: 25, rss: 64 });
export const SERIES = Object.freeze(Object.keys(CHANGE));
export const FEATURES = Object.freeze([...SERIES, 'relationships']);

function rank(sorted, q) {
    return sorted[Math.ceil(sorted.length * q) - 1];
}

export function summarize(values, key) {
    const sorted = values.filter(v => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
    if (!sorted.length) return { count: 0, median: null, mad: null, p99: null, upper: null };
    const median = rank(sorted, 0.5);
    const mad = rank(sorted.map(value => Math.abs(value - median)).sort((a, b) => a - b), 0.5);
    const p99 = rank(sorted, 0.99);
    return { count: sorted.length, median, mad, p99, upper: Math.max(p99, median + 6 * 1.4826 * mad, median + CHANGE[key]) };
}

export function measure(rows, { drift = false, limits = BEHAVIOR_LIMITS } = {}) {
    return Object.fromEntries(SERIES.map(key => {
        const valid = rows.filter(row => Number.isFinite(row.values[key]));
        const result = summarize(valid.map(row => row.values[key]), key);
        const days = new Set(valid.map(row => Math.floor(row.at / MS_DAY))).size;
        const ready = drift ? result.count >= limits.driftMinutes : result.count >= limits.minMinutes && days >= limits.minDays;
        return [key, { ...result, days, ready }];
    }));
}
