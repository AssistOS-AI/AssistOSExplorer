// Real dashboard assets with delayed API fixtures; no inference or live robot mutations.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '../../../tests/smoke/node_modules/playwright/index.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const output = path.join(root, '.ploinky/test-artifacts/robot-workflow-filter');
await fs.mkdir(output, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.ROBOTEAM_CHROME || undefined, headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on('pageerror', error => errors.push(error.message));
let releaseSecond, failWorkflows = true;
const second = new Promise(resolve => { releaseSecond = resolve; });
const robots = Array.from({ length: 23 }, (_, index) => ({
    id: `robot-${index + 1}`, name: `Robot ${index + 1}`, run: { state: 'stopped' },
    codingAgent: 'opencode', codingAgents: ['opencode'], codingModel: 'test-model',
    codingAgentLogins: { opencode: true }, skillsets: [], repositories: [], skillRepositories: [],
}));
const workflows = [
    { id: 'report', name: 'Daily report', compatibleRobotIds: ['robot-2', 'robot-12', 'robot-23'] },
    { id: 'audit', name: 'Audit workflow', compatibleRobotIds: ['robot-3', 'robot-21'] },
    { id: 'empty', name: 'No matching robots', compatibleRobotIds: [] },
    { id: 'escaped', name: '<img src=x onerror=alert(1)>', compatibleRobotIds: [] },
].map(item => ({ ...item, tasks: [{}], edges: [] }));
await page.route('**/*', async route => {
    const url = new URL(route.request().url()), pathname = url.pathname.replace(/^\/rt\//u, '');
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/auth/token') return json({ browserMutation: { csrfToken: 'fixture-only', routeKey: 'roboTeamAgent' } });
    if (pathname === 'config.js') return route.fulfill({ contentType: 'text/javascript', body: 'globalThis.ROBOTEAM_CONFIG={publicBasePath:"/rt/",routeKey:"roboTeamAgent"};' });
    if (pathname === 'api/robots') {
        const offset = Number(url.searchParams.get('offset'));
        assert.equal(url.searchParams.get('limit'), '10');
        if (offset === 10) await second;
        return json({ ok: true, canAdmin: true, robots: robots.slice(offset, offset + 10), total: 23,
            nextOffset: offset + 10 < 23 ? offset + 10 : null });
    }
    if (pathname === 'api/roboflow/workflows') {
        if (failWorkflows) { failWorkflows = false; return json({ error: 'Temporary catalog failure' }, 503); }
        return json({ workflows });
    }
    if (pathname.startsWith('api/')) return json({ ok: true, workflows: [], schedules: [], proxies: {}, diagnostics: [] });
    const name = pathname || 'index.html';
    try {
        const body = await fs.readFile(path.join(root, 'roboTeamAgent/public', name));
        const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.woff2': 'font/woff2' };
        return route.fulfill({ body, contentType: types[path.extname(name)] || 'application/octet-stream' });
    } catch { return route.fulfill({ status: 404, body: 'not found' }); }
});
const cards = () => page.locator('#robotsList .robot-card').evaluateAll(nodes => nodes.map(node => node.dataset.robotId));
const open = () => page.locator('#robotWorkflowFilterTrigger').click();
const choose = async name => {
    await open();
    await page.getByRole('option', { name, exact: true }).click();
};
try {
    await page.goto('http://roboteam.test/rt/?workflow=report');
    await page.waitForSelector('html[data-roboteam-ready="true"]');
    await page.getByRole('heading', { name: 'Could not load workflow compatibility' }).waitFor();
    assert.deepEqual(await cards(), []);
    await open();
    await page.getByRole('button', { name: 'Retry loading workflows' }).click();
    await page.waitForSelector('[data-robot-id="robot-2"]');
    assert.deepEqual(await cards(), ['robot-2']);
    await page.locator('#robotWorkflowSearch').press('Escape');
    assert.equal(await page.locator('#robotWorkflowFilterTrigger').evaluate(node => node === document.activeElement), true);
    releaseSecond();
    await page.waitForSelector('[data-robot-id="robot-23"]');
    assert.deepEqual(await cards(), ['robot-2', 'robot-12', 'robot-23']);
    await page.screenshot({ path: path.join(output, 'filtered-robots.png') });

    await open();
    await page.locator('#robotWorkflowSearch').fill('AuDiT');
    assert.deepEqual(await page.locator('#robotWorkflowOptions [role="option"]').allTextContents(), ['All workflows', 'Audit workflow']);
    await page.screenshot({ path: path.join(output, 'search-workflow.png') });
    await page.locator('#robotWorkflowSearch').press('ArrowDown');
    await page.locator('#robotWorkflowSearch').press('ArrowDown');
    await page.locator('#robotWorkflowSearch').press('Enter');
    assert.deepEqual(await cards(), ['robot-3', 'robot-21']);
    assert.equal(new URL(page.url()).searchParams.get('workflow'), 'audit');
    await page.locator('#robotSearch').fill('Robot 21');
    assert.deepEqual(await cards(), ['robot-21']);
    await page.reload();
    await page.waitForSelector('[data-robot-id="robot-21"]');
    assert.deepEqual(await cards(), ['robot-21']);
    assert.equal(await page.locator('#robotWorkflowFilterValue').textContent(), 'Audit workflow');
    await page.locator('#robotFilterClear').click();
    assert.equal((await cards()).length, 23);
    assert.equal(new URL(page.url()).searchParams.has('workflow'), false);

    await choose('No matching robots');
    assert.deepEqual(await cards(), []);
    await page.getByRole('heading', { name: 'No robots match these filters' }).waitFor();
    await choose('All workflows');
    await open();
    await page.locator('#robotWorkflowSearch').fill('does not exist');
    assert.equal(await page.locator('.workflow-filter-message').textContent(), 'No workflows match your search.');
    await page.locator('#robotWorkflowSearch').fill('<img');
    assert.equal(await page.locator('#robotWorkflowOptions img').count(), 0);
    await page.locator('#robotSearch').click();
    assert.equal(await page.locator('.workflow-filter-popup').isVisible(), false);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => { localStorage.setItem('assistosExplorerTheme', 'dark'); window.dispatchEvent(new Event('focus')); });
    await open();
    const bounds = await page.locator('.workflow-filter-popup').boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 390, 'mobile popup stays inside the viewport');
    await page.screenshot({ path: path.join(output, 'mobile-dark-selector.png') });
    assert.deepEqual(errors, []);
    console.log(`Workflow filter browser checks passed. Screenshots: ${output}`);
} finally { releaseSecond(); await browser.close(); }
