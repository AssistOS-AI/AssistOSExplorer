// Settings tools. The page edits the whole set of fields it shows and sends them back; a field that is missing from the
// patch keeps its value. The private-home scan switch is a per-agent value that the Router also needs, so a change of it
// is sent to the Router like a change of the monitoring switch. `privateHomeScan` names only the agents whose choice
// changes: an agent that is not named keeps its choice (the page sends the agents it changed, not the whole list).
import { diskMetrics } from '../resourceAlerts.mjs';
import { aiTarget } from '../aiTarget.mjs';
import { fail } from '../errors.mjs';
import { assertAgentRef, normalizeSettings } from '../settings.mjs';
import { assertPolicyFits, assertRowAllowed } from './agents.mjs';

function presentSettings(ctx) {
    const settings = ctx.processor.settings;
    const privateHomeScan = {};
    for (const row of ctx.processor.agents.list()) if (row.scanPrivateHome) privateHomeScan[row.agent] = true;
    // The model list is not part of the settings: the page asks `security_monitor_ai_models_list` when the tab opens, so
    // that reading the settings never waits for RoboTeam.
    return {
        learningWindowHours: settings.learningWindowHours,
        relearnMinutes: settings.relearnMinutes,
        retention: { ...settings.retention },
        knownBad: [...settings.knownBad],
        ai: { ...settings.ai },
        resourceAlerts: structuredClone(settings.resourceAlerts),
        privateHomeScan,
    };
}

export function settingsGet(_args, ctx) {
    return { settings: presentSettings(ctx), resourceCoverage: ctx.processor.resourceCoverage(ctx.stream().policy?.diskUnsupported) };
}

export async function settingsUpdate(args, ctx) {
    // E-mail alerts are deferred (owner decision 2026-12-11): there is no e-mail setting, and a request for one is refused, not
    // ignored, so that no caller believes it was saved.
    if (Object.hasOwn(args, 'email')) throw fail('bad_request', 'E-mail alerts are not available: they are deferred, and alerts are shown on the Security Monitor page.');
    const { privateHomeScan, ...patch } = args;
    const candidate = normalizeSettings(patch, ctx.processor.settings);
    if (patch.ai?.model) {
        const target = aiTarget(candidate.ai);
        let available = false;
        try {
            const robots = await ctx.ai.listRobots();
            if (robots.some(robot => robot.id === target.robotId && robot.codingAgents.includes(target.codingAgent))) {
                const models = await ctx.ai.listModels(target);
                available = models.some(model => model.id === target.model);
            }
        } catch {
            throw fail('catalog_unavailable', 'Could not verify the robot model. Check the robot login and reload.');
        }
        if (!available) throw fail('invalid_settings', 'Choose a model from the selected robot’s current catalog.');
        if (ctx.ai.signal.aborted) throw fail('settings_changed', 'The AI selection changed. Reload before saving.');
    }
    // A catalog lookup can overlap another administrator's patch. Merge into the latest settings before writing.
    const current = ctx.processor.settings;
    const next = normalizeSettings(patch, current);
    const selectionChanged = ['robotId', 'codingAgent', 'model'].some(key => current.ai[key] !== next.ai[key]);
    let scanChanged = false;
    const scanTargets = [];
    if (privateHomeScan !== undefined) {
        if (!privateHomeScan || typeof privateHomeScan !== 'object' || Array.isArray(privateHomeScan)) throw fail('bad_request', 'privateHomeScan must be an object of agent references.');
        for (const [agent, value] of Object.entries(privateHomeScan)) {
            assertAgentRef(agent);
            if (typeof value !== 'boolean') throw fail('bad_request', 'privateHomeScan values must be true or false.');
            scanTargets.push([agent, value]);
        }
    }
    if (scanTargets.length) {
        // All or nothing, before any write (A1): the resulting list fits the Router's bound, and the rows it makes are allowed.
        const result = new Set(ctx.store.privateHomeAgents());
        for (const [agent, value] of scanTargets) { if (value) result.add(agent); else result.delete(agent); }
        assertPolicyFits([...result], 'private-home scanning');
        assertRowAllowed(ctx, scanTargets.filter(([agent, value]) => value && !ctx.processor.agents.get(agent)).map(([agent]) => agent));
    }
    const at = ctx.now();
    const changed = Object.keys(patch).filter((key) => JSON.stringify(next[key]) !== JSON.stringify(current[key]));
    ctx.store.transaction(() => {
        if (privateHomeScan !== undefined) {
            for (const [agent, value] of scanTargets) {
                const row = ctx.processor.agents.get(agent) || (value ? ctx.processor.agents.ensure(agent, at) : null);
                if (row && row.scanPrivateHome !== value) {
                    ctx.processor.agents.update(agent, { scanPrivateHome: value });
                    scanChanged = true;
                    changed.push(`privateHomeScan:${agent}:${value ? 'on' : 'off'}`);
                }
            }
        }
        if (changed.some((key) => !key.startsWith('privateHomeScan:'))) ctx.store.writeSettings(next);
        if (changed.includes('knownBad')) ctx.processor.behavior?.checkSettings(next);
        if (changed.length) ctx.audit(ctx.actor, 'settings.update', { subject: 'settings', changed });
    });
    ctx.processor.setSettings(next);
    if (selectionChanged) ctx.targetChanged();
    const diskChanged = diskMetrics(current.resourceAlerts).join() !== diskMetrics(next.resourceAlerts).join();
    const policy = scanChanged || diskChanged ? await ctx.publishPolicy() : ctx.policyState();
    return { ...settingsGet({}, ctx), changed, policy };
}

export const settingsOps = Object.freeze({
    security_monitor_settings_get: settingsGet,
    security_monitor_settings_update: settingsUpdate,
});
