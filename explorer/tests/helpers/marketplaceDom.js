// The few DOM operations Marketplace rendering uses, without a browser. As in a browser, removing
// an element (also to move it) drops the focus inside it, and a hidden element cannot take focus.
const detach = (child) => {
    if (!(child instanceof Element) || !child.parentNode) return;
    if (child.contains(globalThis.document?.activeElement)) globalThis.document.activeElement = null;
    child.parentNode.children = child.parentNode.children.filter(item => item !== child);
    child.parentNode = null;
};

export class Element {
    constructor(tagName) {
        this.tagName = tagName;
        this.children = [];
        this.parentNode = null;
        this.dataset = {};
        this.textContent = '';
        this.className = '';
        this.classList = {toggle() {}};
        this.listeners = {};
    }
    append(...children) {
        for (const child of children) {
            detach(child);
            this.children = [...this.children, child];
            if (child instanceof Element) child.parentNode = this;
        }
    }
    replaceChildren(...children) {
        for (const child of [...this.children]) detach(child);
        this.append(...children);
    }
    set innerHTML(value) { this.replaceChildren(); this.textContent = value; }
    setAttribute(name, value) { this[name] = value; }
    removeAttribute(name) { delete this[name]; }
    toggleAttribute(name, value) { this[name] = value; }
    addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
    contains(other) { return elements(this).includes(other); }
    focus() {
        for (let node = this; node; node = node.parentNode) if (node.hidden) return;
        globalThis.document.activeElement = this;
    }
    querySelectorAll(selector) {
        return this.children.flatMap(elements).filter(element => {
            if (selector.startsWith('.')) return element.className.split(' ').includes(selector.slice(1));
            const attribute = selector.match(/^\[data-([a-z-]+)\]$/);
            if (!attribute) return false;
            const key = attribute[1].replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
            return key in element.dataset;
        });
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

export function elements(root) {
    return [root, ...root.children.flatMap(elements)];
}
