import { createTimerForm } from './coding-timer-form.js';
import { sessionAge, sessionTitle } from './session-age.js';
import { createSessionForm } from './coding-session-form.js';
import { isAdminUser } from '../../../services/auth/adminUser.js';
import { codingSessionsRequest } from './coding-sessions-api.js';
import { reserveTerminalWindow, navigateTerminalWindow, buildTerminalLaunchUrl } from '../terminal-target-modal/terminal-target-modal.js';
import { mintLiveSessionAttach } from '../../../IDE-plugins/live-sessions/live-sessions-api.js';

// Session creation lives on the Router. The modal holds only navigation state, never credentials
// or terminal streams. Tabs use the same single-use attachment handoff as Live Sessions.
export class CodingSessionsModal {
    constructor(element, invalidate, props = {}) {
        this.element = element;
        this.directory = props.dir ?? element.dataset.dir ?? '';
        this.state = { step: 'sessions', mode: 'coding', role: 'supervisor' };
        this.stack = [];
        this.draft = {};
        this.closed = false;
        this.started = false;
        this.controller = new AbortController();
        invalidate();
    }
    beforeRender() {}
    afterRender() {
        if (this.started) return;
        this.started = true;
        this.list = this.element.querySelector('#codingList');
        this.status = this.element.querySelector('#codingStatus');
        this.heading = this.element.querySelector('#codingStep');
        this.element.querySelector('#codingDirectory').textContent = this.directory || 'Workspace root';
        this.onTabKey = async event => {
            if (this.busy || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const modes = ['coding', 'supervised', 'archived'];
            const index = event.key === 'Home' ? 0 : event.key === 'End' ? 2
                : (modes.indexOf(this.state.mode) + (event.key === 'ArrowLeft' ? 2 : 1)) % 3;
            await this[`${modes[index]}Mode`]();
            if (this.closed) return;
            this.element.querySelector(`#${modes[index]}Tab`).focus();
        };
        this.element.querySelector('[role="tablist"]').addEventListener('keydown', this.onTabKey);
        const eventRoot = this.element.ownerDocument.defaultView;
        const openMenus = () => this.element.querySelectorAll('.coding-session-row > details[open]');
        const dismissOutside = event => {
            for (const menu of openMenus()) {
                if (!menu.contains(event.target)) menu.open = false;
            }
        };
        // Capture at the window before page-level handlers. Keyboard/DOM activation can emit
        // a click without pointerdown, and tabbing away should dismiss the same open menu.
        for (const type of ['pointerdown', 'click', 'focusin']) {
            eventRoot.addEventListener(type, dismissOutside, { capture: true, signal: this.controller.signal });
        }
        eventRoot.addEventListener('keydown', event => {
            if (event.key !== 'Escape') return;
            const menus = openMenus();
            if (!menus.length) return;
            event.preventDefault();
            event.stopPropagation();
            for (const menu of menus) menu.open = false;
            menus[0].querySelector('summary').focus();
        }, { capture: true, signal: this.controller.signal });
        void this.refresh();
    }
    afterUnload() { this.form?.dispose?.(); this.element.querySelector('[role="tablist"]')?.removeEventListener('keydown', this.onTabKey); this.closed = true; this.controller.abort(); }
    closeModal() { this.afterUnload(); assistOS.UI.closeModal(this.element); }
    api(action, values = {}) { return codingSessionsRequest(action, this.directory, values, { signal: this.controller.signal }); }
    clearSessionMessage() {
        if (!this.sessionMessage) return;
        this.sessionMessage.row.classList.remove('has-message');
        this.sessionMessage.panel.remove();
        this.sessionMessage = null;
    }
    showSessionMessage(row, message, action) {
        this.clearSessionMessage();
        if (!row?.isConnected) { this.status.textContent = message; return; }
        this.status.textContent = '';
        const panel = document.createElement('div'); panel.className = 'coding-session-message';
        const text = document.createElement('p'); text.setAttribute('role', 'status'); text.textContent = message;
        if (action) {
            const button = document.createElement('button');
            button.type = 'button'; button.className = 'coding-session-message-action';
            button.textContent = action.label;
            button.addEventListener('click', () => { if (!this.busy && !this.closed) action.run(); });
            text.append(document.createTextNode(' '), button);
        }
        const close = document.createElement('button'); close.type = 'button'; close.className = 'coding-session-message-close';
        close.textContent = '×'; close.title = 'Dismiss message'; close.setAttribute('aria-label', 'Dismiss session message');
        close.addEventListener('click', () => {
            this.clearSessionMessage();
            row.querySelector('.coding-session-choice')?.focus();
        });
        panel.append(text, close);
        row.querySelectorAll('details[open]').forEach(menu => { menu.open = false; });
        row.classList.add('has-message'); row.append(panel);
        this.sessionMessage = { row, panel };
    }
    async run(operation, messageRow, { showLoading = true } = {}) {
        if (this.busy || this.closed) return;
        if (!isAdminUser(globalThis.window?.assistOS?.user)) { this.status.textContent = 'Administrator access is required.'; return; }
        this.busy = true;
        this.notice = '';
        if (showLoading) {
            this.form?.update();
            this.list.setAttribute('aria-busy', 'true');
        }
        try { await operation(); if (!this.closed && showLoading) this.status.textContent = this.notice || ''; }
        catch (error) { if (!this.closed) this.showSessionMessage(messageRow, error.message); }
        finally {
            this.busy = false;
            if (!this.closed && showLoading) {
                this.list.setAttribute('aria-busy', 'false');
                this.element.querySelector('[data-local-action="goBack"]').disabled = this.stack.length === 0;
                this.form?.update();
            }
        }
    }
    sessionBadges(entries, { title = '', roles = false, running = false, timestamp, timer } = {}) {
        const content = document.createElement('span'); content.className = 'coding-session-content';
        const primary = document.createElement('span'); primary.className = 'coding-session-primary';
        const users = document.createElement('span'); users.className = 'coding-session-users';
        for (const entry of entries) {
            const group = document.createElement('span'); group.className = 'coding-session-metadata';
            if (roles) {
                const role = document.createElement('span'); role.className = 'coding-session-role';
                role.textContent = entry.role === 'worker' ? 'Worker' : 'Supervisor'; group.append(role);
            }
            for (const [kind, value] of [['robot', entry.robotName || entry.robotId], ['agent', entry.codingAgent]]) {
                const pill = document.createElement('span'); pill.className = `coding-session-pill is-${kind}`;
                pill.textContent = value; pill.title = `${kind === 'robot' ? 'Robot' : 'Coding agent'}: ${value}`; group.append(pill);
            }
            if (entry.lastUsedBy) {
                const user = document.createElement('span'); user.className = 'coding-session-user';
                const role = roles ? `${entry.role === 'worker' ? 'Worker' : 'Supervisor'}: ` : '';
                user.textContent = `${role}Last used by ${entry.lastUsedBy}`; users.append(user);
            }
            primary.append(group);
        }
        if (title) { const caption = document.createElement('span'); caption.className = 'coding-session-caption'; caption.textContent = title; primary.append(caption); }
        if (running) { const status = document.createElement('span'); status.className = 'coding-session-running'; status.textContent = 'running'; primary.append(status); }
        const age = sessionAge(timestamp);
        if (age) {
            const time = document.createElement('time'); time.className = 'coding-session-age';
            time.dateTime = new Date(timestamp).toISOString(); time.title = new Date(timestamp).toLocaleString();
            time.textContent = age; primary.append(time);
        }
        const copy = document.createElement('span'); copy.className = 'coding-session-copy';
        copy.append(primary);
        if (users.childElementCount) copy.append(users);
        content.append(copy);
        if (timer?.enabled && Number.isInteger(timer.intervalMinutes) && timer.intervalMinutes > 0) {
            const minutes = timer.intervalMinutes;
            const hours = minutes % 60 === 0;
            const amount = hours ? minutes / 60 : minutes;
            const badge = document.createElement('span'); badge.className = 'coding-session-timer';
            badge.title = `Timer: ${amount} ${hours ? 'hour' : 'minute'}${amount === 1 ? '' : 's'}`;
            badge.setAttribute('aria-label', badge.title);
            const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            icon.setAttribute('viewBox', '0 0 24 24'); icon.setAttribute('aria-hidden', 'true');
            const face = document.createElementNS(icon.namespaceURI, 'circle');
            face.setAttribute('cx', '12'); face.setAttribute('cy', '14'); face.setAttribute('r', '8');
            const hands = document.createElementNS(icon.namespaceURI, 'path'); hands.setAttribute('d', 'M9 2h6M12 2v4M18 6l1-1M12 10v4l2 2');
            icon.append(face, hands); badge.append(icon, document.createTextNode(`${amount}${hours ? 'h' : 'm'}`));
            content.append(badge);
        }
        return content;
    }
    row(label, action, terminalId = null, running = false, content = null, pair = null, timerTarget = null, archived = null, attachAction = null) {
        const timer = timerTarget || (pair || terminalId ? { id: pair?.id || terminalId } : null);
        const row = document.createElement('div'); row.className = `coding-session-row${label.startsWith('+ ') ? ' is-new' : ''}`;
        row.dataset.searchText = label.toLocaleLowerCase();
        if (timer || archived) row.classList.add('has-actions');
        const button = document.createElement('button'); button.type = 'button'; button.className = 'coding-session-choice';
        const text = content || document.createElement('span'); if (!content) text.textContent = label; button.append(text);
        if (running && !content) {
            text.append(document.createTextNode(' · '));
            const status = document.createElement('span'); status.className = 'coding-session-running'; status.textContent = 'running'; text.append(status);
        }
        button.setAttribute('aria-label', `${archived ? 'Restore ' : ''}${label}${running ? ' · running' : ''}`);
        const description = [content?.querySelector('time')?.textContent, content?.querySelector('.coding-session-timer')?.title].filter(Boolean).join(' · ');
        if (description) button.setAttribute('aria-description', description);
        button.addEventListener('click', () => {
            if (!this.busy) { this.clearSessionMessage(); action(row); }
        }); row.append(button);
        if (timer || archived) {
            const menu = document.createElement('details');
            const summary = document.createElement('summary'); summary.textContent = '⋮'; summary.setAttribute('aria-label', `Actions for ${label}`);
            const actions = document.createElement('div'); actions.className = 'coding-session-actions';
            menu.append(summary, actions);
            if (!archived) {
                const openOptions = pair ? pair.roles.flatMap(role => ['chat', 'terminal'].map(surface => ({
                    label: `Open ${role.role} in ${surface === 'chat' ? 'WebChat' : 'terminal'}`, surface,
                    open: async () => (await this.api('open-role', { id: pair.id, role: role.role, surface: surface === 'chat' ? 'webchat' : 'terminal' })).attach,
                    chatLink: { sessionId: pair.id, role: role.role },
                }))) : [{ label: 'Open in terminal', surface: 'terminal', open: attachAction || (terminalId
                    ? () => mintLiveSessionAttach(terminalId)
                    : timer?.robot ? async () => (await this.api('launch', { robot: timer.robot, codingAgent: timer.codingAgent, resume: timer.id })).attach : null),
                    reopen: terminalId && !attachAction ? conflict => {
                        const saved = conflict.link;
                        if (!saved || saved.dir !== this.directory || !['conversation', 'robot', 'agent'].every(key => typeof saved[key] === 'string' && saved[key])) return null;
                        // A stopped process cannot mint attachment tokens. Resume its saved
                        // conversation using the identity returned by Router admission.
                        return async () => (await this.api('launch', { robot: saved.robot, codingAgent: saved.agent,
                            resume: saved.conversation, surface: 'terminal' })).attach;
                    } : undefined,
                }];
                for (const option of openOptions.filter(option => option.open)) {
                    const open = document.createElement('button'); open.type = 'button'; open.className = 'gray-button'; open.textContent = option.label;
                    open.addEventListener('click', () => {
                        if (!this.busy) option.surface === 'chat' ? this.openChat(option.chatLink, row)
                            : this.openExisting(option.open, option.surface, option.chatLink, row, option.reopen);
                    });
                    actions.append(open);
                }
                const timerButton = document.createElement('button'); timerButton.type = 'button'; timerButton.className = 'gray-button coding-timer-action'; timerButton.textContent = 'Configure timer';
                timerButton.addEventListener('click', () => { if (!this.busy) this.move({ step: 'timer', timerTarget: timer }); });
                actions.append(timerButton);
            }
            const options = archived ? [{ label: 'Restore', action: 'restore', values: { id: archived.archiveId } }] : pair ? [
                ...(pair.roles.some(role => role.running) ? [{ label: 'Kill', action: 'kill-pair' }] : []),
                { label: 'Archive', action: 'archive-pair' },
                { label: 'Delete configuration', action: 'delete-pair' },
            ] : [
                ...(terminalId ? [{ label: 'Kill', action: 'kill' }] : []),
                ...(timer.robot || terminalId && timer.id === terminalId ? [{ label: 'Archive', action: 'archive', values: terminalId ? { id: terminalId } : timer }]
                    : [{ label: 'Archive pair', action: 'archive-pair', values: timer }]),
            ];
            for (const option of options) {
                const button = document.createElement('button'); button.type = 'button'; button.className = 'gray-button'; button.textContent = option.label;
                if (['kill', 'kill-pair', 'delete-pair'].includes(option.action)) button.classList.add('coding-destructive-action');
                if (option.action === 'delete-pair') button.title = 'Remove this pair configuration; keep both sessions and their conversations.';
                button.addEventListener('click', () => {
                    if (this.busy) return;
                    if (option.action !== 'restore' && button.dataset.confirm !== 'true') { button.dataset.confirm = 'true'; button.textContent = `Confirm ${option.label.toLowerCase()}`; return; }
                    void this.run(async () => {
                        const result = await this.api(option.action, option.values || { id: pair?.id || terminalId });
                        if (option.action === 'archive-pair' && this.state.step === 'roles') { this.stack = []; this.state = { mode: 'supervised', step: 'pairs' }; }
                        await this.render();
                        if (result.historySaved === false) this.notice = 'The process was stopped, but its latest history could not be read. Previously saved conversations are still shown.';
                    });
                });
                actions.append(button);
            }
            row.append(menu);
        }
        this.list.append(row);
    }
    move(state) { this.stack.push({ ...this.state }); this.state = { ...this.state, ...state }; void this.refresh(); }
    async goBack() {
        if (this.busy || this.confirmingBack) return;
        if (this.state.step === 'timer' && this.form?.hasChanges()) {
            const form = this.form;
            this.confirmingBack = true;
            let choice;
            try { choice = await form.confirmLeave(); }
            finally { this.confirmingBack = false; }
            if (this.closed || this.form !== form) return;
            if (choice === 'save') { await form.save(); return; }
            if (choice !== 'discard') return;
        }
        this.state = this.stack.pop() || { step: 'sessions', mode: 'coding', role: 'supervisor' };
        await this.refresh();
    }
    codingMode() { if (this.busy) return; this.stack = []; this.state = { step: 'sessions', mode: 'coding', role: 'supervisor' }; return this.refresh(); }
    supervisedMode() { if (this.busy) return; this.stack = []; this.state = { step: 'pairs', mode: 'supervised', role: 'supervisor' }; return this.refresh(); }
    archivedMode() { if (this.busy) return; this.stack = []; this.state = { step: 'archived', mode: 'archived' }; return this.refresh(); }
    async refresh() { this.clearSessionMessage(); await this.run(() => this.render()); }
    openChat(link, row) {
        return this.openExisting(async () => (await (link.role
            ? this.api('open-role', { id: link.sessionId, role: link.role, surface: 'webchat' })
            : this.api('launch', { robot: link.robot, codingAgent: link.codingAgent, resume: link.sessionId, surface: 'webchat' }))).attach,
        'chat', link, row);
    }
    openLiveChat(entry, row) {
        const suffix = entry.profileId?.split('.').at(-1);
        const sessionId = entry.nativeSessionId || (/^[rn]-/u.test(suffix || '') ? suffix.slice(2)
            : /^p-[a-f0-9-]{36}$/u.test(suffix || '') ? `pending-${suffix.slice(2)}` : null);
        if (!sessionId) {
            const message = 'This older terminal has no saved conversation ID. Stop it and reopen its saved session to use WebChat.';
            if (row) this.showSessionMessage(row, message); else this.status.textContent = message;
            return;
        }
        return this.openChat({ sessionId, robot: entry.robotId, codingAgent: entry.codingAgent }, row);
    }
    sessionUrl(attach, surface, link = {}) {
        if (surface !== 'chat') return buildTerminalLaunchUrl({ attach });
        if (!/^[A-Za-z0-9_-]{32}$/u.test(attach || '')) throw new Error('Invalid session handoff.');
        return `/webchat?${new URLSearchParams({ mode: 'coding', dir: this.directory, ...link })}#${new URLSearchParams({ attach })}`;
    }
    navigateSession(popup, attach, surface, link) {
        if (surface !== 'chat') return navigateTerminalWindow(popup, { attach });
        popup.opener = null;
        popup.location.replace(this.sessionUrl(attach, surface, link));
        return true;
    }
    async openExisting(action, surface = 'terminal', link, row, reopen) {
        if (this.busy || this.closed) return;
        this.clearSessionMessage();
        let readyUrl;
        await this.run(async () => {
            // Resolve the requested interface before opening a tab. A conflict stays in this
            // modal, without changing focus, navigating Explorer or rebuilding its session list.
            let attach;
            try { attach = await action(); }
            catch (error) {
                if (!this.closed && row?.isConnected
                    && error.code === 'CODING_SESSIONS_INTERFACE_CONFLICT'
                    && error.conflict?.surface === (surface === 'chat' ? 'terminal' : 'webchat')
                    && /^[A-Za-z0-9_-]{32}$/u.test(error.conflict?.terminalId || '')) {
                    const resume = reopen ? reopen(error.conflict) : action;
                    if (resume) {
                        const source = surface === 'chat' ? 'Terminal' : 'WebChat';
                        const destination = surface === 'chat' ? 'WebChat' : 'Terminal';
                        this.showSessionMessage(row, `This conversation is already open in ${source}.`, {
                            label: `Kill current session and open in ${destination}`,
                            run: () => this.switchInterface(error.conflict.terminalId, resume, surface, link, row),
                        });
                        return;
                    }
                }
                throw error;
            }
            if (this.closed) return;
            const url = this.sessionUrl(attach, surface, link);
            const popup = reserveTerminalWindow();
            if (!popup) { readyUrl = url; return; }
            if (!this.navigateSession(popup, attach, surface, link)) {
                throw new Error('Could not open the session tab. The session remains in Live Sessions.');
            }
        }, row, { showLoading: false });
        if (readyUrl && !this.closed) {
            // Browsers may require a fresh click after the asynchronous handoff. Reuse the
            // single-use token instead of launching again or navigating the current page.
            const open = document.createElement('a');
            open.href = readyUrl; open.target = '_blank'; open.rel = 'noopener noreferrer';
            open.referrerPolicy = 'no-referrer';
            open.textContent = surface === 'chat' ? 'Open in WebChat' : 'Open in terminal';
            this.status.replaceChildren(document.createTextNode('Session ready. '), open);
        }
    }
    async switchInterface(terminalId, action, surface, link, row) {
        if (this.busy || this.closed) return;
        // Reserve the destination during the explicit click so popup blocking cannot
        // leave a stopped conversation without its requested tab.
        const popup = reserveTerminalWindow();
        if (!popup) { this.showSessionMessage(row, 'Allow popups, then reopen the conversation to switch interfaces.'); return; }
        this.clearSessionMessage();
        await this.run(async () => {
            let navigated = false;
            try {
                await this.api('kill', { id: terminalId });
                if (this.closed || popup.closed) return;
                const attach = await action();
                if (this.closed || popup.closed) return;
                navigated = this.navigateSession(popup, attach, surface, link);
            } finally { if (!navigated) popup.close(); }
        }, row, { showLoading: false });
    }
    open(action, surface = 'terminal') {
        // Reserve synchronously during the click, before awaiting network requests.
        const popup = reserveTerminalWindow();
        if (!popup) { this.status.textContent = 'Allow popups to open the session in a new tab.'; return; }
        void this.run(async () => {
            let navigated = false;
            try {
                this.status.textContent = 'Opening the coding session… Preparing its environment can take a moment after startup.';
                const attach = await action();
                if (this.closed) { popup.close(); return; }
                if (!this.navigateSession(popup, attach, surface)) throw new Error('Could not open the session tab. The session remains in Live Sessions.');
                navigated = true;
                if (this.state.step === 'new') {
                    this.stack = [];
                    this.state = { mode: this.state.mode, step: this.state.mode === 'coding' ? 'sessions' : 'pairs', role: 'supervisor' };
                }
                await this.render();
            } catch (error) { if (!navigated) popup.close(); throw error; }
        });
    }
    openPair(choices, surface = 'terminal') {
        if (this.busy || this.closed || !isAdminUser(globalThis.window?.assistOS?.user)) return;
        // Reserve only the Supervisor tab during the click. Pair creation still starts both roles.
        const supervisor = reserveTerminalWindow();
        if (!supervisor) {
            this.status.textContent = 'The browser blocked the Supervisor tab. Allow popups for this site and try again.';
            return;
        }
        let navigated = false;
        void this.run(async () => {
            let created = false;
            try {
                const result = await this.api('create-pair', { ...choices, surface: surface === 'chat' ? 'webchat' : 'terminal' });
                created = true;
                if (this.closed) return;
                this.stack = [];
                this.state = { mode: 'supervised', step: 'pairs', role: 'supervisor' };
                navigated = this.navigateSession(supervisor, result.attach, surface);
                await this.render();
                if (!navigated) throw new Error('Both processes are running, but the Supervisor tab could not open. Open Supervisor from the session list.');
                supervisor.focus?.();
            } catch (error) {
                if (created && !this.closed) {
                    this.stack = [];
                    this.state = { mode: 'supervised', step: 'pairs', role: 'supervisor' };
                    await this.render();
                }
                throw error;
            } finally {
                if (!navigated) supervisor.close();
            }
        });
    }
    savedRow(entry) {
        this.row(`robot: ${entry.robotName || entry.robotId} · coding agent: ${entry.codingAgent} · ${sessionTitle(entry)}`,
            row => this.openChat({ sessionId: entry.id, robot: entry.robotId, codingAgent: entry.codingAgent }, row), null, false, this.sessionBadges([entry], { title: sessionTitle(entry), timestamp: entry.updatedAt || entry.createdAt, timer: entry.timer }), null,
            { id: entry.id, robot: entry.robotId, codingAgent: entry.codingAgent });
    }
    async render() {
        this.clearSessionMessage();
        this.form?.dispose?.(); this.form = null;
        const { step, mode } = this.state;
        const key = JSON.stringify(this.state);
        const scrollTop = key === this.screenKey ? this.list.scrollTop : 0;
        this.screenKey = key;
        this.list.replaceChildren();
        for (const [id, active] of [['codingTab', mode === 'coding'], ['supervisedTab', mode === 'supervised'], ['archivedTab', mode === 'archived']]) {
            const tab = this.element.querySelector(`#${id}`);
            tab.setAttribute('aria-selected', String(active));
            tab.tabIndex = active ? 0 : -1;
        }
        this.element.querySelector('#codingPanel').setAttribute('aria-labelledby', `${mode}Tab`);
        if (step === 'timer') {
            this.heading.textContent = 'Configure session timer';
            const result = await this.api('get-timer', this.state.timerTarget);
            if (this.closed) return;
            this.form = createTimerForm(this.list, { ...result, isBusy: () => this.busy,
                cancel: () => this.goBack(),
                save: timer => this.run(async () => {
                    await this.api('set-timer', { ...this.state.timerTarget, timer });
                    this.state = this.stack.pop() || { step: 'sessions', mode: 'coding' };
                    await this.render();
                    this.notice = 'Timer settings saved.';
                }),
            });
        } else if (step === 'new') {
            this.heading.textContent = mode === 'supervised' ? 'New supervised session' : 'New coding session';
            const { robots = [], codingAgents = [], timerDefaults } = await this.api('robots');
            if (this.closed) return;
            this.form = createSessionForm({ host: this.list, mode, robots, codingAgents, timerDefaults, draft: this.draft,
                isBusy: () => this.busy,
                submit: (choices, surface) => mode === 'supervised' ? this.openPair(choices, surface)
                    : this.open(async () => (await this.api('launch', { robot: choices.session.robotId, codingAgent: choices.session.codingAgent, resume: null, timer: choices.timer, surface: surface === 'chat' ? 'webchat' : 'terminal' })).attach, surface),
            });
        } else if (step === 'archived') {
            this.heading.textContent = 'Archived sessions';
            const { sessions = [] } = await this.api('archived');
            for (const entry of sessions) {
                const pair = entry.kind === 'pair';
                const label = pair ? entry.roles.map(role => `${role.role}: ${role.robotName || role.robotId} · ${role.codingAgent}`).join(' → ') : sessionTitle(entry);
                this.row(label, () => this.run(async () => { await this.api('restore', { id: entry.archiveId }); await this.render(); }), null, false,
                    this.sessionBadges(pair ? entry.roles : [entry], { title: pair ? '' : label, roles: pair, timestamp: entry.archivedAt }), null, null, entry);
            }
            if (!sessions.length) this.notice = 'No archived sessions in this folder.';
        } else if (step === 'sessions') {
            this.heading.textContent = 'Coding sessions';
            this.row('+ New coding session', () => { this.draft = {}; this.move({ step: 'new' }); });
            const result = await this.api('overview');
            for (const entry of result.running || []) this.row(`● robot: ${entry.robotName || entry.robotId} · coding agent: ${entry.codingAgent}${` · ${sessionTitle(entry)}`}`, row => this.openLiveChat(entry, row), entry.id, true, this.sessionBadges([entry], { title: sessionTitle(entry), running: true, timestamp: entry.lastActivityAt || entry.createdAt, timer: entry.timer }));
            for (const entry of result.sessions || []) this.savedRow(entry);
            this.notice = result.errors?.length ? `Some histories could not be updated: ${result.errors.join(', ')}. Previously saved sessions are still shown.` : '';
        } else if (step === 'pairs' || step === 'roles') {
            const { pairs } = await this.api('pairs');
            if (step === 'pairs') {
                this.heading.textContent = 'Supervised sessions';
                this.row('+ New supervised session', () => { this.draft = {}; this.move({ step: 'new' }); });
                for (const pair of pairs) this.row(`${pair.roles.some(item => item.running) ? '● ' : ''}${pair.roles.map(item => `${item.role === 'worker' ? 'Worker' : 'Supervisor'}: robot: ${item.robotName || item.robotId} · coding agent: ${item.codingAgent}`).join(' → ')} · ${new Date(pair.createdAt).toLocaleString()}`,
                    () => this.move({ step: 'roles', pairId: pair.id }), null, false, this.sessionBadges(pair.roles, { roles: true, timestamp: pair.updatedAt || pair.createdAt, running: pair.roles.some(item => item.running), timer: pair.timer }), pair);
            } else {
                this.heading.textContent = 'Choose a role';
                const pair = pairs.find(entry => entry.id === this.state.pairId);
                if (!pair) throw new Error('This supervised session is no longer available. Go back and refresh.');
                for (const entry of pair.roles) this.row(`${entry.running ? '● ' : ''}${entry.role === 'worker' ? 'Worker' : 'Supervisor'} · robot: ${entry.robotName || entry.robotId} · coding agent: ${entry.codingAgent}`,
                    row => this.openChat({ sessionId: pair.id, role: entry.role }, row), entry.running ? entry.terminalId : null, entry.running, this.sessionBadges([entry], { title: sessionTitle({ ...entry, createdAt: entry.createdAt || pair.createdAt }), roles: true, running: entry.running, timestamp: entry.lastActivityAt || pair.updatedAt || pair.createdAt, timer: pair.timer }), null, { id: pair.id }, null, async () => (await this.api('open-role', { id: pair.id, role: entry.role })).attach);
            }
        }
        this.list.scrollTop = scrollTop;
    }
}
