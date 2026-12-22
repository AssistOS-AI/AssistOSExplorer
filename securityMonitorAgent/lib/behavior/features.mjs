import { createHash } from 'node:crypto';
import { createEdges } from './featureEdges.mjs';

const MINUTE = 60_000;
const MAX_GAP = 30_000;
const MAX_MEMBERS = 5000;
const MAX_AGENTS = 32;
const key = (p) => `${p.pid}:${p.start}:${p.gen}`;
const validId = (p) => p && Number.isSafeInteger(p.pid) && p.pid > 0 && Number.isSafeInteger(p.start) && p.start >= 0 && Number.isSafeInteger(p.gen) && p.gen > 0;
const minute = (at) => Math.floor(at / MINUTE) * MINUTE;
const median = (a) => { const b = [...a].sort((x, y) => x - y); const m = Math.floor(b.length / 2); return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
const ownerKey = (o) => JSON.stringify([o.container, o.instance, o.enableGeneration, o.imageRef, o.imageId]);
const eligible = (p) => p?.owner?.kind === 'agent' && typeof p.owner.agent === 'string' && p.owner.canary === false && p.nested === false && p.origin === 'tree' && typeof p.owner.container === 'string' && !!p.owner.container && typeof p.owner.instance === 'string' && !!p.owner.instance && ((typeof p.owner.enableGeneration === 'string' && p.owner.enableGeneration.length > 0) || Number.isSafeInteger(p.owner.enableGeneration)) && typeof p.owner.imageRef === 'string' && !!p.owner.imageRef && typeof p.owner.imageId === 'string' && !!p.owner.imageId && validId(p);
export { eligible as eligibleProgram, ownerKey };
const scriptToken = p => p?.script?.status === 'none' ? 'none' :
    createHash('sha256').update(JSON.stringify([p?.script?.path ?? null, p?.script?.status ?? null, !!p?.script?.pathWithheld])).digest('hex');
const compact = (p) => ({ scriptToken: scriptToken(p), pid: p.pid, ppid: p.ppid, start: p.start, gen: p.gen, owner: { ...p.owner }, nested: p.nested, origin: p.origin, exe: { location: p.exe?.location, pathWithheld: p.exe?.pathWithheld, fingerprint: p.exe?.fingerprint ? { ...p.exe.fingerprint } : undefined }, script: { status: p.script?.status, location: p.script?.location, pathWithheld: p.script?.pathWithheld, fingerprint: p.script?.fingerprint ? { ...p.script.fingerprint } : undefined } });
const newBucket = (at) => ({ at, origins: { started: 0, exec: 0, snapshot: 0 }, ticks: [], invalid: false, reasons: [] });

// The caller submits only records that survived the processor's cursor and policy checks.
export function createFeatures({ config, onMinute, onReset, onIdentity, isKnown }) {
    let states = new Map();
    let assembling = null;
    let greeting = -Infinity;
    let epoch = null;
    let journal = null;
    let departed = new Map();
    const edges = createEdges({ isKnown });

    // Keep immutable roster entries shared on usage-only batches; copy maps only on first mutation.
    function touch(agent) {
        let s = states.get(agent);
        if (!s || !journal || journal.touched.has(agent)) return s;
        s = { ...s, points: new Map(s.points), buckets: new Map([...s.buckets].map(([m, b]) => [m, { ...b, origins: { ...b.origins }, ticks: [...b.ticks], reasons: [...b.reasons] }])), excluded: new Set(s.excluded) };
        states.set(agent, s);
        journal.touched.add(agent);
        return s;
    }
    function mutableMembers(s) {
        if (journal && !journal.members.has(s.agent)) { s.members = new Map(s.members); journal.members.add(s.agent); }
    }

    function discard(agent) {
        states.delete(agent);
        edges.reset(agent);
        for (const [id, entry] of departed) if (entry.agent === agent) departed.delete(id);
        if (assembling) {
            if (assembling.scope === agent) assembling = null;
            else for (const [part, programs] of assembling.got) assembling.got.set(part, programs.filter(p => p.owner.agent !== agent));
        }
    }
    function reset(agent, reason, at = Date.now()) {
        const s = states.get(agent);
        if (!s) return;
        states.delete(agent);
        edges.reset(agent);
        onReset(agent, reason, at);
    }
    function resetAll(reason, at, scope = 'all') {
        for (const agent of [...states.keys()]) if (scope === 'all' || scope === agent) reset(agent, reason, at);
    }
    function bucket(s, at) {
        const m = minute(at);
        if (!s.buckets.has(m)) s.buckets.set(m, newBucket(m));
        return s.buckets.get(m);
    }
    function close(s, progress) {
        edges.expire(s.agent, progress);
        for (const [m, b] of s.buckets) {
            if (progress < m + MINUTE + MAX_GAP) continue;
            s.buckets.delete(m);
            const ticks = b.ticks;
            const covered = (list) => { const times = list.map((t) => t.at); return times.length >= 4 && times.at(-1) - times[0] >= MAX_GAP && times[0] <= m + 20_000 && times.at(-1) >= m + MINUTE - 20_000 && times.every((t, i) => i === 0 || t - times[i - 1] <= MAX_GAP); };
            const coverage = covered(ticks);
            const usable = coverage && !b.invalid && m >= s.readyAt && m >= (config(s.agent)?.learningUntil ?? 0);
            const cpuTicks = ticks.filter((t) => t.cpu !== null);
            const rssTicks = ticks.filter((t) => t.rss !== null);
            const values = { arrivals: usable ? Object.values(b.origins).reduce((a, n) => a + n, 0) : null, processes: usable ? median(ticks.map((t) => t.count)) : null, cpu: usable && covered(cpuTicks) ? median(cpuTicks.map((t) => t.cpu)) : null, rss: usable && covered(rssTicks) ? median(rssTicks.map((t) => t.rss)) : null };
            const context = edges.take(s.agent, m, s.warmSeeded === true);
            const reasons = [...new Set([...b.reasons, ...(!coverage ? ['insufficient-coverage'] : []), ...(m < s.readyAt ? ['instance-warmup'] : []), ...(!usable ? ['ineligible'] : []), ...(context.reasons || [])])];
            onMinute(s.agent, { at: m, owner: s.owner, values, ...context, reasons, origins: b.origins });
            if (usable && b.seedSnapshot) s.warmSeeded = true;
        }
    }
    function add(s, p, at, origin) {
        mutableMembers(s);
        const id = key(p);
        if (s.members.has(id)) {
            const previous = s.members.get(id);
            const next = compact(p);
            if (!next.exe.fingerprint) next.exe.fingerprint = previous.exe.fingerprint;
            if (!next.script.fingerprint && next.scriptToken === previous.scriptToken) next.script.fingerprint = previous.script.fingerprint;
            s.members.set(id, next); edges.invalidate();
            if (next.scriptToken !== previous.scriptToken) {
                edges.retire(s.agent, id, true);
                edges.observe(s.agent, s.members, next, at, true);
            }
            return;
        }
        if (s.members.size >= MAX_MEMBERS) { reset(s.agent, 'inventory-limit', at); return; }
        for (const old of s.members.values()) {
            if (old.pid === p.pid && old.start === p.start && old.gen !== p.gen) { edges.retire(s.agent, key(old), true); s.members.delete(key(old)); s.points.delete(key(old)); }
        }
        s.members.set(id, compact(p));
        edges.invalidate();
        if (origin) bucket(s, at).origins[origin]++;
        edges.observe(s.agent, s.members, s.members.get(id), at);
    }
    function snapshot(record, at) {
        if (!Number.isSafeInteger(record.part) || !Number.isSafeInteger(record.parts) || record.parts < 1 || record.parts > 1024 || record.part < 1 || record.part > record.parts || !Number.isSafeInteger(record.asOf) || !Array.isArray(record.programs) || (record.scope != null && typeof record.scope !== 'string')) { assembling = null; resetAll('invalid-snapshot', at, record.scope || 'all'); return; }
        const id = JSON.stringify([record.e, record.asOf, record.scope ?? null, record.parts]);
        if (!assembling || assembling.id !== id) {
            if (assembling) resetAll('incomplete-snapshot', at, assembling.scope || 'all');
            assembling = { id, scope: record.scope || null, parts: record.parts, got: new Map(), at, invalid: false, size: 0 };
        }
        if (assembling.got.has(record.part)) { resetAll('duplicate-snapshot-part', at, assembling.scope || 'all'); assembling = null; return; }
        const selected = record.programs.filter((p) => p?.owner?.kind === 'agent' && typeof p.owner.agent === 'string' && config(p.owner.agent));
        if (selected.some((p) => !validId(p))) assembling.invalid = true;
        assembling.size += selected.length;
        if (assembling.size > MAX_AGENTS * MAX_MEMBERS) { resetAll('snapshot-limit', at, assembling.scope || 'all'); assembling = null; return; }
        assembling.got.set(record.part, selected.filter(validId).map(compact));
        if (assembling.got.size !== assembling.parts) return;
        const all = [...assembling.got.values()].flat();
        const scope = assembling.scope;
        const snapshotAt = assembling.at;
        const invalid = assembling.invalid;
        assembling = null;
        if (invalid) { resetAll('invalid-snapshot-member', at, scope || 'all'); return; }
        if (snapshotAt <= greeting) return;
        const groups = new Map();
        const excluded = new Map();
        const ids = new Set();
        for (const p of all) {
            if (!config(p.owner.agent)) continue;
            const idKey = key(p);
            if (ids.has(idKey)) { resetAll('duplicate-snapshot-member', at, scope || 'all'); return; }
            ids.add(idKey);
            if (!eligible(p)) {
                if (!excluded.has(p.owner.agent)) excluded.set(p.owner.agent, new Set());
                excluded.get(p.owner.agent).add(key(p));
                continue;
            }
            if (scope && p.owner.agent !== scope) { resetAll('invalid-snapshot-scope', at, scope); return; }
            if (!config(p.owner.agent)) continue;
            if (!groups.has(p.owner.agent)) groups.set(p.owner.agent, []);
            groups.get(p.owner.agent).push(p);
        }
        for (const [agent, list] of groups) {
            for (const p of list) {
                const prior = departed.get(`${p.pid}:${p.start}`);
                if (prior && at - prior.at <= 60_000) {
                    departed.delete(`${p.pid}:${p.start}`);
                    if (prior.agent !== agent) reset(prior.agent, 'owner-transfer', at);
                    reset(agent, prior.agent === agent ? 'ambiguous-reappearance' : 'owner-transfer', at);
                    // The complete snapshot can seed a fresh roster. It cannot prove another launch.
                }
            }
            for (const other of [...states.values()]) {
                if (other.agent === agent) continue;
                const old = new Set([...other.members.values()].map((p) => `${p.pid}:${p.start}`));
                if (list.some((p) => old.has(`${p.pid}:${p.start}`))) { reset(other.agent, 'owner-transfer', at); reset(agent, 'owner-transfer', at); }
            }
        }
        for (const agent of [...states.keys()]) if ((!scope || scope === agent) && !groups.has(agent)) reset(agent, 'instance-absent', at);
        for (const [agent, list] of groups) {
            if (list.length > MAX_MEMBERS || new Set(list.map((p) => ownerKey(p.owner))).size !== 1) { reset(agent, 'ambiguous-owner', at); continue; }
            let s = touch(agent);
            const identity = ownerKey(list[0].owner);
            if (s && s.identity !== identity) { reset(agent, 'identity-change', at); s = null; }
            if (!s) {
                if (states.size >= MAX_AGENTS) { onReset(agent, 'agent-limit', at); continue; }
                s = { agent, identity, owner: structuredClone(list[0].owner), members: new Map(), points: new Map(), buckets: new Map(), readyAt: minute(at) + MINUTE + 300_000, lastUsage: null, seeded: false };
                states.set(agent, s);
            }
            onIdentity(agent, s.owner, at);
            mutableMembers(s);
            s.excluded = excluded.get(agent) || new Set();
            const next = new Set(list.map(key));
            let generations;
            for (const [id, old] of s.members) {
                if (next.has(id)) continue;
                generations ??= new Set(list.map(p => `${p.pid}:${p.start}`));
                edges.retire(agent, id, generations.has(`${old.pid}:${old.start}`));
                s.members.delete(id);
                s.points.delete(id);
            }
            const newcomers = list.filter((p) => !s.members.has(key(p)));
            edges.invalidate();
            for (const p of list) {
                const previous = s.members.get(key(p));
                if (previous && p.scriptToken !== previous.scriptToken) edges.retire(agent, key(p), true);
                if (previous && !p.exe.fingerprint) p.exe.fingerprint = previous.exe.fingerprint;
                if (previous && !p.script.fingerprint && p.scriptToken === previous.scriptToken) p.script.fingerprint = previous.script.fingerprint;
                s.members.set(key(p), p);
            }
            for (const p of newcomers) {
                if (s.seeded) bucket(s, at).origins.snapshot++;
                edges.observe(agent, s.members, p, at, true);
            }
            // A second snapshot can arrive before the first minute closes. Pin
            // both rosters provisionally and commit only the first usable seed.
            if (!s.warmSeeded && minute(at) >= Math.max(s.readyAt, config(agent)?.learningUntil ?? 0)) {
                bucket(s, at).seedSnapshot = true;
                for (const p of s.members.values()) edges.observe(agent, s.members, p, at, true, true);
            }
            edges.seed(agent, s.members, at);
            s.seeded = true;
        }
    }
    function usage(record, at) {
        if (!Array.isArray(record.samples) || !record.samples.length || !Number.isFinite(record.sampledAt)) return;
        const sampleTime = record.sampledAt;
        // Compute each identity only once, even when several agents are observing.
        const samples = [];
        const ids = [];
        for (const p of record.samples) {
            if (!Array.isArray(p)) continue;
            samples.push(p);
            ids.push(key({ pid: p[0], start: p[1], gen: p[2] }));
        }
        const matching = [...states.values()].filter(s => ids.some(id => s.members.has(id)));
        if (matching.length !== 1) return;
        const s = touch(matching[0].agent);
        if (s.excluded.size) {
            let kept = 0;
            for (let i = 0; i < ids.length; i++) {
                if (s.excluded.has(ids[i])) continue;
                samples[kept] = samples[i];
                ids[kept++] = ids[i];
            }
            samples.length = ids.length = kept;
        }
        const b = bucket(s, sampleTime);
        if (new Set(ids).size !== ids.length || ids.length !== s.members.size || ids.some((id) => !s.members.has(id))) { b.reasons.push('roster-mismatch'); s.points.clear(); return; }
        if (s.lastUsage !== null && sampleTime <= s.lastUsage) { reset(s.agent, 'sample-time', at); return; }
        if (s.lastUsage !== null && sampleTime - s.lastUsage > MAX_GAP) { reset(s.agent, 'sample-gap', at); return; }
        s.lastUsage = sampleTime;
        let cpu = 0; let rss = 0; let cpuValid = true; let rssValid = true;
        for (let i = 0; i < samples.length; i++) {
            const p = samples[i]; const prior = s.points.get(ids[i]);
            const meta = p[5]?.v === 1 && Number.isFinite(p[5].sampledBootMs) ? p[5] : null;
            const time = meta ? meta.sampledBootMs : sampleTime; const boot = meta?.bootId ?? record.e;
            if (prior && prior.boot !== boot) { reset(s.agent, 'boot-change', at); return; }
            if (!Number.isFinite(p[3]) || p[3] < 0 || !prior || prior.boot !== boot || time <= prior.time || time - prior.time > MAX_GAP || p[3] < prior.cpu) cpuValid = false;
            else cpu += (p[3] - prior.cpu) * 100_000 / (time - prior.time);
            if (Number.isFinite(p[3]) && p[3] >= 0) s.points.set(ids[i], { cpu: p[3], time, boot }); else s.points.delete(ids[i]);
            if (!Number.isSafeInteger(p[4]) || p[4] < 0) rssValid = false; else rss += p[4] / 1048576;
        }
        if (b.ticks.length >= 128) { b.invalid = true; b.reasons.push('sample-limit'); return; }
        edges.seed(s.agent, s.members, sampleTime);
        b.ticks.push({ at: sampleTime, count: samples.length, cpu: cpuValid ? cpu : null, rss: rssValid ? rss : null });
    }
    function observe(record, { unnumbered = false, now = Date.now(), ignoreLossFor = new Set() } = {}) {
        if (!record || typeof record !== 'object' || !Number.isFinite(record.at) || !Number.isFinite(now)) return;
        const at = record.at;
        if (record.t === 'hello' && unnumbered) { departed.clear(); resetAll('reconnect', at); assembling = null; greeting = at; epoch = record.e; return; }
        if (epoch !== null && record.e !== epoch) { departed.clear(); resetAll('epoch-change', at); assembling = null; greeting = at; }
        epoch = record.e;
        if (record.t === 'gap') {
            const scope = typeof record.scope === 'string' ? record.scope : 'all';
            if (record.reason !== 'monitoring-off' && (!Number.isFinite(record.from) || (Number.isFinite(record.to) ? record.to : at) > record.from)) {
                const affected = [...states.keys()].filter(agent => (scope === 'all' || scope === agent) && !ignoreLossFor.has(agent));
                for (const agent of affected) reset(agent, 'coverage-gap', at);
                if (assembling && (scope === 'all' ? affected.length > 0 || !states.size && !ignoreLossFor.size : !ignoreLossFor.has(scope))) assembling = null;
            }
            else if (record.reason === 'degraded' && at > greeting && at <= now + 30_000 && at >= now - 30_000) {
                // A blocking peer costs every agent its file evidence, withheld proof only the agent it names. Neither touches the numbers.
                const blocked = typeof record.detail === 'string' && record.detail.startsWith('file coverage blocked: ');
                const fileOnly = blocked || record.detail === 'file proof withheld';
                for (const original of states.values()) {
                    if (!blocked && scope !== 'all' && scope !== original.agent) continue;
                    const b = bucket(touch(original.agent), at);
                    if (!fileOnly) b.invalid = true;
                    b.reasons.push(fileOnly ? 'file-coverage-blocked' : 'coverage-degraded');
                }
            }
            return;
        }
        if (at <= greeting) return;
        if (at > now || at < now - 30_000) {
            resetAll('record-time-loss', now);
            assembling = null;
            return;
        }
        if (assembling && record.t !== 'snapshot') {
            resetAll('incomplete-snapshot', at, assembling.scope || 'all');
            assembling = null;
        }
        for (const [id, entry] of departed) if (at - entry.at > 60_000 || !config(entry.agent)) departed.delete(id);
        for (const agent of [...states.keys()]) if (!config(agent)) reset(agent, 'disabled', at);
        if (assembling) for (const [part, programs] of assembling.got) assembling.got.set(part, programs.filter((p) => config(p.owner.agent)));
        if (record.t === 'snapshot') snapshot(record, at);
        else if (record.t === 'usage') {
            if (Number.isFinite(record.sampledAt) && record.sampledAt > greeting && record.sampledAt <= now && record.sampledAt >= now - 30_000) usage(record, at);
            else if (Number.isFinite(record.sampledAt) && record.sampledAt > greeting) resetAll('sample-time-loss', now);
        } else if (record.t === 'started' || record.t === 'changed') {
            const p = record.program;
            if (validId(p) && p.owner?.kind === 'agent' && config(p.owner.agent) && !eligible(p)) touch(p.owner.agent)?.excluded.add(key(p));
            if (eligible(p) && config(p.owner.agent)) {
                const prior = departed.get(`${p.pid}:${p.start}`);
                if (prior) {
                    departed.delete(`${p.pid}:${p.start}`);
                    if (prior.agent !== p.owner.agent) reset(prior.agent, 'owner-transfer', at);
                    reset(p.owner.agent, prior.agent === p.owner.agent ? 'ambiguous-reappearance' : 'owner-transfer', at);
                    return;
                }
                for (const other of [...states.values()]) {
                    if (other.agent !== p.owner.agent && [...other.members.values()].some((member) => member.pid === p.pid && member.start === p.start)) {
                        reset(other.agent, 'owner-transfer', at);
                        reset(p.owner.agent, 'owner-transfer', at);
                    }
                }
                const s = touch(p.owner.agent);
                if (s && s.identity === ownerKey(p.owner)) add(s, p, at, record.t === 'started' ? 'started' : record.what === 'executable' ? 'exec' : null);
                else if (s) reset(p.owner.agent, 'identity-change', at);
            }
        } else if (record.t === 'exited' && validId(record.id)) {
            for (const original of states.values()) { if (!original.excluded.has(key(record.id)) && !original.members.has(key(record.id))) continue; const s = touch(original.agent); s.excluded.delete(key(record.id)); if (s.members.has(key(record.id))) {
                const member = s.members.get(key(record.id));
                if (departed.size >= MAX_AGENTS * MAX_MEMBERS) { departed.clear(); resetAll('inventory-limit', at); return; }
                departed.set(`${member.pid}:${member.start}`, { agent: s.agent, at });
                mutableMembers(s); edges.retire(s.agent, key(record.id)); s.members.delete(key(record.id)); s.points.delete(key(record.id)); } }
        } else if (record.t === 'fingerprint' && validId(record.id) && (record.which === 'exe' || record.which === 'script')) {
            for (const original of states.values()) {
                const s = touch(original.agent);
                mutableMembers(s);
                const p = structuredClone(s.members.get(key(record.id)));
                const fingerprint = typeof record.sha256 === 'string' ? { sha256: record.sha256 } : { unavailable: record.unavailable };
                if (p) {
                    p[record.which] = { ...p[record.which], fingerprint };
                    s.members.set(key(record.id), p);
                }
                edges.invalidate();
                edges.fingerprint(s.agent, s.members, record.id, record.which, fingerprint, at);
            }
        }
        for (const s of states.values()) if ([...s.buckets.keys()].some((m) => at >= m + MINUTE + MAX_GAP)) close(touch(s.agent), at);
    }
    function beginTransaction() {
        if (journal) throw new Error('behavior transaction already open');
        journal = { states, departed: new Map(departed), assembling: structuredClone(assembling), greeting, epoch, edges: edges.snapshot(), touched: new Set(), members: new Set() };
        states = new Map(states);
    }
    function commitTransaction() { journal = null; }
    function rollbackTransaction() {
        if (!journal) return;
        ({ states, departed, assembling, greeting, epoch } = journal);
        edges.restore(journal.edges);
        journal = null;
    }
    function status(agent) {
        const s = states.get(agent);
        return s ? { state: 'observing', reason: null, owner: structuredClone(s.owner), ready: s.lastUsage !== null && s.lastUsage >= Math.max(s.readyAt, config(agent)?.learningUntil ?? 0), readyAt: Math.max(s.readyAt, config(agent)?.learningUntil ?? 0), lastUsageAt: s.lastUsage, limited: false } : { state: 'waiting', reason: 'fresh-snapshot-required', owner: null, ready: false, readyAt: null, lastUsageAt: null, limited: false };
    }
    return { observe, beginTransaction, commitTransaction, rollbackTransaction, reset, discard, status };
}
