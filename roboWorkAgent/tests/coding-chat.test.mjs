import assert from 'node:assert/strict';
import test from 'node:test';
import { readCodingChat, safeChatEvent } from '../server/coding-chat.mjs';
import { codingSessionInput } from '../server/terminal-profiles.mjs';

const prompt = { type: 'prompt', sessionId: 'native', turnId: 'turn1', text: 'hello' };
const body = { robot: 'robot', codingAgent: 'vibe', directory: 'project', observationId: '00000000-0000-0000-0000-000000000000', cursor: 0, pending: null };
test('chat route has an exact bounded schema with no filesystem or credential authority', () => {
    assert.deepEqual(codingSessionInput('chat', body), body);
    for (const extra of [{ cursor: -1 }, { cursor: 99e9 }, { cursor: null }, { directory: '../other' }, { home: '/other' },
        { observationId: '../private' }, { pending: { ...prompt, type: 'answer' } }, { pending: { ...prompt, sessionId: '../other' } },
        { pending: { ...prompt, text: 'a'.repeat(65537) } }]) assert.equal(codingSessionInput('chat', { ...body, ...extra }), null);
    assert.ok(codingSessionInput('chat', { ...body, pending: prompt }));
});
test('native bridge passes the admitted home and cursor and excludes tools/reasoning', async () => {
    const result = await readCodingChat('/home/robot', body, {
        capabilities: { responseMode: 'streaming', commands: [] },
        read: async input => { assert.deepEqual(input, { home: '/home/robot', id: body.observationId, cursor: 0 });
            return { cursor: 100, events: [prompt, { ...prompt, type: 'tool', text: 'secret' }, { ...prompt, type: 'candidate' }] }; },
        adapter: { complete: async (events, options) => {
            assert.deepEqual(options, { home: '/home/robot' }); assert.deepEqual(events, [prompt]);
            return [{ ...prompt, type: 'answer', text: 'completed answer' }];
        } },
    });
    assert.equal(result.cursor, 100);
    assert.deepEqual(result.events.map(event => event.type), ['prompt', 'answer']);
    assert.equal(result.events[1].text, 'completed answer');
});
test('checkpoint adapters retain the pending turn across empty incremental reads', async () => {
    const result = await readCodingChat('/home/robot', { ...body, pending: prompt, cursor: 100 }, {
        capabilities: { responseMode: 'streaming', commands: [] },
        read: async () => ({ cursor: 100, events: [] }),
        adapter: { complete: async events => {
            assert.deepEqual(events, [prompt]); return [{ ...prompt, type: 'answer', text: 'done' }];
        } },
    });
    assert.equal(result.events[0].text, 'done');
    assert.equal(safeChatEvent({ ...prompt, sessionId: '../escape' }), null);
    assert.deepEqual(safeChatEvent({ ...prompt, type: 'error', text: 'raw secret error' }), {
        type: 'error', sessionId: 'native', turnId: 'turn1',
    });
});

test('streaming adapters forward ordered text events and announce their capability', async () => {
    const delta = { ...prompt, type: 'text-delta', messageId: 'message-1', sequence: 1, text: 'Hello' };
    const result = await readCodingChat('/home/robot', { ...body, codingAgent: 'pi' }, {
        capabilities: { responseMode: 'streaming', commands: [] },
        read: async () => ({ cursor: 120, events: [prompt, delta] }), adapter: { streaming: true },
    });
    assert.equal(result.capabilities.responseMode, 'streaming');
    assert.deepEqual(result.events[1], delta);
    assert.equal(safeChatEvent({ ...delta, sequence: -1 }), null);
    assert.equal(safeChatEvent({ ...delta, messageId: '../other' }), null);
    assert.equal(safeChatEvent({ ...delta, type: 'thinking-delta' }), null);
});

test('model control has a bounded schema and cannot select another home or native channel path', () => {
    const { cursor, pending, ...identity } = body;
    const request = { ...identity, request: { action: 'list', query: '', offset: 0 } };
    assert.deepEqual(codingSessionInput('models', request), request);
    assert.ok(codingSessionInput('models', { ...identity, request: { action: 'set', model: 'vendor/model' } }));
    assert.ok(codingSessionInput('models', { ...identity, request: { action: 'usage' } }));
    assert.equal(codingSessionInput('models', { ...identity, request: { action: 'usage', provider: 'foreign' } }), null);
    for (const extra of [{ home: '/private' }, { observationId: '../private' }, { directory: '../other' },
        { request: { action: 'set', model: 'model\rnext' } }, { request: { action: 'list', query: '', offset: 10001 } }]) {
        assert.equal(codingSessionInput('models', { ...request, ...extra }), null);
    }
});

test('saved history uses ALA with the confined home and server-owned launch identity', async () => {
    const launchHistory = { args: ['--resume', 'saved'], before: 3000, cwd: '/workspace/project' };
    const result = await readCodingChat('/home/robot', { ...body, history: true, launchHistory }, {
        capabilities: {}, adapter: { streaming: true }, read: async () => ({ cursor: 0, events: [] }),
        readHistory: async input => {
            assert.deepEqual(input, { home: '/home/robot', agent: 'vibe', ...launchHistory });
            return { messages: [{ id: 'old', role: 'user', text: 'Saved' }], truncated: false };
        },
    });
    assert.equal(result.history.status, 'loaded');
    const failed = await readCodingChat('/home/robot', { ...body, history: true, launchHistory }, {
        capabilities: {}, adapter: { streaming: true }, read: async () => ({ cursor: 100, events: [prompt] }),
        readHistory: async () => { throw new Error('private home path'); },
    });
    assert.deepEqual(failed.history, { messages: [], truncated: false, status: 'unavailable' });
    assert.deepEqual(failed.events, [prompt]);
    assert.equal(codingSessionInput('chat', { ...body, history: true, launchHistory }), null);
});
