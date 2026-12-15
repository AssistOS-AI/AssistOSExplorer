import assert from 'node:assert/strict';
import test from 'node:test';
import { A11 } from '../steps/alerts.mjs';
import { applyOpinion } from '../../../lib/aiOpinion.mjs';

const finding = { id: '17', severity: 'medium' };
const failed = applyOpinion(finding, { unavailable: 'error' }, { at: 1000 });

async function checkOff(before, after, unavailable = 'no-model') {
    let problem, reads = 0;
    await A11({
        async check(_name, run) { problem = await run(); },
        reserved() {},
    }, {
        world: {
            allFindings: async () => [structuredClone(reads++ ? after : before)],
            status: async () => ({ ai: { state: 'off' } }),
        },
        admin: async () => ({
            async tool(name, args) {
                if (name === 'security_monitor_settings_get') return { settings: { ai: { model: null } } };
                assert.equal(name, 'security_monitor_ai_opinion_request');
                assert.equal(args.id, finding.id);
                return { ok: false, unavailable };
            },
        }),
    });
    return problem;
}

test('AI off permits only an unchanged historical unavailability record', async () => {
    assert.equal(await checkOff(finding, finding), undefined);
    assert.equal(await checkOff(failed, failed), undefined);
    assert.ok(await checkOff(finding, failed));
    assert.ok(await checkOff(failed, { ...failed, ai: { ...failed.ai, at: 1001 } }));
    assert.ok(await checkOff(finding, finding, 'error'));
    for (const ai of [{ status: 'ok', risk: 'high' }, { ...failed.ai, risk: 'low' }, { unavailable: true, explanation: 'answer' }]) {
        assert.ok(await checkOff({ ...finding, ai }, { ...finding, ai }));
    }
});
