import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { siblingRoot } from '../../../tests/helpers/sibling-roots.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const require = createRequire(path.join(root, 'tests/smoke/package.json'));
const { chromium } = require('playwright');
const ploinky = siblingRoot('ploinky');
const { CODING_CHAT_ASSETS } = await import(pathToFileURL(path.join(ploinky, 'cli/server/webtty/codingChatPage.mjs')));
const { handleWebtty } = await import(pathToFileURL(path.join(ploinky, 'cli/server/handlers/webtty.js')));
const { isCodingChatPage } = await import(pathToFileURL(path.join(ploinky, 'cli/server/webtty/codingChatRoute.mjs')));

// Component fixture only: real browser modules and CSS, no live robot or model.
test('native WebChat shares the conversation UI and preserves session handoff, send, stop and reload', async t => {
    const calls = [], errors = [];
    const session = 's'.repeat(32), attach = 'a'.repeat(32), view = 'v'.repeat(32);
    const transcript = [
        { id: 'history:user-1', role: 'user', text: 'Can you explain this project?' },
        { id: 'history:answer-1', role: 'assistant', text: '## Project overview\n\nA conversation uses the **same running session**.\n\n| Action | Result |\n| --- | --- |\n| Send | Native prompt |\n| Stop | Interrupt request |\n\n```js\nconst answer = 42;\n```\n\n<script>window.injected = true</script>' },
    ];
    let busy = false, rejectSend = false, rejectModel = false, canControl = true, currentModel = 'model-00';
    let activeSession = session, running = true, nativeLaunches = 0, readinessChecks = 0;
    let termination = null;
    let modelState = 'loading', modelStatusReads = 0, rejectLogin = null;
    const savedLink = { conversation: 'saved-native-id', robot: 'default', agent: 'vibe', dir: 'project' };
    transcript[1].text += '\n\n[Preview page](https://preview.example.test/)';
    transcript[1].text += '\n\n[project/](/#file-exp/project) and [README.md](/workspace-files/project/README.md)';
    const models = Array.from({ length: 65 }, (_, i) => ({ id: `model-${String(i).padStart(2, '0')}`, label: `Model ${i}` }));
    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://fixture');
        if (url.pathname === '/' || url.pathname === '/workspace-files/project/README.md') {
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end('<!doctype html><p>Workspace target loaded</p>'); return;
        }
        if (url.pathname === '/explorer-theme.js') {
            res.writeHead(200, { 'content-type': 'text/javascript' });
            res.end(await fs.readFile(path.join(root, 'explorer/shared/ui/theme.js'))); return;
        }
        if (url.pathname === '/explorer-fixture/') {
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end('<!doctype html><script type="module">import { initializeTheme, setTheme } from "/explorer-theme.js"; initializeTheme(); window.setTheme = setTheme;</script>'); return;
        }
        if (url.pathname === '/webtty/chat/' || isCodingChatPage(url)) {
            req.user = { id: 'fixture-admin', roles: ['admin'] };
            await handleWebtty(req, res, url, { manager: { availability: () => ({ ok: true }) } });
            return;
        }
        const asset = CODING_CHAT_ASSETS[url.pathname.slice('/webtty/assets/'.length)];
        if (url.pathname.startsWith('/webtty/assets/') && asset) {
            res.writeHead(200, { 'content-type': asset.type }); res.end(await fs.readFile(asset.path)); return;
        }
        if (url.pathname === '/webtty/') { res.end('Native terminal'); return; }
        if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
        let raw = ''; for await (const chunk of req) raw += chunk;
        const body = raw ? JSON.parse(raw) : {};
        calls.push({ path: url.pathname, body });
        let result = { ok: true };
        if (url.pathname === '/webtty/attachments') result = { ok: true, session: { id: activeSession, role: 'owner' }, view: { id: view } };
        else if (url.pathname.endsWith('/attach-tokens')) result.attach = attach;
        else if (url.pathname === '/webtty/coding-sessions/readiness') {
            readinessChecks += 1;
            result.ready = readinessChecks > 1;
        }
        else if (url.pathname === '/webtty/coding-sessions') {
            assert.equal(body.dir, 'project');
            if (body.action === 'launch') {
                assert.deepEqual(body, { action: 'launch', dir: 'project', robot: 'default', codingAgent: 'vibe', resume: 'saved-native-id' });
                if (!running) { nativeLaunches += 1; running = true; activeSession = 'r'.repeat(32); }
                result.attach = attach;
            } else assert.equal(body.id, activeSession);
            if (body.action === 'chat-state') Object.assign(result, { messages: transcript, codingAgent: 'vibe', busy, canControl,
                ...(termination ? { termination } : {}), link: savedLink, historyStatus: 'loaded', capabilities: { responseMode: 'streaming', commands: [{ name: 'model', nativeCommand: '/model', transport: 'terminal' }] } });
            if (body.action === 'chat-model-state') {
                modelStatusReads += 1;
                if (modelStatusReads > 1 && modelState === 'loading') modelState = 'ready';
                Object.assign(result, { modelState, current: modelState === 'ready' ? currentModel : null });
            }
            if (body.action === 'chat-usage') Object.assign(result, { usageState: 'ready', fetchedAt: Date.now(), limits: [
                { id: 'week', label: 'Weekly', period: 'weekly', headerEligible: true,
                    remainingPercent: 52, remaining: null, resetsAt: Date.now() + 86400000 },
                { id: 'short', label: '5 hours', period: 'other', headerEligible: true,
                    remainingPercent: 6, remaining: null, resetsAt: Date.now() + 3600000 },
            ] });
            if (body.action === 'chat-login') {
                if (rejectLogin) {
                    res.writeHead(409, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, ...rejectLogin })); return;
                }
                Object.assign(result, { attach, terminalId: 'l'.repeat(32) });
            }
            if (body.action === 'chat-models') {
                const matching = models.filter(model => `${model.id} ${model.label}`.toLowerCase().includes(body.query.toLowerCase()));
                Object.assign(result, { models: matching.slice(body.offset, body.offset + 24),
                    nextOffset: body.offset + 24 < matching.length ? body.offset + 24 : null, current: currentModel });
            }
            if (body.action === 'chat-model-set') {
                if (rejectModel) {
                    res.writeHead(409, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, message: 'Model selection rejected by the agent.' })); return;
                }
                currentModel = body.model; result.model = body.model;
            }
            if (body.action === 'chat-send') {
                if (rejectSend) { res.writeHead(503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false })); return; }
                transcript.push({ id: String(transcript.length + 1), role: 'user', text: body.text }); busy = true;
            }
            if (body.action === 'chat-interrupt') busy = false;
        } else if (!url.pathname.endsWith('/close-intents')) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(result));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome' });
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.route('https://preview.example.test/', route => route.fulfill({
        contentType: 'text/html', body: '<!doctype html><h1>Embedded preview loaded</h1>',
    }));
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    const origin = `http://127.0.0.1:${server.address().port}`;
    await page.goto(`${origin}/webtty/chat/#attach=${attach}&dir=project`);
    await page.locator('#cmd:not([disabled])').waitFor();
    assert.equal(new URL(page.url()).hash.includes('attach='), false);
    assert.equal(calls.filter(call => call.path === '/webtty/attachments').length, 1);
    assert.deepEqual(calls.find(call => call.path.endsWith('/close-intents')).body, { view, policy: 'keep' });
    await page.getByText('Project overview', { exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, '/webchat');
    assert.equal(new URL(page.url()).searchParams.get('sessionId'), 'saved-native-id');
    assert.equal(new URL(page.url()).hash, '');
    assert.equal(await page.evaluate(() => window.injected), undefined);
    const bounds = await page.evaluate(() => {
        const bubble = document.querySelector('.wa-message.in:not(.wa-typing) .wa-message-bubble');
        const composer = document.querySelector('.wa-composer-main');
        const b = bubble.getBoundingClientRect(), c = composer.getBoundingClientRect();
        const title = document.querySelector('#titleBar').getBoundingClientRect();
        const actions = document.querySelector('#headerActions').getBoundingClientRect();
        return { titleX: title.x, actionsRight: actions.right, bubble: { x: b.x, width: b.width }, composer: { x: c.x, width: c.width, bottom: c.bottom }, background: getComputedStyle(bubble).backgroundColor };
    });
    assert.ok(bounds.bubble.width <= 862 && bounds.bubble.width > 700, JSON.stringify(bounds));
    assert.ok(Math.abs(bounds.composer.x - (1440 - bounds.composer.width) / 2) <= 2);
    assert.ok(bounds.composer.bottom <= 890 && bounds.composer.bottom > 830);
    assert.equal(bounds.background, 'rgba(0, 0, 0, 0)');
    assert.equal(bounds.titleX, 24, 'header title stays at the viewport edge');
    assert.equal(bounds.actionsRight, 1416, 'header actions stay at the viewport edge');
    assert.equal(await page.locator('#headerWorkdir').getAttribute('title'), 'Working folder: project');
    await page.getByRole('link', { name: 'Preview page', exact: true }).click();
    await page.frameLocator('#sidePanel iframe').getByRole('heading', { name: 'Embedded preview loaded' }).waitFor();
    assert.equal(context.pages().length, 1, 'message links open in the panel, not a new tab');
    const sidePanel = await page.locator('#sidePanel').boundingBox();
    const chatArea = await page.locator('#chatArea').boundingBox();
    assert.ok(sidePanel.x >= chatArea.x + chatArea.width && sidePanel.x + sidePanel.width <= 1441);
    const resizer = await page.locator('#sidePanelResizer').boundingBox();
    await page.mouse.move(resizer.x + 3, resizer.y + 100);
    await page.mouse.down();
    await page.mouse.move(resizer.x - 100, resizer.y + 100, { steps: 5 });
    await page.mouse.up();
    assert.ok((await page.locator('#sidePanel').boundingBox()).width > sidePanel.width + 80);
    await page.locator('#sidePanelClose').click();
    assert.equal(await page.locator('#sidePanel').isVisible(), false);
    for (const [label, target] of [['project/', '/#file-exp/project'], ['README.md', '/workspace-files/project/README.md']]) {
        await page.getByRole('link', { name: label, exact: true }).click();
        await page.frameLocator('#sidePanel iframe').getByText('Workspace target loaded').waitFor();
        assert.equal(await page.locator('#sidePanel iframe').getAttribute('src'), `${origin}${target}`);
        await page.locator('#sidePanelClose').click();
    }
    assert.equal(await page.evaluate(() => document.querySelector('.coding-chat-notice').getBoundingClientRect().bottom
        < document.querySelector('.wa-message.out').getBoundingClientRect().top), true);
    await page.locator('#settingsBtn').click();
    await page.locator('#themeSelect').selectOption('obsidian');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('body').getAttribute('data-theme'), 'obsidian');
    // Both surfaces share an origin, but only Explorer preferences can override its OS theme.
    const explorer = await page.context().newPage();
    await explorer.emulateMedia({ colorScheme: 'light' });
    await explorer.goto(`${origin}/explorer-fixture/`);
    await explorer.waitForFunction(() => document.documentElement.getAttribute('theme') === 'light');
    await explorer.reload();
    await explorer.waitForFunction(() => document.documentElement.getAttribute('theme') === 'light');
    await explorer.emulateMedia({ colorScheme: 'dark' });
    await explorer.waitForFunction(() => document.documentElement.getAttribute('theme') === 'dark');
    await explorer.evaluate(() => window.setTheme('light'));
    await explorer.reload();
    await explorer.waitForFunction(() => document.documentElement.getAttribute('theme') === 'light');
    assert.equal(await page.locator('body').getAttribute('data-theme'), 'obsidian');
    assert.equal(await page.evaluate(() => localStorage.getItem('webchat_theme')), 'obsidian');
    await explorer.close();
    await page.waitForTimeout(300);
    if (process.env.WEBCHAT_SCREENSHOT) await page.screenshot({ path: process.env.WEBCHAT_SCREENSHOT });
    assert.equal(await page.locator('.wa-message.in').getByRole('button', { name: 'Insert', exact: true }).count(), 0);
    assert.equal(await page.locator('.wa-message.in:not(.wa-typing)').getByRole('button', { name: 'Copy', exact: true }).count(), 1);
    await page.locator('.wa-message.out .wa-message-bubble').hover();
    await page.locator('.wa-message.out').getByRole('button', { name: 'Insert', exact: true }).click();
    assert.equal(await page.locator('#cmd').inputValue(), 'Can you explain this project?');
    const modelButton = page.locator('#codingModelButton');
    await page.waitForFunction(() => document.querySelector('#codingModelButton').textContent.includes('model-00'));
    await page.locator('#codingWeeklyUsage:not([hidden])').waitFor();
    assert.match(await page.locator('#codingWeeklyUsage').textContent(), /52% left/);
    assert.ok(!(await page.locator('#codingWeeklyUsage').textContent()).includes('6%'));
    const beforeStatus = transcript.length;
    const beforeStatusSend = calls.filter(call => call.body?.action === 'chat-send').length;
    await page.locator('#cmd').fill('/sta');
    await page.locator('.wa-slash-menu-item').filter({ hasText: '/status' }).click();
    await page.locator('.wa-slash-menu').getByText('Weekly · 52% left', { exact: true }).waitFor();
    await page.locator('.wa-slash-menu').getByText('5 hours · 6% left', { exact: true }).waitFor();
    await page.locator('#cmd').press('Enter');
    assert.equal(await page.locator('#cmd').inputValue(), '/status');
    assert.equal(await page.locator('.wa-slash-menu').isVisible(), true);
    assert.equal(transcript.length, beforeStatus);
    assert.equal(calls.filter(call => call.body?.action === 'chat-send').length, beforeStatusSend);
    await page.locator('#cmd').press('Escape');
    assert.equal(await page.locator('.wa-slash-menu').isVisible(), false);
    await page.locator('#cmd').fill('Can you explain this project?');
    await modelButton.click();
    const picker = page.locator('#codingModelPicker');
    const modelSearch = picker.getByRole('combobox', { name: 'Search models' });
    const modelOptions = picker.getByRole('option');
    await modelOptions.filter({ hasText: 'model-23' }).waitFor();
    assert.equal(await modelOptions.count(), 24);
    if (process.env.WEBCHAT_PICKER_SCREENSHOT) await page.screenshot({ path: process.env.WEBCHAT_PICKER_SCREENSHOT });
    assert.equal(await modelOptions.first().getAttribute('aria-selected'), 'true');
    await picker.getByRole('listbox').evaluate(node => { node.scrollTop = node.scrollHeight; });
    await modelOptions.filter({ hasText: 'model-47' }).waitFor();
    assert.equal(await modelOptions.count(), 48);
    await modelSearch.fill('model-01');
    await modelOptions.filter({ hasText: 'model-01' }).waitFor();
    assert.equal(await modelOptions.count(), 1);
    await modelSearch.press('ArrowDown'); await modelSearch.press('Enter');
    await page.getByText('Model changed to model-01.', { exact: true }).waitFor();
    assert.equal(await picker.isVisible(), false);
    assert.equal(await page.locator('#cmd').inputValue(), 'Can you explain this project?');
    assert.equal(currentModel, 'model-01');
    assert.ok((await modelButton.textContent()).includes('model-01'));
    assert.equal(calls.some(call => call.body.action === 'chat-send'), false);
    await modelButton.click();
    await modelSearch.press('Escape');
    assert.equal(await picker.isVisible(), false);
    rejectModel = true;
    await modelButton.click();
    await modelSearch.fill('model-02');
    await modelOptions.filter({ hasText: 'model-02' }).click();
    await page.getByText('Model selection rejected by the agent.', { exact: true }).waitFor();
    assert.equal(currentModel, 'model-01');
    assert.ok((await modelButton.textContent()).includes('model-01'));
    assert.equal(await page.locator('#cmd').inputValue(), 'Can you explain this project?');
    rejectModel = false;
    await modelSearch.press('Escape');
    await modelButton.click();
    await page.locator('#cmd').click();
    assert.equal(await picker.isVisible(), false, 'clicking the draft closes the picker');
    const slashCallsStart = calls.filter(call => call.body.action === 'chat-models').length;
    modelState = 'agent-default';
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForFunction(() => document.querySelector('#codingModelButton').textContent.includes('Agent default'));
    assert.equal(await page.locator('#cmd').inputValue(), 'Can you explain this project?');
    modelState = 'unavailable';
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForFunction(() => document.querySelector('#codingModelButton').textContent.includes('Model unavailable'));
    modelState = 'authentication-required';
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForFunction(() => document.querySelector('#codingModelButton').textContent.includes('Sign in required'));
    for (const failure of [{ error: 'terminal_profile_unavailable' },
        { error: 'CODING_SESSIONS_LOGIN', message: 'No unique sign-in terminal is available for this robot. Try again.' }]) {
        rejectLogin = failure;
        const failedPopup = page.waitForEvent('popup');
        await modelButton.click();
        const failedLogin = await failedPopup;
        await page.getByText(failure.message || 'Could not open the sign-in terminal. Try Sign in required again.', { exact: true }).waitFor();
        if (!failedLogin.isClosed()) await failedLogin.waitForEvent('close');
        assert.equal(await page.locator('#cmd').isDisabled(), false);
        assert.equal(await page.locator('#statusText').textContent(), 'Connected');
        assert.equal(await page.locator('#cmd').inputValue(), 'Can you explain this project?');
    }
    rejectLogin = null;
    const loginTab = page.waitForEvent('popup');
    await modelButton.click();
    const login = await loginTab;
    await login.waitForURL(`**/webtty/#attach=${attach}`);
    assert.equal(await login.evaluate(() => window.opener), null);
    assert.deepEqual(calls.filter(call => call.body.action === 'chat-login').at(-1).body,
        { action: 'chat-login', dir: 'project', id: activeSession });
    assert.equal(await picker.isVisible(), false);
    assert.equal(await page.locator('#cmd').inputValue(), 'Can you explain this project?');
    assert.equal(calls.some(call => call.body.action === 'chat-send'), false);
    await login.close();
    modelState = 'ready';
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForFunction(() => document.querySelector('#codingModelButton').textContent.includes('model-01'));
    await page.locator('#cmd').fill('/model');
    const menu = page.getByRole('listbox', { name: 'Composer suggestions' });
    await menu.getByRole('option').filter({ hasText: 'model-23' }).waitFor();
    assert.equal(await menu.getByRole('option').count(), 24);
    if (process.env.WEBCHAT_MODELS_SCREENSHOT) await page.screenshot({ path: process.env.WEBCHAT_MODELS_SCREENSHOT });
    assert.deepEqual(calls.filter(call => call.body.action === 'chat-models').slice(slashCallsStart).map(call => call.body.offset), [0]);
    await menu.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await menu.getByRole('option').filter({ hasText: 'model-47' }).waitFor();
    assert.equal(await menu.getByRole('option').count(), 48);
    await page.locator('#cmd').fill('/model model-64');
    await menu.getByRole('option').filter({ hasText: 'model-64' }).waitFor();
    assert.equal(await menu.getByRole('option').count(), 1);
    await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
    assert.equal(await page.locator('#cmd').inputValue(), '/model model-64 ');
    await page.keyboard.press('Enter');
    await page.getByText('Model changed to model-64.', { exact: true }).waitFor();
    assert.equal(currentModel, 'model-64');
    assert.equal(await page.locator('#runtimeModel').textContent(), 'model-64');
    assert.equal(calls.some(call => call.body.action === 'chat-send'), false);
    await page.locator('#cmd').fill('Review the code'); await page.keyboard.press('Enter');
    await page.locator('.wa-message.out').filter({ hasText: 'Review the code' }).waitFor();
    assert.equal(await modelButton.isDisabled(), true);
    await page.locator('#cancelBtn').click();
    await page.getByText(/Stop requested/).waitFor();
    assert.equal(calls.filter(call => call.body.action === 'chat-interrupt').length, 1);
    transcript.push({ id: 'streamed', role: 'assistant', text: 'Partial response' });
    busy = true;
    await page.getByText('Partial response', { exact: true }).waitFor();
    assert.equal(await page.locator('#cancelBtn').isVisible(), true);
    transcript.at(-1).text = 'Partial response with more text';
    await page.getByText('Partial response with more text', { exact: true }).waitFor();
    assert.equal(await page.locator('[data-message-id="streamed"]').count(), 1);
    transcript.at(-1).text = 'Completed response'; busy = false;
    await page.getByText('Completed response', { exact: true }).waitFor();
    assert.equal(await page.locator('[data-message-id="streamed"]').count(), 1);
    assert.equal(await page.locator('[data-message-id="streamed"] .wa-message-bubble').getAttribute('data-full-text'), 'Completed response');
    await page.reload();
    await page.locator('#cmd:not([disabled])').waitFor();
    assert.equal(await page.locator('body').getAttribute('data-theme'), 'obsidian');
    assert.equal(calls.filter(call => call.path === '/webtty/attachments').length, 2);
    assert.equal(nativeLaunches, 0, 'reload reuses the running native conversation');
    assert.ok(readinessChecks >= 2, 'direct links wait for coding services to become ready');
    assert.equal(await page.locator('.wa-message.out').count(), 2);
    assert.equal(await page.locator('[data-message-id="history:answer-1"]').count(), 1);
    assert.doesNotMatch(await page.locator('.coding-chat-notice').textContent(), /History shown here starts/);
    canControl = false;
    await page.getByText('Read-only session. Only its owner can send messages.').waitFor();
    assert.equal(await modelButton.isDisabled(), true);
    canControl = true;
    await page.locator('#codingModelButton:not([disabled])').waitFor();
    rejectSend = true;
    await page.locator('#cmd').fill('Keep this draft'); await page.keyboard.press('Enter');
    await page.getByText(/Check the terminal before sending again/).waitFor();
    assert.equal(await page.locator('#cmd').inputValue(), 'Keep this draft');
    const popup = page.waitForEvent('popup'); await page.getByRole('button', { name: 'Open terminal', exact: true }).click();
    const terminal = await popup; await terminal.waitForURL(`**/webtty/#attach=${attach}`);
    assert.equal(await terminal.evaluate(() => window.opener), null); await terminal.close();
    for (const width of [320, 390, 768]) {
        await page.setViewportSize({ width, height: 844 });
        await page.waitForTimeout(100);
        const mobile = await page.evaluate(() => {
            const rect = selector => {
                const { left, right, top, bottom } = document.querySelector(selector).getBoundingClientRect();
                return { left, right, top, bottom };
            };
            return { composer: rect('.wa-composer-main'), title: rect('#titleBar'),
                actions: rect('#headerActions'), folder: rect('#headerWorkdir'),
                header: rect('.wa-header'), width: document.documentElement.scrollWidth };
        });
        assert.ok(mobile.composer.left >= 0 && mobile.composer.right <= width && mobile.width <= width, JSON.stringify(mobile));
        assert.ok(mobile.title.right <= mobile.actions.left && mobile.folder.bottom < mobile.header.bottom, JSON.stringify(mobile));
        assert.equal(await page.locator('#settingsActionSlot #sessionsBtn').count(), width <= 640 ? 1 : 0);
        await modelButton.click();
        await modelOptions.filter({ hasText: 'model-23' }).waitFor();
        if (width === 390 && process.env.WEBCHAT_PICKER_MOBILE_SCREENSHOT) {
            await page.screenshot({ path: process.env.WEBCHAT_PICKER_MOBILE_SCREENSHOT });
        }
        const pickerBounds = await picker.boundingBox();
        assert.ok(pickerBounds.x >= 0 && pickerBounds.x + pickerBounds.width <= width
            && pickerBounds.y >= 0 && pickerBounds.y + pickerBounds.height <= mobile.composer.top, JSON.stringify(pickerBounds));
        const modelBounds = await modelButton.boundingBox();
        assert.ok(modelBounds.x >= mobile.composer.left && modelBounds.x + modelBounds.width <= mobile.composer.right);
        if (width <= 640) {
            const inputBounds = await page.locator('#cmd').boundingBox();
            assert.ok(modelBounds.y >= inputBounds.y + inputBounds.height);
        }
        await modelSearch.press('Escape');
        assert.equal(await page.locator('#cmd').inputValue(), 'Keep this draft');
        await page.locator('#settingsBtn').click();
        const panel = await page.locator('#settingsPanel').boundingBox();
        assert.ok(panel.x >= 0 && panel.x + panel.width <= width && panel.y + panel.height <= 844, JSON.stringify(panel));
        assert.equal(await page.getByRole('button', { name: 'Open terminal', exact: true }).isVisible(), true);
        await page.keyboard.press('Escape');
        await page.getByRole('link', { name: 'Preview page', exact: true }).click();
        await page.frameLocator('#sidePanel iframe').getByRole('heading', { name: 'Embedded preview loaded' }).waitFor();
        const preview = await page.locator('#sidePanel').boundingBox();
        assert.ok(preview.x >= 0 && Math.abs(preview.width - width) <= 1, JSON.stringify(preview));
        assert.equal(await page.locator('#chatArea').isVisible(), false);
        await page.locator('#sidePanelClose').click();
        assert.equal(await page.locator('#chatArea').isVisible(), true);
        if (width === 390 && process.env.WEBCHAT_MOBILE_SCREENSHOT) {
            await page.screenshot({ path: process.env.WEBCHAT_MOBILE_SCREENSHOT });
        }
    }
    const copiedUrl = page.url();
    await page.close();
    running = false;
    const freshContext = await browser.newContext();
    const reopened = await freshContext.newPage();
    reopened.on('pageerror', error => errors.push(error.message));
    await reopened.goto(copiedUrl);
    await reopened.locator('#cmd:not([disabled])').waitFor();
    await reopened.getByText('Project overview', { exact: true }).waitFor();
    assert.equal(nativeLaunches, 1, 'a copied URL resumes the stopped native conversation in a fresh browser context');
    assert.equal(new URL(reopened.url()).searchParams.get('sessionId'), 'saved-native-id');
    assert.equal(calls.filter(call => call.body.action === 'chat-state').at(-1).body.id, 'r'.repeat(32));
    const visibleMessages = await reopened.locator('[data-message-id]').count();
    termination = { reason: 'timer_no_work', closure: 'pending' };
    await reopened.getByText('The session is closing…', { exact: true }).waitFor();
    assert.equal(await reopened.locator('#cmd').isDisabled(), true);
    termination = { reason: 'timer_no_work', closure: 'proven' };
    await reopened.getByText('Task completed. The session was closed.', { exact: true }).waitFor();
    assert.equal(await reopened.locator('#statusText').textContent(), 'Completed');
    assert.equal(await reopened.locator('#connBanner').evaluate(node => node.classList.contains('show') || node.classList.contains('error')), false);
    assert.equal(await reopened.locator('#cmd').isDisabled(), true);
    assert.equal(await reopened.locator('#sessionsBtn').isDisabled(), true);
    assert.equal(await reopened.locator('#codingModelButton').isDisabled(), true);
    assert.equal(await reopened.locator('#cancelBtn').isVisible(), false);
    assert.equal(await reopened.locator('[data-message-id]').count(), visibleMessages);
    const completedReads = calls.filter(call => call.body.action === 'chat-state').length;
    await reopened.evaluate(() => {
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        document.dispatchEvent(new Event('visibilitychange'));
    });
    await reopened.waitForTimeout(1700);
    assert.equal(calls.filter(call => call.body.action === 'chat-state').length, completedReads, 'completed chats stop polling and never reopen the process');
    await freshContext.close();
    assert.deepEqual(errors, []);
});
