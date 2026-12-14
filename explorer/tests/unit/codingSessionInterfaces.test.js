import assert from 'node:assert/strict';
import test from 'node:test';
import { CodingSessionsModal } from '../../web-components/modals/coding-sessions-modal/coding-sessions-modal.js';

const prototype = CodingSessionsModal.prototype;
test('existing WebChat opens navigate by saved identity before launching or attaching', t => {
    const previous = globalThis.window;
    t.after(() => { globalThis.window = previous; });
    const urls = [], popup = { opener: {}, location: { replace: url => urls.push(url) } };
    globalThis.window = { open: () => popup };
    const context = { directory: 'folder with spaces', status: {}, openChat: link => prototype.openChat.call(context, link) };
    prototype.openChat.call(context, { sessionId: 'native', robot: 'robot', codingAgent: 'kiro' });
    prototype.openLiveChat.call(context, { id: 'temporary-process', nativeSessionId: 'native', robotId: 'robot', codingAgent: 'kiro' });
    assert.equal(urls[0], urls[1]);
    const url = new URL(urls[0], 'http://fixture');
    assert.equal(url.pathname, '/webchat');
    assert.equal(url.searchParams.get('sessionId'), 'native');
    assert.equal(url.searchParams.get('codingAgent'), 'kiro');
    assert.equal(url.searchParams.get('dir'), 'folder with spaces');
    assert.equal(url.hash, '');
    assert.equal(popup.opener, null);
});
test('an empty launch uses its durable pending alias and an old unbound terminal does not invent an ID', () => {
    const links = [], context = { status: {}, openChat: value => links.push(value) };
    const id = '00000000-0000-0000-0000-000000000001';
    prototype.openLiveChat.call(context, { profileId: `robot.default.kiro.p-${id}`, robotId: 'robot', codingAgent: 'kiro' });
    assert.equal(links[0].sessionId, `pending-${id}`);
    prototype.openLiveChat.call(context, { profileId: 'robot.default.kiro', robotId: 'robot', codingAgent: 'kiro' });
    assert.equal(links.length, 1);
    assert.match(context.status.textContent, /older terminal/);
});
