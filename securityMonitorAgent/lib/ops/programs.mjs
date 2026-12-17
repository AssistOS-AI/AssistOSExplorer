// The normal list: known programs per agent, with first-seen date and a remove action ("remove an entry so it alerts
// the next time", plan 4.3).
import { fail } from '../errors.mjs';
import { LEARNABLE_RULES } from '../learn.mjs';
import { assertAgentRef } from '../settings.mjs';

function present(entry) {
    return {
        key: entry.key, name: entry.name, exePath: entry.exePath, exeSha256: entry.exeSha256,
        scriptPath: entry.scriptPath, scriptSha256: entry.scriptSha256, firstSeenAt: entry.firstSeen, lastSeenAt: entry.lastSeen,
    };
}

function agentOf(args) {
    if (args?.agent === 'ploinky') return 'ploinky';
    return assertAgentRef(args?.agent);
}

export function programsList(args, ctx) {
    const agent = agentOf(args);
    const limit = args.limit === undefined ? 500 : args.limit;
    const offset = args.offset === undefined ? 0 : args.offset;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000 || !Number.isSafeInteger(offset) || offset < 0) throw fail('bad_request', 'limit and offset are not valid.');
    return { agent, programs: ctx.store.listKnown(agent, { limit, offset }).map(present), total: ctx.processor.known.count(agent) };
}

export function programRemove(args, ctx) {
    const agent = agentOf(args);
    if (typeof args.key !== 'string' || args.key === '' || args.key.length > 8192) throw fail('bad_request', 'key is not valid.');
    const { entry, reopened } = ctx.store.transaction(() => {
        const entry = ctx.store.getKnown(agent, args.key);
        if (!entry) throw fail('not_found', 'The program is not on the normal list.');
        ctx.processor.known.remove(agent, args.key);
        const reopened = ctx.store.reopenFalsePositiveFindings(agent, args.key, LEARNABLE_RULES, ctx.now());
        ctx.audit(ctx.actor, 'program.remove', {
            subject: agent, agent, name: entry.name, exePath: entry.exePath, exeSha256: entry.exeSha256,
            ...(reopened.length ? { reopenedFindings: reopened } : {}),
        });
        return { entry, reopened };
    });
    return { removed: present(entry), ...(reopened.length ? { reopenedFindings: reopened } : {}) };
}

export const programsOps = Object.freeze({
    security_monitor_programs_list: programsList,
    security_monitor_program_remove: programRemove,
});
