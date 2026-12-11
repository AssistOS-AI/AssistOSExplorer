import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';

const componentDir = new URL('../../../explorer/web-components/components/app-menu/', import.meta.url);

test('menu updates preserve a pressed unchanged action and apply current item state', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
        const page = await browser.newPage();
        await page.route('http://menu.test/**', async (route) => {
            const name = new URL(route.request().url()).pathname.slice(1);
            if (name === 'app-menu.js' || name === 'app-menu-events.js') {
                await route.fulfill({ contentType: 'text/javascript', body: await readFile(new URL(name, componentDir), 'utf8') });
            } else {
                await route.fulfill({ contentType: 'text/html', body: '<div id="menu"><div id="appMenuList"></div></div>' });
            }
        });
        await page.goto('http://menu.test/');
        await page.evaluate(async () => {
            const { AppMenu } = await import('/app-menu.js');
            const { APP_MENU_ITEMS_SET_EVENT } = await import('/app-menu-events.js');
            const host = document.querySelector('#menu');
            const menu = new AppMenu(host, () => {}, {});
            host.addEventListener('click', (event) => {
                const button = event.target.closest('button');
                if (button) menu.handleMenuItemSelection(button);
            });
            window.selected = [];
            host.addEventListener('app-menu-select', (event) => window.selected.push(event.detail.item.id));
            window.update = (items) => menu.handleItemsSet({ detail: { items } });
            window.update([{ id: 'copilot', label: 'Copilot' }, { id: 'coding', label: 'Coding', loading: true }]);
            window.original = host.querySelector('[data-item-id="copilot"]');
        });
        const button = page.locator('[data-item-id="copilot"]');
        const box = await button.boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await page.evaluate(() => window.update([{ id: 'copilot', label: 'Copilot' }, { id: 'coding', label: 'Coding' }]));
        await page.mouse.up();
        assert.deepEqual(await page.evaluate(() => window.selected), ['copilot']);
        assert.equal(await page.evaluate(() => window.original === document.querySelector('[data-item-id="copilot"]')), true);
        await button.focus();
        await page.evaluate(() => window.update([{ id: 'coding', label: 'Coding' }, { id: 'copilot', label: 'Copilot' }]));
        assert.equal(await page.evaluate(() => document.activeElement === window.original), true);
        assert.deepEqual(await page.locator('#appMenuList button').evaluateAll((buttons) => buttons.map((button) => button.dataset.itemId)), ['coding', 'copilot']);
        const reorderedBox = await button.boundingBox();
        await page.mouse.move(reorderedBox.x + reorderedBox.width / 2, reorderedBox.y + reorderedBox.height / 2);
        await page.mouse.down();
        await page.evaluate(() => window.update([{ id: 'copilot', label: 'Copilot', disabled: true }]));
        await page.mouse.up();
        assert.equal(await page.locator('[data-item-id="copilot"]').isDisabled(), true);
        assert.equal(await page.locator('[data-item-id="coding"]').count(), 0);
        assert.deepEqual(await page.evaluate(() => window.selected), ['copilot']);
        await page.evaluate(() => window.update([
            { kind: 'separator' },
            { id: 'duplicate', label: 'First' },
            { id: 'duplicate', label: 'Second' },
        ]));
        await page.evaluate(() => window.update([
            { id: 'duplicate', label: 'First' },
            { kind: 'separator' },
            { id: 'duplicate', label: 'Second' },
        ]));
        assert.deepEqual(await page.locator('#appMenuList > *').evaluateAll((nodes) => nodes.map((node) =>
            node.getAttribute('role') === 'separator' ? 'separator' : node.textContent.trim())), ['First', 'separator', 'Second']);
    } finally {
        await browser.close();
    }
});

for (const scenario of ['earlier readiness change', 'separator before action']) {
    test(`menu preserves a pressed action with ${scenario}`, async () => {
        const browser = await chromium.launch({ headless: true });
        try {
            const page = await browser.newPage();
            await page.route('http://menu.test/**', async (route) => {
                const name = new URL(route.request().url()).pathname.slice(1);
                if (name === 'app-menu.js' || name === 'app-menu-events.js') {
                    await route.fulfill({ contentType: 'text/javascript', body: await readFile(new URL(name, componentDir), 'utf8') });
                } else {
                    await route.fulfill({ contentType: 'text/html', body: '<style>button, .app-menu-separator { display: block; width: 200px; height: 30px }</style><div id="menu"><div id="appMenuList"></div></div>' });
                }
            });
            await page.goto('http://menu.test/');
            await page.evaluate(async (caseName) => {
                const { AppMenu } = await import('/app-menu.js');
                const host = document.querySelector('#menu');
                const menu = new AppMenu(host, () => {}, {});
                host.addEventListener('click', (event) => {
                    const button = event.target.closest('button');
                    if (button) menu.handleMenuItemSelection(button);
                });
                window.selected = [];
                host.addEventListener('app-menu-select', (event) => window.selected.push(event.detail.item.id));
                window.update = (items) => menu.handleItemsSet({ detail: { items } });
                window.prefix = caseName === 'separator before action'
                    ? { kind: 'separator' }
                    : { id: 'coding', label: 'Coding', loading: true };
                window.update([window.prefix, { id: 'upload', label: 'Upload' }]);
                window.original = host.querySelector('[data-item-id="upload"]');
            }, scenario);
            const button = page.locator('[data-item-id="upload"]');
            const box = await button.boundingBox();
            await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
            await page.mouse.down();
            await page.evaluate((caseName) => window.update([
                caseName === 'separator before action' ? window.prefix : { id: 'coding', label: 'Coding' },
                { id: 'upload', label: 'Upload' },
            ]), scenario);
            await page.mouse.up();
            assert.deepEqual(await page.evaluate(() => window.selected), ['upload']);
            assert.equal(await page.evaluate(() => window.original === document.querySelector('[data-item-id="upload"]')), true);
        } finally {
            await browser.close();
        }
    });
}
