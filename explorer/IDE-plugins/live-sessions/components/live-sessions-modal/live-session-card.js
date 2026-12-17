import { ENDED_STATUSES } from '../../live-sessions-api.js';

function textElement(tag, text, className = '') {
    const element = document.createElement(tag);
    element.textContent = text;
    element.className = className;
    return element;
}

export function sessionCardTitle(row) {
    const qualified = row.detail.split(' · ')[0];
    return row.kind === 'shell' && qualified.endsWith(`/${row.title}`) ? row.detail : row.title;
}

export function createSessionCard(row, { pending = false, confirming = false, selected = false, policyStatus = '', closure = '' } = {}) {
    const key = row.key || row.id;
    const title = sessionCardTitle(row);
    const exited = row.status === 'exited';
    const ended = exited || ENDED_STATUSES.includes(row.status);
    const item = textElement('li', '', 'live-sessions-row live-session-card');
    item.dataset.sessionId = key;
    item.dataset.selected = String(selected);
    const action = (name, label, className = 'gray-button') => {
        const button = textElement('button', label, className);
        button.type = 'button';
        button.dataset.sessionAction = name;
        button.dataset.sessionId = key;
        button.disabled = pending;
        return button;
    };
    // The full-card target is a native button, sibling to all secondary controls.
    // Enter/Space activate it without nesting Kill or pop-out inside another button.
    if (!exited) {
        const open = action('attach', '', 'live-session-open');
        const label = `${row.kind === 'shell' ? 'Attach to' : 'Watch'} ${title}`;
        open.setAttribute('aria-label', label);
        open.setAttribute('aria-pressed', String(selected));
        const permission = row.kind === 'shell' && row.isOwner ? 'You can type'
            : row.capabilities.message ? 'You can message' : 'Watch only';
        open.title = [label, row.cwdDisplay, permission, row.access === 'ro' ? 'Read-only folder' : 'Read/write folder'].filter(Boolean).join('\n');
        open.disabled = pending || confirming;
        item.appendChild(open);
    }
    const heading = textElement('div', '', 'live-session-card-heading');
    heading.appendChild(textElement('h3', title));
    if (!exited && (row.kind === 'shell' || row.viewUrl)) {
        const popout = action('pop-out', '', 'live-session-popout');
        popout.setAttribute('aria-label', `Open ${title} in new tab`);
        popout.title = 'Open in new tab';
        popout.disabled = pending || confirming;
        const icon = document.createElement('img');
        icon.src = '/explorer/assets/icons/open-in-new-tab.svg';
        icon.alt = '';
        icon.setAttribute('aria-hidden', 'true');
        popout.appendChild(icon);
        heading.appendChild(popout);
    }
    item.appendChild(heading);
    if (row.detail && row.detail !== title && row.detail !== row.title) {
        item.appendChild(textElement('p', row.detail, 'live-sessions-detail'));
    }
    const metadata = [row.profileLabel, row.ownerLabel,
        row.viewerCount > 0 ? `${row.viewerCount} viewer${row.viewerCount === 1 ? '' : 's'}` : ''].filter(Boolean);

    const badges = textElement('div', '', 'live-session-badges');
    const status = textElement('span', row.status, 'live-session-status');
    status.dataset.state = row.status;
    badges.appendChild(status);
    if (metadata.length) badges.appendChild(textElement('span', metadata.join(' · '), 'live-session-metadata live-sessions-detail'));
    if (!exited && !row.isOwner) badges.appendChild(textElement('span', 'Watch only', 'live-session-restriction'));
    if (row.access === 'ro') badges.appendChild(textElement('span', 'Read-only', 'live-session-restriction'));
    item.appendChild(badges);
    const footer = textElement('div', '', 'live-session-card-footer');
    if (row.cwdDisplay) {
        const directory = textElement('p', '', 'live-session-directory');
        directory.title = row.cwdDisplay;
        const icon = document.createElement('span');
        icon.className = 'live-session-folder-icon';
        icon.setAttribute('aria-hidden', 'true');
        directory.appendChild(icon);
        directory.appendChild(textElement('span', row.cwdDisplay.split(/[\\/]/u).filter(Boolean).at(-1) || row.cwdDisplay, 'live-session-directory-label'));
        footer.appendChild(directory);
    }
    if (!exited) {
        const actions = textElement('div', '', 'live-sessions-actions');
        if (row.transcriptUrl) actions.appendChild(action('transcript', 'Transcript'));
        if (!confirming && !ended && row.capabilities.stop) {
            actions.appendChild(action('kill', row.kind === 'shell' ? 'Kill' : row.kind === 'workflow-phase' ? 'Pause workflow' : 'Stop'));
        }
        footer.appendChild(actions);
    }
    item.appendChild(footer);
    if (policyStatus) item.appendChild(textElement('p', policyStatus, 'live-sessions-notice'));
    if (exited) {
        item.appendChild(textElement('p', `Ended: ${row.exitReason || 'exited'}`, 'live-sessions-detail'));
        if (closure) item.appendChild(textElement('p', closure, `live-sessions-notice live-sessions-closure-${row.closure}`));
        if (row.recordCleanup === 'failed') item.appendChild(textElement('p', 'Record cleanup failed', 'live-sessions-notice'));
    } else if (confirming) {
        const confirmation = textElement('div', '', 'live-session-confirmation');
        confirmation.appendChild(textElement('p', row.kind === 'shell' ? 'Kill this terminal and its running processes?'
            : row.kind === 'workflow-phase' ? 'Pause the whole workflow? It can be resumed from Observability.' : 'Stop this run?'));
        const actions = textElement('div', '', 'live-sessions-actions');
        actions.appendChild(action('confirm-kill', row.kind === 'shell' ? 'Confirm Kill' : row.kind === 'workflow-phase' ? 'Confirm pause' : 'Confirm stop'));
        actions.appendChild(action('cancel-kill', 'Cancel'));
        confirmation.appendChild(actions);
        item.appendChild(confirmation);
    }
    return item;
}
