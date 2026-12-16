import { publishedFinding } from '../ops/findings.mjs';
import { AI_UNAVAILABLE_REASONS } from '../aiOpinion.mjs';

// Claims and the shared budget are reserved together, before the adapter can send anything.
export function createBehaviorOpinion({ store, processor, now, getTarget, makeAi, pending = () => false, audit = () => {} }) {
    const db = store.db;
    const inFlight = new Set();
    const controllers = new Map();
    function eligible(id, automatic) {
        const finding = store.getFinding(id);
        if (!finding || finding.rule !== 'behavior-anomaly' || finding.severity !== 'medium' || (automatic && finding.status !== 'open')) return null;
        const facts = finding.facts;
        if (!facts?.episodeId || facts.findingId !== id || (automatic && facts.state !== 'active')) return null;
        const episode = processor.behavior?.episodes.detail(finding.agent, facts.episodeId);
        if (!episode || episode.findingId !== id || episode.revision !== facts.revision || episode.profileKey !== facts.profileKey
            || (automatic && (episode.state !== 'active' || !processor.behavior.allowOpinion(finding.agent, episode.revision)))) return null;
        if (automatic && (finding.ai || episode.corroborated !== true || !episode.autoOpinion || !episode.relationships?.length || !episode.metrics?.length
            || episode.relatedFindingIds?.some(related => pending(related) || store.getFinding(related)?.ai))) return null;
        return { finding, episode };
    }
    async function request(id, { automatic = false, actor = null } = {}) {
        if (inFlight.has(id)) return { ok: false, unavailable: AI_UNAVAILABLE_REASONS.ERROR };
        const target = getTarget();
        if (!target) return { ok: false, unavailable: AI_UNAVAILABLE_REASONS.NO_MODEL };
        const day = new Date(now()).toISOString().slice(0, 10);
        let admitted;
        let unavailable = AI_UNAVAILABLE_REASONS.INVALID_FINDING;
        store.transaction(() => {
            admitted = eligible(id, automatic);
            if (!admitted) return;
            const limit = processor.settings.ai.dailyBudget;
            if (automatic) {
                const cap = Math.min(10, Math.floor(limit * 0.1));
                const counts = db.prepare('SELECT COUNT(*) AS total, SUM(CASE WHEN agent = ? THEN 1 ELSE 0 END) AS own FROM behavior_opinion_claims WHERE day = ?').get(admitted.finding.agent, day);
                if (counts.total >= cap || (counts.own || 0) >= 2 || db.prepare('SELECT 1 FROM behavior_opinion_claims WHERE episode_id = ?').get(admitted.episode.episodeId)) { admitted = null; return; }
            }
            if (!store.tryReserveAiCall(day, limit)) { admitted = null; unavailable = AI_UNAVAILABLE_REASONS.BUDGET; return; }
            if (automatic) db.prepare('INSERT INTO behavior_opinion_claims VALUES(?,?,?)').run(admitted.episode.episodeId, admitted.finding.agent, day);
            else audit(actor, 'ai_opinion_request', { id });
        });
        if (!admitted) return { ok: false, unavailable };
        inFlight.add(id);
        const controller = new AbortController();
        controllers.set(id, { agent: admitted.finding.agent, controller });
        const ai = makeAi(controller.signal);
        let opinion;
        try { opinion = await ai.opine(admitted.finding, target, { reserved: true }); }
        finally { inFlight.delete(id); controllers.delete(id); }
        if (controller.signal.aborted || ai.signal?.aborted) return { ok: false, unavailable: AI_UNAVAILABLE_REASONS.ERROR };
        let saved = null;
        store.transaction(() => {
            const current = eligible(id, automatic);
            if (!current || current.episode.episodeId !== admitted.episode.episodeId || current.episode.profileKey !== admitted.episode.profileKey
                || current.episode.revision !== admitted.episode.revision || current.episode.state !== admitted.episode.state
                || current.episode.reviewRequired !== admitted.episode.reviewRequired || current.finding.status !== admitted.finding.status
                || JSON.stringify(getTarget()) !== JSON.stringify(target)) return;
            const updated = ai.applyOpinion(current.finding, opinion, { at: now() });
            store.raiseFindingSeverity(id, updated.severity);
            store.setFindingField(id, 'ai', updated.ai ?? null);
            if (current.finding.severity !== updated.severity) {
                store.addAudit({ at: now(), actorId: 'internal:ai', actorName: 'ai', action: 'finding.ai_raise', subject: String(id), detail: { agent: current.finding.agent, rule: current.finding.rule, from: current.finding.severity, to: updated.severity } });
            }
            saved = store.getFinding(id);
        });
        return saved ? { ok: !('unavailable' in opinion), finding: publishedFinding(saved) } : { ok: false, unavailable: AI_UNAVAILABLE_REASONS.ERROR };
    }
    const cancel = agent => { for (const entry of controllers.values()) if (entry.agent === agent) entry.controller.abort(); };
    return { eligible, request, cancel };
}
