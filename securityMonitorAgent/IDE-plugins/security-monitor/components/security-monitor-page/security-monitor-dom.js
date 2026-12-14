// Element builders for the page. Agent text (program names, command lines, paths, notes, AI explanations,
// admin names) only ever enters the page through `textContent` or a text node: this module has no way to
// set markup, and it refuses attributes that could carry script or an address.

import { agentDisplayName, displaySafe } from './security-monitor-model.js';

const FORBIDDEN_ATTRIBUTE = /^(on|href$|src$|srcdoc$|style$|formaction$|xlink:href$)/i;

// el('p', { className: 'note', text: value, attrs: { role: 'status' }, on: { click: handler } }, ...children)
export function el(tag, options = {}, ...children) {
    const node = globalThis.document.createElement(tag);
    const { className, text, attrs, data, on, hidden, disabled, type, value, checked, rows } = options;
    if (className) node.className = className;
    if (text !== undefined) node.textContent = displaySafe(text);
    if (type !== undefined) node.type = type;
    if (value !== undefined) node.value = value;
    if (checked !== undefined) node.checked = checked === true;
    if (rows !== undefined) node.rows = rows;
    if (hidden === true) node.hidden = true;
    if (disabled === true) node.disabled = true;
    for (const [name, attribute] of Object.entries(attrs || {})) {
        if (FORBIDDEN_ATTRIBUTE.test(name)) throw new Error(`Attribute ${name} is not allowed.`);
        node.setAttribute(name, String(attribute));
    }
    for (const [name, attribute] of Object.entries(data || {})) {
        if (node.dataset) node.dataset[name] = String(attribute);
    }
    for (const [name, handler] of Object.entries(on || {})) node.addEventListener(name, handler);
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

// Break a qualified name after the repository when a table column is narrow.
export function agentLabel(ref) {
    const name = agentDisplayName(ref);
    const split = name.indexOf('/') + 1;
    return el('span', {}, name.slice(0, split), el('span', { className: 'sm-agent-name', text: name.slice(split) }));
}

// A label/value list for one record. Values are plain text; an empty value shows a dash. An entry marked `{ id: true }`
// (a path, fingerprint or container name) is drawn in monospace and shown whole. Agent text never goes into an attribute.
export function factList(entries, className = 'sm-facts') {
    const list = el('dl', { className });
    for (const [label, value, { id = false } = {}] of entries) {
        const empty = value === '' || value === null || value === undefined;
        list.append(el('dt', { text: label }), el('dd', { className: id && !empty ? 'sm-id' : undefined, text: empty ? '—' : value }));
    }
    return list;
}

export function button(label, handler, { variant = 'secondary', disabled = false, attrs } = {}) {
    return el('button', {
        className: `general-button ${variant}`, type: 'button', text: label, disabled, attrs, on: { click: handler },
    });
}
