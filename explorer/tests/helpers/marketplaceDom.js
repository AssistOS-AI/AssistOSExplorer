// The few DOM operations Marketplace rendering uses, without a browser.
export class Element {
    constructor(tagName) {
        this.tagName = tagName;
        this.children = [];
        this.dataset = {};
        this.textContent = '';
        this.className = '';
        this.classList = {toggle() {}};
    }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    addEventListener() {}
    contains(other) { return elements(this).includes(other); }
    focus() { globalThis.document.activeElement = this; }
    set innerHTML(value) { this.children = []; this.textContent = value; }
    setAttribute(name, value) { this[name] = value; }
    removeAttribute(name) { delete this[name]; }
    toggleAttribute(name, value) { this[name] = value; }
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
