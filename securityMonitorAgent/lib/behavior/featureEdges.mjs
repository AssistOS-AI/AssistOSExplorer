import { createHash } from 'node:crypto';

const WAIT = 30_000;
const LIMIT = 256;
const MAX_PENDING = 4096;
const minute = at => Math.floor(at / 60_000) * 60_000;
const key = p => typeof p === 'string' ? p : `${p.pid}:${p.start}:${p.gen}`;
const sha = file => /^[0-9a-f]{64}$/.test(file?.fingerprint?.sha256 || '') && !file.fingerprint.unavailable ? file.fingerprint.sha256 : null;

function verified({ exe, script }) {
    return sha(exe) && exe.location && !exe.pathWithheld && !script?.pathWithheld &&
        (script?.status === 'none' || (script?.status === 'found' && sha(script) && script.location));
}

function node(program) {
    if (!verified(program)) return null;
    const { exe, script } = program;
    const none = script.status === 'none';
    const tuple = [sha(exe), exe.location, none ? 'none' : sha(script), none ? null : script.location];
    return createHash('sha256').update(JSON.stringify(tuple)).digest('hex');
}

// Never search globally by PID. A provisional link pins both generations before either late answer arrives.
export function createEdges({ isKnown = () => false } = {}) {
    let states = new Map();
    let indexes = new WeakMap();
    function state(agent) {
        if (!states.has(agent)) states.set(agent, { minutes: new Map(), pending: new Map() });
        return states.get(agent);
    }
    function bucket(s, at) {
        const m = minute(at);
        if (!s.minutes.has(m)) s.minutes.set(m, {
            opportunities: 0, resolved: 0, warmOpportunities: 0, warmResolved: 0, edges: [], hashes: new Set(), seen: new Set(), contributors: new Map(), unverified: 0, limited: false,
        });
        return s.minutes.get(m);
    }
    function contribute(b, p, at) {
        const id = JSON.stringify([key(p), p.scriptToken ?? null]);
        if (!b.contributors.has(id) && b.contributors.size >= MAX_PENDING) { b.limited = true; return; }
        const previous = b.contributors.get(id);
        const next = { ...p, exe: { ...p.exe }, script: { ...p.script } };
        next.proofAt = previous?.proofAt ?? at;
        if (previous && at - next.proofAt > WAIT) {
            if (!sha(previous.exe)) next.exe.fingerprint = previous.exe?.fingerprint;
            if (!sha(previous.script)) next.script.fingerprint = previous.script?.fingerprint;
        }
        b.contributors.set(id, next);
        for (const file of [next.exe, next.script]) {
            const digest = sha(file);
            if (!digest || b.hashes.has(digest)) continue;
            if (b.hashes.size === 2 * LIMIT) b.limited = true;
            else b.hashes.add(digest);
        }
    }
    function resolve(agent, roster, item, at) {
        const s = state(agent);
        const child = roster.get(item.child) || item.childRecord;
        const parent = roster.get(item.parent) || item.parentRecord;
        if (!child || !parent || child.scriptToken !== item.childToken || parent.scriptToken !== item.parentToken || child.ppid !== parent.pid || at - item.at > WAIT || at < item.at) return true;
        const a = node(parent);
        const b = node(child);
        if (!a || !b) return false;
        const target = s.minutes.get(minute(item.at));
        if (!target) return true;
        contribute(target, parent, at);
        contribute(target, child, at);
        target.resolved++;
        if (item.warm) target.warmResolved++;
        if (target.edges.length >= LIMIT) target.limited = true;
        else target.edges.push({ parent: a, child: b, seed: item.seed, warm: item.warm, known: isKnown(agent, parent) && isKnown(agent, child) });
        return true;
    }
    function observe(agent, roster, p, at, seed = false, warm = false) {
        const s = state(agent);
        const b = bucket(s, at);
        contribute(b, p, at);
        if (!Number.isSafeInteger(p.ppid) || p.ppid <= 1) return;
        // A tentative seed in the next minute can overlap an unresolved arrival.
        // Settle each against its original minute and let coverage choose the seed.
        const association = minute(at) + ':' + key(p);
        if (b.seen.has(key(p))) {
            const pending = s.pending.get(association);
            if (pending && resolve(agent, roster, pending, at)) s.pending.delete(association);
            return;
        }
        b.seen.add(key(p));
        b.opportunities++;
        if (warm) b.warmOpportunities++;
        let index = indexes.get(roster);
        if (!index || index.size !== roster.size) {
            const byPid = new Map();
            for (const member of roster.values()) {
                const list = byPid.get(member.pid) || [];
                list.push(member);
                byPid.set(member.pid, list);
            }
            index = { size: roster.size, byPid };
            indexes.set(roster, index);
        }
        let parent;
        for (const candidate of index.byPid.get(p.ppid) || []) {
            if (parent || candidate.start >= p.start || candidate.owner?.instance !== p.owner?.instance ||
                candidate.owner?.agent !== agent || candidate.owner?.enableGeneration !== p.owner?.enableGeneration) return;
            parent = candidate;
        }
        if (!parent) return;
        const item = { parent: key(parent), child: key(p), parentToken: parent.scriptToken, childToken: p.scriptToken, parentRecord: parent, childRecord: p, at, seed, warm };
        if (resolve(agent, roster, item, at)) return;
        let size = 0;
        for (const current of states.values()) size += current.pending.size;
        if (size >= MAX_PENDING || s.pending.size >= LIMIT) b.limited = true;
        else s.pending.set(association, item);
    }
    function fingerprint(agent, roster, id, which, fingerprint, at) {
        const s = state(agent);
        const p = roster.get(key(id));
        const tokens = new Set();
        if (!p && which === 'script') for (const b of s.minutes.values()) for (const prior of b.contributors.values()) if (key(prior) === key(id)) tokens.add(prior.scriptToken);
        const ambiguous = tokens.size > 1;
        for (const [m, b] of s.minutes) {
            for (const prior of b.contributors.values()) {
                if (ambiguous || key(prior) !== key(id) || at < m || at > m + 90_000 || at - prior.proofAt > WAIT || (which === 'script' && p && p.scriptToken !== prior.scriptToken)) continue;
                contribute(b, { ...prior, [which]: { ...prior[which], fingerprint } }, at);
            }
        }
        for (let [association, item] of s.pending) {
            const field = item.parent === key(id) ? 'parentRecord' : item.child === key(id) ? 'childRecord' : null;
            if (field && !ambiguous && (!p || p.scriptToken === item[field].scriptToken)) {
                item = { ...item, [field]: { ...item[field], [which]: { ...item[field][which], fingerprint } } };
                s.pending.set(association, item);
            }
            if ((item.parent === key(id) || item.child === key(id)) && resolve(agent, roster, item, at)) s.pending.delete(association);
        }
    }
    function seed(agent, roster, at) {
        const s = state(agent);
        const b = bucket(s, at);
        if (b.roster === roster) return;
        b.roster = roster;
        for (const p of roster.values()) {
            contribute(b, p, at);
        }
        for (const [association, item] of s.pending) if (resolve(agent, roster, item, at)) s.pending.delete(association);
    }
    function retire(agent, id, replaced = false) {
        indexes = new WeakMap();
        const s = states.get(agent);
        // Exit can precede a valid late hash. Replacement invalidates the association,
        // but the old generation remains a contributor to its original minute.
        if (!s || replaced !== true) return;
        for (const [child, item] of s.pending) {
            if (item.parent === id || item.child === id) s.pending.delete(child);
        }
    }
    function expire(agent, at) {
        const s = states.get(agent);
        if (!s) return;
        for (const [k, item] of s.pending) if (at - item.at > WAIT) s.pending.delete(k);
        for (const m of s.minutes.keys()) if (at - m > 180_000) s.minutes.delete(m);
    }
    function take(agent, m, skipWarm = false) {
        const s = state(agent);
        const b = bucket(s, m);
        s.minutes.delete(m);
        if (skipWarm && b.warmOpportunities) {
            b.opportunities -= b.warmOpportunities;
            b.resolved -= b.warmResolved;
            b.edges = b.edges.filter(edge => !edge.warm);
        }
        const reasons = [];
        // Incomplete file proof limits trust, but it does not truncate numeric samples.
        const truncated = b.limited;
        if (truncated) reasons.push('relationship-limit');
        const unresolved = [...b.contributors.values()].filter(p => !sha(p.exe) || !p.exe?.location || p.exe?.pathWithheld || (p.script?.status === 'found' ? (!sha(p.script) || !p.script.location || p.script.pathWithheld) : !['none', 'inline', 'ambiguous'].includes(p.script?.status))).length;
        b.unverified = unresolved;
        if (unresolved) b.limited = true;
        if (b.unverified || b.resolved < b.opportunities) reasons.push('unresolved-identity');
        const { seen, contributors, roster, warmOpportunities, warmResolved, ...result } = b;
        return { ...result, truncated, unresolved, hashes: [...b.hashes], reasons };
    }
    return {
        observe, seed, fingerprint, expire, take, retire,
        invalidate: () => { indexes = new WeakMap(); for (const s of states.values()) for (const b of s.minutes.values()) b.roster = null; },
        reset: agent => states.delete(agent),
        snapshot: () => new Map([...states].map(([agent, s]) => [agent, {
            ...s, pending: new Map(s.pending), minutes: new Map([...s.minutes].map(([m, b]) => [m, {
                ...b, edges: [...b.edges], hashes: new Set(b.hashes), seen: new Set(b.seen), contributors: new Map(b.contributors),
            }])),
        }])),
        restore(snapshot) { states = snapshot; indexes = new WeakMap(); },
    };
}
