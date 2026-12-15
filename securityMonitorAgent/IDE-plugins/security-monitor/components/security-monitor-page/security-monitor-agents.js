import { MODES, RULE_IDS, TOOLS, args, normalizeAgents, policySaveMessage } from './security-monitor-contract.js';
import { agentLabel, button, clear, el } from './security-monitor-dom.js';
import { agentDisplayName, displaySafe, formatTime, learningText } from './security-monitor-model.js';

const LOAD_FAILED = 'Agents could not be loaded. Use Reload to try again.';

function role(root, name) {
    return root.querySelector(`[data-role="${name}"]`);
}

// The rules an agent is excepted from, as the summary of its editor.
const EXCEPTION_LABELS = {
    R6: 'R6 (high CPU)',
    'resource-cpu': 'CPU alert',
    'resource-memory': 'Memory alert',
    'resource-disk-io': 'Disk I/O alert',
    'resource-disk-written': 'Cumulative writes alert',
    'resource-disk-footprint': 'Open file space alert',
    'resource-runtime': 'Running time alert',
};

function exceptionSummary(exceptions) {
    return exceptions.size ? RULE_IDS.filter((rule) => exceptions.has(rule)).join(', ') : 'None';
}

// Learning as a badge: learned, learning with its end time, or the state as the monitor names it.
function learningBadge(learning) {
    if (!learning?.state) return '—';
    if (learning.state === 'learned') return el('span', { className: 'status-badge success', text: 'Learned' });
    const text = learningText(learning);
    if (learning.state === 'learning') {
        const until = text.startsWith('Learning until ') ? text.slice('Learning '.length) : '';
        return [el('span', { className: 'status-badge sm-learning', text: 'Learning' }), until ? ' ' : null, until ? el('span', { className: 'sm-sub', text: until }) : null];
    }
    return el('span', { className: 'status-badge', text });
}

function offText(agent) {
    return `Monitoring off${agent.offSince ? ` since ${formatTime(agent.offSince)}` : ''}${agent.offBy ? `, by ${agent.offBy}` : ''}`;
}

// Agents tab: one row per agent with its monitoring switch, mode, rule exceptions and "learn again", plus one row
// for Ploinky itself, which has no switch and is always watched.
export class SecurityMonitorAgents {
    constructor(root, { callMonitor, setStatus = () => {}, onChanged = () => {} }) {
        this.root = root;
        this.callMonitor = callMonitor;
        this.setStatus = setStatus;
        this.onChanged = onChanged;
        this.agents = [];
        this.confirming = new Set();
        this.busy = new Set();
        // Edits to mode and exceptions that are not saved yet, per agent.
        this.edits = new Map();
        this.failed = false;
    }

    initialize() {
        this.rows = role(this.root, 'agents-rows');
        this.empty = role(this.root, 'agents-empty');
    }

    async load() {
        try {
            this.agents = normalizeAgents(await this.callMonitor(TOOLS.agentsList, {}));
            this.failed = false;
        } catch {
            this.failed = true;
            this.setStatus(LOAD_FAILED);
        }
        this.render();
        return this.agents;
    }

    render() {
        if (!this.rows) return;
        const ordered = [...this.agents.filter((agent) => !agent.isPloinky), ...this.agents.filter((agent) => agent.isPloinky)];
        clear(this.rows, ordered.map((agent) => (agent.isPloinky ? this.ploinkyRow(agent) : this.agentRow(agent))));
        if (this.empty) {
            this.empty.hidden = this.agents.length > 0;
            this.empty.textContent = this.failed ? LOAD_FAILED : 'No agents are known yet.';
        }
    }

    // Ploinky's own programs: a normal list, rule exceptions and "Learn again", but no switch and no mode.
    ploinkyRow(agent) {
        const busy = this.busy.has(agent.agent);
        const summary = el('summary');
        const save = button('Save changes', () => this.saveExceptions(agent, exceptions), { variant: 'primary', disabled: busy });
        const { boxes, exceptions } = this.exceptionEditor(agent, busy, () => agent.mode, () => this.showEdited(save, summary, exceptions));
        this.showSaved(agent, save, summary, exceptions);
        return el('tr', { data: { agent: agent.agent, kind: 'ploinky' } },
            el('td', {}, el('strong', { className: 'sm-agent-name', text: agentDisplayName('ploinky') })),
            el('td', { attrs: { colspan: '2' } }, el('span', { className: 'status-badge', text: 'Always on' }), ' ',
                el('span', { className: 'sm-sub sm-inline-note', text: 'Ploinky\'s own programs are always watched.' })),
            el('td', {}, this.exceptionDetails(summary, boxes)),
            el('td', {}, learningBadge(agent.learning)),
            el('td', { className: 'sm-num', text: String(agent.knownPrograms) }),
            el('td', { className: 'sm-time', text: formatTime(agent.lastSeenAt) }),
            el('td', { className: 'sm-row-actions' }, save, button('Learn again', () => this.learnAgain(agent), { disabled: busy })));
    }

    // A row's Save button shows only while it has unsaved edits; the exception summary follows the boxes.
    showEdited(save, summary, exceptions) {
        save.hidden = false;
        summary.textContent = exceptionSummary(exceptions);
    }

    showSaved(agent, save, summary, exceptions) {
        save.hidden = !this.edits.has(agent.agent);
        summary.textContent = exceptionSummary(exceptions);
    }

