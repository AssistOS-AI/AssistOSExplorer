import assert from 'node:assert/strict';
import test from 'node:test';
import { CodingSessionsModal } from '../../web-components/modals/coding-sessions-modal/coding-sessions-modal.js';

const prototype = CodingSessionsModal.prototype;
const token = 'a'.repeat(32);
function fixture(t, { blocked = false } = {}) {
    const previousWindow = globalThis.window, previousDocument = globalThis.document;
    t.after(() => { globalThis.window = previousWindow; globalThis.document = previousDocument; });
    const calls = [], popups = [], urls = [];
    const createElement = () => ({ click() { urls.push(this.href); } });
    globalThis.document = { createElement, createTextNode: text => ({ textContent: text }) };
    globalThis.window = { assistOS: { user: { username: 'admin' } }, open() {
        if (blocked) return null;
        const popup = { opener: {}, closed: false, location: { replace: url => urls.push(url) },
            document: { createElement, body: { appendChild() {} } }, close() { this.closed = true; } };
        popups.push(popup); return popup;
    } };
    const context = Object.assign(Object.create(prototype), {
        directory: 'folder with spaces', status: { replaceChildren(...children) { this.children = children; } },
        element: { querySelectorAll: () => [], querySelector: () => ({}) }, list: { setAttribute() {} }, stack: [],
        state: { step: 'sessions' }, api: async (action, body) => { calls.push({ action, body }); return { attach: token }; },
        render: () => assert.fail('Opening an existing conversation must not rebuild the list'),
    });
    return { context, calls, popups, urls };
}

test('existing WebChat resolves its interface before opening and preserves its saved identity', async t => {
    const f = fixture(t);
    let release;
    f.context.api = (action, body) => {
        f.calls.push({ action, body });
        return new Promise(resolve => { release = resolve; });
    };
    const opening = f.context.openChat({ sessionId: 'native', robot: 'robot', codingAgent: 'kiro' });
    assert.equal(f.popups.length, 0);
    assert.deepEqual(f.calls, [{ action: 'launch', body: { robot: 'robot', codingAgent: 'kiro', resume: 'native', surface: 'webchat' } }]);
    release({ attach: token }); await opening;
    const url = new URL(f.urls[0], 'http://fixture');
    assert.equal(url.pathname, '/webchat');
    assert.equal(url.searchParams.get('sessionId'), 'native');
    assert.equal(url.searchParams.get('codingAgent'), 'kiro');
    assert.equal(url.searchParams.get('dir'), 'folder with spaces');
    assert.equal(new URLSearchParams(url.hash.slice(1)).get('attach'), token);
    assert.equal(f.popups[0].opener, null);
});

for (const destination of ['terminal', 'webchat']) test(`${destination} conflict stays in the modal without opening a tab`, async t => {
    const f = fixture(t), source = destination === 'terminal' ? 'WebChat' : 'Terminal';
    const message = `This conversation is already open in ${source}.`;
    const fail = async () => { throw Object.assign(new Error(message), { code: 'CODING_SESSIONS_INTERFACE_CONFLICT' }); };
    f.context.api = fail;
    if (destination === 'terminal') await f.context.openExisting(fail);
    else await f.context.openChat({ sessionId: 'native', robot: 'robot', codingAgent: 'kiro' });
    assert.equal(f.context.status.textContent, message);
    assert.equal(f.context.busy, false);
    assert.equal(f.popups.length, 0);
    assert.deepEqual(f.urls, []);
});

test('supervised WebChat preserves the role and requests its interface before opening', async t => {
    const f = fixture(t);
    await f.context.openChat({ sessionId: 'pair', role: 'worker' });
    assert.deepEqual(f.calls, [{ action: 'open-role', body: { id: 'pair', role: 'worker', surface: 'webchat' } }]);
    assert.equal(new URL(f.urls[0], 'http://fixture').searchParams.get('role'), 'worker');
});

test('switching a supervised role waits for its exact process to stop and rejects duplicate clicks', async t => {
    const f = fixture(t), id = 's'.repeat(32);
    let release;
    f.context.api = async (action, body) => {
        f.calls.push({ action, body });
        if (action === 'kill') await new Promise(resolve => { release = resolve; });
        return { attach: token };
    };
    const link = { sessionId: 'pair', role: 'worker' };
    const action = async () => (await f.context.api('open-role', { id: 'pair', role: 'worker', surface: 'webchat' })).attach;
    const switching = f.context.switchInterface(id, action, 'chat', link);
    await f.context.switchInterface(id, action, 'chat', link);
    assert.equal(f.popups.length, 1);
    assert.deepEqual(f.calls, [{ action: 'kill', body: { id } }]);
    release(); await switching;
    assert.deepEqual(f.calls[1], { action: 'open-role', body: { id: 'pair', role: 'worker', surface: 'webchat' } });
    assert.equal(new URL(f.urls[0], 'http://fixture').searchParams.get('role'), 'worker');
});

test('a blocked popup does not stop the terminal session', async t => {
    const f = fixture(t, { blocked: true });
    await f.context.switchInterface('s'.repeat(32), () => assert.fail('Must not launch'), 'chat', {});
    assert.deepEqual(f.calls, []);
    assert.match(f.context.status.textContent, /Allow popups/);
});

for (const surface of ['terminal', 'chat']) test(`blocked ${surface} tab offers the same handoff without repeating the launch`, async t => {
    const f = fixture(t, { blocked: true });
    let requests = 0;
    await f.context.openExisting(async () => { requests++; return token; }, surface);
    const link = f.context.status.children[1];
    assert.equal(link.target, '_blank');
    assert.equal(link.rel, 'noopener noreferrer');
    assert.equal(link.referrerPolicy, 'no-referrer');
    assert.equal(link.textContent, surface === 'chat' ? 'Open in WebChat' : 'Open in terminal');
    assert.equal(new URLSearchParams(new URL(link.href, 'http://fixture').hash.slice(1)).get('attach'), token);
    link.click();
    assert.equal(requests, 1);
    assert.equal(f.urls[0], link.href);
    assert.equal(f.popups.length, 0);
});

test('successful terminal attachment keeps the list and opens only the confirmed handoff', async t => {
    const f = fixture(t);
    await f.context.openExisting(async () => token);
    assert.deepEqual(f.urls, [`/webtty/#attach=${token}`]);
    assert.equal(f.popups[0].opener, null);
});

test('closing the modal during a request or receiving an invalid handoff opens no tab', async t => {
    const f = fixture(t);
    await f.context.openExisting(async () => 'invalid');
    assert.equal(f.popups.length, 0);
    await f.context.openExisting(async () => { f.context.closed = true; return token; });
    assert.equal(f.popups.length, 0);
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
