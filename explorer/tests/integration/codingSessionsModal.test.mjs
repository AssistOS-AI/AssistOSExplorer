import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const require = createRequire(path.join(root, 'tests/smoke/package.json'));
const { chromium } = require('playwright');
const component = '/explorer/web-components/modals/coding-sessions-modal/';
const workerAttach = 'b'.repeat(32);
const normal = 'n'.repeat(32), supervisor = 's'.repeat(32), worker = 'w'.repeat(32), attach = 'a'.repeat(32);

// Isolated browser/component contract test. No workspace deployment, robots or model calls.
test('folder coding chooser drives both modes, opens Live Sessions handoffs and kills only the selected process', async t => {
    const calls = [];
    const timerDefaults = { enabled: true, intervalMinutes: 30, prompt: 'Have you finished the current task?' };
    const timers = new Map();
    const archived = new Map();
    let archivedPair = false;
    const running = new Set([normal]);
    let pair = false;
    let stopped = false;
    let failHistory = false;
    let holdHistory = false;
    let failTimerSave = false;
    const html = fs.readFileSync(path.join(root, component, 'coding-sessions-modal.html'), 'utf8');
    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://fixture');
        if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
        if (url.pathname === '/fixture') {
            res.setHeader('content-type', 'text/html');
            res.end(`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/explorer/shared/ui/ui-common.css"><link rel="stylesheet" href="/explorer/plugins.css"><style>body {font-family:var(--default-font); background:var(--bg);}</style><link rel="stylesheet" href="${component}coding-sessions-modal.css">
                <dialog class="modal coding-sessions-modal-dialog"><coding-sessions-modal>${html}</coding-sessions-modal></dialog><script type="module">
                import { CodingSessionsModal } from '${component}coding-sessions-modal.js';
                window.assistOS = { user: {roles:['admin']}, UI: {closeModal(){}} };
                const element = document.querySelector('coding-sessions-modal');
                document.querySelector('dialog').showModal();
                const presenter = new CodingSessionsModal(element, () => {}, {dir:'folder with spaces'});
                element.addEventListener('click', event => { const button=event.target.closest('[data-local-action]'); if(button) presenter[button.dataset.localAction](); });
                window.presenter=presenter; presenter.afterRender();
                </script>`); return;
        }
        if (url.pathname.startsWith('/webtty') || url.pathname === '/webchat') {
            let body = ''; for await (const chunk of req) body += chunk;
            const input = body ? JSON.parse(body) : {};
            calls.push({ path: url.pathname, method: req.method, body: input });
            let payload = { ok: true };
            if (url.pathname === '/webtty/coding-sessions') {
                assert.equal(input.dir, 'folder with spaces');
                if (input.action === 'get-timer') { payload.timer = { ...(timers.get(input.id) || timerDefaults), state: 'scheduled' }; payload.defaults = timerDefaults; }
                if (input.action === 'set-timer') {
                    if (failTimerSave) { res.writeHead(409, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false })); return; }
                    timers.set(input.id, input.timer); payload.timer = input.timer;
                }
                if (input.action === 'robots') payload.robots = [{ id: 'default', name: 'Default robot' }, ...Array.from({ length: 45 }, (_, i) => ({ id: `robot-${i}`, name: `Robot ${i}` }))];
                if (input.action === 'robots') { payload.codingAgents = ['vibe', 'claude']; payload.timerDefaults = timerDefaults; }
                if (input.action === 'agents') {
                    if (input.robot === 'robot-1') await new Promise(resolve => setTimeout(resolve, 200));
                    payload.codingAgents = input.robot === 'robot-1' ? ['codex'] : ['vibe', 'claude'];
                }
                if (input.action === 'overview') {
                    if (failHistory) { res.writeHead(409, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false })); return; }
                    payload.running = running.has(normal) ? [{ id: normal, nativeSessionId: 'running-native', title: '<img src=x> Current', status: 'detached', robotId: 'default', robotName: 'Default robot', codingAgent: 'vibe', lastUsedBy: 'Ana Popescu', timer: timers.get(normal) || timerDefaults }] : [];
                    payload.refreshing = holdHistory;
                    payload.sessions = holdHistory ? [] : [{ id: 'saved', title: 'Saved conversation' }, ...Array.from({ length: 35 }, (_, i) => ({ id: `saved-${i}`, title: `History ${i}` }))].map(entry => ({ ...entry, robotId: 'default', robotName: 'Default robot', codingAgent: 'vibe', timer: timers.get(entry.id) || timerDefaults }));
                }
                if (input.action === 'kill-pair') { running.delete(supervisor); running.delete(worker); payload.historySaved = true; }
                if (input.action === 'delete-pair') pair = false;
                if (input.action === 'kill') { running.delete(input.id); if (input.id === normal) stopped = true; payload.historySaved = true; }
                if (input.action === 'overview' && stopped) payload.sessions.push({ id: 'stopped-native', title: 'Stopped conversation', robotId: 'default', robotName: 'Default robot', codingAgent: 'vibe', timer: timers.get('stopped-native') || timerDefaults });
                if (input.action === 'launch' || input.action === 'open-role') payload.attach = attach;
                if (input.action === 'create-pair') { pair = true; timers.set('pair', input.timer); running.add(supervisor); running.add(worker); payload.attach = attach; payload.worker = { terminalId: worker, attach: workerAttach }; }
                if (input.action === 'pairs') payload.pairs = pair && !archivedPair ? [{ id: 'pair', createdAt: 1000, timer: timers.get('pair') || timerDefaults, roles: [
                    { role: 'supervisor', robotId: 'default', codingAgent: 'vibe', terminalId: supervisor, running: running.has(supervisor) },
                    { role: 'worker', robotId: 'default', codingAgent: 'claude', terminalId: worker, running: running.has(worker) },
                ] }] : [];
                if (input.action === 'archive') {
                    archived.set(input.id, { id: input.id, archiveId: input.id, kind: 'session', title: input.id === normal ? 'Current work' : 'Saved conversation',
                        robotId: 'default', robotName: 'Default robot', codingAgent: 'vibe', lastUsedBy: 'Ana Popescu', archivedAt: Date.now() });
                    running.delete(input.id);
                }
                if (input.action === 'archive-pair') {
                    archivedPair = true; running.delete(supervisor); running.delete(worker);
                    archived.set('pair', { id: 'pair', archiveId: 'pair', kind: 'pair', archivedAt: Date.now(), roles: [
                        { role: 'supervisor', robotId: 'default', robotName: 'Default robot', codingAgent: 'vibe' },
                        { role: 'worker', robotId: 'default', robotName: 'Default robot', codingAgent: 'claude' },
                    ] });
                }
                if (input.action === 'restore') { archived.delete(input.id); if (input.id === 'pair') archivedPair = false; }
                if (input.action === 'archived') payload.sessions = [...archived.values()];
                if (input.action === 'overview') payload.sessions = payload.sessions.filter(entry => !archived.has(entry.id));
            } else if (req.method === 'DELETE') running.delete(url.pathname.split('/').at(-1));
            else if (url.pathname.endsWith('/attach-tokens')) { payload.attach = attach; payload.expiresAt = Date.now() + 10000; }
            else { res.setHeader('content-type', 'text/html'); res.end('WebTTY handoff'); return; }
            res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(payload)); return;
        }
        const file = path.resolve(root, `.${decodeURIComponent(url.pathname)}`);
        if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
        res.setHeader('content-type', file.endsWith('.css') ? 'text/css' : file.endsWith('.svg') ? 'image/svg+xml' : 'application/javascript');
        res.end(fs.readFileSync(file));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const errors = []; page.on('pageerror', error => { errors.push(error.message); t.diagnostic(error.message); });
    page.on('console', message => { if (message.type() === 'error') t.diagnostic(message.text()); });
    const origin = `http://127.0.0.1:${server.address().port}`;
    await page.goto(`${origin}/fixture`);
    page.setDefaultTimeout(10000);
    const click = name => page.getByRole(['Coding sessions', 'Supervised sessions', 'Archived'].includes(name) ? 'tab' : 'button', { name, exact: true }).click();
    const opened = async (action, surface = 'terminal') => { const next = page.waitForEvent('popup'); await action(); const tab = await next;
        await tab.waitForURL(surface === 'chat' ? '**/webchat?**' : `**/webtty/#attach=${attach}`); assert.equal(await tab.evaluate(() => window.opener), null); await tab.close(); };
    await page.getByRole('button', { name: 'robot: Default robot · coding agent: vibe · Saved conversation', exact: true }).waitFor();
    assert.equal(calls.some(call => ['robots', 'agents', 'sessions'].includes(call.body.action)), false, 'initial listing only reads the index');
    const openChat = async name => {
        const choice = page.getByRole('button', { name: new RegExp(name === 'Saved conversation' ? 'Saved conversation$' : 'Current.*running') });
        const target = choice.locator('..');
        await target.locator('summary').click();
        for (const label of ['Open in terminal', 'Archive']) {
            assert.equal(await target.getByRole('button', { name: label, exact: true }).evaluate(button => getComputedStyle(button).color),
                await target.locator('.coding-session-choice').evaluate(button => getComputedStyle(button).color));
        }
        const popup = page.waitForEvent('popup');
        await choice.click();
        const chat = await popup;
        await chat.waitForURL('**/webchat?**');
        const fragment = new URLSearchParams(new URL(chat.url()).hash.slice(1));
        assert.equal(fragment.get('attach'), attach);
        assert.equal(new URL(chat.url()).searchParams.get('sessionId'), name === 'Saved conversation' ? 'saved' : 'running-native');
        assert.equal(new URL(chat.url()).searchParams.get('dir'), 'folder with spaces');
        assert.equal(new URL(chat.url()).searchParams.get('mode'), 'coding');
        assert.equal(await chat.evaluate(() => window.opener), null);
        await chat.close();
    };
    await openChat('<img src=x> Current');
    const openTerminal = async choice => {
        const row = choice.locator('..');
        await row.locator('summary').click();
        await opened(() => row.getByRole('button', { name: 'Open in terminal', exact: true }).click());
        await page.waitForFunction(() => !window.presenter.busy);
    };
    await openTerminal(page.getByRole('button', { name: /Current.*running/ }));
    const chooseRobot = async (role, name = 'Default robot') => {
        await page.getByRole('combobox', { name: `${role} robot`, exact: true }).fill(name);
        await page.getByRole('option', { name, exact: true }).click();
    };
    const chooseAgent = async (role, agent) => {
        const select = page.getByRole('combobox', { name: `${role} coding agent`, exact: true });
        await select.locator(`option[value="${agent}"]`).waitFor({ state: 'attached' });
        await select.selectOption(agent);
    };
    const bounds = await page.evaluate(() => {
        const list = document.querySelector('#codingList');
        const header = document.querySelector('.coding-session-navigation');
        const before = header.getBoundingClientRect().top;
        list.scrollTop = list.scrollHeight;
        return { scrolls: list.scrollHeight > list.clientHeight, scrollTop: list.scrollTop,
            fixed: header.getBoundingClientRect().top === before,
            shellOverflow: getComputedStyle(document.querySelector('.coding-sessions-shell')).overflowY,
            bodyOverflow: getComputedStyle(document.querySelector('.modal-body')).overflowY };
    });
    assert.ok(bounds.scrolls && bounds.scrollTop > 0 && bounds.fixed);
    assert.equal(bounds.shellOverflow, 'hidden'); assert.equal(bounds.bodyOverflow, 'hidden');
    await click('+ New coding session');
    const search = page.getByRole('combobox', { name: 'Coding session robot', exact: true });
    await chooseAgent('Coding session', 'vibe');
    assert.equal(await page.getByRole('button', { name: 'Launch in terminal', exact: true }).isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: 'Launch in WebChat', exact: true }).isDisabled(), true);
    assert.equal(await page.locator('.coding-session-configs > .coding-session-config').evaluate(node => getComputedStyle(node).borderTopWidth), '0px');
    await search.click();
    assert.equal(await page.getByRole('listbox').evaluate(list => list.scrollHeight > list.clientHeight), true);
    await search.press('Escape');
    assert.equal(await search.getAttribute('aria-expanded'), 'false');
    await search.fill('robot 44');
    assert.equal(await page.getByRole('listbox').getByRole('option').count(), 1);
    await search.fill('no matching robot');
    await page.getByText('No robots found', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Launch in terminal', exact: true }).isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: 'Launch in WebChat', exact: true }).isDisabled(), true);
    await search.fill('Default');
    await search.press('ArrowDown'); await search.press('Enter');
    await chooseAgent('Coding session', 'vibe');
    assert.equal(await page.getByRole('button', { name: 'Launch in terminal', exact: true }).isEnabled(), true);
    assert.equal(await page.getByRole('button', { name: 'Launch in WebChat', exact: true }).isEnabled(), true);
    await search.fill('Robot 1');
    assert.equal(await page.getByRole('button', { name: 'Launch in terminal', exact: true }).isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: 'Launch in WebChat', exact: true }).isDisabled(), true);
    assert.equal(await page.getByRole('combobox', { name: 'Coding session coding agent', exact: true }).inputValue(), 'vibe');
    await chooseRobot('Coding session', 'Robot 1');
    await chooseRobot('Coding session');
    await chooseAgent('Coding session', 'vibe');
    assert.equal(calls.filter(call => call.body.action === 'agents').length, 0, 'agent selection is independent of the robot');
    assert.equal(await page.getByRole('combobox', { name: 'Coding session coding agent', exact: true }).inputValue(), 'vibe');
    const codingTab = page.getByRole('tab', { name: 'Coding sessions', exact: true });
    await codingTab.focus(); await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => document.activeElement?.id === 'supervisedTab');
    assert.equal(await page.locator('#supervisedTab').getAttribute('aria-selected'), 'true');
    await page.keyboard.press('End');
    await page.waitForFunction(() => document.activeElement?.id === 'archivedTab');
    assert.equal(await page.locator('#archivedTab').getAttribute('aria-selected'), 'true');
    await page.keyboard.press('Home');
    await page.waitForFunction(() => document.activeElement?.id === 'codingTab');
    assert.equal(await codingTab.getAttribute('aria-selected'), 'true');
    await page.getByRole('button', { name: 'robot: Default robot · coding agent: vibe · Saved conversation', exact: true }).waitFor();
    assert.equal(await search.count(), 0, 'robot search only appears in the creation form');
    if (process.env.CODING_MODAL_SCREENSHOT) await page.screenshot({ path: process.env.CODING_MODAL_SCREENSHOT });
    assert.equal(await page.locator('#codingList img').count(), 0);
    assert.equal(await page.locator('.has-actions .coding-session-caption').first().textContent(), '<img src=x> Current');
    const savedRow = page.locator('.coding-session-row').filter({ has: page.getByRole('button', { name: 'robot: Default robot · coding agent: vibe · Saved conversation', exact: true }) });
    const normalRow = page.locator('.coding-session-row').filter({ has: page.getByRole('button', { name: /Current · running$/ }) });
    assert.equal(await savedRow.locator('.coding-session-timer').textContent(), '30m');
    assert.equal(await savedRow.locator('summary').textContent(), '⋮');
    assert.equal(await savedRow.locator('.coding-session-choice').evaluate(el => getComputedStyle(el, '::after').content), 'none');
    await savedRow.locator('summary').click();
    assert.equal(await savedRow.getByRole('button', { name: 'Kill', exact: true }).count(), 0);
    await savedRow.getByRole('button', { name: 'Configure timer', exact: true }).click();
    await page.getByLabel('Check interval', { exact: true }).fill('90');
    await click('Save'); await page.getByText('Timer settings saved.', { exact: true }).waitFor();
    assert.equal(timers.get('saved').intervalMinutes, 90);
    assert.equal(await savedRow.locator('.coding-session-timer').textContent(), '90m');
    assert.deepEqual(calls.filter(call => call.body.action === 'get-timer').at(-1).body,
        { action: 'get-timer', dir: 'folder with spaces', id: 'saved', robot: 'default', codingAgent: 'vibe' });
    assert.equal(calls.filter(call => call.body.action === 'launch').length, 0);
    await click('+ New coding session'); await chooseRobot('Coding session');
    await chooseAgent('Coding session', 'vibe');
    assert.equal(await page.getByLabel('Timer enabled', { exact: true }).isChecked(), true);
    assert.equal(await page.getByLabel('Check interval', { exact: true }).inputValue(), '30');
    assert.equal(await page.getByLabel('Custom prompt', { exact: true }).inputValue(), timerDefaults.prompt);
    await page.getByLabel('Timer enabled', { exact: true }).uncheck();
    assert.equal(await page.getByLabel('Check interval', { exact: true }).isDisabled(), true);
    await page.getByLabel('Timer enabled', { exact: true }).check();
    await page.getByLabel('Check interval', { exact: true }).fill('2');
    await page.getByLabel('Interval unit', { exact: true }).selectOption('60');
    await page.getByLabel('Custom prompt', { exact: true }).fill('Is the implementation complete?');
    if (process.env.CODING_NORMAL_TIMER_SCREENSHOT) await page.screenshot({ path: process.env.CODING_NORMAL_TIMER_SCREENSHOT });
    await opened(() => click('Launch in terminal'));
    assert.deepEqual(calls.find(call => call.body.action === 'launch').body.timer,
        { enabled: true, intervalMinutes: 120, prompt: 'Is the implementation complete?' });
    assert.equal(calls.find(call => call.body.action === 'launch').body.resume, null);
    await opened(() => click('robot: Default robot · coding agent: vibe · Saved conversation'), 'chat');
    assert.equal(calls.filter(call => call.body.action === 'launch').at(-1).body.resume, 'saved');
    await openTerminal(page.getByRole('button', { name: 'robot: Default robot · coding agent: vibe · Saved conversation', exact: true }));
    const sessionBounds = await page.locator('dialog').boundingBox();
    await page.locator('summary').first().click(); await click('Configure timer');
    await page.getByLabel('Custom prompt', { exact: true }).waitFor();
    await page.waitForFunction(() => !window.presenter.busy);
    assert.deepEqual(await page.locator('dialog').boundingBox(), sessionBounds, 'timer navigation preserves modal dimensions');
    assert.equal(await page.getByText('Custom prompt', { exact: true }).count(), 1);
    assert.equal(await page.locator('#codingTimerResponse').count(), 0);
    assert.equal(await page.getByText('Required answer (read-only)', { exact: true }).count(), 0);
    await page.setViewportSize({ width: 600, height: 800 });
    const mobileTimerBounds = await page.locator('dialog').boundingBox();
    await click('Cancel');
    assert.deepEqual(await page.locator('dialog').boundingBox(), mobileTimerBounds, 'mobile timer and list use the same dimensions');
    await page.locator('summary').first().click(); await click('Configure timer');
    await page.getByLabel('Custom prompt', { exact: true }).waitFor();
    await page.setViewportSize({ width: 1280, height: 720 });
    assert.equal(await page.getByLabel('Timer enabled', { exact: true }).isChecked(), true);
    assert.equal(await page.getByLabel('Check interval', { exact: true }).inputValue(), '30');
    await page.getByLabel('Check interval', { exact: true }).fill('2');
    await page.getByLabel('Interval unit', { exact: true }).selectOption('60');
    await page.getByLabel('Custom prompt', { exact: true }).fill('Is implementation and verification complete?');
    if (process.env.CODING_TIMER_SCREENSHOT) await page.screenshot({ path: process.env.CODING_TIMER_SCREENSHOT });
    await click('Save'); await page.getByText('Timer settings saved.', { exact: true }).waitFor();
    assert.deepEqual(timers.get(normal), { enabled: true, intervalMinutes: 120, prompt: 'Is implementation and verification complete?' });
    assert.equal(await normalRow.locator('.coding-session-timer').textContent(), '2h');
    assert.equal(await normalRow.locator('.coding-session-timer').getAttribute('title'), 'Timer: 2 hours');
    const alignment = await normalRow.evaluate(row => ({ badge: row.querySelector('.coding-session-timer').getBoundingClientRect().right,
        menu: row.querySelector('summary').getBoundingClientRect().left }));
    assert.ok(alignment.menu > alignment.badge && alignment.menu - alignment.badge < 50);
    const checkSessionLayout = async () => {
        const layout = await normalRow.evaluate(row => {
            const rect = selector => {
                const { left, right, top, bottom, height } = row.querySelector(selector).getBoundingClientRect();
                return { left, right, top, bottom, center: top + height / 2 };
            };
            return { robot: rect('.is-robot'), user: rect('.coding-session-user'), timer: rect('.coding-session-timer'), menu: rect('summary') };
        });
        assert.ok(layout.user.top >= layout.robot.bottom, 'last user is on the second line');
        assert.ok(Math.abs(layout.user.left - layout.robot.left) < 2, 'last user starts below the robot');
        assert.ok(Math.abs(layout.timer.center - layout.menu.center) < 2, 'timer and menu are vertically centered');
        assert.ok(layout.menu.left > layout.timer.right && layout.menu.left - layout.timer.right < 50, 'timer stays at the right edge beside the menu');
    };
    await checkSessionLayout();
    // An open Explorer tab can still hold the previous presenter while styles are updated.
    await normalRow.evaluate(row => {
        const content = row.querySelector('.coding-session-content');
        const primary = row.querySelector('.coding-session-primary');
        const users = row.querySelector('.coding-session-users');
        primary.append(row.querySelector('.coding-session-timer'));
        content.replaceChildren(primary, users);
    });
    await checkSessionLayout();
    if (process.env.CODING_TIMER_BADGES_SCREENSHOT) await page.screenshot({ path: process.env.CODING_TIMER_BADGES_SCREENSHOT });
    await page.locator('summary').first().click(); await click('Configure timer');
    assert.equal(await page.getByLabel('Check interval', { exact: true }).inputValue(), '120');
    await page.getByLabel('Timer enabled', { exact: true }).uncheck();
    assert.equal(await page.getByLabel('Check interval', { exact: true }).isDisabled(), true);
    await click('Save'); await page.getByText('Timer settings saved.', { exact: true }).waitFor();
    assert.equal(timers.get(normal).enabled, false);
    assert.equal(await normalRow.locator('.coding-session-timer').count(), 0);
    const back = () => page.getByRole('button', { name: 'Back', exact: true }).click();
    const unsaved = page.getByRole('alertdialog', { name: 'You have unsaved changes' });
    await normalRow.locator('summary').click(); await click('Configure timer');
    await page.getByLabel('Custom prompt', { exact: true }).fill('Is the task complete?');
    await back(); await unsaved.waitFor();
    assert.ok((await unsaved.boundingBox()).width <= 440, 'confirmation does not inherit the session dialog width');
    if (process.env.CODING_UNSAVED_SCREENSHOT) await page.screenshot({ path: process.env.CODING_UNSAVED_SCREENSHOT });
    await page.keyboard.press('Escape');
    await unsaved.waitFor({ state: 'detached' });
    assert.equal(await page.getByLabel('Custom prompt', { exact: true }).inputValue(), 'Is the task complete?');
    await back(); await unsaved.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText('Timer settings saved.', { exact: true }).waitFor();
    assert.equal(timers.get(normal).prompt, 'Is the task complete?');
    await normalRow.locator('summary').click(); await click('Configure timer');
    await page.getByLabel('Custom prompt', { exact: true }).fill('Discard this edit');
    const savesBeforeDiscard = calls.filter(call => call.body.action === 'set-timer').length;
    await back(); await unsaved.getByRole('button', { name: 'Discard', exact: true }).click();
    await normalRow.waitFor();
    assert.equal(calls.filter(call => call.body.action === 'set-timer').length, savesBeforeDiscard);
    assert.equal(timers.get(normal).prompt, 'Is the task complete?');
    await normalRow.locator('summary').click(); await click('Configure timer');
    await page.getByLabel('Custom prompt', { exact: true }).waitFor();
    await back(); await normalRow.waitFor();
    assert.equal(await unsaved.count(), 0, 'unchanged forms go back without a prompt');
    await normalRow.locator('summary').click(); await click('Configure timer');
    await page.getByLabel('Custom prompt', { exact: true }).fill('Keep this edit after a failed save');
    failTimerSave = true;
    await back(); await unsaved.getByRole('button', { name: 'Save', exact: true }).click();
    await page.waitForFunction(() => !window.presenter.busy);
    assert.equal(await page.getByLabel('Custom prompt', { exact: true }).inputValue(), 'Keep this edit after a failed save');
    assert.equal(timers.get(normal).prompt, 'Is the task complete?');
    failTimerSave = false;
    await back(); await unsaved.getByRole('button', { name: 'Discard', exact: true }).click();
    await normalRow.waitFor();
    await page.locator('summary').first().click(); await click('Kill'); await click('Confirm kill');
    await page.waitForFunction(() => !document.querySelector('.coding-session-running'));
    assert.equal(running.has(normal), false);
    await page.getByRole('button', { name: 'robot: Default robot · coding agent: vibe · Stopped conversation', exact: true }).waitFor();
    const launchesBeforeResume = calls.filter(call => call.body.action === 'launch').length;
    await opened(() => click('robot: Default robot · coding agent: vibe · Stopped conversation'), 'chat');
    assert.equal(calls.filter(call => call.body.action === 'launch').length, launchesBeforeResume, 'WebChat performs its own interface admission after navigation');
    await click('Supervised sessions'); await click('+ New supervised session');
    await chooseAgent('Supervisor', 'vibe'); await chooseRobot('Supervisor');
    assert.equal(await page.getByRole('button', { name: 'Launch in terminal', exact: true }).isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: 'Launch in WebChat', exact: true }).isDisabled(), true);
    await chooseAgent('Worker', 'claude'); await chooseRobot('Worker');
    assert.equal(await page.getByLabel('Check interval', { exact: true }).inputValue(), '30');
    assert.equal(await page.getByLabel('Custom prompt', { exact: true }).inputValue(), timerDefaults.prompt);
    await page.getByLabel('Timer enabled', { exact: true }).uncheck();
    assert.equal(await page.getByLabel('Check interval', { exact: true }).isDisabled(), true);
    await page.getByLabel('Timer enabled', { exact: true }).check();
    await page.getByLabel('Check interval', { exact: true }).fill('2');
    await page.getByLabel('Interval unit', { exact: true }).selectOption('60');
    await page.getByLabel('Custom prompt', { exact: true }).fill('Is your assigned work complete?');
    if (process.env.CODING_NEW_TIMER_SCREENSHOT) await page.screenshot({ path: process.env.CODING_NEW_TIMER_SCREENSHOT });
    if (process.env.CODING_MODAL_SCREENSHOT) await page.screenshot({ path: process.env.CODING_MODAL_SCREENSHOT });
    await page.setViewportSize({ width: 600, height: 800 });
    assert.equal(await page.locator('.coding-session-configs').evaluate(grid => getComputedStyle(grid).gridTemplateColumns.split(' ').length), 1);
    await page.setViewportSize({ width: 1280, height: 720 });
    const beforePair = calls.filter(call => call.body.action === 'create-pair').length;
    await page.evaluate(() => {
        window.pairOriginalOpen = window.open;
        window.pairOpenCount = 0;
        window.open = (...args) => ++window.pairOpenCount === 1 ? window.pairOriginalOpen(...args) : null;
    });
    const supervisorTab = page.waitForEvent('popup');
    await click('Launch in terminal');
    const tab = await supervisorTab;
    await tab.waitForURL(`**/webtty/#attach=${attach}`);
    assert.equal(await tab.evaluate(() => window.opener), null);
    assert.equal(await page.evaluate(() => window.pairOpenCount), 1);
    assert.equal(calls.filter(call => call.body.action === 'create-pair').length, beforePair + 1);
    assert.equal(running.has(supervisor), true);
    assert.equal(running.has(worker), true);
    await tab.close();
    await page.evaluate(() => { window.open = window.pairOriginalOpen; });
    const created = calls.find(call => call.body.action === 'create-pair').body;
    assert.deepEqual(created.supervisor, { robotId: 'default', codingAgent: 'vibe' });
    assert.deepEqual(created.worker, { robotId: 'default', codingAgent: 'claude' });
    assert.deepEqual(created.timer, { enabled: true, intervalMinutes: 120, prompt: 'Is your assigned work complete?' });
    await page.getByRole('button', { name: /Supervisor: robot: default · coding agent: vibe → Worker: robot: default · coding agent: claude/ }).click();
    assert.equal(await page.locator('.coding-session-running').first().textContent(), 'running');
    assert.equal(await page.locator('.coding-session-running').first().evaluate(el => getComputedStyle(el).color), 'rgb(4, 120, 87)');
    await opened(() => click('● Worker · robot: default · coding agent: claude · running'), 'chat');
    const workerRow = page.locator('.coding-session-row').filter({ has: page.getByRole('button', { name: '● Worker · robot: default · coding agent: claude · running', exact: true }) });
    assert.deepEqual(await workerRow.locator('.coding-session-pill').allTextContents(), ['default', 'claude']);
    assert.equal(await workerRow.locator('summary').textContent(), '⋮');
    assert.equal(await workerRow.locator('.coding-session-choice').evaluate(el => getComputedStyle(el, '::after').content), 'none');
    await openTerminal(workerRow.locator('.coding-session-choice'));
    await workerRow.locator('summary').click(); await workerRow.getByRole('button', { name: 'Kill', exact: true }).click();
    await workerRow.getByRole('button', { name: 'Confirm kill', exact: true }).click();
    await page.getByRole('button', { name: 'Worker · robot: default · coding agent: claude', exact: true }).waitFor();
    const stoppedWorker = page.locator('.coding-session-row').filter({ has: page.getByRole('button', { name: 'Worker · robot: default · coding agent: claude', exact: true }) });
    assert.equal(await stoppedWorker.locator('summary').textContent(), '⋮');
    assert.equal(await stoppedWorker.locator('.coding-session-choice').evaluate(el => getComputedStyle(el, '::after').content), 'none');
    await stoppedWorker.locator('summary').click();
    assert.equal(await stoppedWorker.getByRole('button', { name: 'Kill', exact: true }).count(), 0);
    await stoppedWorker.getByRole('button', { name: 'Configure timer', exact: true }).click();
    await page.getByLabel('Check interval', { exact: true }).waitFor();
    assert.equal(calls.filter(call => call.body.action === 'get-timer').at(-1).body.id, 'pair');
    await click('Cancel');
    assert.equal(running.has(supervisor), true);
    assert.equal(running.has(worker), false);
    assert.deepEqual(calls.filter(call => call.body.action === 'kill').map(call => call.body.id), [normal, worker]);
    await click('Supervised sessions');
    const pairRow = page.locator('.coding-session-row').filter({ has: page.getByRole('button', { name: /Supervisor: robot:/ }) });
    await pairRow.locator('summary').click();
    await pairRow.getByRole('button', { name: 'Configure timer', exact: true }).click();
    await page.getByLabel('Custom prompt', { exact: true }).fill('Is your assigned task complete?');
    await page.getByLabel('Check interval', { exact: true }).fill('45');
    await click('Save'); await page.getByText('Timer settings saved.', { exact: true }).waitFor();
    assert.equal(timers.get('pair').intervalMinutes, 45);
    assert.equal(await pairRow.locator('.coding-session-timer').textContent(), '45m');
    assert.equal(timers.get('pair').prompt, 'Is your assigned task complete?');
    await pairRow.locator('summary').click();
    await pairRow.getByRole('button', { name: 'Kill', exact: true }).click();
    await pairRow.getByRole('button', { name: 'Confirm kill', exact: true }).click();
    await page.waitForFunction(() => !window.presenter.busy);
    assert.equal(running.has(supervisor), false);
    assert.equal(running.has(worker), false);
    assert.equal(pair, true);
    running.add(supervisor); running.add(worker);
    await click('Refresh');
    await pairRow.locator('summary').click();
    await pairRow.getByRole('button', { name: 'Delete configuration', exact: true }).click();
    await pairRow.getByRole('button', { name: 'Confirm delete configuration', exact: true }).click();
    await page.waitForFunction(() => !window.presenter.busy);
    assert.equal(pair, false);
    assert.equal(running.has(supervisor), true);
    assert.equal(running.has(worker), true);
    assert.equal(await pairRow.count(), 0);
    await click('Coding sessions'); await click('+ New coding session'); await chooseRobot('Coding session'); await chooseAgent('Coding session', 'vibe');
    const launches = calls.filter(call => call.body.action === 'launch').length;
    await page.evaluate(() => { window.originalOpen = window.open; window.open = () => null; });
    await click('Launch in terminal');
    assert.match(await page.locator('#codingStatus').textContent(), /Allow popups/u);
    assert.equal(calls.filter(call => call.body.action === 'launch').length, launches);
    await page.evaluate(() => { window.open = window.originalOpen; });
    holdHistory = true;
    await click('Coding sessions');
    await page.waitForFunction(() => !window.presenter.busy);
    await page.getByRole('button', { name: '+ New coding session', exact: true }).waitFor();
    const duringUpdate = calls.length;
    await new Promise(resolve => setTimeout(resolve, 3200));
    assert.equal(calls.length, duringUpdate, 'an active background update does not cause browser polling');
    assert.equal(await page.locator('#codingStatus').textContent(), '');
    // A hung native catalog must not block New or robot navigation.
    await click('+ New coding session');
    await page.getByRole('combobox', { name: 'Coding session robot', exact: true }).waitFor();
    holdHistory = false;
    failHistory = true;
    await click('Coding sessions');
    await page.getByText(/Coding sessions are unavailable/).waitFor();
    const requestCount = calls.length;
    await new Promise(resolve => setTimeout(resolve, 5500));
    assert.equal(calls.length, requestCount, 'failed catalogs are not retried automatically');
    failHistory = false;
    await click('Refresh');
    await page.getByRole('button', { name: 'robot: Default robot · coding agent: vibe · Saved conversation', exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Rebuild index' }).count(), 0);
    // Archive a saved conversation, then a running one, using the same three-dot menu.
    const savedToArchive = page.locator('.coding-session-row').filter({ has: page.getByRole('button', { name: 'robot: Default robot · coding agent: vibe · Saved conversation', exact: true }) });
    await savedToArchive.locator('summary').click();
    await savedToArchive.getByRole('button', { name: 'Archive', exact: true }).click();
    await savedToArchive.getByRole('button', { name: 'Confirm archive', exact: true }).click();
    await page.waitForFunction(() => !window.presenter.busy);
    assert.equal(await savedToArchive.count(), 0);
    running.add(normal);
    await click('Refresh');
    const currentRow = page.locator('.coding-session-row').filter({ hasText: '<img src=x> Current' });
    await currentRow.getByText('Last used by Ana Popescu').waitFor();
    await currentRow.locator('summary').click();
    await currentRow.getByRole('button', { name: 'Archive', exact: true }).click();
    await currentRow.getByRole('button', { name: 'Confirm archive', exact: true }).click();
    await page.waitForFunction(() => !window.presenter.busy);
    assert.equal(running.has(normal), false);
    await click('Archived');
    await page.getByRole('button', { name: 'Restore Saved conversation', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Restore Current work', exact: true }).waitFor();
    assert.equal(await page.locator('.coding-session-running').count(), 0);
    if (process.env.CODING_ARCHIVED_SCREENSHOT) await page.screenshot({ path: process.env.CODING_ARCHIVED_SCREENSHOT });
    const archivedRow = page.locator('.coding-session-row').filter({ has: page.getByRole('button', { name: 'Restore Saved conversation', exact: true }) });
    await archivedRow.locator('summary').click();
    await archivedRow.getByRole('button', { name: 'Restore', exact: true }).click();
    await page.waitForFunction(() => !window.presenter.busy);
    assert.equal(archived.has('saved'), false);
    assert.equal(running.has(normal), false);
    pair = true; running.add(supervisor); running.add(worker);
    await click('Supervised sessions');
    const pairToArchive = page.locator('.coding-session-row.has-actions').first();
    await pairToArchive.locator('summary').click();
    await pairToArchive.getByRole('button', { name: 'Archive', exact: true }).click();
    await pairToArchive.getByRole('button', { name: 'Confirm archive', exact: true }).click();
    await page.waitForFunction(() => !window.presenter.busy);
    assert.equal(running.has(supervisor), false); assert.equal(running.has(worker), false);
    assert.equal(await page.locator('.coding-session-row.has-actions').count(), 0);
    await click('Archived');
    await page.getByRole('button', { name: /Restore supervisor:/ }).click();
    await page.waitForFunction(() => !window.presenter.busy);
    assert.equal(archivedPair, false);
    assert.equal(running.has(supervisor), false); assert.equal(running.has(worker), false);
    await click('Coding sessions');
    await page.getByRole('button', { name: 'robot: Default robot · coding agent: vibe · Saved conversation', exact: true }).waitFor();
    await openChat('Saved conversation');
    // New conversations use the chosen surface directly, with one launch and one popup.
    for (const mode of ['coding', 'supervised']) {
        await click(mode === 'coding' ? 'Coding sessions' : 'Supervised sessions');
        await click(mode === 'coding' ? '+ New coding session' : '+ New supervised session');
        for (const role of mode === 'coding' ? ['Coding session'] : ['Supervisor', 'Worker']) {
            await chooseRobot(role); await chooseAgent(role, role === 'Worker' ? 'claude' : 'vibe');
        }
        await page.getByLabel('Custom prompt', { exact: true }).fill('Finished this new conversation?');
        await page.setViewportSize({ width: 390, height: 844 });
        for (const label of ['Launch in terminal', 'Launch in WebChat']) {
            const button = page.getByRole('button', { name: label, exact: true });
            await button.scrollIntoViewIfNeeded();
            const bounds = await button.boundingBox();
            assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 390, JSON.stringify(bounds));
        }
        if (process.env.CODING_LAUNCH_SCREENSHOT) await page.screenshot({ path: `${process.env.CODING_LAUNCH_SCREENSHOT}-${mode}.png` });
        await page.setViewportSize({ width: 1280, height: 720 });
        const action = mode === 'coding' ? 'launch' : 'create-pair';
        const before = calls.filter(call => call.body.action === action).length;
        await page.evaluate(() => {
            window.launchOriginalOpen = window.open; window.launchOpenCount = 0;
            window.open = (...args) => { window.launchOpenCount += 1; return window.launchOriginalOpen(...args); };
        });
        const popup = page.waitForEvent('popup');
        await click('Launch in WebChat');
        const chat = await popup;
        await chat.waitForURL('**/webchat?**');
        const url = new URL(chat.url());
        assert.equal(url.searchParams.get('mode'), 'coding');
        assert.equal(url.searchParams.get('dir'), 'folder with spaces');
        assert.equal(new URLSearchParams(url.hash.slice(1)).get('attach'), attach, 'the supervised handoff opens Supervisor, not Worker');
        assert.equal(await chat.evaluate(() => window.opener), null);
        assert.equal(await page.evaluate(() => window.launchOpenCount), 1);
        assert.equal(calls.filter(call => call.body.action === action).length, before + 1);
        const request = calls.filter(call => call.body.action === action).at(-1).body;
        assert.equal(request.timer.prompt, 'Finished this new conversation?');
        assert.equal(request.surface, undefined, 'the destination stays a UI choice');
        if (mode === 'coding') assert.equal(request.resume, null);
        else { assert.equal(running.has(supervisor), true); assert.equal(running.has(worker), true); }
        await chat.close();
        await page.evaluate(() => { window.open = window.launchOriginalOpen; });
        await page.waitForFunction(() => !window.presenter.busy);
    }
    await page.evaluate(() => { window.assistOS.user = { roles: ['user'] }; });
    await click('Refresh');
    assert.match(await page.locator('#codingStatus').textContent(), /Administrator access/u);
    assert.deepEqual(errors, []);
    await page.evaluate(() => window.presenter.afterUnload());
    await page.close();
});
