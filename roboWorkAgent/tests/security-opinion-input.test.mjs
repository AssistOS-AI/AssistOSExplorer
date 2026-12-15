import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateSecurityOpinion } from '../server/security-opinion-input.mjs';

const now = 100000;
const request = { robotId: 'robot-one', agent: 'claude', model: 'claude-sonnet-4-6', prompt: 'check', deadline: now + 20000 };
test('accepts explicit native targets and rejects unsafe opinion requests', () => {
    assert.equal(validateSecurityOpinion(request, now), request);
    assert.doesNotThrow(() => validateSecurityOpinion({ ...request, agent: 'pi', model: 'anthropic/claude-sonnet' }, now));
    for (const change of [ { extra: true }, { robotId: '../other' }, { agent: 'other' }, { model: 'auto' },
        { agent: 'pi', model: 'soul-gateway/model' }, { agent: 'claude', model: 'provider/model' },
        { prompt: 'é'.repeat(16385) }, { deadline: now }, { deadline: now + 20001 }, { deadline: Infinity } ]) {
        assert.throws(() => validateSecurityOpinion({ ...request, ...change }, now), { code: 'INVALID_INPUT' });
    }
    assert.doesNotThrow(() => validateSecurityOpinion({ ...request, prompt: 'é'.repeat(16384) }, now));
});
