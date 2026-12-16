import { createHash, randomUUID } from 'node:crypto';
import { BEHAVIOR_LIMITS as limits, MS_DAY, MS_MINUTE, MS_HOUR } from '../settings.mjs';
import { measure, SERIES } from './score.mjs';

export const imageOf = owner => JSON.stringify([1, owner?.imageRef, owner?.imageId]);
export const compatible = (profile, owner) => profile?.schema === 1 && !!owner?.imageId && imageOf(profile) === imageOf(owner);
export const expired = (profile, at) => profile && (profile.expiresAt <= at || profile.rollbackUntil <= at);
export const minutes = at => Math.floor(at / MS_MINUTE) * MS_MINUTE;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const SLOT = 32;

export function candidate(agent, owner, at) {
    return {
        id: randomUUID(), schema: 1, agent, imageRef: owner.imageRef, imageId: owner.imageId,
        state: 'waiting', createdAt: at, startedAt: null, until: null, sealedAt: null, digest: null,
        expiresAt: at + limits.maxAgeDays * MS_DAY, limited: false, excluded: 0, unverified: 0,
        relationships: { opportunities: 0, resolved: 0, distinct: 0, ready: false }, readyFeatures: [],
    };
}

// A null measurement cannot be represented by an empty slot. The validity byte distinguishes
// observed zero from missing data. One ordinary row stores at most one hour of four series.
export function createHistory(store, retentionDays = () => limits.maxAgeDays) {
    const statements = new Map();
    function sql(text) {
        if (!statements.has(text)) statements.set(text, store.db.prepare(text));
        return statements.get(text);
    }
    function write(agent, bucket) {
        const { at, values } = bucket;
        const hour = Math.floor(at / MS_HOUR);
        const start = (at - hour * MS_HOUR) / MS_MINUTE * SLOT;
        const data = Buffer.alloc(SLOT);
        data[0] = 128;
        for (const [i, name] of SERIES.entries()) {
            const value = values[name];
            if (!Number.isFinite(value) || value < 0 || !Number.isFinite(Math.fround(value))) continue;
            data[0] |= 1 << i;
            data.writeFloatLE(value, 4 + 4 * i);
        }
        data.writeUInt16LE(Math.min(bucket.opportunities, 65535), 20);
        data.writeUInt16LE(Math.min(bucket.resolved, 65535), 22);
        data.writeUInt16LE(Math.min(bucket.unverified, 65535), 24);
        data[26] = Number(bucket.limited);
        // Keep the hourly block inside SQLite. substr() uses one-based byte offsets on BLOBs.
        // Only a zero validity byte can be replaced, including when observations arrive out of order.
        const result = sql(`INSERT INTO behavior_hours VALUES($agent,$hour,
                CAST(zeroblob($start) || $slot || zeroblob($remaining) AS BLOB))
            ON CONFLICT(agent,hour) DO UPDATE SET samples =
                CAST(substr(samples,1,$start) || $slot || substr(samples,$start+length($slot)+1) AS BLOB)
            WHERE substr(samples,$start+1,1)=x'00'`).run({
            $agent: agent, $hour: hour, $start: start, $slot: data, $remaining: 60 * SLOT - start - SLOT,
        });
        return result.changes === 1;
    }

    function rows(agent, from, until) {
        const out = [];
        const chunks = sql('SELECT hour,samples FROM behavior_hours WHERE agent=? AND hour BETWEEN ? AND ? ORDER BY hour')
            .all(agent, Math.floor(from / MS_HOUR), Math.floor((until - 1) / MS_HOUR));
        for (const { hour, samples } of chunks) {
            const data = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
            for (let i = 0; i < 60; i++) {
                const offset = i * SLOT;
                const at = hour * MS_HOUR + i * MS_MINUTE;
                if (at < from || at >= until || !data[offset]) continue;
                const values = {};
                for (const [j, key] of SERIES.entries()) {
                    if (data[offset] & (1 << j)) values[key] = data.readFloatLE(offset + 4 + 4 * j);
                }
                out.push({ at, values, opportunities: data.readUInt16LE(offset + 20), resolved: data.readUInt16LE(offset + 22) });
            }
        }
        return out;
    }

    function load(agent) {
        const row = sql('SELECT data FROM behavior_agents WHERE agent=?').get(agent);
        return row ? JSON.parse(row.data) : {
            agent, revision: 0, mode: 'off', reason: null, candidate: null, active: null, rollback: null,
            current: null, features: [], autoOpinion: false, recentPairs: [],
        };
    }
    function save(row) {
        sql('INSERT INTO behavior_agents VALUES(?,?,?,?) ON CONFLICT(agent) DO UPDATE SET revision=excluded.revision,mode=excluded.mode,data=excluded.data')
            .run(row.agent, row.revision, row.mode, JSON.stringify(row));
    }
    function profile(id) {
        if (!id) return null;
        const row = sql('SELECT data,tainted FROM behavior_revisions WHERE id=?').get(id);
        if (!row) return null;
        const result = { ...JSON.parse(row.data), tainted: !!row.tainted };
        const days = retentionDays();
        const origin = result.sealedAt ?? result.createdAt;
        if (Number.isFinite(origin) && (result.sealedAt != null || days < limits.collectHours / 24)) {
            result.expiresAt = Math.min(result.expiresAt, origin + days * MS_DAY);
        }
        if (result.rollbackAt != null) result.rollbackUntil = Math.min(result.rollbackUntil, result.rollbackAt + days * MS_DAY);
        return result;
    }
    function saveProfile(p) {
        sql('INSERT INTO behavior_revisions(id,agent,data) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
            .run(p.id, p.agent, JSON.stringify(p));
    }
    function remove(id) {
        if (!id) return;
        sql('DELETE FROM behavior_pairs WHERE revision=?').run(id);
        sql('DELETE FROM behavior_contributors WHERE revision=?').run(id);
        sql('DELETE FROM behavior_revisions WHERE id=?').run(id);
    }
    function check(p, knownBad) {
        if (!p) return false;
        if (!p.tainted) {
            const bad = sql(`SELECT 1 FROM behavior_contributors c JOIN scan_results s ON c.hash=s.sha256
                WHERE c.revision=? AND s.matches <> '[]' LIMIT 1`).get(p.id);
            if (bad || (knownBad.size && sql('SELECT hash FROM behavior_contributors WHERE revision=?').all(p.id).some(r => knownBad.has(r.hash)))) {
                sql('UPDATE behavior_revisions SET tainted=1 WHERE id=?').run(p.id);
                p.tainted = true;
            }
        }
        return !!p.tainted;
    }
    function collect(p, bucket) {
        const addHash = sql('INSERT OR IGNORE INTO behavior_contributors VALUES(?,?)');
        const pair = sql(`INSERT INTO behavior_pairs VALUES(?,?,?,1)
            ON CONFLICT(revision,parent,child) DO UPDATE SET seen=seen+1`);
        for (const hash of bucket.hashes) {
            if (p.hashes >= limits.identities * 2) {
                if (!sql('SELECT 1 FROM behavior_contributors WHERE revision=? AND hash=?').get(p.id, hash)) p.limited = true;
            } else p.hashes = (p.hashes || 0) + Number(addHash.run(p.id, hash).changes);
        }
        // Count distinct pairs within this batch too. Close to capacity a single burst must
        // not insert more than the remaining slots or turn truncation into evidence of novelty.
        const existing = bucket.edges.length ? pairs(p.id) : [];
        const seen = new Set(existing.map(link => link.parent + link.child));
        const nodes = new Set(existing.flatMap(link => [link.parent, link.child]));
        for (const edge of bucket.edges) {
            const id = edge.parent + edge.child;
            if (!seen.has(id)) {
                if (seen.size >= limits.pairs) { p.limited = true; continue; }
                nodes.add(edge.parent);
                nodes.add(edge.child);
                if (nodes.size > limits.identities) { p.limited = true; continue; }
                seen.add(id);
            }
            pair.run(p.id, edge.parent, edge.child);
        }
        p.limited ||= bucket.truncated ?? bucket.limited;
        p.unverified += bucket.unverified;
        p.unresolved = (p.unresolved || 0) + (bucket.unresolved || 0);
        p.relationships.opportunities += bucket.opportunities;
        p.relationships.resolved += bucket.resolved;
        p.relationships.distinct = Number(sql('SELECT COUNT(*) AS n FROM behavior_pairs WHERE revision=?').get(p.id).n);
    }

    function pairs(id) {
        return sql('SELECT parent,child,seen FROM behavior_pairs WHERE revision=? ORDER BY parent,child').all(id);
    }
    // A delayed fit must see the same training inputs even if policy acknowledgement
    // arrives hours after the cutoff. The configured retention deadline still wins.
    function prune(at) {
        const deadline = Math.floor((at - retentionDays() * MS_DAY) / MS_HOUR);
        const cutoff = Math.max(deadline, Math.floor((at - limits.collectHours * MS_HOUR) / MS_HOUR));
        for (const { agent } of sql('SELECT DISTINCT agent FROM behavior_hours WHERE hour < ?').all(cutoff)) {
            const row = load(agent);
            const p = profile(row.candidate);
            if (p && (p.state === 'collecting' || p.state === 'fitting')) {
                const end = Math.min(p.until, deadline * MS_HOUR);
                if (p.startedAt < end && rows(agent, p.startedAt, end).some(r => Object.keys(r.values).length)) {
                    p.limited = true;
                    p.state = 'insufficient';
                    p.readyFeatures = [];
                    p.reason = 'training-data-expired';
                    saveProfile(p);
                    row.revision++;
                    row.reason = p.reason;
                    save(row);
                } else {
                    sql(`DELETE FROM behavior_hours WHERE agent=? AND hour < ?
                        AND (hour < ? OR hour < ? OR hour >= ?)`).run(agent, cutoff, deadline,
                        Math.floor(p.startedAt / MS_HOUR), Math.ceil(p.until / MS_HOUR));
                    continue;
                }
            }
            sql('DELETE FROM behavior_hours WHERE agent=? AND hour < ?').run(agent, cutoff);
        }
    }

    function highDuring(p) {
        return !!sql(`SELECT 1 FROM findings WHERE agent=? AND severity='high' AND status IN ('open','acknowledged')
            AND program IS NOT NULL AND first_at < ? AND last_at >= ? LIMIT 1`).get(p.agent, p.until, p.startedAt);
    }
    function fit(p, at) {
        const data = rows(p.agent, p.startedAt, p.until);
        const links = pairs(p.id);
        const hashes = sql('SELECT hash FROM behavior_contributors WHERE revision=? ORDER BY hash').all(p.id).map(r => r.hash);
        const nodes = new Set(links.flatMap(link => [link.parent, link.child]));
        p.limited ||= nodes.size > limits.identities;
        p.metrics = measure(data);
        p.readyFeatures = SERIES.filter(key => p.metrics[key].ready);
        p.excluded = limits.collectHours * 60 - data.filter(r => Object.keys(r.values).length > 0).length;
        const rel = p.relationships;
        rel.ready = rel.resolved >= 100 && rel.resolved >= rel.opportunities * 0.9 && !p.limited && !p.unresolved;
        if (rel.ready) p.readyFeatures.push('relationships');
        p.sealedAt = at;
        p.expiresAt = at + Math.min(limits.maxAgeDays, retentionDays()) * MS_DAY;
        p.state = p.limited || !SERIES.some(key => p.metrics[key].ready) ? 'insufficient' : 'sealed';
        if (p.state !== 'sealed') p.readyFeatures = [];
        p.digest = digest([p.schema, p.agent, imageOf(p), p.startedAt, p.until, p.metrics, rel, p.unresolved || 0, hashes, links, data]);
        return p;
    }
    function drift(row, reference, at) {
        // Do not mix the training window into its own prospective comparison.
        const data = rows(row.agent, Math.max(at - MS_DAY, reference.sealedAt, row.historyFrom || 0), at);
        const raw = measure(data, { drift: true });
        const metrics = {};
        for (const key of SERIES) {
            const { ready, count, median, p99 } = raw[key];
            const base = reference?.metrics?.[key];
            metrics[key] = ready && base?.ready ? { ready, count, median, p99, medianDelta: median - base.median, p99Delta: p99 - base.p99 } : { ready, count };
        }
        const resolved = data.reduce((sum, r) => sum + r.resolved, 0);
        const opportunities = data.reduce((sum, r) => sum + r.opportunities, 0);
        const resolution = opportunities ? resolved / opportunities : null;
        const trained = reference.relationships;
        const resolutionDelta = trained?.ready && trained.opportunities && resolution !== null && data.length >= limits.driftMinutes
            ? resolution - trained.resolved / trained.opportunities : null;
        return { metrics, relationships: { resolved, opportunities, resolution, resolutionDelta } };
    }
    function progress(p, at) {
        if (!p) return null;
        // A digest can be verified without a completed scan. Expose aggregate evidence
        // without exposing the contributing files or multiplying earlier ruleset results.
        const evidence = sql(`SELECT count(*) AS contributors,
                count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM scan_results s WHERE s.sha256 = c.hash)) AS unscanned
            FROM behavior_contributors c WHERE revision=?`).get(p.id);
        p.assurance = { ...evidence, unresolved: p.unresolved || 0 };
        if (expired(p, at)) return { ...p, state: 'expired', readyFeatures: [] };
        if (p.tainted) return { ...p, state: 'tainted', readyFeatures: [] };
        if (p.state === 'collecting') {
            p.metrics = measure(rows(p.agent, p.startedAt, Math.min(at, p.until)));
            p.elapsedMinutes = Math.max(0, Math.floor((Math.min(at, p.until) - p.startedAt) / MS_MINUTE));
        }
        if (p.sealedAt) p.ageDays = Math.max(0, Math.floor((at - p.sealedAt) / MS_DAY));
        return { ...p, highDuringTraining: !!p.startedAt && highDuring(p) };
    }
    return { load, save, profile, saveProfile, remove, write, rows, check, collect, fit, pairs, highDuring, drift, progress, prune };
}
