import test from 'node:test';
import assert from 'node:assert/strict';
import { codingAgentFailure, createCodingAgentFailureReader } from '../server/coding-agent-failure.mjs';

const record = (agent, message, failure) => ({ type: 'coding-agent-failed', agent, message, ...(failure ? { failure } : {}) });
const cases = [
    ['codex', 'Usage limit reached', { code: 'usageLimitExceeded' }, 'credits'],
    ['codex', 'request failed', { code: 'unauthorized' }, 'authentication'],
    ['codex', 'request failed', { code: 'httpConnectionFailed', httpStatus: 429 }, 'rate-limit'],
    ['codex', 'limit', { code: 'apiKeySpendLimitExceeded' }, 'credits'],
    ['opencode', 'provider missing', { code: 'ProviderAuthError' }, 'authentication'],
    ['opencode', 'request failed', { code: 'FreeUsageLimitError', httpStatus: 429 }, 'credits'],
    ['opencode', 'insufficient_quota', undefined, 'credits'],
    ['claude', 'Invalid API key', undefined, 'authentication'],
    ['claude', 'Your credit balance is too low to access the API.', undefined, 'credits'],
    ['claude', 'request failed', { httpStatus: 401 }, 'authentication'],
    ['claude', 'request failed', { httpStatus: 402 }, 'credits'],
    ['claude', 'request failed', { httpStatus: 429 }, 'rate-limit'],
    ['pi', 'No API key found for openai.', undefined, 'authentication'],
    ['pi', 'You exceeded your current quota, please check your plan and billing details.', undefined, 'credits'],
    ['pi', 'Failed to refresh OAuth token', undefined, 'authentication'],
    ['omp', 'insufficient funds', undefined, 'credits'],
    ['omp', 'insuffiecent funds', undefined, 'credits'],
    ['omp', 'HTTP 429', undefined, 'rate-limit'],
    ['vibe', 'Mistral Vibe execution failed: Missing MISTRAL_API_KEY environment variable for mistral provider', undefined, 'authentication'],
    ['vibe', 'Vibe budget exhausted.', undefined, 'credits'],
    ['vibe', 'Error code: 2304', undefined, 'credits'],
    ['agy', 'Antigravity CLI is not logged in. Run agy once and sign in with Google.', undefined, 'authentication'],
    ['agy', 'QUOTA_EXHAUSTED', undefined, 'credits'],
    ['agy', 'RESOURCE_EXHAUSTED', undefined, 'rate-limit'],
    ['agy', 'UNAUTHENTICATED', undefined, 'authentication'],
];
for (const [agent, message, failure, category] of cases) test(`${agent}: ${message}`, () => {
    assert.deepEqual(codingAgentFailure(record(agent, message, failure)), { source: 'ala', agent, category });
});

test('business failures, assistant/tool output, generic stderr and unrelated native failures cannot trigger failover', () => {
    for (const type of ['task-failed', 'coding-agent-message', 'coding-agent-final', 'diagnostic', 'error']) {
        assert.equal(codingAgentFailure({ ...record('codex', 'insufficient funds', { httpStatus: 429 }), type }), null);
    }
    for (const message of ['Could not solve the task', 'File not found', 'HTTP 500', 'HTTP 403 Forbidden',
        'Context window exceeded', 'Disk quota exceeded', 'Model not found', 'Internal server error',
        'There were 429 test failures']) assert.equal(codingAgentFailure(record('pi', message)), null, message);
    assert.equal(codingAgentFailure(record('unknown', 'insufficient funds')), null);
});

test('failure reader handles UTF-8 and chunk boundaries but ignores quoted output and oversized records', () => {
    const reader = createCodingAgentFailureReader();
    const quoted = JSON.stringify({ type: 'coding-agent-message', agent: 'codex', message: '@@ALA_EVENT@@' + JSON.stringify(record('codex', 'insufficient funds')) });
    reader.push(Buffer.from(`ala: HTTP 429\n@@ALA_EVENT@@${quoted}\n`));
    assert.equal(reader.finish(), null);
    const active = createCodingAgentFailureReader();
    active.push(Buffer.from('x'.repeat(70000) + '@@ALA_EVENT@@' + JSON.stringify(record('pi', 'HTTP 401')) + '\n'));
    const bytes = Buffer.from('@@ALA_EVENT@@' + JSON.stringify(record('codex', 'You’ve hit your usage limit.')));
    for (const byte of bytes) active.push(Buffer.from([byte]));
    assert.deepEqual(active.finish(), { source: 'ala', agent: 'codex', category: 'rate-limit' });
});
