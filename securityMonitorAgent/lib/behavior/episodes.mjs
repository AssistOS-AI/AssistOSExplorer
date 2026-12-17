import { createHash } from 'node:crypto';

// Episode writes share the processor's cursor transaction. Inputs are already coverage and identity checked.
export const EPISODE_MIGRATIONS = Object.freeze([{ name: 'behavior-episodes-v1', sql: `
CREATE TABLE behavior_episode_state (agent TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE behavior_episodes (id TEXT PRIMARY KEY, agent TEXT NOT NULL, revision TEXT NOT NULL, started INTEGER NOT NULL, ended INTEGER, finding_id TEXT, owner_key TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX behavior_episodes_agent_time ON behavior_episodes(agent, started);
CREATE TABLE behavior_episode_minutes (agent TEXT NOT NULL, minute INTEGER NOT NULL, eligible INTEGER NOT NULL, triggers INTEGER NOT NULL DEFAULT 0, episode_id TEXT, PRIMARY KEY(agent, minute)) WITHOUT ROWID;
CREATE INDEX behavior_episode_minutes_time ON behavior_episode_minutes(minute);
CREATE TABLE behavior_opinion_claims (episode_id TEXT PRIMARY KEY, agent TEXT NOT NULL, day TEXT NOT NULL);
CREATE INDEX behavior_opinion_claims_day ON behavior_opinion_claims(day, agent);
` }]);

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const FEATURES = ['arrivals', 'processes', 'cpu', 'rss'];
const parse = (s, fallback) => { try { return JSON.parse(s); } catch { return fallback; } };
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function createEpisodes({ store, now = Date.now, emit = () => {} }) {
    const db = store.db;
    const getState = agent => parse(db.prepare('SELECT data FROM behavior_episode_state WHERE agent = ?').get(agent)?.data, {});
    const putState = (agent, state) => db.prepare('INSERT INTO behavior_episode_state VALUES (?, ?) ON CONFLICT(agent) DO UPDATE SET data=excluded.data').run(agent, JSON.stringify(state));
    const publicEpisode = ep => { const { _ownerKey, ...visible } = ep; return visible; };
    const getEpisode = id => parse(db.prepare('SELECT data FROM behavior_episodes WHERE id = ?').get(id)?.data, null);
    const save = ep => {
        db.prepare(`INSERT INTO behavior_episodes(id,agent,revision,started,ended,finding_id,owner_key,data) VALUES(?,?,?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET ended=excluded.ended,finding_id=excluded.finding_id,data=excluded.data`)
            .run(ep.episodeId, ep.agent, String(ep.revision), ep.start, ep.end ?? null, ep.findingId ?? null, ep._ownerKey, JSON.stringify(ep));
        if (ep.findingId) db.prepare('UPDATE findings SET facts = ?, last_at = MAX(last_at, ?) WHERE id = ? AND rule = ?')
            .run(JSON.stringify(publicEpisode(ep)), ep.last, ep.findingId, 'behavior-anomaly');
    };
    function interrupt(agent, at = now(), reason = 'discontinuity') {
        const state = getState(agent);
        if (state.active) {
            const ep = getEpisode(state.active);
            if (ep && ep.state === 'active') { ep.state = 'interrupted'; ep.end = at; ep.reason = reason; save(ep); }
        }
        putState(agent, { suppressedTotal: state.suppressedTotal || 0 });
    }
    function observe({ agent, owner, revision, profileKey, at, values = {}, metrics = {}, novel = [], alert = false, autoOpinion = false }) {
        if (typeof agent !== 'string' || !Number.isSafeInteger(at) || at % MINUTE !== 0 || !profileKey) return;
        let state = getState(agent);
        const ownerKey = digest([owner?.kind ?? null, owner?.agent ?? null, owner?.container ?? null, owner?.instance ?? null, owner?.enableGeneration ?? null]);
        const scope = digest([ownerKey, profileKey]);
        if (state.last != null && at <= state.last) return;
        if ((state.scope && (state.scope !== scope || state.alert !== alert)) || (state.last != null && at !== state.last + MINUTE)) {
            interrupt(agent, at, 'discontinuity'); state = getState(agent);
        }
        state.scope = scope;
        state.alert = alert;
        state.last = at;
        state.streaks ||= {};
        state.peaks ||= {};
        const recentNovel = [...(state.novel || []).filter(pair => at - pair.at < 5 * MINUTE), ...novel.slice(0, 4).map(pair => ({ parent: pair.parent, child: pair.child, count: pair.count, at }))];
        const uniqueNovel = new Map();
        for (const pair of recentNovel) {
            const key = JSON.stringify([pair.parent, pair.child]);
            uniqueNovel.delete(key);
            uniqueNovel.set(key, pair);
        }
        state.novel = [...uniqueNovel.values()].slice(-20);
        const valid = FEATURES.filter(key => Number.isFinite(values[key]) && Number.isFinite(metrics[key]?.upper));
        const triggered = [];
        for (const key of FEATURES) {
            if (!valid.includes(key)) { state.streaks[key] = 0; delete state.peaks[key]; continue; }
            state.streaks[key] = values[key] > metrics[key].upper ? (state.streaks[key] || 0) + 1 : 0;
            if (state.streaks[key]) state.peaks[key] = Math.max(state.peaks[key] ?? values[key], values[key]);
            else delete state.peaks[key];
            if (state.streaks[key] >= 3) triggered.push(key);
        }
        const mask = valid.reduce((bits, key) => bits | (1 << FEATURES.indexOf(key)), 0);
        db.prepare("INSERT OR IGNORE INTO behavior_episode_minutes(agent,minute,eligible,triggers) VALUES(?,?,?,0)").run(agent, at, mask);
        let ep = state.active ? getEpisode(state.active) : null;
        if (ep && !ep.metrics.some(metric => valid.includes(metric.metric))) {
            interrupt(agent, at, 'missing-data');
            state = getState(agent);
            state.scope = scope; state.alert = alert; state.last = at;
            state.streaks = {}; state.peaks = {}; state.novel = [];
            triggered.length = 0;
            ep = null;
        }
        if (!ep && triggered.length) {
            const first = at - 2 * MINUTE;
            const id = digest([agent, scope, first]);
            // Compare publication times, including the two qualifying minutes before the first alert.
            const recent = db.prepare(`SELECT first_at FROM findings WHERE agent = ? AND rule = 'behavior-anomaly'
                AND first_at > ? ORDER BY first_at DESC LIMIT 6`).all(agent, at - DAY);
            const suppressed = alert && (recent.length >= 6 ? 'daily-limit' : recent[0] && at - recent[0].first_at < 30 * MINUTE ? 'cooldown' : null);
            ep = { episodeId: id, agent, revision, profileKey, _ownerKey: ownerKey, start: first, last: at, end: null, state: 'active', validMinutes: 2, metrics: [], relationships: [], relatedFindingIds: [], findingId: null, shadow: !alert, suppressed, autoOpinion: autoOpinion === true };
            if (suppressed) state.suppressedTotal = (state.suppressedTotal || 0) + 1;
            if (alert && !suppressed) {
                const result = store.upsertFinding({ agent, rule: 'behavior-anomaly', key: id, severity: 'medium', title: 'Sustained behavior change', facts: publicEpisode(ep), at });
                ep.findingId = result.id;
                emit({ ...result, agent, rule: 'behavior-anomaly' });
            }
            state.active = id;
            state.clear = 0;
        }
        if (ep) {
            ep.last = at; ep.validMinutes++;
            for (const key of triggered) if (!ep.metrics.some(m => m.metric === key)) ep.metrics.push({ metric: key, ...metrics[key], trigger: values[key], triggerAt: at, value: values[key], peak: state.peaks[key] });
            for (const metric of ep.metrics) if (valid.includes(metric.metric)) { metric.value = values[metric.metric]; metric.peak = Math.max(metric.peak, metric.value); }
            if (state.novel.length) ep.relationships = state.novel.slice(-4).map(({ parent, child, count }) => ({ parent, child, count }));
            // Compare only the verified instance fields; retain IDs, never copied finding content.
            const related = db.prepare(`SELECT id, owner FROM findings WHERE agent = ? AND rule != 'behavior-anomaly'
                AND first_at <= ? AND last_at >= ? ORDER BY last_at DESC LIMIT 100`).all(agent, at + MINUTE, ep.start);
            ep.relatedFindingIds = related.filter(row => {
                const candidate = parse(row.owner, null);
                return owner?.instance && candidate?.instance && digest([candidate.kind ?? null, candidate.agent ?? null, candidate.container ?? null, candidate.instance ?? null, candidate.enableGeneration ?? null]) === ownerKey;
            }).slice(0, 8).map(row => String(row.id));
            // Historical examples remain readable after current corroboration expires.
            ep.corroborated = triggered.length > 0 && state.novel.length > 0;
            if (ep.findingId && ep.autoOpinion && ep.corroborated && !ep.opinionAnnounced) {
                ep.opinionAnnounced = true;
                emit({ id: ep.findingId, agent, rule: 'behavior-anomaly', opinionEligible: true });
            }
            const evaluable = ep.metrics.every(metric => valid.includes(metric.metric));
            if (evaluable && ep.metrics.every(metric => values[metric.metric] <= metric.upper)) state.clear = (state.clear || 0) + 1;
            else state.clear = 0;
            if (state.clear >= 3) { ep.state = 'recovered'; ep.end = at + MINUTE; state.active = null; }
            save(ep);
            db.prepare(`DELETE FROM behavior_episodes WHERE id IN (SELECT id FROM behavior_episodes
                WHERE agent = ? AND finding_id IS NULL AND ended IS NOT NULL ORDER BY started DESC LIMIT -1 OFFSET 64)`).run(agent);
            const triggers = triggered.reduce((bits, key) => bits | (1 << FEATURES.indexOf(key)), 0);
            db.prepare('UPDATE behavior_episode_minutes SET triggers = ?, episode_id = ? WHERE agent = ? AND minute = ?').run(triggers, ep.episodeId, agent, at);
        }
        putState(agent, state);
    }
    function contradiction(agent, from, to, at = now()) {
        if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return;
        const rows = db.prepare(`SELECT data FROM behavior_episodes WHERE agent = ? AND started < ? AND COALESCE(ended, ?) > ?`).all(agent, to, at + MINUTE, from);
        const state = getState(agent);
        for (const row of rows) {
            const ep = parse(row.data, null);
            if (!ep || !['active', 'recovered'].includes(ep.state)) continue;
            ep.state = 'interrupted'; ep.reason = 'late-contradiction'; ep.reviewRequired = true;
            if (ep.end == null) ep.end = at;
            if (state.active === ep.episodeId) { state.active = null; state.streaks = {}; state.peaks = {}; state.clear = 0; }
            save(ep);
        }
        putState(agent, state);
    }
    function summary(agent) {
        const recent = db.prepare('SELECT data FROM behavior_episodes WHERE agent = ? ORDER BY started DESC LIMIT 20').all(agent).map(row => parse(row.data, null)).filter(Boolean);
        const suppressed = getState(agent).suppressedTotal || 0;
        return { recent: recent.map(publicEpisode), active: recent.find(ep => ep.state === 'active') ? publicEpisode(recent.find(ep => ep.state === 'active')) : null, suppressed };
    }
    function detail(agent, id) {
        const ep = getEpisode(id);
        if (!ep || ep.agent !== agent) return null;
        const concurrent = [];
        let remaining = 32;
        let concurrentTruncated = false;
        for (const metric of FEATURES) {
            const bit = 1 << FEATURES.indexOf(metric);
            const points = db.prepare(`SELECT own.minute FROM behavior_episode_minutes own
                JOIN behavior_episode_minutes other ON other.minute = own.minute AND (other.triggers & ?) != 0
                WHERE own.agent = ? AND own.episode_id = ? AND (own.triggers & ?) != 0
                GROUP BY own.minute HAVING COUNT(*) >= 4 ORDER BY own.minute DESC LIMIT 32`).all(bit, agent, id, bit);
            for (const { minute } of points) {
                if (!remaining) { concurrentTruncated = true; break; }
                const eligible = Number(db.prepare('SELECT COUNT(*) AS n FROM behavior_episode_minutes WHERE minute = ? AND (eligible & ?) != 0').get(minute, bit).n);
                const rows = db.prepare('SELECT agent, episode_id FROM behavior_episode_minutes WHERE minute = ? AND (triggers & ?) != 0 ORDER BY agent LIMIT ?').all(minute, bit, remaining + 1);
                if (rows.length > remaining) { concurrentTruncated = true; rows.pop(); }
                remaining -= rows.length;
                const members = rows.map(row => ({ agent: row.agent, episodeId: row.episode_id, findingId: getEpisode(row.episode_id)?.findingId ?? null }));
                concurrent.push({ minute, metric, eligible, members });
                if (concurrentTruncated) break;
            }
            if (concurrentTruncated) break;
        }
        return { ...publicEpisode(ep), concurrent, concurrentTruncated };
    }
    function maintain(at = now(), retentionDays = 3) {
        const cutoff = at - Math.min(3, Math.max(1, retentionDays)) * DAY;
        db.prepare('DELETE FROM behavior_episode_minutes WHERE minute < ?').run(at - Math.min(1, Math.max(0, retentionDays)) * DAY);
        db.prepare(`DELETE FROM behavior_episodes WHERE ended IS NOT NULL AND ended < ?
            AND (finding_id IS NULL OR NOT EXISTS (SELECT 1 FROM findings WHERE id = behavior_episodes.finding_id))`).run(cutoff);
        db.prepare('DELETE FROM behavior_opinion_claims WHERE NOT EXISTS (SELECT 1 FROM behavior_episodes WHERE id = behavior_opinion_claims.episode_id)').run();
    }
    return { observe, interrupt, contradiction, summary, detail, maintain };
}
