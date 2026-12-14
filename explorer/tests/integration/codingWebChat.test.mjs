import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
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
    const uploads = [];
    const session = 's'.repeat(32), attach = 'a'.repeat(32), view = 'v'.repeat(32);
    const transcript = [
        { id: 'history:user-1', role: 'user', text: 'Can you explain this project?' },
        { id: 'history:answer-1', role: 'assistant', text: '## Project overview\n\nA conversation uses the **same running session**.\n\n| Action | Result |\n| --- | --- |\n| Send | Native prompt |\n| Stop | Interrupt request |\n\n```js\nconst answer = 42;\n```\n\n<script>window.injected = true</script>' },
    ];
    let busy = false, rejectSend = false, rejectModel = false, canControl = true, currentModel = 'model-00';
    let activeSession = session, running = true, nativeLaunches = 0, readinessChecks = 0;
    let termination = null;
    let sessionTitle = 'Untitled conversation';
    let modelState = 'loading', modelStatusReads = 0, rejectLogin = null;
    let modelReadGate = null;
    let sendGate = null, delayPromptObservation = false, delayedPrompt = null;
    let stopConfirmed = false;
    let rejectCatalog = false;
    let usageReads = 0, releaseOldUsage, releaseCurrentUsage;
    let monthlyUsage = false;
    let currentEffort = null;
    const usageGates = [new Promise(resolve => { releaseOldUsage = resolve; }),
        new Promise(resolve => { releaseCurrentUsage = resolve; })];
    const savedLink = { conversation: 'saved-native-id', robot: 'default', agent: 'vibe', dir: 'project' };
    transcript[1].text += '\n\n[Preview page](https://preview.example.test/)';
    transcript[1].text += '\n\n[project/](/#file-exp/project) and [README.md](/workspace-files/project/README.md)';
    transcript[1].text += '\n\n[config.json](/workspace-files/project/config.json) and [notes.markdown](/workspace-files/project/notes.markdown)';
    transcript[1].text += '\n\n[config.yaml](/workspace-files/project/config.yaml) and [preview.html](/workspace-files/project/preview.html)';
    const models = Array.from({ length: 65 }, (_, i) => ({ id: `model-${String(i).padStart(2, '0')}`, label: `Model ${i}`,
        ...(i === 3 ? { efforts: ['low', 'high'] } : {}) }));
    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://fixture');
        if (['/workspace-files/project/README.md', '/workspace-files/project/notes.markdown'].includes(url.pathname)) {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('# Project guide\n\nA **rendered** document.\n\n[Configuration](/workspace-files/project/config.json)'); return;
        }
        if (url.pathname === '/workspace-files/project/config.json') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{\n  "enabled": true,\n  "label": "<img src=x onerror=alert(1)>"\n}'); return;
        }
        if (url.pathname === '/workspace-files/project/config.yaml') {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('enabled: true\nname: example'); return;
        }
        if (url.pathname === '/' || url.pathname === '/workspace-files/project/preview.html') {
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
        if (url.pathname === `/webtty/coding-sessions/${activeSession}/files`) {
            const query = url.searchParams.get('query') || '';
            const items = [{ kind: 'file', label: 'README.md', path: 'README.md' },
                { kind: 'folder', label: 'docs', path: 'docs' }, { kind: 'file', label: 'guide.md', path: 'docs/guide.md' }]
                .filter(row => row.path.toLowerCase().includes(query.toLowerCase()));
            res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, items })); return;
        }
        if (url.pathname === `/webtty/coding-sessions/${activeSession}/uploads`) {
            const chunks = []; for await (const chunk of req) chunks.push(chunk);
            const relativePath = decodeURIComponent(req.headers['x-relative-path']);
            uploads.push({ path: relativePath, bytes: Buffer.concat(chunks).toString() });
            assert.equal(req.headers['x-destination-path'], '');
            res.writeHead(201, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, relativePath, workspacePath: `project/${relativePath}` })); return;
        }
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
                assert.deepEqual(body, { action: 'launch', surface: 'webchat', dir: 'project', robot: 'default', codingAgent: 'vibe', resume: 'saved-native-id' });
                if (!running) { nativeLaunches += 1; running = true; activeSession = 'r'.repeat(32); }
                result.attach = attach;
            } else assert.equal(body.id, activeSession);
            if (body.action === 'chat-state') Object.assign(result, { messages: transcript, robot: 'default', robotName: 'My robot',
                title: sessionTitle, createdAt: Date.UTC(2026, 11, 9, 12, 9), codingAgent: 'vibe', busy, canControl,
                ...(termination ? { termination } : {}), link: savedLink, historyStatus: 'loaded', capabilities: { responseMode: 'streaming', commands: [{ name: 'model', nativeCommand: '/model', transport: 'terminal', persistence: 'agent-default' }] } });
            if (body.action === 'chat-model-state') {
                if (modelReadGate) await modelReadGate;
                modelStatusReads += 1;
                if (modelStatusReads > 1 && modelState === 'loading') modelState = 'ready';
                Object.assign(result, { modelState, current: modelState === 'ready' ? currentModel : null, effort: currentEffort });
            }
            if (body.action === 'chat-usage') {
                const gate = usageGates[usageReads++];
                if (gate) await gate;
                Object.assign(result, { usageState: 'ready', fetchedAt: Date.now(), limits: [
                { id: monthlyUsage ? 'month' : 'week', label: monthlyUsage ? 'Monthly Vibe allowance' : 'Weekly',
                    period: monthlyUsage ? 'monthly' : 'weekly', headerEligible: true,
                    remainingPercent: monthlyUsage ? 23.8 : 52, remaining: null, resetsAt: Date.now() + 86400000 },
                { id: 'short', label: '5 hours', period: 'other', headerEligible: true,
                    remainingPercent: 6, remaining: null, resetsAt: Date.now() + 3600000 },
            ] });
            }
            if (body.action === 'chat-login') {
                if (rejectLogin) {
                    res.writeHead(409, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, ...rejectLogin })); return;
                }
                Object.assign(result, { attach, terminalId: 'l'.repeat(32) });
            }
            if (body.action === 'chat-models') {
                if (rejectCatalog) {
                    res.writeHead(409, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, error: 'terminal_profile_unavailable' })); return;
                }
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
                currentEffort = body.effort ?? null; result.effort = currentEffort;
            }
            if (body.action === 'chat-send') {
                if (sendGate) await sendGate;
                if (rejectSend) { res.writeHead(503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false })); return; }
                const prompt = { id: String(transcript.length + 1), role: 'user', text: body.text };
                if (delayPromptObservation) delayedPrompt = prompt;
                else transcript.push(prompt);
                busy = true;
            }
            if (body.action === 'chat-interrupt') { busy = false; result.stoppedConfirmed = stopConfirmed; }
        } else if (!url.pathname.endsWith('/close-intents')) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(result));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome' });
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, timezoneId: 'Europe/Bucharest' });
    await context.route('https://preview.example.test/', route => route.fulfill({
        contentType: 'text/html', body: '<!doctype html><h1>Embedded preview loaded</h1>',
    }));
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    const origin = `http://127.0.0.1:${server.address().port}`;
    await page.goto(`${origin}/webtty/chat/#attach=${attach}&dir=project`);
    await page.locator('#cmd:not([disabled])').waitFor();
    assert.equal(await page.locator('#titleBar').textContent(), '9 decembrie 14:09');
    assert.equal(await page.locator('#titleBar').getAttribute('title'), '9 decembrie 14:09');
    sessionTitle = 'Review the project structure and explain all the changes required for the next release, including testing, compatibility and deployment instructions';
    await page.waitForFunction(title => document.getElementById('titleBar').textContent === title, sessionTitle);
    try {
        await page.locator('#cmd').fill('/status');
        await page.getByText('Loading usage limits…', { exact: true }).waitFor();
        modelState = 'ready';
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await page.waitForFunction(() => document.querySelector('#codingModelButton').textContent.includes('model-00'));
        const oldUsageResponse = page.waitForResponse(response => response.request().postDataJSON()?.action === 'chat-usage');
        releaseOldUsage();
        await oldUsageResponse;
        await page.waitForTimeout(100);
        releaseCurrentUsage();
        await page.locator('.wa-slash-menu').getByText('Weekly · 52% left', { exact: true }).waitFor({ timeout: 5000 });
        const statusRows = await page.locator('.wa-slash-menu-item').evaluateAll(nodes => nodes.map(node => ({
            color: getComputedStyle(node).color,
            primaryColor: getComputedStyle(document.querySelector('#titleBar')).color,
            spinner: getComputedStyle(node.querySelector('.wa-slash-menu-label'), '::before').animationName,
            cursor: getComputedStyle(node).cursor,
        })));
        assert.ok(statusRows.length >= 3);
        for (const row of statusRows) {
            assert.equal(row.color, row.primaryColor, 'informational rows stay readable even when selected');
            assert.equal(row.spinner, 'none', 'completed usage rows must not display loading spinners');
            assert.equal(row.cursor, 'default');
        }
        assert.ok(usageReads >= 2, 'model discovery invalidates the first usage request');
        if (process.env.WEBCHAT_STATUS_SCREENSHOT) await page.screenshot({ path: process.env.WEBCHAT_STATUS_SCREENSHOT });
        await page.locator('#cmd').press('Escape');
        await page.locator('#cmd').fill('');
    } finally { releaseOldUsage(); releaseCurrentUsage(); }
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
        const title = document.querySelector('#codingRobot').getBoundingClientRect();
        const actions = document.querySelector('#headerActions').getBoundingClientRect();
        return { titleX: title.x, actionsRight: actions.right, bubble: { x: b.x, width: b.width }, composer: { x: c.x, width: c.width, bottom: c.bottom }, background: getComputedStyle(bubble).backgroundColor };
    });
    assert.ok(bounds.bubble.width <= 862 && bounds.bubble.width > 700, JSON.stringify(bounds));
    assert.ok(Math.abs(bounds.composer.x - (1440 - bounds.composer.width) / 2) <= 2);
    assert.ok(bounds.composer.bottom <= 890 && bounds.composer.bottom > 830);
    assert.equal(bounds.background, 'rgba(0, 0, 0, 0)');
    assert.equal(bounds.titleX, 24, 'robot name starts at the viewport edge');
    assert.equal(bounds.actionsRight, 1416, 'header actions stay at the viewport edge');
    const addAlignment = await page.evaluate(() => {
        const button = document.querySelector('#attachmentBtn').getBoundingClientRect();
        const composer = document.querySelector('.wa-composer-main').getBoundingClientRect();
        return Math.abs(button.y + button.height / 2 - composer.y - composer.height / 2);
    });
    assert.ok(addAlignment < 1, `Add files button center differs by ${addAlignment}px`);
    assert.equal(await page.locator('#headerWorkdir').getAttribute('title'), 'Working folder: project');
    assert.equal(await page.locator('#codingRobot').textContent(), 'My robot');
    const headerLayout = await page.evaluate(() => {
        const nodes = ['codingRobot', 'codingAgent', 'titleBar', 'headerWorkdir', 'runtimeModel', 'codingUsageSummary', 'status'];
        const rects = nodes.map(id => {
            const node = document.getElementById(id);
            const marker = document.createElement('span');
            marker.style.cssText = 'display:inline-block;width:0;height:0;vertical-align:baseline';
            node.append(marker);
            const baseline = marker.getBoundingClientRect().top;
            marker.remove();
            const r = node.getBoundingClientRect();
            return { left: r.left, right: r.right, baseline };
        });
        const title = document.getElementById('titleBar');
        return { rects, clipped: title.scrollWidth > title.clientWidth, overflow: getComputedStyle(title).textOverflow,
            fullTitle: title.title === title.textContent,
            labelsFit: ['codingRobot', 'codingAgent', 'headerWorkdir'].every(id => {
                const node = document.getElementById(id); return node.scrollWidth <= node.clientWidth;
            }) };
    });
    if (process.env.WEBCHAT_SCREENSHOT) await page.screenshot({ path: process.env.WEBCHAT_SCREENSHOT });
    assert.ok(headerLayout.clipped && headerLayout.fullTitle, JSON.stringify(headerLayout));
    assert.equal(headerLayout.overflow, 'ellipsis');
    assert.ok(headerLayout.labelsFit, JSON.stringify(headerLayout));
    headerLayout.rects.forEach((rect, i, rows) => {
        if (i) assert.ok(rect.left >= rows[i - 1].right, JSON.stringify(headerLayout));
        assert.ok(Math.abs(rect.baseline - rows[0].baseline) < 1, JSON.stringify(headerLayout));
    });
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
    for (const [label, target] of [['project/', '/#file-exp/project'], ['preview.html', '/workspace-files/project/preview.html']]) {
        await page.getByRole('link', { name: label, exact: true }).click();
        await page.frameLocator('#sidePanel iframe').getByText('Workspace target loaded').waitFor();
        assert.equal(await page.locator('#sidePanel iframe').getAttribute('src'), `${origin}${target}`);
        if (label === 'preview.html') assert.equal(await page.locator('#sidePanel iframe').getAttribute('sandbox'), '');
        await page.locator('#sidePanelClose').click();
    }
    for (const label of ['README.md', 'notes.markdown']) {
        await page.getByRole('link', { name: label, exact: true }).click();
        await page.locator('#sidePanel').getByRole('heading', { name: 'Project guide' }).waitFor();
        assert.equal(await page.locator('#sidePanel strong').textContent(), 'rendered');
        assert.equal(await page.locator('#sidePanel iframe').count(), 0);
        await page.locator('#sidePanel').getByRole('link', { name: 'Configuration', exact: true }).click();
        await page.waitForFunction(() => document.querySelector('#sidePanel pre code')?.textContent.includes('"enabled": true'));
        assert.equal(await page.locator('#sidePanel img').count(), 0, 'JSON stays escaped text');
        assert.notEqual(await page.locator('#sidePanel pre').evaluate(node => getComputedStyle(node).backgroundColor), 'rgb(0, 0, 0)');
        await page.locator('#sidePanelClose').click();
    }
    for (const [label, contents] of [['config.json', '"enabled": true'], ['config.yaml', 'enabled: true']]) {
        await page.getByRole('link', { name: label, exact: true }).click();
        await page.waitForFunction(value => document.querySelector('#sidePanel pre code')?.textContent.includes(value), contents);
        assert.equal(await page.locator('#sidePanel iframe').count(), 0);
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
    const userActions = page.locator('.wa-message.out > .wa-context-menu');
    assert.equal(await page.locator('.wa-seen-icon').count(), 0);
    assert.equal(await userActions.locator('time').getAttribute('hidden'), '');
    transcript[0].timestamp = Date.now() - 120000;
    await page.waitForFunction(() => document.querySelector('.wa-message.out time')?.textContent === '2 minutes ago');
    await page.mouse.move(0, 0);
    assert.equal(await userActions.evaluate(menu => getComputedStyle(menu).visibility), 'hidden');
    await page.locator('.wa-message.out .wa-message-bubble').hover();
    assert.equal(await userActions.evaluate(menu => getComputedStyle(menu).visibility), 'visible');
    assert.equal(await userActions.locator('time').textContent(), '2 minutes ago');
    for (const action of ['Copy', 'Insert']) {
        const button = userActions.getByRole('button', { name: action, exact: true });
        assert.equal(await button.getAttribute('title'), action);
        assert.equal(await button.locator('svg').count(), 1);
        assert.equal(await button.textContent(), '');
    }
    assert.equal(await userActions.evaluate(menu => getComputedStyle(menu).position), 'static');
    assert.ok((await userActions.boundingBox()).y >= (await page.locator('.wa-message.out .wa-message-bubble').boundingBox()).y
        + (await page.locator('.wa-message.out .wa-message-bubble').boundingBox()).height);
    await page.locator('.wa-message.out .wa-message-bubble').hover();
    await page.locator('.wa-message.out').getByRole('button', { name: 'Insert', exact: true }).click();
    assert.equal(await page.locator('#cmd').inputValue(), 'Can you explain this project?');
    const modelButton = page.locator('#codingModelButton');
    await page.waitForFunction(() => document.querySelector('#codingModelButton').textContent.includes('model-00'));
    await page.locator('#codingUsageSummary:not([hidden])').waitFor();
    assert.match(await page.locator('#codingUsageSummary').textContent(), /52% left/);
    assert.ok(!(await page.locator('#codingUsageSummary').textContent()).includes('6%'));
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
    rejectCatalog = true;
    await modelButton.click();
    await page.locator('#codingModelPicker').getByText('Model controls are temporarily unavailable. Try again shortly.', { exact: true }).waitFor();
    assert.equal(await page.locator('#cmd').isDisabled(), false);
    assert.equal(await page.locator('#statusText').textContent(), 'Connected');
    await page.locator('#codingModelPicker input').press('Escape');
    rejectCatalog = false;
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
    monthlyUsage = true;
    await modelSearch.press('ArrowDown'); await modelSearch.press('Enter');
    await page.waitForFunction(() => document.getElementById('codingModelButton').textContent.includes('model-01'));
    assert.equal(await page.locator('.coding-chat-notice').isVisible(), false);
    assert.equal(await picker.isVisible(), false);
    assert.equal(await page.locator('#cmd').inputValue(), 'Can you explain this project?');
    assert.equal(currentModel, 'model-01');
    assert.ok((await modelButton.textContent()).includes('model-01'));
    assert.equal(calls.some(call => call.body.action === 'chat-send'), false);
    await page.locator('#codingUsageSummary').getByText(/Monthly: 23.8% left/).waitFor();
    await page.locator('#cmd').fill('/status');
    await page.locator('.wa-slash-menu').getByText('Monthly Vibe allowance · 23.8% left', { exact: true }).waitFor();
    await page.locator('#cmd').press('Escape');
    await page.locator('#cmd').fill('Can you explain this project?');
    const mutationsBeforeEffort = calls.filter(call => call.body?.action === 'chat-model-set').length;
    await modelButton.click();
    await modelSearch.fill('model-03');
    await modelOptions.filter({ hasText: 'model-03' }).click();
    await picker.getByRole('combobox', { name: 'Choose effort' }).waitFor();
    assert.equal(calls.filter(call => call.body?.action === 'chat-model-set').length, mutationsBeforeEffort);
    await picker.getByRole('button', { name: '← Models' }).click();
    await modelSearch.fill('model-03');
    await modelOptions.filter({ hasText: 'model-03' }).click();
    await modelOptions.filter({ hasText: /^high/ }).click();
    await page.waitForFunction(() => document.querySelector('#codingModelButton').textContent.includes('model-03 · high'));
    assert.equal(await page.locator('#cmd').inputValue(), 'Can you explain this project?');
    assert.equal(calls.filter(call => call.body?.action === 'chat-model-set').at(-1).body.effort, 'high');
    await page.locator('#cmd').fill('/model model-03');
    await page.locator('#send').click();
    await page.locator('.wa-slash-menu').getByText('/model model-03 Default effort', { exact: true }).waitFor();
    await page.locator('.wa-slash-menu').getByText('/model model-03 high', { exact: true }).click();
    assert.equal(await page.locator('#cmd').inputValue(), '/model model-03 high ');
    await page.locator('#cmd').press('Enter');
    await page.waitForFunction(() => document.querySelector('#cmd').value === '');
    await page.locator('#cmd').fill('/model model-03 ');
    await page.locator('.wa-slash-menu').getByText('/model model-03 Default effort', { exact: true }).click();
    await page.locator('#cmd').press('Enter');
    await page.waitForFunction(() => document.querySelector('#cmd').value === '');
    assert.equal(calls.filter(call => call.body?.action === 'chat-model-set').at(-1).body.effort, null);
    await page.locator('#cmd').fill('/model model-01');
    await page.locator('#send').click();
    await page.waitForFunction(() => document.querySelector('#codingModelButton').textContent.includes('model-01'));
    await page.locator('#cmd').fill('Can you explain this project?');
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
    let releaseModelRead;
    modelReadGate = new Promise(resolve => { releaseModelRead = resolve; });
    try {
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await page.locator('#codingModelButton[aria-busy="true"]').waitFor();
        assert.match(await modelButton.textContent(), /Loading model/);
        assert.ok(!(await modelButton.textContent()).includes('Model unavailable'));
        assert.equal(await modelButton.locator('.wa-loading-spinner').count(), 0);
        assert.equal(await modelButton.locator('span').last().isVisible(), true);
    } finally { modelReadGate = null; releaseModelRead(); }
    await page.locator('#codingModelButton[aria-busy="false"]').waitFor();
    assert.match(await modelButton.textContent(), /Model unavailable/);
    assert.equal(await modelButton.locator('.wa-loading-spinner').count(), 0);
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
    await page.waitForFunction(() => document.getElementById('codingModelButton').textContent.includes('model-64'));
    assert.equal(await page.locator('.coding-chat-notice').isVisible(), false);
    assert.equal(currentModel, 'model-64');
    assert.equal(await page.locator('#runtimeModel').textContent(), 'model-64');
    assert.equal(calls.some(call => call.body.action === 'chat-send'), false);
    let releaseSend;
    sendGate = new Promise(resolve => { releaseSend = resolve; });
    delayPromptObservation = true;
    const sentResponse = page.waitForResponse(response => response.request().postDataJSON()?.action === 'chat-send');
    try {
        await page.locator('#cmd').fill('Review the code'); await page.keyboard.press('Enter');
        const optimistic = page.locator('.wa-message.out').filter({ hasText: 'Review the code' });
        await optimistic.waitFor();
        assert.equal(await optimistic.count(), 1);
        assert.equal(transcript.length, beforeStatus, 'the prompt appears before the server acknowledges delivery');
        await page.locator('#typingIndicator.show').waitFor();
        assert.equal(await optimistic.evaluate(node => Boolean(node.compareDocumentPosition(document.getElementById('typingIndicator')) & Node.DOCUMENT_POSITION_FOLLOWING)), true);
        await page.waitForTimeout(1700);
        assert.equal(await page.locator('#typingIndicator').getAttribute('aria-hidden'), 'false', 'an older idle poll must not hide Thinking while send is pending');
        releaseSend(); await sentResponse;
        await page.waitForFunction(() => document.querySelector('.wa-message.out[data-delivery-state="sent"] .wa-message-bubble[data-full-text="Review the code"]'));
        assert.equal(await optimistic.count(), 1, 'accepted prompt remains visible while native observation is delayed');
        assert.doesNotMatch(await page.locator('.coding-chat-notice').textContent(), /Message sent to the terminal/);
        transcript.push(delayedPrompt);
        await page.locator(`[data-message-id="${delayedPrompt.id}"]`).waitFor();
        assert.equal(await optimistic.count(), 1, 'the native echo replaces the pending bubble without duplicating it');
    } finally { releaseSend(); sendGate = null; delayPromptObservation = false; }
    assert.equal(await modelButton.isDisabled(), true);
    await page.locator('#cancelBtn').click();
    await page.locator('#statusText').getByText('Stopping', { exact: true }).waitFor();
    assert.equal(calls.filter(call => call.body.action === 'chat-interrupt').length, 1);
    stopConfirmed = true; busy = true;
    await page.locator('#cancelBtn:visible').waitFor();
    await page.locator('#cancelBtn').click();
    await page.locator('#send:visible').waitFor();
    assert.equal(await page.locator('.coding-chat-notice').isVisible(), false);
    assert.equal(await page.locator('#typingIndicator').getAttribute('aria-hidden'), 'true');
    assert.equal(await page.locator('#typingIndicator').isVisible(), false, 'idle chats must not display Thinking');
    stopConfirmed = false;
    transcript.push({ id: 'empty-intermediate', role: 'assistant', text: '' });
    transcript.push({ id: 'whitespace-intermediate', role: 'assistant', text: ' \n\t' });
    transcript.push({ id: 'streamed', role: 'assistant', text: 'Partial response' });
    busy = true;
    await page.getByText('Partial response', { exact: true }).waitFor();
    assert.equal(await page.locator('[data-message-id="empty-intermediate"], [data-message-id="whitespace-intermediate"]').count(), 0,
        'empty native messages must not create bubbles, copy buttons or timestamps');
    assert.equal(await page.locator('#cancelBtn').isVisible(), true);
    transcript.at(-1).text = 'Partial response with more text';
    await page.getByText('Partial response with more text', { exact: true }).waitFor();
    assert.equal(await page.locator('[data-message-id="streamed"]').count(), 1);
    transcript.at(-1).text = '';
    await page.locator('[data-message-id="streamed"]').waitFor({ state: 'detached' });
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
    assert.equal(await page.locator('[data-message-id="empty-intermediate"], [data-message-id="whitespace-intermediate"]').count(), 0);
    assert.equal(await page.locator('[data-message-id="streamed"] [data-action="copy"]').count(), 1);
    assert.doesNotMatch(await page.locator('.coding-chat-notice').textContent(), /History shown here starts/);
    canControl = false;
    await page.getByText('Read-only session. Only its owner can send messages.').waitFor();
    assert.equal(await modelButton.isDisabled(), true);
    canControl = true;
    await page.locator('#codingModelButton:not([disabled])').waitFor();
    await page.locator('#cmd').fill('Read @REA');
    await menu.getByRole('option').filter({ hasText: 'README.md' }).click();
    assert.equal(await page.locator('#cmd').inputValue(), 'Read @README.md ');
    assert.equal(await page.locator('.wa-composer-mention').count(), 1);
    await page.getByRole('button', { name: 'Add files', exact: true }).click();
    assert.equal(await page.locator('#cameraActionBtn').isVisible(), false);
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: 'Upload files', exact: true }).click();
    await (await chooser).setFiles({ name: 'review notes.txt', mimeType: 'text/plain', buffer: Buffer.from('review input') });
    const folderRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'coding-chat-folder-'));
    t.after(() => fs.rm(folderRoot, { recursive: true, force: true }));
    await fs.mkdir(path.join(folderRoot, 'bundle', 'nested'), { recursive: true });
    await fs.writeFile(path.join(folderRoot, 'bundle', 'nested', 'example.txt'), 'folder input');
    await page.getByRole('button', { name: 'Add files', exact: true }).click();
    const folderChooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: 'Upload folder', exact: true }).click();
    await (await folderChooser).setFiles(path.join(folderRoot, 'bundle'));
    await page.locator('.wa-file-preview-item').nth(1).waitFor();
    if (process.env.WEBCHAT_UPLOAD_SCREENSHOT) await page.screenshot({ path: process.env.WEBCHAT_UPLOAD_SCREENSHOT });
    rejectSend = true;
    const messagesBeforeFailedUpload = await page.locator('.wa-message.out').count();
    await page.locator('#send').click();
    await page.getByText(/Check the terminal before sending again/).waitFor();
    assert.equal(await page.locator('.wa-message.out').count(), messagesBeforeFailedUpload, 'failed delivery removes the optimistic bubble');
    assert.equal(await page.locator('#cmd').inputValue(), 'Read @README.md ');
    assert.equal(await page.locator('.wa-file-preview-item').count(), 2);
    assert.deepEqual(uploads, [{ path: 'review notes.txt', bytes: 'review input' },
        { path: 'bundle/nested/example.txt', bytes: 'folder input' }]);
    rejectSend = false;
    await page.locator('#send').click();
    await page.waitForFunction(() => document.querySelectorAll('.wa-file-preview-item').length === 0);
    assert.equal(uploads.length, 2, 'retrying rejected chat input reuses confirmed uploads');
    const sentFiles = calls.filter(call => call.body.action === 'chat-send').at(-1).body.text;
    assert.ok(sentFiles.includes('"README.md"') && sentFiles.includes('"review notes.txt"') && sentFiles.includes('"bundle/nested/example.txt"'));
    busy = false;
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
        await page.getByRole('button', { name: 'Add files', exact: true }).click();
        const uploadMenu = await page.locator('#attachmentMenu').boundingBox();
        assert.ok(uploadMenu.x >= 0 && uploadMenu.x + uploadMenu.width <= width && uploadMenu.y >= 0, JSON.stringify(uploadMenu));
        if (width === 390 && process.env.WEBCHAT_UPLOAD_MOBILE_SCREENSHOT) await page.screenshot({ path: process.env.WEBCHAT_UPLOAD_MOBILE_SCREENSHOT });
        await page.locator('#cmd').press('Escape');
        assert.ok(mobile.title.right <= mobile.actions.left && mobile.folder.bottom < mobile.header.bottom, JSON.stringify(mobile));
        assert.ok(await page.locator('#statusText').isVisible());
        const mobileHeader = await page.evaluate(() => ['codingRobot', 'codingAgent', 'titleBar', 'headerWorkdir',
            'runtimeModel', 'codingUsageSummary', 'status'].map(id => {
            const { left, right, bottom } = document.getElementById(id).getBoundingClientRect();
            return { id, left, right, bottom };
        }));
        for (const rect of mobileHeader) assert.ok(rect.left >= 0 && rect.right <= width && rect.bottom < mobile.header.bottom, JSON.stringify(rect));
        assert.equal(await page.locator('#settingsActionSlot #sessionsBtn').count(), width <= 640 ? 1 : 0);
        await modelButton.click();
        await modelOptions.filter({ hasText: 'model-23' }).waitFor();
        if (width === 390 && process.env.WEBCHAT_PICKER_MOBILE_SCREENSHOT) {
            await page.screenshot({ path: process.env.WEBCHAT_PICKER_MOBILE_SCREENSHOT });
        }
        const pickerBounds = await picker.boundingBox();
        assert.ok(pickerBounds.x >= 0 && pickerBounds.x + pickerBounds.width <= width
            && pickerBounds.y >= 0 && pickerBounds.y + pickerBounds.height <= mobile.composer.top, JSON.stringify(pickerBounds));
        await modelOptions.filter({ hasText: 'model-03' }).click();
        const effortSearch = picker.getByRole('combobox', { name: 'Choose effort' });
        await effortSearch.waitFor();
        const effortBounds = await picker.boundingBox();
        assert.ok(effortBounds.x >= 0 && effortBounds.x + effortBounds.width <= width
            && effortBounds.y >= 0 && effortBounds.y + effortBounds.height <= mobile.composer.top, JSON.stringify(effortBounds));
        const modelBounds = await modelButton.boundingBox();
        assert.ok(modelBounds.x >= mobile.composer.left && modelBounds.x + modelBounds.width <= mobile.composer.right);
        if (width <= 640) {
            const headerAlignment = await page.evaluate(() => {
                const info = document.querySelector('.wa-header-info').getBoundingClientRect();
                const menu = document.getElementById('settingsBtn').getBoundingClientRect();
                return Math.abs(info.y + info.height / 2 - menu.y - menu.height / 2);
            });
            assert.ok(headerAlignment < 1, `Mobile header menu center differs by ${headerAlignment}px`);
            const inputBounds = await page.locator('#cmd').boundingBox();
            assert.ok(modelBounds.y >= inputBounds.y + inputBounds.height);
            const addBounds = await page.locator('#attachmentBtn').boundingBox();
            const sendBounds = await page.locator('#send').boundingBox();
            assert.ok(addBounds.y >= inputBounds.y + inputBounds.height);
            assert.ok(modelBounds.x >= addBounds.x + addBounds.width && sendBounds.x - modelBounds.x - modelBounds.width <= 8);
            const rows = await page.evaluate(() => {
                const bounds = id => {
                    const r = document.getElementById(id).getBoundingClientRect();
                    return { top: r.top, bottom: r.bottom };
                };
                return { folder: bounds('headerWorkdir'), model: bounds('runtimeModel'), usage: bounds('codingUsageSummary'), status: bounds('status') };
            });
            assert.ok(Math.abs(rows.folder.top - rows.model.top) < 3, JSON.stringify(rows));
            assert.ok(Math.abs(rows.usage.top - rows.status.top) < 3 && rows.usage.top > rows.folder.bottom, JSON.stringify(rows));
        }
        await effortSearch.press('Escape');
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
    await reopened.locator('#statusText').getByText('Closing', { exact: true }).waitFor();
    assert.equal(await reopened.locator('#typingIndicator').isVisible(), false);
    assert.equal(await reopened.locator('#cmd').isDisabled(), true);
    termination = { reason: 'timer_no_work', closure: 'proven' };
    await reopened.locator('#statusText').getByText('Completed', { exact: true }).waitFor();
    assert.equal(await reopened.locator('.coding-chat-notice').isVisible(), false);
    assert.equal(await reopened.locator('#typingIndicator').isVisible(), false, 'closed chats must not display Thinking');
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