    // The rule boxes of one agent. Unsaved edits are kept per agent, so a redraw never undoes them. The agent's R6 switch is
    // shown as an exception only when the row is first drawn from the monitor's answer (there is no edit yet).
    exceptionEditor(agent, busy, currentMode, onEdit = () => {}) {
        const edit = this.edits.get(agent.agent);
        const exceptions = new Set(edit ? edit.exceptions : [...agent.exceptions, ...(agent.r6Disabled ? ['R6'] : [])]);
        const boxes = RULE_IDS.map((rule) => {
            const box = el('input', { type: 'checkbox', checked: exceptions.has(rule), disabled: busy, attrs: { 'aria-label': `Exception for ${rule}` },
                on: { change: () => {
                    if (box.checked) exceptions.add(rule); else exceptions.delete(rule);
                    this.edits.set(agent.agent, { mode: currentMode(), exceptions: [...exceptions] });
                    onEdit();
                } } });
            return el('label', { className: 'sm-check' }, box, EXCEPTION_LABELS[rule] || rule);
        });
        return { boxes, exceptions, edit };
    }

    exceptionDetails(summary, boxes) {
        return el('details', { className: 'sm-exceptions' }, summary, el('div', { className: 'sm-check-grid' }, boxes));
    }

    agentRow(agent) {
        const busy = this.busy.has(agent.agent);
        const edit = this.edits.get(agent.agent) || { mode: agent.mode };
        let modeSelect = null;
        const summary = el('summary');
        const save = button('Save changes', () => this.saveMode(agent, modeSelect, exceptions), { variant: 'primary', disabled: busy });
        const edited = () => this.showEdited(save, summary, exceptions);
        const { boxes, exceptions } = this.exceptionEditor(agent, busy, () => modeSelect.value, edited);
        modeSelect = el('select', { className: 'form-input', attrs: { 'aria-label': `Mode of ${displaySafe(agent.agent, 120)}` }, disabled: busy || !agent.monitoringEnabled,
            on: { change: () => { this.edits.set(agent.agent, { mode: modeSelect.value, exceptions: [...exceptions] }); edited(); } } },
        MODES.map((mode) => el('option', { value: mode, text: mode === 'strict' ? 'Strict' : 'Relaxed' })));
        modeSelect.value = edit.mode;
        this.showSaved(agent, save, summary, exceptions);
        return el('tr', { data: { agent: agent.agent, kind: 'agent' } },
            el('td', {}, el('strong', {}, agentLabel(agent.agent)),
                agent.monitoringEnabled ? null : el('span', { className: 'sm-warn sm-block', data: { role: 'off-since' }, text: offText(agent) })),
            el('td', {}, this.switchControl(agent, busy)),
            el('td', {}, modeSelect),
            el('td', {}, this.exceptionDetails(summary, boxes)),
            el('td', {}, learningBadge(agent.learning)),
            el('td', { className: 'sm-num', text: String(agent.knownPrograms) }),
            el('td', { className: 'sm-time', text: formatTime(agent.lastSeenAt) }),
            el('td', { className: 'sm-row-actions' }, save, button('Learn again', () => this.learnAgain(agent), { disabled: busy || !agent.monitoringEnabled })));
    }

    // Explorer's switch (as in Settings and the Cache panel). Switching off asks first; switching on does not.
    switchControl(agent, busy) {
        if (this.confirming.has(agent.agent)) {
            return el('div', { className: 'sm-switch-confirm' },
                el('p', { className: 'sm-warn', text: 'Nothing will be collected for this agent while monitoring is off, and the page shows the gap.' }),
                button('Confirm: switch off', () => this.setMonitoring(agent, false), { variant: 'danger', disabled: busy, attrs: { 'data-role': 'switch-confirm' } }),
                button('Cancel', () => { this.confirming.delete(agent.agent); this.render(); }));
        }
        const on = agent.monitoringEnabled;
        return el('button', {
            type: 'button', className: `sm-switch${on ? ' on' : ''}`, disabled: busy,
            attrs: { role: 'switch', 'aria-checked': String(on), 'aria-label': `Monitoring of ${displaySafe(agent.agent, 120)}`, 'data-role': 'switch' },
            on: { click: on ? () => { this.confirming.add(agent.agent); this.render(); } : () => this.setMonitoring(agent, true) },
        }, el('span', { className: 'sm-switch-track' }, el('span', { className: 'sm-switch-thumb' })), el('span', { className: 'sm-switch-text', text: on ? 'On' : 'Off' }));
    }

    async mutate(agent, tool, payload, done) {
        if (this.busy.has(agent.agent)) return;
        this.busy.add(agent.agent);
        this.render();
        try {
            const result = await this.callMonitor(tool, payload);
            this.confirming.delete(agent.agent);
            this.edits.delete(agent.agent);
            this.setStatus(tool === TOOLS.monitoringSet ? policySaveMessage(result.policy, done) : done);
        } catch (error) {
            this.setStatus(`The change was not saved: ${displaySafe(error?.message, 200) || 'the monitor did not answer.'}`);
        } finally {
            this.busy.delete(agent.agent);
        }
        await this.load();
        this.onChanged();
    }

    setMonitoring(agent, enabled) {
        return this.mutate(agent, TOOLS.monitoringSet, args.monitoringSet(agent.agent, enabled), enabled ? 'Monitoring switched on.' : 'Monitoring switched off.');
    }

    saveMode(agent, modeSelect, exceptions) {
        return this.mutate(agent, TOOLS.modeSet, args.modeSet(agent.agent, modeSelect.value, RULE_IDS.filter((rule) => exceptions.has(rule))), 'Mode and exceptions saved.');
    }

    saveExceptions(agent, exceptions) {
        return this.mutate(agent, TOOLS.modeSet, args.modeSet(agent.agent, undefined, RULE_IDS.filter((rule) => exceptions.has(rule))), 'Exceptions saved.');
    }

    learnAgain(agent) {
        return this.mutate(agent, TOOLS.learnAgain, args.learnAgain(agent.agent), 'Learning restarted for this agent.');
    }
}
