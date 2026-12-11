import { TOOLS, args, normalizePrograms, programsTotal } from './security-monitor-contract.js';
import { button, clear, el } from './security-monitor-dom.js';
import { agentDisplayName, displaySafe, formatTime } from './security-monitor-model.js';

function role(root, name) {
    return root.querySelector(`[data-role="${name}"]`);
}

export const PAGE_SIZE = 200;

// Programs tab: what the monitor treats as normal for one agent, with the first-seen date and a remove action.
// Removing an entry makes that program alert the next time it appears.
export class SecurityMonitorPrograms {
    constructor(root, { callMonitor, setStatus = () => {}, onChanged = () => {} }) {
        this.root = root;
        this.callMonitor = callMonitor;
        this.setStatus = setStatus;
        this.onChanged = onChanged;
        this.agents = [];
        this.agent = '';
        this.programs = [];
        this.confirming = null;
        this.removing = new Set();
        this.token = 0;
        this.offset = 0;
        this.total = null;
    }

    initialize() {
        this.select = role(this.root, 'programs-agent');
        this.rows = role(this.root, 'programs-rows');
        this.empty = role(this.root, 'programs-empty');
        this.pager = role(this.root, 'programs-pager');
        this.select?.addEventListener('change', () => {
            this.agent = this.select.value;
            this.offset = 0;
            void this.load();
        });
    }

    // The agent choices come from the Agents tab's list; Ploinky's own programs have a normal list too, and come last.
    setAgents(agents) {
        this.agents = [...agents.filter((agent) => !agent.isPloinky), ...agents.filter((agent) => agent.isPloinky)].map((agent) => agent.agent);
        if (!this.agents.includes(this.agent)) { this.agent = this.agents[0] || ''; this.offset = 0; }
        if (this.select) {
            clear(this.select, this.agents.map((agent) => el('option', { value: agent, text: agentDisplayName(agent) })));
            this.select.value = this.agent;
        }
    }

    async load() {
        const token = (this.token += 1);
        this.confirming = null;
        if (!this.agent) {
            this.programs = [];
            this.total = null;
            this.render('Select an agent.');
            return;
        }
        try {
            let payload = await this.callMonitor(TOOLS.programsList, args.programsList(this.agent, { limit: PAGE_SIZE, offset: this.offset }));
            if (token !== this.token) return;
            let total = programsTotal(payload);
            // Entries were removed since the page was drawn: show the last page that exists, not an empty one.
            if (this.offset > 0 && total !== null && this.offset >= total) {
                this.offset = total > 0 ? Math.floor((total - 1) / PAGE_SIZE) * PAGE_SIZE : 0;
                payload = await this.callMonitor(TOOLS.programsList, args.programsList(this.agent, { limit: PAGE_SIZE, offset: this.offset }));
                if (token !== this.token) return;
                total = programsTotal(payload);
            }
            this.programs = normalizePrograms(payload);
            this.total = total;
            this.render();
        } catch {
            if (token !== this.token) return;
            this.programs = [];
            this.total = null;
            this.render('Known programs could not be loaded. Use Reload to try again.');
        }
    }

    render(message = '') {
        if (!this.rows) return;
        clear(this.rows, this.programs.map((program) => this.row(program)));
        if (this.empty) {
            this.empty.hidden = this.programs.length > 0 && !message;
            this.empty.textContent = message || 'No known programs for this agent yet.';
        }
        this.renderPager(message);
    }

    // "Showing 1-200 of 450" with Previous and Next. The total is the monitor's count of the agent's normal list.
    renderPager(message) {
        if (!this.pager) return;
        const shown = this.programs.length;
        const last = this.offset + shown;
        const hasNext = this.total === null ? shown >= PAGE_SIZE : last < this.total;
        this.pager.hidden = Boolean(message) || (shown === 0 && this.offset === 0);
        clear(this.pager,
            el('span', { className: 'sm-hint', text: `Showing ${shown ? this.offset + 1 : 0}\u2013${last}${this.total === null ? '' : ` of ${this.total}`}` }),
            button('Previous', () => this.goto(this.offset - PAGE_SIZE), { disabled: this.offset === 0 }),
            button('Next', () => this.goto(this.offset + PAGE_SIZE), { disabled: !hasNext }));
    }

    goto(offset) {
        this.offset = Math.max(0, offset);
        return this.load();
    }

    row(program) {
        const confirming = this.confirming === program.key;
        return el('tr', { data: { programKey: program.key } },
            el('td', { text: program.name }),
            el('td', { text: program.exePath || '—' }),
            el('td', { className: 'sm-mono', text: program.exeSha256 || '—' }),
            el('td', { text: program.scriptPath || '—' }),
            el('td', { className: 'sm-mono', text: program.scriptSha256 || '—' }),
            el('td', { text: formatTime(program.firstSeenAt) }),
            el('td', { text: formatTime(program.lastSeenAt) }),
            el('td', {}, confirming
                ? [button('Confirm: remove', () => this.remove(program), { variant: 'danger' }), button('Cancel', () => { this.confirming = null; this.render(); })]
                : button('Remove', () => { this.confirming = program.key; this.render(); })));
    }

    async remove(program) {
        // A second press while the first is still on its way must not send a second call.
        if (this.removing.has(program.key)) return;
        this.removing.add(program.key);
        try {
            await this.callMonitor(TOOLS.programRemove, args.programRemove(this.agent, program.key));
            this.setStatus('Removed. This program will alert the next time it appears.');
        } catch (error) {
            this.setStatus(`The entry was not removed: ${displaySafe(error?.message, 200) || 'the monitor did not answer.'}`);
        } finally {
            this.removing.delete(program.key);
        }
        await this.load();
        this.onChanged();
    }
}
