// One core at full utilization is 100%. The storage counters use binary units throughout.
const MiB = 1024 * 1024;
export const METRICS = Object.freeze({
    cpu: { rule: 'resource-cpu', title: 'High CPU usage', unit: '%' },
    memory: { rule: 'resource-memory', title: 'High resident memory', unit: 'MiB' },
    diskIo: { rule: 'resource-disk-io', title: 'High disk I/O rate', unit: 'MiB/s' },
    diskWritten: { rule: 'resource-disk-written', title: 'High cumulative disk writes', unit: 'MiB' },
    diskFootprint: { rule: 'resource-disk-footprint', title: 'High disk space in open files', unit: 'MiB' },
    runtime: { rule: 'resource-runtime', title: 'Long-running process', unit: 'min' },
});
export const METRIC_KEYS = Object.freeze(Object.keys(METRICS));

export const DEFAULT_ALERTS = Object.freeze({
    cpu: Object.freeze({ enabled: false, threshold: 80, sustainSeconds: 60, severity: 'high' }),
    memory: Object.freeze({ enabled: false, threshold: 1024, sustainSeconds: 60, severity: 'high' }),
    diskIo: Object.freeze({ enabled: false, threshold: 50, sustainSeconds: 60, severity: 'high' }),
    diskWritten: Object.freeze({ enabled: false, threshold: 10240, severity: 'high' }),
    diskFootprint: Object.freeze({ enabled: false, threshold: 10240, severity: 'high' }),
    runtime: Object.freeze({ enabled: false, threshold: 1440, severity: 'medium' }),
});

export function diskMetrics(alerts) {
    const metrics = [];
    if (alerts.diskIo.enabled || alerts.diskWritten.enabled) metrics.push('io');
    if (alerts.diskFootprint.enabled) metrics.push('openFiles');
    return metrics;
}

// A normal sample arrives every ten seconds. Missing intervals cannot prove a sustained breach.
const MAX_INTERVAL = 30_000;
const MAX_FOOTPRINT_AGE = 120_000;
const valid = value => Number.isFinite(value) && value >= 0;
const unavailable = { status: 'unavailable' };

function counter(value) {
    // Stay exact when subtracting two large kernel counters. Do not treat null or an empty string as zero.
    return typeof value === 'string' && /^(?:0|[1-9][0-9]{0,19})$/.test(value) ? BigInt(value) : null;
}

function readPoint(key, sample, meta, time) {
    if (key === 'cpu') return valid(sample[3]) ? { time, cpu: sample[3] } : unavailable;
    if (key === 'memory') return Number.isSafeInteger(sample[4]) && sample[4] >= 0 ? { time, value: sample[4] / MiB } : unavailable;
    if (key === 'runtime') return valid(meta?.ageSeconds) ? { time, value: meta.ageSeconds / 60 } : unavailable;

    const footprint = key === 'diskFootprint';
    const data = footprint ? meta?.openFiles : meta?.io;
    if (data?.status === 'waiting') return { status: 'waiting' };
    const partial = footprint && data?.status === 'partial';
    if (!partial && data?.status !== 'ok') return unavailable;
    const sampled = data.sampledBootMs;
    if (!valid(sampled) || sampled > time || time - sampled > (footprint ? MAX_FOOTPRINT_AGE : MAX_INTERVAL)) return unavailable;
    if (footprint) {
        const bytes = counter(data.allocatedBytes);
        return bytes === null ? unavailable : { time: sampled, value: Number(bytes) / MiB, partial };
    }
    const write = counter(data.writeBytes);
    if (write === null) return unavailable;
    if (key === 'diskWritten') return { time: sampled, value: Number(write) / MiB };
    const read = counter(data.readBytes);
    return read === null ? unavailable : { time: sampled, read, write };
}

function intervalValue(point, previous, elapsed) {
    if (point.cpu !== undefined) {
        if (point.cpu < previous.cpu) return null;
        return Math.round((point.cpu - previous.cpu) * 1000) * 100 / elapsed;
    }
    if (point.read < previous.read || point.write < previous.write) return null;
    return Number(point.read - previous.read + point.write - previous.write) * 1000 / elapsed / MiB;
}

