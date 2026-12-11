import test from 'node:test';
import assert from 'node:assert/strict';
import { clickAndWaitForPopup } from './copilot-popup.mjs';

test('popup failure remains a failure while a click is pending', async () => {
    const original = new Error('popup timeout');
    const page = { waitForEvent: () => Promise.reject(original) };
    const button = { click: options => { assert.deepEqual(options, { timeout: 45 }); return new Promise(() => {}); } };
    await assert.rejects(clickAndWaitForPopup(page, button, 45, () => 10), error => {
        assert.equal(error.cause, original);
        assert.match(error.message, /click completed: false; popup observed: false/);
        return true;
    });
});

test('a failed click remains a failure and success returns the popup', async () => {
    const popup = {};
    await assert.rejects(clickAndWaitForPopup({ waitForEvent: () => new Promise(() => {}) },
        { click: async () => { throw new Error('click failed'); } }, 45));
    assert.equal(await clickAndWaitForPopup({ waitForEvent: async () => popup }, { click: async () => {} }, 45), popup);
});
