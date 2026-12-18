import { displaySafe } from './security-probe-model.js';

/**
 * Strict text-only DOM helpers.
 * Untrusted strings enter only via `textContent` or `createTextNode`.
 * Never uses `innerHTML`, `outerHTML`, or `insertAdjacentHTML`, and blocks dangerous attributes.
 */

const FORBIDDEN_ATTRIBUTE = /^(on|href$|src$|srcdoc$|style$|formaction$|xlink:href$)/i;

export function el(tag, options = {}, ...children) {
    const node = globalThis.document.createElement(tag);
    const { className, text, attrs, data, on, hidden, disabled, type, value, checked, rows, readOnly } = options;
    if (className) node.className = className;
    if (text !== undefined) node.textContent = displaySafe(text);
    if (type !== undefined) node.type = type;
    if (value !== undefined) node.value = value;
    if (checked !== undefined) node.checked = checked === true;
    if (rows !== undefined) node.rows = rows;
    if (readOnly === true) node.readOnly = true;
    if (hidden === true) node.hidden = true;
    if (disabled === true) node.disabled = true;

    for (const [name, attribute] of Object.entries(attrs || {})) {
        if (FORBIDDEN_ATTRIBUTE.test(name)) {
            throw new Error(`Attribute ${name} is not allowed.`);
        }
        node.setAttribute(name, String(attribute));
    }
    for (const [name, attribute] of Object.entries(data || {})) {
        if (node.dataset) node.dataset[name] = String(attribute);
    }
    for (const [name, handler] of Object.entries(on || {})) {
        node.addEventListener(name, handler);
    }
    appendChildren(node, children);
    return node;
}

export function appendChildren(node, children) {
    for (const child of children.flat()) {
        if (child === null || child === undefined || child === false) continue;
        node.append(typeof child === 'string' ? globalThis.document.createTextNode(displaySafe(child)) : child);
    }
    return node;
}

export function clear(node, ...children) {
    node.replaceChildren();
    appendChildren(node, children);
    return node;
}

export function factList(entries, className = 'sp-facts') {
    const list = el('dl', { className });
    for (const [label, value, { mono = false } = {}] of entries) {
        const empty = value === '' || value === null || value === undefined;
        list.append(
            el('dt', { text: label }),
            el('dd', { className: mono && !empty ? 'sp-mono' : undefined, text: empty ? '—' : value }),
        );
    }
    return list;
}

export function button(label, handler, { variant = 'secondary', disabled = false, attrs, data } = {}) {
    return el('button', {
        className: `general-button ${variant}`,
        type: 'button',
        text: label,
        disabled,
        attrs,
        data,
        on: { click: handler },
    });
}

export function badge(label, tone = 'neutral') {
    return el('span', {
        className: `sp-badge sp-badge-${tone}`,
        text: label || '—',
    });
}
