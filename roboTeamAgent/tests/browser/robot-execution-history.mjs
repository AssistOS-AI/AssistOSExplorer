// Provider-free browser regression: actual dashboard assets with simulated API responses.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '../../../tests/smoke/node_modules/playwright/index.mjs';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const output = path.join(root, '.ploinky/test-artifacts/robot-execution-history');
await fs.mkdir(output, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.ROBOT_HISTORY_CHROME || undefined, headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1450, height: 1000 } });
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const seen = new Set(), receipts = [];
let rejectReceipt = false, rejectHistoryPage = false;
const historyRequests = [];
const flow = { id: 'flow_' + 'a'.repeat(24), name: 'Collect campaign posts', phaseName: 'Find relevant posts' };
const entries = [
    { taskId: 'done-task', occurredAt: '2026-12-04T10:30:00Z', state: 'completed', workflow: { ...flow, name: 'Publish daily report' }, agent: 'opencode' },
    { taskId: 'bad-one', occurredAt: '2026-12-04T10:20:00Z', state: 'failed', workflow: flow, agent: 'codex', category: 'credits', message: 'ALA execution failed: Usage limit reached. Insufficient funds.', replacement: { robotName: 'promoScout', robotId: 'promo-scout' } },
    { taskId: 'bad-two', occurredAt: '2026-12-04T09:10:00Z', state: 'failed', workflow: { ...flow, name: 'Verify matching posts' }, agent: 'claude', category: 'authentication', message: 'Invalid API key. Please sign in again.', replacementStatus: 'none' },
    { taskId: 'business-task', occurredAt: '2026-12-04T08:30:00Z', state: 'failed', workflow: { ...flow, name: '<img src=x onerror=alert(1)>' }, message: '<script>window.injected=true</script> Could not complete the task.' },
];
const summary = () => ({ total: entries.length, unseenCount: entries.filter(entry => entry.category && !seen.has(entry.taskId)).length });
await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url()), pathname = url.pathname.replace(/^\/rt\//, '');
    const json = body => route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/auth/token') return json({ browserMutation: { csrfToken: 'fixture-only', routeKey: 'roboTeamAgent' } });
    if (pathname === 'config.js') return route.fulfill({ contentType: 'text/javascript', body: 'globalThis.ROBOTEAM_CONFIG={publicBasePath:"/rt/",routeKey:"roboTeamAgent"};' });
    if (pathname === 'api/robots') return json({ ok: true, canAdmin: true, robots: [
        { id: 'robot-one', name: 'default', run: { state: 'stopped' }, codingAgent: 'opencode', codingModel: 'zai-coding-plan/glm-5.3', codingAgents: ['codex', 'opencode'], skillsets: [], repositories: [], skillRepositories: [], executionHistory: summary() },
        { id: 'robot-two', name: 'promoScout', run: { state: 'stopped' }, codingAgent: 'opencode', codingModel: 'openai/gpt-6.1-terra', codingAgents: ['opencode'], skillsets: [], repositories: [], skillRepositories: [], executionHistory: { total: 0, unseenCount: 0 } },
    ] });
    if (pathname === 'api/robots/robot-one/execution-history') {
        const query = (url.searchParams.get('q') || '').toLowerCase();
        const filtered = entries.filter(entry => !query || entry.workflow?.name.toLowerCase().includes(query));
        const offset = Number(url.searchParams.get('cursor') || 0);
        historyRequests.push({ query, offset });
        if (offset) {
            await new Promise(resolve => setTimeout(resolve, 150));
            if (rejectHistoryPage) {
                rejectHistoryPage = false;
                return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Page temporarily unavailable"}' });
            }
        }
        return json({ ...summary(), entries: filtered.slice(offset, offset + 10).map(entry => ({ ...entry, unseen: Boolean(entry.category) && !seen.has(entry.taskId) })),
            nextCursor: filtered.length > offset + 10 ? String(offset + 10) : null });
    }
    if (pathname === 'api/robots/robot-one/execution-history/seen') {
        const body = request.postDataJSON(); receipts.push(body.taskIds);
        if (rejectReceipt) { rejectReceipt = false; return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"fixture failure"}' }); }
        for (const id of body.taskIds) seen.add(id);
        return json(summary());
    }
    if (pathname.startsWith('api/')) return json({ ok: true, workflows: [], schedules: [], proxies: [], useProxy: false, diagnostics: [] });
    if (pathname === 'flows') return route.fulfill({ contentType: 'text/html', body: '<h1>Workflow execution fixture</h1>' });
    try {
        const name = !pathname ? 'index.html' : pathname;
        const body = await fs.readFile(path.join(root, 'roboTeamAgent/public', name));
        const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.woff2': 'font/woff2' };
        return route.fulfill({ body, contentType: types[path.extname(name)] || 'application/octet-stream' });
    } catch { return route.fulfill({ status: 404, body: 'not found' }); }
});
const open = async () => {
    await page.locator('#history-toggle-robot-one').click();
    await page.locator('.robot-execution-history').first().click();
    await page.waitForFunction(count => document.querySelectorAll('.robot-history-entry').length === count, Math.min(10, entries.length), {timeout: 5000}).catch(async error => { console.log('DIALOG', await page.locator('#robotExecutionHistoryDialog').innerText(), 'ERRORS', errors); throw error; });
};
try {
    await page.goto('http://roboteam.test/rt/');
    await page.waitForSelector('html[data-roboteam-ready="true"]');
    assert.equal(await page.locator('.robot-ala-failures:visible').count(), 1);
    await page.screenshot({ path: path.join(output, 'dashboard.png'), fullPage: true });
    await open();
    assert.equal(receipts.length, 0, 'opening history must not acknowledge errors');
    assert.equal(await page.locator('.history-unseen').count(), 2);
    assert.match(await page.locator('#robotExecutionHistoryList').innerText(), /Replaced by promoScout/);
    assert.equal(await page.locator('#robotExecutionHistoryList img, #robotExecutionHistoryList script').count(), 0);
    const link = page.locator('.robot-history-entry a').first();
    assert.equal(await link.getAttribute('href'), 'http://roboteam.test/rt/flows?flowId=' + flow.id);
    await page.screenshot({ path: path.join(output, 'history-desktop.png'), fullPage: true });
    await page.locator('[data-task-id="bad-one"]').hover();
    await page.waitForFunction(() => document.querySelectorAll('.history-unseen').length === 1);
    assert.equal(await page.locator('#ala-failures-robot-one').isVisible(), true);
    await page.keyboard.press('Escape');
    await page.reload();
    await page.waitForSelector('html[data-roboteam-ready="true"]');
    await open();
    assert.equal(await page.locator('.history-unseen').count(), 1, 'viewed status survives refresh');
    rejectReceipt = true;
    await page.locator('[data-task-id="bad-two"]').hover();
    await page.waitForFunction(() => document.querySelector('#robotExecutionHistoryStatus').textContent.includes('Could not save'));
    assert.equal(await page.locator('.history-unseen').count(), 1, 'failed acknowledgment must not hide error');
    await page.locator('#robotExecutionHistoryClose').hover();
    await page.locator('[data-task-id="bad-two"]').focus();
    await page.waitForFunction(() => document.querySelectorAll('.history-unseen').length === 0);
    assert.equal(await page.locator('#ala-failures-robot-one').isVisible(), false);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.activeElement.id === 'history-toggle-robot-one', null, {timeout: 2000});
    await page.reload();
    await page.waitForSelector('html[data-roboteam-ready="true"]');
    assert.equal(await page.locator('#ala-failures-robot-one').isVisible(), false);
    await page.setViewportSize({ width: 390, height: 844 });
    await open();
    const size = await page.locator('#robotExecutionHistoryDialog').evaluate(node => ({ width: node.getBoundingClientRect().width, scroll: node.scrollWidth, client: node.clientWidth }));
    assert.ok(size.width <= 390 && size.scroll <= size.client + 1, JSON.stringify(size));
    await page.screenshot({ path: path.join(output, 'history-mobile.png'), fullPage: true });
    const search = page.locator('#robotExecutionHistorySearch');
    await search.fill('PUBLISH');
    await page.waitForFunction(() => document.querySelectorAll('.robot-history-entry').length === 1);
    assert.match(await page.locator('#robotExecutionHistoryList').innerText(), /Publish daily report/);
    assert.equal(await page.locator('#robotExecutionHistoryStatus').innerText(), '4 executions');
    await search.fill('not present');
    await page.waitForSelector('#robotExecutionHistoryEmpty:visible');
    await search.fill('');
    await page.waitForFunction(() => document.querySelectorAll('.robot-history-entry').length === 4);
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1450, height: 800 });
    await page.addStyleTag({ content: 'body { min-height: 4000px; }' });
    for (let index = 0; index < 65; index++) entries.push({ ...entries[0], taskId: `extra-${index}`, workflow: { ...flow, name: `Archived workflow ${index}` } });
    await open();
    const position = await page.evaluate(() => window.scrollY);
    const scroller = page.locator('.robot-history-scroll');
    assert.equal(await scroller.evaluate(node => node.scrollHeight > node.clientHeight), true);
    await scroller.hover();
    await page.mouse.wheel(0, 100);
    await page.waitForFunction(() => document.querySelector('.robot-history-scroll').scrollTop > 0);
    assert.equal(await page.evaluate(() => window.scrollY), position);
    const beforePage = historyRequests.length;
    await scroller.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await page.waitForSelector('#robotExecutionHistoryLoading:visible');
    await page.mouse.wheel(0, 100);
    await page.waitForFunction(() => document.querySelectorAll('.robot-history-entry').length === 20);
    assert.equal(historyRequests.length, beforePage + 1, 'one request per page while loading');
    assert.equal(await page.evaluate(() => window.scrollY), position, 'scroll must not chain at the end of the list');
    rejectHistoryPage = true;
    await scroller.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await page.waitForSelector('#robotExecutionHistoryMore:visible');
    assert.equal(await page.locator('.robot-history-entry').count(), 20, 'a page error preserves existing entries');
    await page.locator('#robotExecutionHistoryMore').click();
    await page.waitForFunction(() => document.querySelectorAll('.robot-history-entry').length === 30);
    assert.equal(await page.locator('#robotExecutionHistoryMore').isVisible(), false);
    // Search must find an execution that has never been fetched into the dialog.
    await search.fill('Archived workflow 64');
    await page.waitForFunction(() => document.querySelectorAll('.robot-history-entry').length === 1);
    assert.match(await page.locator('#robotExecutionHistoryList').innerText(), /Archived workflow 64/);
    assert.equal(await page.locator('#robotExecutionHistoryStatus').innerText(), '69 executions');
    await page.screenshot({ path: path.join(output, 'history-search.png'), fullPage: false });
    await search.fill('Archived workflow');
    await page.waitForFunction(() => document.querySelectorAll('.robot-history-entry').length === 10);
    for (const count of [20, 30, 40, 50, 60, 65]) {
        await scroller.evaluate(node => { node.scrollTop = node.scrollHeight; });
        await page.waitForFunction(expected => document.querySelectorAll('.robot-history-entry').length === expected, count);
    }
    assert.equal(new Set(await page.locator('.robot-history-entry').evaluateAll(nodes => nodes.map(node => node.dataset.taskId))).size, 65);
    assert.ok(historyRequests.filter(item => item.offset && item.query).every(item => item.query === 'archived workflow'));
    const requestsAtEnd = historyRequests.length;
    await scroller.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await page.mouse.wheel(0, 500);
    await page.waitForTimeout(250);
    assert.equal(historyRequests.length, requestsAtEnd, 'no more requests after the last page');

    await page.locator('#robotExecutionHistoryClose').click();
    await page.waitForFunction(() => !document.querySelector('#robotExecutionHistoryDialog').open);
    await page.mouse.move(1400, 700);
    await page.mouse.wheel(0, 500);
    await page.waitForFunction(previous => window.scrollY > previous, position);
    await open();
    await page.locator('.robot-history-entry a').first().click();
    await page.waitForURL('**/flows?flowId=' + flow.id);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: 'passed', assertions: ['menu', 'unread indicator', 'hover receipts', 'per-error acknowledgement', 'keyboard', 'failed receipt retry', 'refresh', 'escaping', 'workflow link', 'mobile', 'scroll containment', 'background scroll restored', 'workflow search', '10-item infinite scroll', 'page failure retry', 'search beyond loaded pages'], screenshots: output }));
} finally { await browser.close(); }
