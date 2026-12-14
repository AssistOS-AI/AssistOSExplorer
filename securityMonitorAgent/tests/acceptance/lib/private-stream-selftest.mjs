import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { armDeadline, readStream } from '../probes/private-call.mjs';

const state = () => ({ received: 0, counts: {}, hello: null, records: [], dropped: 0, badLines: 0, lastCursor: null, ended: null });
function responseFor(controller, behavior) {
    return { body: new ReadableStream({
        start(stream) {
            if (behavior === 'close') stream.close();
            if (behavior === 'error') stream.error(new Error('broken'));
            if (behavior === 'record') stream.enqueue(new TextEncoder().encode('{"t":"hello"}\n'));
            controller.signal.addEventListener('abort', () => { try { stream.error(new DOMException('aborted', 'AbortError')); } catch {} });
        },
    }) };
}
test('timer abort during pending read is a deadline', async () => {
    const controller = new AbortController();
    const result = state();
    const timer = armDeadline(controller, result, 10);
    await readStream(responseFor(controller, 'pending'), controller, result);
    clearTimeout(timer);
    assert.equal(result.ended, 'deadline');
});
test('early close and read error are distinct from deadline', async () => {
    for (const [behavior, expected] of [['close', 'closed'], ['error', 'read-error']]) {
        const controller = new AbortController();
        const result = state();
        const timer = armDeadline(controller, result, 1000);
        await readStream(responseFor(controller, behavior), controller, result);
        clearTimeout(timer);
        assert.equal(result.ended, expected);
    }
});
test('record limit is an explicit stop, not deadline', async () => {
    const controller = new AbortController();
    const result = state();
    const timer = armDeadline(controller, result, 1000);
    await readStream(responseFor(controller, 'record'), controller, result, { maxRecords: 1 });
    clearTimeout(timer);
    assert.equal(result.ended, 'stopped');
    assert.equal(result.received, 1);
});
test('an abort without the deadline is a read error', async () => {
    const controller = new AbortController();
    const result = state();
    const response = responseFor(controller, 'pending');
    const reading = readStream(response, controller, result);
    controller.abort();
    await reading;
    assert.equal(result.ended, 'read-error');
});
test('hello stop remains explicit', async () => {
    const controller = new AbortController();
    const result = state();
    await readStream(responseFor(controller, 'record'), controller, result, { stopAfter: 'hello' });
    assert.equal(result.ended, 'stopped');
});
