// A small DOM for the page tests: only what the page's modules touch. It records every element created and it
// throws on every way of writing markup, so a test fails the moment agent text could be parsed as HTML.
export class TextNode {
    constructor(text) {
        this.nodeType = 3;
        this.textContent = text;
    }
}

const elementParents = new WeakMap();

export class Element {
    constructor(tagName) {
        this.tagName = String(tagName).toLowerCase();
        this.nodeType = 1;
        this.attributes = new Map();
        this.dataset = {};
        this.children = [];
        this.listeners = new Map();
        this.className = '';
        this.hidden = false;
        this.disabled = false;
        this.checked = false;
        this.selected = '';
        this.ownText = '';
        this.isConnected = true;
    }

    get textContent() { return this.children.length ? this.children.map((child) => child.textContent).join('') : this.ownText; }
    set textContent(value) { this.children = []; this.ownText = String(value); }
    get value() { return this.selected; }
    set value(value) { this.selected = String(value); }
    get innerHTML() { throw new Error('innerHTML is not allowed'); }
    set innerHTML(_) { throw new Error('innerHTML is not allowed'); }
    get outerHTML() { throw new Error('outerHTML is not allowed'); }
    set outerHTML(_) { throw new Error('outerHTML is not allowed'); }
    insertAdjacentHTML() { throw new Error('insertAdjacentHTML is not allowed'); }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
    append(...nodes) { for (const node of nodes) if (node && typeof node === 'object') elementParents.set(node, this); this.children.push(...nodes); this.ownText = ''; }
    before(...nodes) {
        const parent = elementParents.get(this);
        if (!parent) return;
        for (const node of nodes) elementParents.set(node, parent);
        parent.children.splice(parent.children.indexOf(this), 0, ...nodes);
    }
    replaceChildren(...nodes) { for (const child of this.children) if (child && typeof child === 'object') elementParents.delete(child); this.children = []; this.ownText = ''; this.append(...nodes); }
    remove() {
        const parent = elementParents.get(this);
        if (parent && Array.isArray(parent.children)) {
            parent.children = parent.children.filter((child) => child !== this);
            elementParents.delete(this);
        }
    }
    addEventListener(name, listener) { this.listeners.set(name, [...(this.listeners.get(name) || []), listener]); }
    async fire(name, event = {}) {
        for (const listener of this.listeners.get(name) || []) await listener({ preventDefault() {}, target: this, ...event });
    }
    click() { return this.disabled ? Promise.resolve() : this.fire('click'); }
    get elements() { return this.children.flatMap((child) => (child.nodeType === 1 ? [child, ...child.elements] : [])); }
    matches(selector) {
        const role = /^\[data-role="([^"]+)"\]$/.exec(selector)?.[1];
        if (role) return this.dataset.role === role || this.attributes.get('data-role') === role;
        return this.tagName === selector;
    }
    querySelector(selector) { return this.registry?.get(selector) || this.elements.find((element) => element.matches(selector)) || null; }
    querySelectorAll(selector) { return this.elements.filter((element) => element.matches(selector)); }
    find(predicate) { return this.elements.find(predicate) || null; }
    byText(tag, text) { return this.elements.find((element) => element.tagName === tag && element.textContent === text) || null; }
    byRole(role) { return this.elements.find((element) => element.matches(`[data-role="${role}"]`)) || null; }
}

export function installDocument(t) {
    const created = [];
    const previous = globalThis.document;
    globalThis.document = {
        createElement(tag) { const element = new Element(tag); created.push(element); return element; },
        createTextNode(text) { return new TextNode(text); },
    };
    t.after(() => {
        if (previous === undefined) delete globalThis.document; else globalThis.document = previous;
    });
    return created;
}

// A root whose querySelector finds the named containers, as the page template would provide them.
export function makeRoot(roles) {
    const root = new Element('div');
    root.registry = new Map();
    for (const [name, tag] of Object.entries(roles)) {
        const element = new Element(tag);
        element.dataset.role = name;
        root.registry.set(`[data-role="${name}"]`, element);
        root.append(element);
    }
    return root;
}

export async function flush() {
    for (let count = 0; count < 40; count += 1) await Promise.resolve();
}

export function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

export function finding(overrides = {}) {
    return {
        id: 'f-1', agent: 'AchillesIDE/roboWorkAgent', rule: 'R2', severity: 'high', status: 'open', title: 'Program runs from a world-writable directory',
        count: 2, firstAt: '2026-12-11T10:00:00Z', lastAt: '2026-12-11T11:00:00Z',
        program: {
            pid: 4242, start: 1, gen: 1, name: 'miner', uid: 0, origin: 'tree', nested: false,
            cmd: { text: 'miner --pool x', rawLength: 20, args: 3, truncated: false },
            exe: { path: '/tmp/miner', deleted: false, location: 'temp', fingerprint: { sha256: 'a'.repeat(64) } },
            script: { status: 'none' },
        },
        owner: {
            kind: 'agent', agent: 'AchillesIDE/roboWorkAgent', container: 'ploinky_AchillesIDE_roboWorkAgent_ws_ab12', instance: 'inst-1',
            enableGeneration: 'gen-1', imageRef: 'img:1', imageId: 'sha256:img', canary: false,
        },
        scan: null, ai: null, notes: [], stop: null,
        ...overrides,
    };
}
