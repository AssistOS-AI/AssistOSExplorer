import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const { chromium } = createRequire(path.join(root, 'tests/smoke/package.json'))('playwright');

test('closing a folder menu lets its delayed readiness response finish without publishing', async () => {
    const source = fs.readFileSync(path.join(root, 'explorer/services/infrastructure/codingSessionsReadiness.js'), 'utf8');
    const actions = fs.readFileSync(path.join(root, 'explorer/web-components/pages/file-exp/file-exp-fs-actions.js'), 'utf8');
    const start = actions.indexOf('        closeActionMenu(shouldInvalidate = true) {');
    const end = actions.indexOf('\n        openActionMenu(', start);
    assert.ok(start >= 0 && end > start);
    const html = `<button id="open">Open</button><button id="close">Delete</button><script type="module">
        import { createCodingSessionsReadinessMonitor } from '/readiness.js';
        window.changes = []; const monitor = createCodingSessionsReadinessMonitor();
        const host = {state: {openMenuPath: null}, element: document.body, clearOpenActionMenuTracking() {},
            setOpenMenuPath(value) { this.state.openMenuPath = value; }, invalidate() {}, ${actions.slice(start, end)}};
        document.querySelector('#open').onclick = () => { host.state.openMenuPath = '/fixture'; host.stopCodingReadiness = monitor.watch(value => window.changes.push(value)); };
        document.querySelector('#close').onclick = () => host.closeActionMenu(false);
        window.loaded = true;
    </script>`;
    let release;
    const server = http.createServer((req, res) => {
        if (req.url === '/readiness.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(source); }
        else if (req.url === '/webtty/coding-sessions/readiness') { release = () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, ready: true })); }; }
        else { res.writeHead(200, { 'content-type': 'text/html' }); res.end(html); }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    let browser;
    try {
        browser = await chromium.launch({ headless: true });
        const page = await browser.newPage();
        const network = [];
        page.on('requestfinished', req => { if (req.url().endsWith('/readiness')) network.push('finished'); });
        page.on('requestfailed', req => { if (req.url().endsWith('/readiness')) network.push('failed'); });
        await page.goto(`http://127.0.0.1:${server.address().port}/`);
        await page.waitForFunction(() => window.loaded);
        const request = page.waitForRequest(req => req.url().endsWith('/readiness'));
        await page.locator('#open').click(); await request;
        await page.locator('#close').click();
        const finished = page.waitForEvent('requestfinished', { predicate: req => req.url().endsWith('/readiness') });
        release(); await finished;
        assert.deepEqual(network, ['finished']);
        assert.deepEqual(await page.evaluate(() => window.changes), []);
    } finally {
        await browser?.close();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});
