import test from 'node:test';
import assert from 'node:assert/strict';
import { FileExp } from '../../web-components/pages/file-exp/file-exp.js';
import { FileExpEntries } from '../../web-components/components/file-exp-entries/file-exp-entries.js';
import { FILE_EXP_MENU_SLOTS } from '../../web-components/pages/file-exp/file-exp-menu-contributions.js';

const slot = FILE_EXP_MENU_SLOTS.contextDirectory;
const moduleUrl = 'data:text/javascript,' + encodeURIComponent(`
export async function getMenuItems() { return globalThis.testMenuAllowed ? [{id:'allowed',label:'Allowed',action:'open'}] : []; }
export async function executeMenuAction() { globalThis.testMenuActivations++; }
`);

function fixture() {
    const target = { path: '/folder', name: 'folder', type: 'directory' };
    const attributes = new Map();
    const appMenu = { getAttribute: name => attributes.get(name), setAttribute: (name, value) => attributes.set(name, value),
        webSkelPresenter: { applyItems(items) { appMenu.items = items; } } };
    const trigger = { dataset: {}, setAttribute() {} };
    const dropdown = { id: '', querySelector: () => appMenu };
    const container = { dataset: {}, classList: { toggle() {} }, querySelector(selector) {
        return selector === '.action-menu-trigger' ? trigger : selector === '.action-menu-dropdown' ? dropdown : null;
    } };
    const actions = { querySelector: () => container };
    const host = Object.assign(Object.create(FileExp.prototype), {
        state: { path: '/', workspaceVersion: 1, openMenuPath: target.path, clipboard: null },
        normalizePath: value => String(value || ''), getEntryByPath: () => target,
        getContextAppMenu: () => appMenu, publishMenuItems: (_menu, items) => { appMenu.items = items; },
        closeActionMenu: () => { host.state.openMenuPath = null; }, showStatus() {},
    });
    const entries = new FileExpEntries({ closest: () => ({ webSkelPresenter: host }) }, () => {});
    const patch = () => entries.syncActionsCell(actions, target.path, target.type, true, target);
    return { target, host, appMenu, patch };
}

async function resolved(host) {
    for (let attempt = 0; attempt < 100 && !host.contextMenuResolved; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 1));
    }
    assert.ok(host.contextMenuResolved);
}

test('resolved context menu survives row repatch and stale selections are rejected on reopen', async () => {
    const previousWindow = globalThis.window;
    globalThis.window = { assistOS: { workspace: { appPlugins: { [slot]: [
        { id: 'test', agent: 'test', contributionType: 'menu', label: 'Denied static label', menuModuleUrl: moduleUrl },
    ] } } } };
    globalThis.testMenuActivations = 0;
    try {
        const { target, host, appMenu, patch } = fixture();
        globalThis.testMenuAllowed = false;
        patch();
        assert.equal(appMenu.items.some(item => item.source === 'plugin'), false);
        host.refreshContextMenuItems(target.path);
        await resolved(host);
        patch();
        assert.equal(appMenu.items.some(item => item.source === 'plugin'), false);
        globalThis.testMenuAllowed = true;
        host.refreshContextMenuItems(target.path);
        await resolved(host);
        patch();
        const allowed = appMenu.items.find(item => item.id === 'allowed');
        assert.ok(allowed);
        await host.handleAppMenuSelect({ detail: { item: allowed }, target: appMenu });
        assert.equal(globalThis.testMenuActivations, 1);
        assert.equal(host.state.openMenuPath, null);
        host.state.openMenuPath = target.path;
        globalThis.testMenuAllowed = false;
        host.refreshContextMenuItems(target.path);
        await resolved(host);
        patch();
        await host.handleAppMenuSelect({ detail: { item: allowed }, target: appMenu });
        assert.equal(globalThis.testMenuActivations, 1);
        assert.equal(appMenu.items.some(item => item.source === 'plugin'), false);
    } finally {
        globalThis.window = previousWindow;
        delete globalThis.testMenuAllowed;
        delete globalThis.testMenuActivations;
    }
});

test('safe contributions render independently of a slow contribution and late results cannot reopen a closed menu', async () => {
    const previousWindow = globalThis.window;
    let release;
    globalThis.testSlowMenu = new Promise(resolve => { release = resolve; });
    const slowUrl = 'data:text/javascript,' + encodeURIComponent(`
export async function getMenuItems() { await globalThis.testSlowMenu; return [{id:'slow',label:'Slow',action:'open'}]; }
`);
    globalThis.window = { assistOS: { workspace: { appPlugins: { [slot]: [
        { id: 'fast', agent: 'test', contributionType: 'menu', label: 'Fast', menuModuleUrl: moduleUrl },
        { id: 'slow', agent: 'test', contributionType: 'menu', label: 'Slow', menuModuleUrl: slowUrl },
    ] } } } };
    globalThis.testMenuAllowed = true;
    try {
        const { target, host, appMenu, patch } = fixture();
        host.refreshContextMenuItems(target.path);
        for (let attempt = 0; attempt < 100 && !appMenu.items.some(item => item.id === 'allowed'); attempt++) {
            await new Promise(resolve => setTimeout(resolve, 1));
        }
        assert.ok(appMenu.items.some(item => item.id === 'allowed'));
        assert.equal(host.contextMenuResolved, null);
        patch();
        assert.ok(appMenu.items.some(item => item.id === 'allowed'));
        host.state.openMenuPath = null;
        release();
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(appMenu.items.some(item => item.id === 'slow'), false);
    } finally {
        release();
        globalThis.window = previousWindow;
        delete globalThis.testSlowMenu;
        delete globalThis.testMenuAllowed;
    }
});

test('selection abandoned during dependency loading cannot activate after reopening', async () => {
    const previousWindow = globalThis.window;
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    globalThis.window = { UI: { ensureComponentRegistered: () => pending }, assistOS: { workspace: { appPlugins: { [slot]: [
        { id: 'test', agent: 'test', contributionType: 'menu', label: 'Allowed', menuModuleUrl: moduleUrl,
            dependencies: [{ component: 'test-component' }] },
    ] } } } };
    globalThis.testMenuAllowed = true;
    globalThis.testMenuActivations = 0;
    try {
        const { target, host, appMenu } = fixture();
        host.refreshContextMenuItems(target.path);
        await resolved(host);
        const item = appMenu.items.find(entry => entry.id === 'allowed');
        const selection = host.handleAppMenuSelect({ detail: { item }, target: appMenu });
        host.state.openMenuPath = null;
        host.state.openMenuPath = target.path;
        host.refreshContextMenuItems(target.path);
        release();
        assert.equal(await selection, false);
        assert.equal(globalThis.testMenuActivations, 0);
        assert.equal(host.state.openMenuPath, target.path);
        await resolved(host);
    } finally {
        release();
        globalThis.window = previousWindow;
        delete globalThis.testMenuAllowed;
        delete globalThis.testMenuActivations;
    }
});
