import { OPINION_AGENTS, validRobotId } from '../aiTarget.mjs';
import { fail } from '../errors.mjs';
import { AI_UNAVAILABLE_REASONS } from '../aiOpinion.mjs';
import { publishFindingFor } from './findings.mjs';

// The first request returns robots. Only the chosen robot and coding agent need a native catalog lookup.
export async function aiModelsList(args, ctx) {
    const robots = Object.keys(args).length === 0;
    if (!robots && (!validRobotId(args.robotId) || !OPINION_AGENTS.includes(args.codingAgent))) {
        throw fail('bad_request', 'Choose a robot and a supported coding agent.');
    }
    try {
        return robots ? { robots: await ctx.ai.listRobots() } : { models: await ctx.ai.listModels(args) };
    } catch (error) {
        const unavailable = error?.code === AI_UNAVAILABLE_REASONS.LOGIN ? AI_UNAVAILABLE_REASONS.LOGIN : AI_UNAVAILABLE_REASONS.ERROR;
        return { [robots ? 'robots' : 'models']: [], unavailable };
    }
}

// Asks for an opinion on one finding and stores the result on it. A finding that is already High answers `already_high`.
export async function aiOpinionRequest(args, ctx) {
    const id = args?.id;
    if (typeof id !== 'string' || !id || id.length > 128) throw fail('bad_request', 'finding id required');
    const finding = await ctx.getFinding(id);
    if (!finding) throw fail('not_found', 'finding not found');
    if (finding.rule === 'behavior-anomaly') {
        if (!ctx.behaviorOpinionRequest) return { ok: false, unavailable: AI_UNAVAILABLE_REASONS.INVALID_FINDING };
        if (finding.severity === 'high') return { ok: true, already_high: true, finding: publishFindingFor(finding, ctx) };
        return ctx.behaviorOpinionRequest(finding.id);
    }
    const target = ctx.getAiTarget();
    if (!target) return { ok: false, unavailable: AI_UNAVAILABLE_REASONS.NO_MODEL };
    // The opinion can only raise a severity, and a High finding has none above it: no model call, no budget spent, no audit
    // row (nothing is changed) and no write.
    if (finding.severity === 'high') return { ok: true, already_high: true, finding: publishFindingFor(finding, ctx) };
    await ctx.audit?.(ctx.actor, 'ai_opinion_request', { id });
    const opinion = await ctx.ai.opine(finding, target);
    if (ctx.ai.signal?.aborted) return { ok: false, unavailable: AI_UNAVAILABLE_REASONS.ERROR };
    const updated = ctx.ai.applyOpinion(finding, opinion, { at: ctx.now() });
    // The stored row, not the one that was read before the model answered: a raise can have opened it again.
    const saved = await ctx.saveFinding(updated);
    if (saved === null) return { ok: false, unavailable: AI_UNAVAILABLE_REASONS.ERROR };
    return { ok: !('unavailable' in opinion), finding: publishFindingFor(saved ?? updated, ctx) };
}

export const aiOps = Object.freeze({
    security_monitor_ai_models_list: aiModelsList,
    security_monitor_ai_opinion_request: aiOpinionRequest,
});
export default aiOps;
