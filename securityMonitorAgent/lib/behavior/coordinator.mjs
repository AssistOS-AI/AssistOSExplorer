import { BEHAVIOR_LIMITS as limits, MS_MINUTE, MS_HOUR, MS_DAY } from '../settings.mjs';
import { fail } from '../errors.mjs';
import { createFeatures, eligibleProgram, ownerKey } from './features.mjs';
import { createEpisodes } from './episodes.mjs';
import { createHistory, candidate, compatible, expired, minutes } from './profiles.mjs';
import { SERIES } from './score.mjs';

const slots = ['active', 'candidate', 'rollback'];
const validOwner = owner => typeof owner?.imageId === 'string' && !!owner.imageId && !!owner.imageRef;

// The database owns durable state. The stream tracker only holds the current observation interval.
// Neither the release gates nor the sampling limits can be set through administrator input.
export function createBehavior({ store, now, getAgent, livePrograms, settings, isKnown, emit, release, invalidated }) {
    const db = store.db;
    const history = createHistory(store, () => settings().retention.recordsDays);
    const episodes = createEpisodes({ store, now, emit });
    const gates = Object.freeze({ alerts: release?.alerts === true, ai: release?.alerts === true && release?.ai === true });
    const subscribed = new Set();
    const reasons = new Map();
    const pending = new Set();
    let policy = false;
    let awaitingPolicy = new Map();
    let journal;
    let capacity = true;
    let allocated = 0;
    let lastSizeCheck = -Infinity;
    const agents = db.prepare("SELECT agent FROM behavior_agents WHERE mode IN ('shadow','alert')");
    let knownSource;
    let knownHashes;
    function hashes() {
        if (knownSource !== settings().knownBad) {
            knownSource = settings().knownBad;
            knownHashes = new Set(knownSource);
        }
        return knownHashes;
    }

    // Admin admission checks the same roster identity as the sample tracker. The
    // persistent agent row alone cannot prove a current instance or generation.
    function hasIdentity(agent, actual) {
        if (!validOwner(actual)) return false;
        let identity;
        for (const { program } of livePrograms()) {
            const owner = program.owner;
            if (owner?.agent !== agent || owner.canary === true || program.origin === 'exec' || program.nested === true) continue;
            if (!eligibleProgram(program) || owner.imageId !== actual.imageId || owner.imageRef !== actual.imageRef) return false;
            const key = ownerKey(owner);
            if (identity && identity !== key) return false;
            identity = key;
        }
        return !!identity;
    }
    function config(agent) {
        if (!policy || awaitingPolicy.has(agent) || !capacity || !subscribed.has(agent)) return null;
        const row = getAgent(agent);
        return row?.monitoring ? row : null;
    }
    const tracker = createFeatures({ config, isKnown, onIdentity, onMinute, onReset });
    function notice(agent) {
        if (journal) pending.add(agent);
        else invalidated(agent);
    }

    function onReset(agent, reason, at) {
        reasons.set(agent, reason);
        const row = history.load(agent);
        if (row.recentPairs.length) {
            row.recentPairs = [];
            history.save(row);
        }
        episodes.interrupt(agent, at, reason);
        notice(agent);
    }

    function pause(row, reason, at) {
        if (row.mode !== 'paused' || row.reason !== reason) {
            row.mode = 'paused';
            row.reason = reason;
            row.revision++;
            row.autoOpinion = false;
            row.recentPairs = [];
            history.save(row);
            episodes.interrupt(row.agent, at, reason);
            if (journal) {
                subscribed.delete(row.agent);
                notice(row.agent);
            }
        }
    }

    function onIdentity(agent, owner, at) {
        const row = history.load(agent);
        reasons.delete(agent);
        const profile = history.profile(row.active);
        if (profile && !compatible(profile, owner)) {
            pause(row, 'incompatible-image', at);
            return;
        }
        const learning = history.profile(row.candidate);
        if (!learning) return;
        if (!compatible(learning, owner)) {
            pause(row, 'incompatible-image', at);
            return;
        }
        if (learning.state === 'waiting' && minutes(at) >= tracker.status(agent).readyAt) {
            learning.state = 'collecting';
            learning.startedAt = minutes(at);
            learning.until = learning.startedAt + limits.collectHours * MS_HOUR;
            history.saveProfile(learning);
        }
    }

    function novelty(row, reference, bucket) {
        const at = bucket.at;
        if (!reference.relationships.ready || !(row.active ? row.features : reference.readyFeatures).includes('relationships') || bucket.limited ||
            bucket.reasons.includes('file-coverage-blocked') || !Number.isFinite(bucket.values.arrivals)) {
            row.recentPairs = [];
            return [];
        }
        row.recentPairs = row.recentPairs.filter(entry => entry.at > at - 5 * MS_MINUTE);
        if (!bucket.edges.length) return [];
        const pairs = history.pairs(reference.id);
        const known = new Set(pairs.flatMap(link => [link.parent, link.child]));
        const normal = new Set(pairs.map(link => link.parent + link.child));
        const recent = new Map(row.recentPairs.map(link => [link.parent + link.child, 0]));
        for (const link of row.recentPairs) recent.set(link.parent + link.child, recent.get(link.parent + link.child) + 1);
        const novel = new Map();
        for (const { parent, child, seed, known: familiar } of bucket.edges) {
            const id = parent + child;
            if (seed || !familiar || normal.has(id) || !known.has(parent) || !known.has(child)) continue;
            if (row.recentPairs.length >= limits.pairs) {
                row.current.limited = true;
                row.current.reasons.push('pair-limit');
                break;
            }
            row.recentPairs.push({ parent, child, at });
            const count = (recent.get(id) || 0) + 1;
            recent.set(id, count);
            if (count >= 3) novel.set(id, { parent, child, count });
        }
        return [...novel.values()];
    }

    function onMinute(agent, bucket) {
        if (!config(agent)) return;
        const row = history.load(agent);
        const { at, values, owner, origins, reasons: skipped, limited, unverified, resolved, opportunities } = bucket;
        const clock = now();
        if (row.current && at <= row.current.at) {
            contradiction(row, at);
            return;
        }
        const learning = history.profile(row.candidate);
        const active = history.profile(row.active);
        const valid = SERIES.some(key => Number.isFinite(values[key]));
        if (row.current && at !== row.current.at + MS_MINUTE) row.recentPairs = [];
        row.closedThrough = at + MS_MINUTE;
        row.current = { at, values, origins, unverified, resolved, opportunities, limited, reasons: skipped, novel: [] };
        if (valid && !history.write(agent, bucket)) {
            contradiction(row, at);
            return;
        }
        if (learning?.state === 'collecting' && at >= learning.startedAt) {
            if (at < learning.until) {
                if (skipped.includes('roster-mismatch')) learning.churnMinutes = (learning.churnMinutes || 0) + 1;
                if (valid) history.collect(learning, bucket);
            }
            history.check(learning, hashes());
            if (at >= learning.until - MS_MINUTE) {
                // Seal in maintenance after this cursor commits. No fit on the record path.
                learning.state = 'fitting';
            }
            history.saveProfile(learning);
        }
        const reference = active || (learning?.state === 'sealed' ? learning : null);
        if (reference) {
            if (!compatible(reference, owner) || expired(reference, clock) || history.check(reference, hashes())) {
                pause(row, reference.tainted ? 'tainted' : expired(reference, clock) ? 'expired' : 'incompatible-image', clock);
                return;
            }
            if (at >= reference.sealedAt && clock - at <= 2 * MS_MINUTE && clock >= at + MS_MINUTE) {
                const features = active ? row.features : reference.readyFeatures;
                const metrics = Object.fromEntries(SERIES.filter(k => features.includes(k)).map(k => [k, reference.metrics[k]]));
                const alert = gates.alerts && row.mode === 'alert' && getAgent(agent).mode === 'strict';
                const novel = novelty(row, reference, bucket);
                row.current.novel = novel;
                episodes.observe({ agent, owner, revision: row.revision, profileKey: reference.digest, at,
                    values, metrics, novel, alert, autoOpinion: alert && gates.ai && row.autoOpinion });
            }
        }
        history.save(row);
    }

    function contradiction(row, from, to = from + MS_MINUTE) {
        let affected = false;
        let activeLost = false;
        for (const slot of slots) {
            const p = history.profile(row[slot]);
            if (p?.startedAt == null || from >= p.until || to <= p.startedAt || p.limited) continue;
            // Do not change the frozen measurements or digest. Invalidate admission separately.
            p.limited = true;
            p.state = 'insufficient';
            p.readyFeatures = [];
            history.saveProfile(p);
            affected = true;
            activeLost ||= slot === 'active';
        }
        const currentAffected = row.current && row.current.at < to && row.current.at + MS_MINUTE > from;
        if (currentAffected || affected) {
            if (row.current) row.current.reasons = [...new Set([...row.current.reasons, 'late-contradiction'])];
        }
        episodes.contradiction(row.agent, from, to, now());
        if (activeLost) {
            pause(row, 'late-contradiction', now());
            return;
        }
        if (affected) row.revision++;
        if (currentAffected || affected) {
            row.recentPairs = [];
            history.save(row);
            notice(row.agent);
        }
    }

    function afterChange(agent, policyChanged = false) {
        if (policyChanged) awaitingPolicy.set(agent, store.policyFloor());
        const row = history.load(agent);
        if (row.mode === 'off' || row.mode === 'paused') subscribed.delete(agent);
        else subscribed.add(agent);
        tracker.discard(agent);
        reasons.delete(agent);
        invalidated(agent);
    }

    function read(agent) {
        const actual = getAgent(agent);
        if (!actual) throw fail('not_found', 'The agent has not been observed.');
        const row = history.load(agent);
        const at = now();
        const active = history.progress(history.profile(row.active), at);
        const learning = history.progress(history.profile(row.candidate), at);
        const rollback = history.progress(history.profile(row.rollback), at);
        const reference = active || learning;
        const status = tracker.status(agent);
        const fresh = current(agent);
        const identified = hasIdentity(agent, actual);
        const pendingSwitch = awaitingPolicy.has(agent);
        const retentionShort = settings().retention.recordsDays * 24 < limits.collectHours;
        const coverage = { state: fresh ? 'observing' : 'waiting', readyAt: status.readyAt, lastUsageAt: status.lastUsageAt,
            retentionShort,
            reason: reasons.get(agent) || (!capacity ? 'storage-limit' : !policy || pendingSwitch ? 'policy-not-acknowledged' :
                !identified ? 'incomplete-identity' :
                !fresh ? status.reason || (status.ready ? 'stale-usage' : 'warming-up') : null),
            bytes: allocated, limited: !!(row.current?.limited || reference?.limited || !capacity) };
        return {
            agent, revision: row.revision, mode: row.mode, reason: row.reason, release: gates, autoOpinion: row.autoOpinion,
            exceptions: [...(actual.exceptions || [])],
            readyToStart: !!(actual.monitoring && !retentionShort && identified && capacity && !pendingSwitch && actual.firstSeen != null),
            compatible: !!(fresh && compatible(reference, status.owner)),
            coverage, current: row.current, active, candidate: learning, rollback,
            features: reference && !active ? reference.readyFeatures : row.features,
            drift: reference?.digest ? history.drift(row, reference, at) : null,
            episodes: episodes.summary(agent),
        };
    }

    function current(agent) {
        const status = tracker.status(agent);
        return !!config(agent) && status.ready && status.lastUsageAt <= now() && now() - status.lastUsageAt <= 30_000;
    }

    function update({ agent, action, expectedRevision, digest, features, autoOpinion }) {
        const actual = getAgent(agent);
        if (!actual || actual.firstSeen == null) throw fail('not_found', 'The agent has not been observed.');
        const row = history.load(agent);
        const at = now();
        if (row.revision !== expectedRevision) throw fail('stale_revision', 'The profile changed. Reload before trying again.');
        if ((action === 'activate' || action === 'rollback') && !gates.alerts) {
            throw fail('pilot_required', 'Behavior alerts require a completed pilot and release verification.');
        }
        if (autoOpinion && !gates.ai) throw fail('pilot_required', 'Behavior opinions are not released.');
        if (!['off', 'discard', 'shadow'].includes(action) &&
            (!actual.monitoring || awaitingPolicy.has(agent) || !hasIdentity(agent, actual))) {
            throw fail('unavailable', 'Enable monitoring and wait for an identified agent.');
        }
        if (['start', 'resume', 'activate', 'rollback'].includes(action)) {
            if (!capacity || !store.eventsAllowed()) throw fail('storage_limit', 'Behavior storage is limited.');
            if (!subscribed.has(agent) && subscribed.size >= limits.agents) throw fail('agent_limit', 'Behavior agent limit reached.');
        }
        if (action === 'start') {
            if (row.candidate) throw fail('candidate_exists', 'Discard or activate the existing candidate first.');
            if (settings().retention.recordsDays * 24 < limits.collectHours) {
                throw fail('retention_short', 'The observation window needs at least three days of record retention.');
            }
            const prior = history.profile(row.active);
            if (prior && (prior.limited || !compatible(prior, actual) || expired(prior, at) || history.check(prior, hashes()))) {
                // Keep a compatible rollback slot when the operator returns to an earlier image.
                const previous = history.profile(row.rollback);
                if (previous && compatible(previous, actual) && !expired(previous, at) && !previous.tainted) {
                    history.remove(prior.id);
                } else {
                    history.remove(row.rollback);
                    prior.rollbackAt = at;
                    prior.rollbackUntil = at + limits.rollbackDays * MS_DAY;
                    history.saveProfile(prior);
                    row.rollback = prior.id;
                }
                row.active = null;
                row.features = [];
                row.autoOpinion = false;
                row.mode = 'shadow';
            }
            const next = candidate(agent, actual, at);
            history.saveProfile(next);
            row.candidate = next.id;
            row.historyFrom = minutes(at) + MS_MINUTE;
            if (row.mode !== 'alert') row.mode = 'shadow';
        } else if (action === 'off' || action === 'discard') {
            if (action === 'discard' && !row.candidate) throw fail('not_found', 'There is no candidate.');
            if (action === 'off' && row.mode === 'off') return null;
            history.remove(row.candidate);
            row.candidate = null;
            if (action === 'off' || !row.active) {
                row.mode = 'off';
                row.autoOpinion = false;
                row.current = null;
                db.prepare('DELETE FROM behavior_hours WHERE agent=?').run(agent);
            }
        } else if (action === 'shadow' || action === 'resume') {
            if (action === 'resume' && (row.mode !== 'paused' || !policy)) throw fail('unavailable', 'Wait for acknowledgement of the monitoring policy.');
            if (action === 'shadow' && (row.mode === 'paused' || row.mode === 'off')) throw fail('unavailable', 'Start or resume observation first.');
            if (!row.active && !row.candidate) throw fail('not_found', 'Start a new observation first.');
            if (row.active) {
                const reference = history.profile(row.active);
                if (reference.limited || !compatible(reference, actual) || expired(reference, at) || history.check(reference, hashes())) {
                    throw fail('incompatible', 'Start a new compatible observation.');
                }
            }
            row.mode = 'shadow';
            row.autoOpinion = false;
        } else if (action === 'activate' || action === 'rollback') {
            // Reactivating a reviewed reference must not promote or discard a parallel candidate.
            const reactivate = action === 'activate' && row.mode === 'shadow' && row.active &&
                history.profile(row.active)?.digest === digest;
            const slot = reactivate ? 'active' : action === 'activate' ? 'candidate' : 'rollback';
            const reference = history.profile(row[slot]);
            if (!reference || reference.state !== 'sealed' || reference.digest !== digest) throw fail('stale_profile', 'Review the sealed profile first.');
            if (actual.mode !== 'strict' || actual.learningUntil > at || !current(agent) ||
                !compatible(reference, tracker.status(agent).owner) || !compatible(reference, actual) || expired(reference, at) ||
                reference.limited || reference.unresolved || history.check(reference, hashes()) || history.highDuring(reference)) {
                throw fail('incompatible', 'This profile is not ready for activation.');
            }
            const chosen = action === 'activate' ? features : reference.features;
            if (!chosen?.some(k => SERIES.includes(k)) || chosen.some(k => !reference.readyFeatures.includes(k))) {
                throw fail('not_ready', 'Select only ready features, including at least one numerical series.');
            }
            if (autoOpinion && !chosen.includes('relationships')) throw fail('not_ready', 'Behavior opinions require verified relationships.');
            if (!reactivate) {
                if (action === 'rollback') {
                    history.remove(row.candidate);
                    row.rollback = null;
                } else if (row.active) history.remove(row.rollback);
                row.candidate = null;
            }
            if (row.active && !reactivate) {
                row.rollback = row.active;
                const previous = history.profile(row.rollback);
                previous.rollbackAt = at;
                previous.rollbackUntil = at + limits.rollbackDays * MS_DAY;
                history.saveProfile(previous);
            }
            delete reference.rollbackAt;
            delete reference.rollbackUntil;
            reference.features = [...chosen];
            history.saveProfile(reference);
            row.active = reference.id;
            row.features = [...chosen];
            row.autoOpinion = autoOpinion === true;
            row.mode = 'alert';
        } else throw fail('bad_request', 'Unknown behavior action.');
        row.reason = null;
        row.revision++;
        row.recentPairs = [];
        history.save(row);
        episodes.interrupt(agent, at, 'profile-change');
        return { revision: row.revision, mode: row.mode, digest: digest ?? null, features: row.features, autoOpinion: row.autoOpinion };
    }

    // Called inside the administrative transaction. Drop volatile state only once the audit commits.
    function switchOff(agent) {
        const row = history.load(agent);
        if (!row.revision) return;
        history.remove(row.candidate);
        row.candidate = null;
        row.current = null;
        row.recentPairs = [];
        row.autoOpinion = false;
        row.mode = row.active ? 'paused' : 'off';
        row.reason = 'monitoring-off';
        row.revision++;
        history.save(row);
        db.prepare('DELETE FROM behavior_hours WHERE agent=?').run(agent);
        episodes.interrupt(agent, now(), 'monitoring-off');
    }

    function controlsChanged(agent) {
        const row = history.load(agent);
        if (!row.revision || row.mode === 'off') return;
        row.revision++;
        if (row.mode === 'alert') row.mode = 'shadow';
        row.autoOpinion = false;
        row.recentPairs = [];
        row.reason = 'monitoring-settings-changed';
        history.save(row);
        episodes.interrupt(agent, now(), row.reason);
    }

    function allowOpinion(agent, revision) {
        if (!gates.ai || !current(agent)) return false;
        const row = history.load(agent);
        const p = history.profile(row.active);
        return row.revision === revision && row.mode === 'alert' && getAgent(agent)?.mode === 'strict' &&
            p?.state === 'sealed' && !p.tainted && !p.unresolved && !expired(p, now()) && compatible(p, tracker.status(agent).owner);
    }

    function health() {
        let observing = 0, alerting = 0, paused = 0, limited = 0;
        for (const r of db.prepare("SELECT agent,mode,data FROM behavior_agents WHERE mode != 'off'").all()) {
            const row = JSON.parse(r.data);
            if (r.mode === 'alert') alerting++;
            if (r.mode === 'shadow') observing++;
            if (r.mode === 'paused') paused++;
            if (!capacity || row.current?.limited || row.current?.unverified || reasons.has(r.agent) || !policy) limited++;
        }
        return { observing, alerting, paused, limited,
            warning: paused || limited ? `Behavior analysis has ${paused} paused and ${limited} limited profiles. Check the Agents tab.` : null };
    }

    function fit(row, p, at) {
        if (p?.state !== 'fitting' && !(p?.state === 'collecting' && at >= p.until + 30_000)) return;
        const revision = row.revision;
        const cutoff = p.until;
        // The fit is pure with respect to the input store, single-threaded, and bounded to 4,320 samples.
        // Re-read the current identity before publication. No worker opens the database.
        const publish = history.fit(p, at);
        store.transaction(() => {
            const currentRow = history.load(row.agent);
            if (revision !== currentRow.revision || p.id !== currentRow.candidate || cutoff !== p.until ||
                !config(row.agent) || !compatible(p, getAgent(row.agent))) return;
            history.check(publish, hashes());
            history.saveProfile(publish);
            currentRow.revision++;
            history.save(currentRow);
        });
    }

    function behaviorBytes() {
        try {
            return Number(db.prepare(`SELECT coalesce(sum(pgsize),0) AS bytes FROM dbstat
                WHERE name GLOB 'behavior_*' OR name GLOB 'sqlite_autoindex_behavior_*'`).get().bytes);
        } catch (error) {
            if (!String(error.message).includes('no such table: dbstat')) throw error;
            return null;
        }
    }

    // Only measured behavior pages can justify eviction. A large shared WAL can
    // suspend the observer, but must never cost an agent its training history.
    function sizeCheck(at) {
        const margin = 1024 * 1024;
        let bytes = behaviorBytes();
        let usage = store.storageUsage();
        if (usage.walBytes && (bytes + usage.walBytes >= limits.bytes - margin ||
            usage.liveBytes >= usage.limitBytes - usage.reserveBytes - margin)) {
            store.reclaim();
            bytes = behaviorBytes();
            usage = store.storageUsage();
        }
        if (bytes !== null && bytes >= limits.bytes) {
            const stopped = store.transaction(() => {
                const changed = [];
                // Evict the largest hourly histories first. A sealed reference does
                // not depend on these blocks. Never retain a partial candidate.
                const histories = db.prepare(`SELECT agent FROM behavior_hours GROUP BY agent
                    ORDER BY SUM(length(samples)) DESC, agent`).all();
                for (const { agent } of histories) {
                    const row = history.load(agent);
                    const candidate = history.profile(row.candidate);
                    db.prepare('DELETE FROM behavior_hours WHERE agent=?').run(agent);
                    if (candidate && ['collecting', 'fitting'].includes(candidate.state)) {
                        history.remove(row.candidate);
                        row.candidate = null;
                        if (!row.active) pause(row, 'storage-limit', at);
                        else {
                            row.revision++;
                            row.reason = 'storage-limit';
                            row.recentPairs = [];
                            episodes.interrupt(agent, at, 'storage-limit');
                            history.save(row);
                        }
                        changed.push(agent);
                    }
                    if (behaviorBytes() < limits.bytes - 2 * margin) break;
                }
                return changed;
            });
            for (const agent of stopped) afterChange(agent);
            store.reclaim();
            bytes = behaviorBytes();
            usage = store.storageUsage();
        }
        const reserve = capacity ? margin : 2 * margin;
        const available = store.eventsAllowed() && bytes !== null && bytes + usage.walBytes < limits.bytes - reserve &&
            usage.liveBytes < usage.limitBytes - usage.reserveBytes - reserve;
        if (!available && capacity) {
            // Complete the durable transition before touching subscription state,
            // cancelling requests or changing any in-memory capacity indicators.
            store.transaction(() => {
                for (const agent of subscribed) {
                    const row = history.load(agent);
                    row.current = null;
                    row.recentPairs = [];
                    history.save(row);
                    episodes.interrupt(agent, at, 'storage-limit');
                }
            });
            for (const agent of subscribed) afterChange(agent);
        }
        allocated = bytes;
        capacity = available;
        lastSizeCheck = at;
    }

    function expireProfiles(agent, at) {
        const state = history.load(agent);
        let reset = false;
        for (const slot of slots) {
            const p = history.profile(state[slot]);
            if (!p) continue;
            const scoring = slot === 'active' || (slot === 'candidate' && !state.active);
            if (expired(p, at)) {
                history.remove(p.id);
                state[slot] = null;
                state.revision++;
                if (scoring) {
                    if (subscribed.has(agent)) state.mode = 'shadow';
                    state.autoOpinion = false;
                    state.reason = 'expired';
                    state.recentPairs = [];
                    state.features = [];
                    episodes.interrupt(agent, at, 'expired');
                    reset = true;
                }
                history.save(state);
            } else if (p.tainted && scoring && subscribed.has(agent)) {
                pause(state, 'tainted', at);
                reset = true;
            }
        }
        return reset;
    }

    function maintain(at = now(), { fitProfiles = true } = {}) {
        if (!subscribed.size && !db.prepare('SELECT 1 FROM behavior_agents LIMIT 1').get()) return;
        const days = settings().retention.recordsDays;
        const minimumRetention = days * 24 === limits.collectHours;
        const withProfiles = fitProfiles ? db.prepare('SELECT DISTINCT agent FROM behavior_revisions').all() : [];
        // With exactly three days of retention, the next hourly trim can coincide
        // with the closing sample. Let the scheduled fit use it before that trim.
        // Never extend a training window or rescue data after a prolonged delay.
        if (minimumRetention && capacity) {
            for (const { agent } of withProfiles) {
                const row = history.load(agent);
                const c = history.profile(row.candidate);
                if (c?.until && at >= c.until && at <= c.until + 2 * MS_MINUTE && !expired(c, at)) fit(row, c, at);
            }
        }
        const checkSize = at - lastSizeCheck >= MS_MINUTE || store.storageState !== 'ok';
        if (checkSize || (fitProfiles && minimumRetention)) {
            store.transaction(() => {
                if (fitProfiles || !minimumRetention) history.prune(at);
                if (checkSize) episodes.maintain(at, days);
            });
            if (checkSize) sizeCheck(at);
        }
        if (!fitProfiles) return;
        for (const { agent } of withProfiles) {
            const row = history.load(agent);
            const c = history.profile(row.candidate);
            if (c && capacity && !expired(c, at)) fit(row, c, at);
            if (store.transaction(() => expireProfiles(agent, at))) afterChange(agent);
        }
    }

    function observe(record, meta) {
        if (record.t === 'hello') {
            const sent = record.policy && store.policySent(record.policy.revision);
            policy = !!sent && record.supported !== false && meta.policyMatches(sent, record.policy);
            if (policy) {
                const expected = new Set(store.offAgents());
                const echoed = new Set(sent.off);
                // A previously sent echo may still be in the stream after a local
                // switch. Only the changed scopes wait. A foreign echo resets all.
                for (const agent of new Set([...expected, ...echoed])) {
                    if (expected.has(agent) !== echoed.has(agent) && !awaitingPolicy.has(agent)) policy = false;
                }
                if (policy) for (const [agent, floor] of awaitingPolicy) {
                    if (sent.revision > floor && expected.has(agent) === echoed.has(agent)) awaitingPolicy.delete(agent);
                }
            } else if (!record.policy && meta.unnumbered) {
                for (const agent of awaitingPolicy.keys()) awaitingPolicy.set(agent, 0);
            }
            if (!policy) for (const agent of subscribed) tracker.reset(agent, 'policy-mismatch', record.at);
        }
        const ignoreLossFor = new Set();
        if (record.t === 'gap' && record.reason !== 'monitoring-off' && Number.isFinite(record.from) && record.to > record.from) {
            // A loss reported after closing a minute cannot be interpreted as evidence that
            // the interval was quiet. Preserve the published trigger and flag it for review.
            const scope = record.scope;
            const impacted = scope && scope !== 'all' ? [scope] :
                db.prepare('SELECT agent FROM behavior_agents').all().map(row => row.agent);
            for (const agent of impacted) {
                const row = history.load(agent);
                if (!row.revision) continue;
                // The latest measurement can be hidden during a suspension. Its
                // committed time boundary still protects retained profile evidence.
                const closed = row.closedThrough ?? (row.current ? row.current.at + MS_MINUTE : null);
                if (closed != null && record.to <= closed) ignoreLossFor.add(agent);
                if (closed == null || record.from < closed || !subscribed.has(agent)) {
                    contradiction(row, record.from, record.to);
                }
            }
        }
        if (!subscribed.size || !capacity) return;
        tracker.observe(record, { unnumbered: meta.unnumbered, now: now(), ignoreLossFor });
    }

    function beginTransaction() {
        journal = { policy, awaitingPolicy: new Map(awaitingPolicy), subscribed: new Set(subscribed), reasons: new Map(reasons) };
        if (subscribed.size) tracker.beginTransaction();
    }
    function commitTransaction() {
        if (journal.subscribed.size) tracker.commitTransaction();
        journal = null;
        for (const agent of pending) {
            if (!subscribed.has(agent)) tracker.discard(agent);
            invalidated(agent);
        }
        pending.clear();
    }
    function rollbackTransaction() {
        if (!journal) return;
        if (journal.subscribed.size) tracker.rollbackTransaction();
        policy = journal.policy;
        awaitingPolicy = journal.awaitingPolicy;
        subscribed.clear();
        for (const agent of journal.subscribed) subscribed.add(agent);
        reasons.clear();
        for (const pair of journal.reasons) reasons.set(...pair);
        pending.clear();
        journal = null;
    }
    function checkSettings(next) {
        const list = new Set(next.knownBad);
        for (const { id } of db.prepare('SELECT id FROM behavior_revisions WHERE tainted=0').all()) history.check(history.profile(id), list);
    }

    for (const { agent } of agents.all()) {
        subscribed.add(agent);
        const row = history.load(agent);
        row.recentPairs = [];
        if (row.mode === 'alert' && !gates.alerts) {
            row.mode = 'shadow';
            row.autoOpinion = false;
            row.revision++;
        }
        history.save(row);
        episodes.interrupt(agent, now(), 'restart');
    }
    checkSettings(settings());
    return { observe, read, update, afterChange, allowOpinion, health, episodes, maintain, switchOff, controlsChanged,
        beginTransaction, commitTransaction, rollbackTransaction, checkSettings };
}
