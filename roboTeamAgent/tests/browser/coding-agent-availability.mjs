// Use the real dialog with a controlled robot lifecycle. No deployment or provider is needed.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from '../../../tests/smoke/node_modules/playwright/index.mjs';

const browser = await chromium.launch({ executablePath: process.env.CHROME_EXE || undefined });
try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
        const name = new URL(route.request().url()).pathname.slice(1);
        if (!name) return route.fulfill({ contentType: 'text/html', body: '<body></body>' });
        if (!['skills-dialog.js', 'robot-controls.js', 'terminal.js'].includes(name)) return route.abort();
        const body = await readFile(new URL('../../public/' + name, import.meta.url));
        return route.fulfill({ contentType: 'text/javascript', body });
    });
    await page.goto('http://roboteam.test/');
    await page.evaluate(async () => {
        const { openCodingAgentsDialog } = await import('/skills-dialog.js');
        const robot = { id: 'robot-one', name: 'Example', codingAgents: ['codex'],
            run: { state: 'stopped', task: { state: 'running' } } };
        window.activity = { blockedBy: null, checks: 0, catalogs: 0, saves: 0 };
        const api = async (path, options = {}) => {
            const state = window.activity;
            if (options.method === 'PATCH') {
                state.saves++;
                if (state.conflict) throw Object.assign(new Error('Busy'), { status: 409 });
                return { ok: true };
            }
            if (path === 'api/robots/robot-one/coding-agents?view=status') {
                state.checks++;
                if (state.offline) throw new Error('Offline');
                return { ok: true, blockedBy: state.blockedBy };
            }
            if (path === 'api/robots/robot-one/coding-agents') {
                return { ok: true, blockedBy: state.blockedBy, models: { codex: 'saved' } };
            }
            if (path === 'api/robots/robot-one/models?agent=codex') {
                state.catalogs++;
                return { models: [{ id: 'alternative', efforts: ['high'] }] };
            }
            throw new Error('Unexpected request ' + path);
        };
        window.openSettings = () => openCodingAgentsDialog(robot, { api, onChanged: async () => {} });
        window.openSettings();
    });
    const trigger = page.locator('.coding-model-trigger');
    const block = async (blockedBy, extra = {}) => {
        await page.evaluate(next => Object.assign(window.activity, next), { blockedBy, ...extra });
    };
    const waitForLock = async disabled => {
        await page.waitForFunction(value => ['.coding-model-trigger', '.coding-agent-save', '[name="codingAgent"]']
            .every(selector => document.querySelector(selector)?.disabled === value), disabled, { timeout: 5000 });
    };
    // The card still says running but the task ended before the dialog opened.
    await waitForLock(false);
    assert.equal(await trigger.textContent(), 'saved · Default effort');
    await trigger.click();
    await page.getByRole('option', { name: 'alternative' }).click();
    await page.getByRole('option', { name: 'high' }).click();
    await block('task');
    await waitForLock(true);
    await block(null, { offline: true });
    await page.waitForFunction(() => document.querySelector('.coding-agent-status').textContent.includes('retry'), null, { timeout: 5000 });
    assert.equal(await trigger.isDisabled(), true);
    await block(null, { offline: false });
    await waitForLock(false);
    assert.equal(await trigger.textContent(), 'alternative · high');
    assert.equal(await page.evaluate(() => window.activity.catalogs), 1);
    await block('task', { conflict: true });
    await page.locator('.coding-agent-save').click();
    await waitForLock(true);
    await block('workstation', { conflict: false });
    await page.waitForFunction(() => document.querySelector('.coding-agent-status').textContent.includes('workstation'), null, { timeout: 5000 });
    assert.equal(await trigger.isDisabled(), true);
    await block(null);
    await waitForLock(false);
    assert.equal(await page.evaluate(() => window.activity.saves), 1, 'never retry a save automatically');
    await page.locator('.close-dialog').click();
    await block('task');
    await page.evaluate(() => { window.openSettings(); });
    await page.waitForFunction(() => document.querySelector('.coding-agent-status').textContent.includes('task'));
    await waitForLock(true);
    await block(null);
    await waitForLock(false);
    await page.keyboard.press('Escape');
    await page.locator('.coding-agents-dialog').waitFor({ state: 'detached' });
    const checks = await page.evaluate(() => window.activity.checks);
    await page.waitForTimeout(1250);
    assert.equal(await page.evaluate(() => window.activity.checks), checks);
    assert.deepEqual(errors, []);
    console.log('Coding agent dialog follows task and workstation availability, retains drafts and stops checking on close.');
} finally {
    await browser.close();
}
