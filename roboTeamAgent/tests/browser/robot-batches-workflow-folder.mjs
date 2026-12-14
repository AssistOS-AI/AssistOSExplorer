// Actual dashboard assets with delayed, deterministic API fixtures; no robot execution.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '../../../tests/smoke/node_modules/playwright/index.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const output = path.join(root, '.ploinky/test-artifacts/robot-batches-workflow-folder');
await fs.mkdir(output, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.ROBOTEAM_CHROME || undefined, headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [], requests = [], launches = [], folderRequests = [];
page.on('pageerror', error => errors.push(error.message));
let releaseSecond, failLastBatch = true, failLaunch = true;
const second = new Promise(resolve => { releaseSecond = resolve; });
const robots = Array.from({ length: 23 }, (_, index) => ({
    id: `robot-${index + 1}`, name: `Robot ${index + 1}`, run: { state: 'stopped' },
    codingAgent: 'opencode', codingAgents: ['opencode'], codingModel: 'test-model',
    codingAgentLogins: { opencode: true }, skillsets: [], repositories: [], skillRepositories: [],
}));
const workflow = { id: 'report', name: 'Daily report', description: 'Prepare a report in the chosen project.', tasks: [{}], edges: [] };
await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url()), pathname = url.pathname.replace(/^\/rt\//, '');
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/auth/token') return json({ browserMutation: { csrfToken: 'fixture-only', routeKey: 'roboTeamAgent' } });
    if (pathname === 'config.js') return route.fulfill({ contentType: 'text/javascript', body: 'globalThis.ROBOTEAM_CONFIG={publicBasePath:"/rt/",routeKey:"roboTeamAgent"};' });
    if (pathname === 'api/robots') {
        const offset = Number(url.searchParams.get('offset'));
        assert.equal(url.searchParams.get('limit'), '10'); requests.push(offset);
        if (offset === 10) await second;
        if (offset === 20 && failLastBatch) { failLastBatch = false; return json({ error: 'Temporary robot status failure' }, 503); }
        return json({ ok: true, canAdmin: true, robots: robots.slice(offset, offset + 10), total: 23, nextOffset: offset + 10 < 23 ? offset + 10 : null });
    }
    if (pathname === 'api/roboflow/workflows') return json({ workflows: [workflow] });
    if (pathname === 'api/roboflow/schedule-folders') {
        const key = url.searchParams.get('path') || ''; folderRequests.push(key);
        return json({ path: key, folder: '/workspace' + (key ? '/' + key : ''), defaultFolder: '/workspace/workflow-runs',
            folders: key === '' ? [{ name: 'Reports', path: 'Reports' }, { name: 'workflow-runs', path: 'workflow-runs' }]
                : key === 'Reports' ? [{ name: 'Weekly', path: 'Reports/Weekly' }] : [] });
    }
    if (pathname === 'api/roboflow/flows' && request.method() === 'POST') {
        launches.push(request.postDataJSON());
        if (failLaunch) { failLaunch = false; return json({ error: 'Selected folder is temporarily unavailable' }, 400); }
        return json({ flow: { id: 'folder-run' } });
    }
    if (pathname.startsWith('api/')) return json({ ok: true, workflows: [], schedules: [], proxies: {}, diagnostics: [] });
    if (pathname === 'flows') return route.fulfill({ contentType: 'text/html', body: '<h1>Workflow execution</h1>' });
    const name = pathname || 'index.html';
    try {
        const body = await fs.readFile(path.join(root, 'roboTeamAgent/public', name));
        const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.woff2': 'font/woff2' };
        return route.fulfill({ body, contentType: types[path.extname(name)] || 'application/octet-stream' });
    } catch { return route.fulfill({ status: 404, body: 'not found' }); }
});
try {
    await page.goto('http://roboteam.test/rt/');
    await page.waitForSelector('html[data-roboteam-ready="true"]');
    assert.equal(await page.locator('#robotsList .robot-card').count(), 10);
    assert.equal(await page.locator('#robotsLoading').isVisible(), true);
    assert.deepEqual(requests, [0, 10]);
    await page.locator('[data-robot-id="robot-1"]').evaluate(card => { card.retainedForTest = true; });
    await page.locator('#robotsLoading').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(output, 'first-batch-loader.png') });
    releaseSecond();
    await page.waitForSelector('#robotsRetry:visible');
    assert.equal(await page.locator('#robotsList .robot-card').count(), 20);
    assert.equal(await page.locator('[data-robot-id="robot-1"]').evaluate(card => card.retainedForTest), true);
    await page.locator('#robotSearch').fill('Robot 23');
    await page.locator('#robotsRetry').click();
    await page.waitForSelector('[data-robot-id="robot-23"]');
    assert.equal(await page.locator('#robotsList .robot-card').count(), 1);
    assert.equal(await page.locator('#robotsLoading').isVisible(), false);
    assert.deepEqual(requests, [0, 10, 20, 20]);
    await page.locator('#robotFilterClear').click();
    assert.equal(await page.locator('#robotsList .robot-card').count(), 23);

    await page.locator('#workflowTypesTab').click();
    const open = async () => {
        await page.locator('#workflowsList .manage-toggle').click();
        await page.locator('.workflow-run-folder').click();
        await page.waitForFunction(() => document.querySelector('#runFolderUse').disabled === false);
    };
    await open();
    assert.deepEqual(folderRequests, ['']);
    assert.equal(await page.locator('#runFolderDialog').isVisible(), true);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.activeElement === document.querySelector('#workflowsList .manage-toggle'));
    assert.equal(launches.length, 0);
    assert.equal(await page.locator('#workflowsList .manage-toggle').evaluate(button => document.activeElement === button), true);
    await open();
    await page.getByRole('button', { name: 'Open folder Reports', exact: true }).click();
    await page.getByRole('button', { name: 'Open folder Weekly', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#runFolderBreadcrumbs').textContent.includes('Weekly'));
    await page.screenshot({ path: path.join(output, 'run-folder-desktop.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: path.join(output, 'run-folder-mobile.png') });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.locator('#runFolderUse').click();
    await page.waitForFunction(() => document.querySelector('#runFolderMessage').textContent.includes('temporarily unavailable'));
    assert.equal(await page.locator('#runFolderDialog').isVisible(), true);
    assert.equal(await page.locator('#runFolderUse').isDisabled(), false);
    await page.locator('#runFolderUse').click();
    await page.waitForURL(url => url.pathname === '/rt/flows' && url.searchParams.get('flowId') === 'folder-run');
    assert.deepEqual(launches, Array(2).fill({ workflowTypeId: 'report', folder: '/workspace/Reports/Weekly' }));
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: 'passed', assertions: ['first batch readiness', 'sequential batches of ten', 'retained cards', 'retry', 'filters across batches', 'folder navigation', 'cancel', 'launch failure and retry', 'selected cwd', 'mobile layout'], screenshots: output }));
} finally { await browser.close(); }
