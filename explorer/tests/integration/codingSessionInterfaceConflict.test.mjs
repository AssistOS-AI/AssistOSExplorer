import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const { chromium } = createRequire(path.join(root, 'tests/smoke/package.json'))('playwright');
const component = '/explorer/web-components/modals/coding-sessions-modal/';
const id = 's'.repeat(32);

test('Explorer keeps its tab, modal and rows when either coding interface is already occupied', async t => {
    const calls = [];
    let openingGate;
    let overviewGate;
    let stopGate;
    let stopped = false;
    let rejectStop = false;
    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://fixture');
        if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
        if (url.pathname === '/webchat') { res.setHeader('content-type', 'text/html'); res.end('<p>WebChat fixture</p>'); return; }
        if (url.pathname === '/webtty/') { res.setHeader('content-type', 'text/html'); res.end('<p>Terminal fixture</p>'); return; }
        if (url.pathname === '/fixture-config') {
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ rootDir: '/explorer/web-components', components: [{
                name: 'coding-sessions-modal', type: 'modals', presenterClassName: 'CodingSessionsModal',
            }] })); return;
        }
        if (url.pathname === '/fixture') {
            res.setHeader('content-type', 'text/html');
            res.end(`<!doctype html><meta charset="utf-8">
                <link rel="stylesheet" href="/explorer/shared/ui/ui-common.css">
                <link rel="stylesheet" href="/explorer/plugins.css">
                <link rel="stylesheet" href="${component}coding-sessions-modal.css">
                <script type="module">
                import WebSkel from '/explorer/shared/libs/webskel/webskel.mjs';
                import { installExplorerResourceLoader } from '/explorer/services/runtime/explorerResourceLoader.js';
                import { installDetachedRenderGuard } from '/explorer/services/runtime/pageChangeGuards.js';
                const ui = await WebSkel.initialise('/fixture-config');
                installExplorerResourceLoader(ui); installDetachedRenderGuard(ui);
                window.assistOS = { user: { roles: ['admin'] }, UI: ui };
                window.popupCalls = 0;
                const originalOpen = window.open;
                window.open = (...args) => { window.popupCalls++; return originalOpen(...args); };
                const dialog = document.createElement('dialog');
                dialog.className = 'modal coding-sessions-modal-dialog';
                const element = document.createElement('coding-sessions-modal');
                element.setAttribute('data-presenter', 'coding-sessions-modal');
                element.setAttribute('data-dir', 'project');
                dialog.append(element); document.body.append(dialog);
                await element.presenterReadyPromise;
                await element.renderCompletePromise;
                window.presenter = element.webSkelPresenter;
                dialog.showModal();
                // Explorer's modal host prevents Escape from closing the entire dialog.
                dialog.addEventListener('keydown', event => { if (event.key === 'Escape') event.preventDefault(); });
                </script>`); return;
        }
        if (url.pathname.startsWith('/webtty/')) {
            let raw = ''; for await (const chunk of req) raw += chunk;
            const body = JSON.parse(raw || '{}');
            calls.push({ path: url.pathname, body });
            if (body.action === 'overview' && overviewGate) {
                overviewGate.received();
                await overviewGate.pending;
            }
            if (body.action === 'launch' && openingGate) {
                openingGate.received();
                await openingGate.pending;
            }
            res.setHeader('content-type', 'application/json');
            if (body.action === 'kill') {
                if (stopGate) { stopGate.received(); await stopGate.pending; }
                if (rejectStop) {
                    res.writeHead(409); res.end(JSON.stringify({ ok: false, message: 'Stop unconfirmed' })); return;
                }
                stopped = true;
                res.end(JSON.stringify({ ok: true }));
            } else if (body.action === 'launch' && stopped) {
                res.end(JSON.stringify({ ok: true, attach: 'a'.repeat(32) }));
            } else if (body.action === 'overview') {
                res.end(JSON.stringify({ ok: true, running: [{ id, nativeSessionId: 'native-session',
                    title: 'Conversation in progress', robotId: 'robot', robotName: 'Default', codingAgent: 'agent' }], sessions: [{ id: 'saved-session', title: 'Another conversation', robotId: 'robot', robotName: 'Default', codingAgent: 'agent' }] }));
            } else {
                const source = url.pathname.endsWith('/attach-tokens') ? 'WebChat' : 'Terminal';
                res.writeHead(409);
                res.end(JSON.stringify({ ok: false, error: 'CODING_SESSIONS_INTERFACE_CONFLICT',
                    conflict: { terminalId: id, surface: source.toLowerCase(),
                        link: { conversation: 'native-session', robot: 'robot', agent: 'agent', dir: 'project' } },
                    message: `This conversation is already open in ${source}. Close its session before opening the other interface.` }));
            }
            return;
        }
        const file = path.resolve(root, `.${decodeURIComponent(url.pathname)}`);
        if (!file.startsWith(root) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
        res.setHeader('content-type', file.endsWith('.css') ? 'text/css' : 'application/javascript');
        res.end(fs.readFileSync(file));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const browser = await chromium.launch({ headless: true,
        ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const errors = [], navigations = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations.push(frame.url()); });
    await page.goto(`http://127.0.0.1:${server.address().port}/fixture`);
    const row = page.locator('.coding-session-row.has-actions').first();
    await row.waitFor();
    await page.waitForFunction(() => !window.presenter.busy);
    await row.evaluate(element => { window.originalSessionRow = element; });
    // Outside clicks dismiss the row menu; Escape dismisses only the menu, not the modal.
    const menu = row.locator('details'), summary = row.locator('summary');
    await summary.click();
    await page.locator('#codingStep').click();
    assert.equal(await menu.evaluate(element => element.open), false);
    assert.equal(await row.locator('.coding-session-actions').isVisible(), false);
    await summary.click();
    // Click activation does not always have a preceding pointerdown (keyboard and DOM activation).
    await page.locator('#codingStep').evaluate(element => element.click());
    assert.equal(await row.locator('.coding-session-actions').isVisible(), false);
    await summary.click();
    await page.locator('.coding-session-refresh').focus();
    assert.equal(await row.locator('.coding-session-actions').isVisible(), false);
    await summary.click();
    await page.keyboard.press('Escape');
    assert.equal(await menu.evaluate(element => element.open), false);
    assert.equal(await row.locator('.coding-session-actions').isVisible(), false);
    assert.equal(await page.locator('dialog').evaluate(element => element.open), true);
    assert.equal(await summary.evaluate(element => element === document.activeElement), true);
    await page.evaluate(() => {
        const list = document.querySelector('#codingList');
        const status = document.querySelector('#codingStatus');
        window.newSessionButton = list.querySelector('.is-new button');
        window.openLoadingMutations = [];
        const observer = new MutationObserver(records => {
            for (const record of records) {
                if (record.target === status || status.contains(record.target)) {
                    window.openLoadingMutations.push('status');
                }
                if (record.target === list && record.attributeName === 'aria-busy'
                    || record.target === window.newSessionButton) window.openLoadingMutations.push(record.attributeName);
            }
        });
        observer.observe(list, { attributes: true, subtree: true, attributeOldValue: true });
        observer.observe(status, { childList: true, characterData: true, subtree: true });
        window.openLoadingObserver = observer;
    });
    await row.locator('summary').click();
    await row.getByRole('button', { name: 'Open in terminal', exact: true }).click();
    await page.waitForFunction(() => !window.presenter.busy && document.querySelector('.coding-session-message')?.textContent.includes('already open in WebChat'));
    assert.equal(await menu.evaluate(element => element.open), false, 'the conflict message is revealed below the row');
    assert.equal(await page.locator('#codingStatus').textContent(), '');
    assert.equal(await row.locator('.coding-session-message').count(), 1);
    assert.equal(await page.evaluate(() => window.popupCalls), 0);
    let received, release;
    const openingReceived = new Promise(resolve => { received = resolve; });
    openingGate = { received, pending: new Promise(resolve => { release = resolve; }) };
    await row.locator('.coding-session-choice').click();
    await openingReceived;
    assert.equal(await page.locator('#codingStatus').textContent(), '', 'no Loading text while waiting for WebChat admission');
    assert.equal(await page.locator('#codingList').getAttribute('aria-busy'), 'false');
    assert.equal(await page.locator('.is-new button').isDisabled(), false);
    assert.equal(await page.locator('dialog.spinner[open]').count(), 0);
    const pendingCalls = calls.length;
    await row.locator('.coding-session-choice').click();
    assert.equal(calls.length, pendingCalls, 'repeated clicks do not submit another open');
    openingGate = null; release();
    await page.waitForFunction(() => !window.presenter.busy && document.querySelector('.coding-session-message')?.textContent.includes('already open in Terminal'));
    assert.equal(await page.evaluate(() => window.popupCalls), 0);
    assert.equal(await row.evaluate(element => element === window.originalSessionRow), true);
    assert.deepEqual(await page.evaluate(() => window.openLoadingMutations), [], 'opening does not dim the list or disable New coding session');
    assert.equal(await page.locator('.is-new button').evaluate(element => element === window.newSessionButton), true);
    await page.evaluate(() => window.openLoadingObserver.disconnect());
    assert.equal(await page.locator('dialog').evaluate(element => element.open), true);
    assert.equal(navigations.length, 1);
    assert.equal(calls.filter(call => call.body.action === 'overview').length, 1);
    assert.deepEqual(calls.at(-1).body, { action: 'launch', dir: 'project', robot: 'robot', codingAgent: 'agent',
        resume: 'native-session', surface: 'webchat' });
    const message = row.locator('.coding-session-message');
    const nextRow = page.locator('.coding-session-row.has-actions').nth(1);
    await page.locator('#codingStep').click();
    await page.keyboard.press('Escape');
    assert.equal(await message.isVisible(), true, 'the message persists outside the action menu');
    const bounds = await message.boundingBox(), rowBounds = await row.boundingBox(), nextBounds = await nextRow.boundingBox();
    assert.ok(Math.abs(bounds.width - rowBounds.width) <= 2, 'the message spans the session width');
    assert.ok(nextBounds.y >= rowBounds.y + rowBounds.height, 'the message pushes the next session down');
    const beforeDismiss = calls.length;
    await row.getByRole('button', { name: 'Dismiss session message' }).click();
    assert.equal(await page.locator('.coding-session-message').count(), 0);
    assert.equal(calls.length, beforeDismiss, 'dismiss does not open or stop the session');
    await row.locator('.coding-session-choice').click();
    await message.waitFor();
    await page.waitForFunction(() => !window.presenter.busy);
    await nextRow.locator('.coding-session-choice').click();
    await nextRow.locator('.coding-session-message').waitFor();
    assert.equal(await row.locator('.coding-session-message').count(), 0);
    assert.equal(await page.locator('.coding-session-message').count(), 1);
    await page.waitForFunction(() => !window.presenter.busy);
    const newButtonBounds = await page.locator('.is-new button').boundingBox();
    const overviewReceived = new Promise(resolve => { received = resolve; });
    overviewGate = { received, pending: new Promise(resolve => { release = resolve; }) };
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await overviewReceived;
    assert.equal(await page.locator('#codingStatus').textContent(), '', 'generic operations never insert a Loading placeholder');
    assert.equal(await page.locator('.is-new button').isDisabled(), false);
    assert.deepEqual(await page.locator('.is-new button').boundingBox(), newButtonBounds);
    assert.equal(await page.locator('#codingList').evaluate(element => getComputedStyle(element).opacity), '1');
    overviewGate = null; release();
    await page.waitForFunction(() => !window.presenter.busy);
    assert.equal(await page.locator('.coding-session-message').count(), 0);
    await row.locator('.coding-session-choice').click();
    await row.locator('.coding-session-message').waitFor();
    await page.waitForFunction(() => !window.presenter.busy);
    assert.equal(await page.evaluate(() => window.popupCalls), 0);
    assert.deepEqual(errors, []);
    if (process.env.CODING_CONFLICT_SCREENSHOT) await page.screenshot({ path: process.env.CODING_CONFLICT_SCREENSHOT });
    const switchButton = row.getByRole('button', { name: 'Kill current session and open in WebChat', exact: true });
    assert.equal(await message.textContent(), 'This conversation is already open in Terminal. Kill current session and open in WebChat×');
    const beforeStop = calls.length;
    rejectStop = true;
    await switchButton.click();
    await page.waitForFunction(() => !window.presenter.busy);
    assert.equal(await message.locator('p').textContent(), 'Stop unconfirmed');
    assert.deepEqual(calls.slice(beforeStop).map(call => call.body.action), ['kill'], 'failed cleanup cannot launch WebChat');
    rejectStop = false;
    await row.locator('.coding-session-choice').click();
    await switchButton.waitFor();
    const stopReceived = new Promise(resolve => { received = resolve; });
    stopGate = { received, pending: new Promise(resolve => { release = resolve; }) };
    const beforeSwitch = calls.length;
    const newButton = await page.locator('.is-new button').elementHandle();
    const popupPromise = page.waitForEvent('popup');
    await switchButton.click();
    const popup = await popupPromise;
    await stopReceived;
    assert.deepEqual(calls.slice(beforeSwitch).map(call => call.body), [{ action: 'kill', dir: 'project', id }]);
    assert.equal(await page.locator('dialog[open]').count(), 1, 'no extra confirmation dialog');
    stopGate = null; release();
    await popup.waitForURL('**/webchat?**');
    await page.waitForFunction(() => !window.presenter.busy);
    assert.deepEqual(calls.slice(beforeSwitch).map(call => call.body.action), ['kill', 'launch']);
    assert.deepEqual(calls.at(-1).body, { action: 'launch', dir: 'project', robot: 'robot', codingAgent: 'agent', resume: 'native-session', surface: 'webchat' });
    const opened = new URL(popup.url());
    assert.equal(opened.searchParams.get('sessionId'), 'native-session');
    assert.equal(new URLSearchParams(opened.hash.slice(1)).get('attach'), 'a'.repeat(32));
    assert.equal(await page.locator('.is-new button').evaluate((element, original) => element === original, newButton), true);
    assert.equal(navigations.length, 1);
    assert.deepEqual(errors, []);
    stopped = false;
    await row.locator('summary').click();
    await row.getByRole('button', { name: 'Open in terminal', exact: true }).click();
    const terminalSwitch = row.getByRole('button', { name: 'Kill current session and open in Terminal', exact: true });
    await terminalSwitch.waitFor();
    await page.waitForFunction(() => !window.presenter.busy);
    assert.equal(await message.locator('p').textContent(), 'This conversation is already open in WebChat. Kill current session and open in Terminal');
    if (process.env.CODING_CONFLICT_SCREENSHOT) await page.screenshot({ path: process.env.CODING_CONFLICT_SCREENSHOT.replace('.png', '-terminal.png') });
    const terminalStopReceived = new Promise(resolve => { received = resolve; });
    stopGate = { received, pending: new Promise(resolve => { release = resolve; }) };
    const beforeTerminal = calls.length;
    const terminalPopupPromise = page.waitForEvent('popup');
    await terminalSwitch.click();
    const terminalPopup = await terminalPopupPromise;
    await terminalStopReceived;
    assert.deepEqual(calls.slice(beforeTerminal).map(call => call.body), [{ action: 'kill', dir: 'project', id }]);
    assert.equal(await page.locator('dialog[open]').count(), 1);
    stopGate = null; release();
    await terminalPopup.waitForURL('**/webtty/#attach=*');
    await page.waitForFunction(() => !window.presenter.busy);
    assert.deepEqual(calls.slice(beforeTerminal).map(call => call.body), [
        { action: 'kill', dir: 'project', id },
        { action: 'launch', dir: 'project', robot: 'robot', codingAgent: 'agent', resume: 'native-session', surface: 'terminal' },
    ], 'resume the saved conversation instead of attaching the stopped process');
    assert.equal(new URL(terminalPopup.url()).hash, '#attach=' + 'a'.repeat(32));
    assert.equal(await page.locator('.is-new button').evaluate((element, original) => element === original, newButton), true);
    assert.equal(navigations.length, 1);
    assert.deepEqual(errors, []);
});
