import test from 'node:test';
import assert from 'node:assert/strict';

import { FileExpEntries } from '../../web-components/components/file-exp-entries/file-exp-entries.js';
import { createFileExpState } from '../../web-components/pages/file-exp/file-exp-state.js';
import { normalizePath } from '../../web-components/pages/file-exp/file-exp-utils.js';

function createFakeElement(tagName = 'div') {
    const attributes = new Map();
    const classSet = new Set();
    const children = [];

    const syncClassAttribute = () => {
        if (classSet.size) {
            attributes.set('class', [...classSet].join(' '));
        } else {
            attributes.delete('class');
        }
    };

    const element = {
        tagName: tagName.toUpperCase(),
        parentNode: null,
        children,
        dataset: {},
        style: {
            props: new Map(),
            setProperty(name, value) {
                this.props.set(name, String(value));
            },
            removeProperty(name) {
                this.props.delete(name);
            }
        },
        textContent: '',
        id: '',
        title: '',
        type: '',
        src: '',
        alt: '',
        loading: '',
        tabIndex: 0,
        disabled: false,
        get className() {
            return [...classSet].join(' ');
        },
        set className(value) {
            classSet.clear();
            for (const token of String(value || '').split(/\s+/).filter(Boolean)) {
                classSet.add(token);
            }
            syncClassAttribute();
        },
        classList: {
            add(...tokens) {
                for (const token of tokens) classSet.add(token);
                syncClassAttribute();
            },
            remove(...tokens) {
                for (const token of tokens) classSet.delete(token);
                syncClassAttribute();
            },
            toggle(token, force) {
                const next = force === undefined ? !classSet.has(token) : Boolean(force);
                if (next) classSet.add(token);
                else classSet.delete(token);
                syncClassAttribute();
                return next;
            },
            contains(token) {
                return classSet.has(token);
            }
        },
        setAttribute(name, value) {
            const str = String(value);
            if (name === 'id') this.id = str;
            if (name === 'class') {
                this.className = str;
                return;
            }
            attributes.set(name, str);
        },
        getAttribute(name) {
            if (name === 'id') return this.id || null;
            if (name === 'class') return this.className || null;
            return attributes.has(name) ? attributes.get(name) : null;
        },
        removeAttribute(name) {
            if (name === 'title') this.title = '';
            attributes.delete(name);
        },
        get firstElementChild() {
            return children[0] || null;
        },
        get nextElementSibling() {
            if (!this.parentNode) return null;
            const siblings = this.parentNode.children;
            const idx = siblings.indexOf(this);
            return idx >= 0 ? (siblings[idx + 1] || null) : null;
        },
        appendChild(child) {
            if (child.parentNode) child.parentNode.removeChild(child);
            child.parentNode = this;
            children.push(child);
            return child;
        },
        insertBefore(child, reference) {
            if (!reference) return this.appendChild(child);
            if (child.parentNode) child.parentNode.removeChild(child);
            const idx = children.indexOf(reference);
            if (idx < 0) return this.appendChild(child);
            child.parentNode = this;
            children.splice(idx, 0, child);
            return child;
        },
        removeChild(child) {
            const idx = children.indexOf(child);
            if (idx >= 0) {
                children.splice(idx, 1);
                child.parentNode = null;
            }
            return child;
        },
        replaceChildren(...next) {
            for (const existing of [...children]) {
                existing.parentNode = null;
            }
            children.length = 0;
            for (const child of next) {
                this.appendChild(child);
            }
        },
        replaceWith(replacement) {
            if (!this.parentNode) return;
            const parent = this.parentNode;
            const idx = parent.children.indexOf(this);
            if (idx < 0) return;
            if (replacement.parentNode) replacement.parentNode.removeChild(replacement);
            this.parentNode = null;
            replacement.parentNode = parent;
            parent.children[idx] = replacement;
        },
        remove() {
            if (this.parentNode) this.parentNode.removeChild(this);
        },
        matches(selector) {
            if (selector === '[data-action-menu="true"]') {
                return this.dataset?.actionMenu === 'true';
            }
            if (selector.startsWith('.')) {
                return classSet.has(selector.slice(1));
            }
            return this.tagName.toLowerCase() === selector.toLowerCase();
        },
        querySelector(selector) {
            return this.querySelectorAll(selector)[0] || null;
        },
        querySelectorAll(selector) {
            const results = [];
            const visit = (node) => {
                for (const child of node.children) {
                    if (child.matches(selector)) results.push(child);
                    visit(child);
                }
            };
            visit(this);
            return results;
        }
    };
    return element;
}

function withFakeDocument(run) {
    const previousDocument = globalThis.document;
    globalThis.document = {
        createElement(tag) {
            return createFakeElement(tag);
        }
    };
    try {
        return run();
    } finally {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    }
}

