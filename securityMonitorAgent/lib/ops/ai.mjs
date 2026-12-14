// Tool ops for the AI second opinion (plan 4.3). Handlers follow the contract signature `(args, ctx)`. The caller (core)
// has already checked the admin actor. Everything the module needs arrives in ctx so no handler reads the database, the
// settings file or the library itself:
//   ctx.ai              createAiOpinion(...) instance
//   ctx.getAiModel()    the stored provider-qualified model name, or null/'' when AI is off (settings `aiModel`)
//   ctx.getFinding(id)  the finding in the contract shape, or null
//   ctx.saveFinding(f)  persists the finding returned by applyOpinion (severity and `ai`)
//   ctx.audit(actor, action, details)  optional; written before the answer, as every mutation is
//   ctx.now()           clock

import { fail } from '../errors.mjs';
import { AI_UNAVAILABLE_REASONS } from '../aiOpinion.mjs';
import { publishedFinding } from './findings.mjs';


// For the settings page: the models the library can reach now, and the one stored.
export async function aiModelsList(_args, ctx) {
    const selected = (await ctx.getAiModel?.()) || null;
    try {
        const models = await ctx.ai.listModels();
        return { models, selected, enabled: Boolean(selected) };
    } catch {
        // The gateway may not be ready yet; the page shows an empty list and can ask again without a restart.
        return { models: [], selected, enabled: Boolean(selected), unavailable: AI_UNAVAILABLE_REASONS.ERROR };
    }
}

// Asks for an opinion on one finding and stores the result on it. A finding that is already High answers `already_high`.
export async function aiOpinionRequest(args, ctx) {
    const id = args?.id;
    if (typeof id !== 'string' || !id || id.length > 128) throw fail('bad_request', 'finding id required');
    const finding = await ctx.getFinding(id);
    if (!finding) throw fail('not_found', 'finding not found');
    const model = (await ctx.getAiModel?.()) || null;
    if (!model) return { ok: false, unavailable: AI_UNAVAILABLE_REASONS.NO_MODEL };
    // The opinion can only raise a severity, and a High finding has none above it: no model call, no budget spent, no audit
    // row (nothing is changed) and no write.
    if (finding.severity === 'high') return { ok: true, already_high: true, finding: publishedFinding(finding) };
    await ctx.audit?.(ctx.actor, 'ai_opinion_request', { id });
    const opinion = await ctx.ai.opine(finding, { model });
    const updated = ctx.ai.applyOpinion(finding, opinion, { at: ctx.now() });
    await ctx.saveFinding(updated);
    return { ok: !('unavailable' in opinion), finding: publishedFinding(updated) };
}

export const aiOps = Object.freeze({
    security_monitor_ai_models_list: aiModelsList,
    security_monitor_ai_opinion_request: aiOpinionRequest,
});
export default aiOps;
