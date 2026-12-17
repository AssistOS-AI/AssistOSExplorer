import { fail } from '../errors.mjs';
import { assertAgentRef } from '../settings.mjs';
import { FEATURES } from '../behavior/score.mjs';

function check(args, fields) {
    if (Object.keys(args).some(key => key !== 'agent' && !fields.includes(key))) throw fail('bad_request', 'Unexpected profile option.');
    return assertAgentRef(args.agent);
}

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const actions = ['start', 'discard', 'activate', 'shadow', 'resume', 'rollback', 'off'];

function get(args, ctx) {
    const agent = check(args, ['episodeId']);
    const { behavior } = ctx.processor;
    const profile = behavior.read(agent);
    if (!Object.hasOwn(args, 'episodeId')) return { profile };
    if (!digest(args.episodeId)) throw fail('bad_request', 'Invalid episode ID.');
    const episode = behavior.episodes.detail(agent, args.episodeId);
    if (!episode) throw fail('not_found', 'Episode not found.');
    return { profile, episode };
}

function update(args, ctx) {
    const { action, expectedRevision, features, autoOpinion } = args;
    const fields = ['action', 'expectedRevision'];
    if (action === 'activate' || action === 'rollback') fields.push('digest');
    if (action === 'activate') fields.push('features', 'autoOpinion');
    const agent = check(args, fields);
    if (!actions.includes(action) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        throw fail('bad_request', 'Choose an action and the current profile revision.');
    }
    if (fields.includes('digest') && !digest(args.digest)) throw fail('bad_request', 'An exact profile digest is required.');
    if (features !== undefined && (!Array.isArray(features) || !features.length || features.length > FEATURES.length ||
        features.some(key => !FEATURES.includes(key)) || new Set(features).size !== features.length)) throw fail('bad_request', 'Invalid features.');
    if (autoOpinion !== undefined && typeof autoOpinion !== 'boolean') throw fail('bad_request', 'Invalid automatic opinion switch.');
    const behavior = ctx.processor.behavior;
    const changed = ctx.store.transaction(() => {
        const change = behavior.update(args);
        if (change) ctx.audit(ctx.actor, 'behavior.' + action, { subject: agent, ...change });
        return Boolean(change);
    });
    if (changed) behavior.afterChange(agent);
    return { changed, profile: behavior.read(agent) };
}

export const behaviorOps = Object.freeze({
    security_monitor_behavior_profile_get: get,
    security_monitor_behavior_profile_update: update,
});