// Compute a single next state without modifying a prior sample. Only one baseline and one breach start per
// enabled metric are needed, regardless of the duration. A repeated cached disk sample adds no observation time.
function advance(point, before, limit) {
    if (!point || point.status) return point;
    const previous = before?.point;
    if (previous && point.time === previous.time) return before;
    if (previous && point.time < previous.time) return unavailable;
    const elapsed = previous ? point.time - previous.time : Infinity;
    const contiguous = elapsed <= MAX_INTERVAL;
    const rate = point.value === undefined;
    const value = rate ? (contiguous ? intervalValue(point, previous, elapsed) : null) : point.value;
    if (!valid(value)) return { point, status: 'waiting' };
    const status = point.partial ? 'partial' : 'ok';
    if (value < limit.threshold) return { point, status };
    const since = (contiguous ? before?.since : null) ?? (rate ? previous.time : point.time);
    const observedSeconds = (point.time - since) / 1000;
    return { point, status, since, value, observedSeconds };
}

export function evaluateResources({ sample, sampledAt, epoch, alerts, excluded, previous }) {
    const meta = sample[5]?.v === 1 && valid(sample[5].sampledBootMs) ? sample[5] : null;
    const time = meta?.sampledBootMs ?? sampledAt;
    const bootId = typeof meta?.bootId === 'string' && /^[a-f0-9]{16,64}$/i.test(meta.bootId) ? meta.bootId : null;
    const boot = bootId ?? epoch;
    const prior = previous?.boot === boot && previous?.epoch === epoch ? previous : null;
    const state = { boot, bootId, ageSeconds: valid(meta?.ageSeconds) ? meta.ageSeconds : null, epoch, sampledAt, metrics: {}, raised: prior?.raised || new Set() };
    const hits = [];
    for (const key of METRIC_KEYS) {
        const limit = alerts[key];
        const metric = METRICS[key];
        if (!limit.enabled || excluded.has(metric.rule)) continue;
        const point = valid(time) ? readPoint(key, sample, meta, time) : unavailable;
        const next = advance(point, prior?.metrics[key], limit);
        state.metrics[key] = next;
        if (next.since === undefined || next.observedSeconds < (limit.sustainSeconds ?? 0) || state.raised.has(key)) continue;
        if (state.raised === prior?.raised) state.raised = new Set(state.raised);
        state.raised.add(key);
        hits.push({
            rule: metric.rule, severity: limit.severity, title: metric.title,
            facts: {
                metric: key, unit: metric.unit, threshold: limit.threshold, value: next.value,
                ...(limit.sustainSeconds === undefined ? {} : { sustainSeconds: limit.sustainSeconds, observedSeconds: next.observedSeconds }),
                partial: next.status === 'partial',
            },
        });
    }
    return { state, hits };
}

export function summarizeCoverage(alerts, entries, excluded, now, diskUnsupported) {
    const result = { unavailable: [], partial: [], waiting: [] };
    const enabled = METRIC_KEYS.filter(key => alerts[key].enabled);
    if (!enabled.length) return result;
    const states = new Map(enabled.map(key => [key, new Set()]));
    for (const entry of entries) {
        const skip = excluded(entry);
        for (const key of enabled) {
            if (skip.has(METRICS[key].rule)) continue;
            const data = entry.resources;
            const stale = data && now - data.sampledAt > MAX_INTERVAL;
            states.get(key).add(stale ? 'unavailable' : data?.metrics[key]?.status || 'waiting');
        }
    }
    for (const [key, seen] of states) {
        if (diskUnsupported && key.startsWith('disk')) result.unavailable.push(key);
        else if (seen.has('partial') || (seen.has('ok') && seen.has('unavailable'))) result.partial.push(key);
        else if (seen.has('unavailable')) result.unavailable.push(key);
        else if (!seen.size || seen.has('waiting')) result.waiting.push(key);
    }
    return result;
}