function setupEntriesWithStore(initialOpenMenuPath = null) {
    const stateStore = createFileExpState();
    stateStore.state.path = '/';
    stateStore.state.entries = [
        { name: 'copilot-smoke', path: '/copilot-smoke', type: 'directory' }
    ];
    stateStore.state.openMenuPath = initialOpenMenuPath;

    let positionCalls = 0;
    const tbody = createFakeElement('tbody');
    const host = {
        stateStore,
        state: stateStore.state,
        normalizePath,
        joinPath(base, name) {
            return base === '/' ? `/${name}` : `${base}/${name}`;
        },
        formatBytes: () => '—',
        formatDate: () => '—',
        getContextMenuItemsForEntry(entryPath) {
            return [{ id: 'plugin:roboTeamAgent:achilles-cli-copilot', label: 'Open Copilot here', entryPath }];
        },
        positionOpenActionMenu() {
            positionCalls += 1;
        }
    };
    const rootElement = createFakeElement('file-exp-entries');
    rootElement.closest = () => ({ webSkelPresenter: host });
    rootElement.querySelector = (selector) => (selector === '#entriesBody' ? tbody : null);
    rootElement.appendChild(tbody);

    const entries = new FileExpEntries(rootElement, () => {});
    entries.tbody = tbody;
    entries.shouldVirtualize = () => false;
    entries.updateMeasuredRowHeight = () => {};
    entries.renderEntries(stateStore.getState());

    return {
        stateStore,
        host,
        tbody,
        entries,
        getPositionCalls: () => positionCalls,
        resetPositionCalls: () => {
            positionCalls = 0;
        }
    };
}

test('resize patchRows preserves an action menu opened after the previous renderEntries snapshot', () => {
    withFakeDocument(() => {
        const { stateStore, tbody, entries, getPositionCalls, resetPositionCalls } = setupEntriesWithStore(null);
        const container = tbody.querySelector('[data-action-menu="true"]');
        const trigger = tbody.querySelector('.action-menu-trigger');
        assert.equal(container.classList.contains('open'), false);

        stateStore.state.openMenuPath = '/copilot-smoke';
        container.classList.add('open');
        trigger.setAttribute('aria-expanded', 'true');
        resetPositionCalls();

        entries.patchRows();

        assert.equal(container.classList.contains('open'), true);
        assert.equal(trigger.getAttribute('aria-expanded'), 'true');
        assert.equal(getPositionCalls(), 1);
    });
});

test('resize patchRows keeps an action menu closed after closeActionMenu updated the store without renderEntries', () => {
    withFakeDocument(() => {
        const { stateStore, tbody, entries, getPositionCalls, resetPositionCalls } = setupEntriesWithStore('/copilot-smoke');
        const container = tbody.querySelector('[data-action-menu="true"]');
        const trigger = tbody.querySelector('.action-menu-trigger');
        assert.equal(container.classList.contains('open'), true);

        stateStore.state.openMenuPath = null;
        container.classList.remove('open');
        trigger.setAttribute('aria-expanded', 'false');
        resetPositionCalls();

        entries.patchRows();

        assert.equal(container.classList.contains('open'), false);
        assert.equal(trigger.getAttribute('aria-expanded'), 'false');
        assert.equal(getPositionCalls(), 0);
    });
});

test('patchRows reads fresh clipboard state without an intervening renderEntries snapshot', () => {
    withFakeDocument(() => {
        const { stateStore, tbody, entries } = setupEntriesWithStore(null);
        const row = tbody.children[0];
        assert.equal(row.classList.contains('clipboard-cut'), false);

        stateStore.state.clipboard = { mode: 'cut', path: '/copilot-smoke', name: 'copilot-smoke' };
        entries.patchRows();

        assert.equal(row.classList.contains('clipboard-cut'), true);
        assert.equal(row.classList.contains('clipboard-row'), true);
    });
});

test('patchRows falls back to entries.snapshot when host lacks stateStore and state', () => {
    withFakeDocument(() => {
        const tbody = createFakeElement('tbody');
        const host = {
            normalizePath,
            joinPath: (base, name) => (base === '/' ? `/${name}` : `${base}/${name}`),
            formatBytes: () => '—',
            formatDate: () => '—',
            getContextMenuItemsForEntry: () => []
        };
        const rootElement = createFakeElement('file-exp-entries');
        rootElement.closest = () => ({ webSkelPresenter: host });
        rootElement.appendChild(tbody);

        const entries = new FileExpEntries(rootElement, () => {});
        entries.tbody = tbody;
        entries.shouldVirtualize = () => false;
        entries.updateMeasuredRowHeight = () => {};
        entries.snapshot = {
            path: '/',
            entries: [{ name: 'fallback-dir', path: '/fallback-dir', type: 'directory' }],
            openMenuPath: '/fallback-dir'
        };

        entries.patchRows();

        const container = tbody.querySelector('[data-action-menu="true"]');
        assert.equal(container.dataset.entryPath, '/fallback-dir');
        assert.equal(container.classList.contains('open'), true);
    });
});
