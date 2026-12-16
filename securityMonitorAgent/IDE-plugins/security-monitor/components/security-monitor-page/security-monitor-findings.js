import {
    FINDINGS_LIMIT, FINDING_STATUSES, NOTE_MAX_LENGTH, STOP_OUTCOMES, TOOLS, args, normalizeFinding, normalizeFindings,
} from './security-monitor-contract.js';
import { agentLabel, button, clear, el, factList } from './security-monitor-dom.js';
import {
    STOP_MESSAGES, agentDisplayName, compareFindings, coverageGroups, describeFacts, displaySafe, formatTime, isScanCoverageFinding,
    programNameAlert, scanFacts, stopEligibility, stopOutcomeMessage, stopState,
} from './security-monitor-model.js';
import { runStop } from './security-monitor-stop.js';

const POLL_INTERVAL_MS = 10_000;
const STATUS_LABELS = Object.freeze({ open: 'Open', acknowledged: 'Acknowledged', dismissed: 'Dismissed', false_positive: 'False positive' });
const FILTER_LABELS = Object.freeze({ ...STATUS_LABELS, false_positive: 'False positives' });
const ACTION_MESSAGES = Object.freeze({
    acknowledge: 'Finding acknowledged.',
    dismiss: 'Finding dismissed.',
    false_positive: 'Finding marked as a false positive.',
    reopen: 'Finding reopened.',
    note: 'Note added.',
});
const LOAD_FAILED = 'Findings could not be loaded. Retrying automatically.';
const EMPTY = Object.freeze({
    open: 'No open findings.',
    acknowledged: 'No acknowledged findings.',
    dismissed: 'No dismissed findings.',
    false_positive: 'No false positives.',
});

const METRIC_NAMES = {
    cpu: 'CPU usage', memory: 'Resident memory', diskIo: 'Disk I/O', diskWritten: 'Disk writes since start',
    diskFootprint: 'Disk space in open files', runtime: 'Running time',
};

function resourceMeasurement({ facts, program }) {
    if (!Object.hasOwn(METRIC_NAMES, facts.metric)) return null;
    const format = value => Number(value.toFixed(3));
    const measured = facts.value === null ? 'unavailable' : `${facts.partial ? 'at least ' : ''}${format(facts.value)} ${facts.unit}`;
    const details = [`${METRIC_NAMES[facts.metric]} for PID ${program.pid ?? 'unknown'} reached ${measured}.`,
        `The threshold was ${facts.threshold} ${facts.unit}.`];
    if (facts.observedSeconds !== null && facts.sustainSeconds > 0) {
        details.push(`It stayed at or above the threshold for ${format(facts.observedSeconds)} seconds (required duration ${facts.sustainSeconds} seconds).`);
    }
    if (facts.partial) details.push('Only part of the measurement was available.');
    return el('section', { className: 'sm-rule-reason' },
        el('h3', { text: 'Resource measurement' }), el('p', { text: details.join(' ') }));
}

function role(root, name) {
    return root.querySelector(`[data-role="${name}"]`);
}

// Scan facts with the fingerprint and rule set drawn as identifiers.
const SCAN_ID_LABELS = new Set(['SHA-256', 'Rule set']);
function scanIdFacts(scan) {
    return scanFacts(scan).map(([label, value]) => (SCAN_ID_LABELS.has(label) ? [label, value, { id: true }] : [label, value]));
}

function severityBadge(severity) {
    const level = /^(high|medium|low)$/.test(severity) ? severity : 'unknown';
    return el('span', { className: `status-badge sm-severity-${level}`, text: severity || '—' });
}

// Findings tab: the list, one selected finding in detail, its actions and its stop button.
export class SecurityMonitorFindings {
    constructor(root, { callMonitor, disable, setStatus = () => {}, schedule = (callback, ms) => setTimeout(callback, ms), unschedule = (timer) => clearTimeout(timer) }) {
        // A browser's timers throw "Illegal invocation" when called as methods of this object, so the defaults call them plainly.
        this.root = root;
        this.callMonitor = callMonitor;
        this.disable = disable;
        this.setStatus = setStatus;
        this.schedule = schedule;
        this.unschedule = unschedule;
        this.filter = 'open';
        this.findings = [];
        this.cursors = [];
        this.loadToken = 0;
        this.groups = new Map();
        this.selectedId = null;
        this.drafts = new Map();
        this.flows = new Map();
        this.busy = new Set();
        this.timer = null;
        this.controller = null;
        this.loadFailed = false;
        this.signature = '';
        this.externalSelection = null;
    }

    initialize() {
        this.filters = role(this.root, 'findings-filters');
        this.rows = role(this.root, 'findings-rows');
        this.pager = role(this.root, 'findings-pager');
        this.pagerSignature = '';
        this.empty = role(this.root, 'findings-empty');
        this.detail = role(this.root, 'finding-detail');
        this.detailRow = null;
        this.signature = '';
        this.renderFilters();
    }

    // The tab becomes visible: load now, then refresh until it is hidden.
    async activate() {
        this.deactivate();
        if (this.cursors.length) this.resetPage([]);
        const controller = new AbortController();
        this.controller = controller;
        await this.load();
        if (controller.signal.aborted) return;
        const tick = () => {
            this.timer = this.schedule(async () => {
                await this.load({ quiet: true });
                if (!controller.signal.aborted) tick();
            }, POLL_INTERVAL_MS);
        };
        tick();
    }

    // Hiding the tab stops the refresh and drops a list request that is still open. A stop flow is not touched.
    deactivate() {
        this.externalRequest = null;
        this.loadToken += 1;
        this.controller?.abort();
        this.controller = null;
        if (this.timer !== null) this.unschedule(this.timer);
        this.timer = null;
    }

    async load({ quiet = false } = {}) {
        const token = ++this.loadToken;
        const controller = this.controller;
        const filter = this.filter;
        if (!quiet) this.setStatus('Loading findings…');
        try {
            const payload = await this.callMonitor(TOOLS.findingsList, args.findingsList(filter, this.cursors.at(-1)), controller ? { signal: controller.signal } : undefined);
            if (controller?.signal.aborted || token !== this.loadToken) return;
            // Filtered again here: the list shown is the list asked for, whatever the tool returned.
            this.findings = normalizeFindings(payload).filter((finding) => finding.status === filter).sort(compareFindings);
            if (this.externalSelection && this.selectedId === this.externalSelection.id) {
                const id = this.externalSelection.id;
                const listed = this.findings.find((finding) => finding.id === id);
                if (listed) this.externalSelection = null;
                else {
                    try {
                        const result = await this.callMonitor(TOOLS.findingGet, { id });
                        if (controller?.signal.aborted || token !== this.loadToken || this.selectedId !== id) return;
                        const refreshed = normalizeFinding(result.finding);
                        if (refreshed.id !== id || refreshed.status !== filter) { this.externalSelection = null; this.clearSelection(); }
                        else this.externalSelection = refreshed;
                    } catch {
                        if (controller?.signal.aborted || token !== this.loadToken || this.selectedId !== id) return;
                        this.externalSelection = null; this.clearSelection();
                        this.setStatus('The linked finding could not be refreshed.');
                    }
                }
            }
            // Keep a group open across refreshes even if its earliest member changed status.
            const previous = this.groups;
            this.groups = coverageGroups(this.findings);
            for (const [id, group] of this.groups) {
                if (id === this.selectedId || previous.get(id)?.expanded) group.expanded = true;
            }
            const recovered = this.loadFailed;
            this.loadFailed = false;
            this.renderRows();
            this.renderDetail();
            this.renderPager();
            const label = filter === 'false_positive' ? 'false positive' : `${STATUS_LABELS[filter].toLowerCase()} finding`;
            const shown = this.findings.length;
            const partial = this.cursors.length || shown === FINDINGS_LIMIT;
            const grouped = this.groups.size ? ` · ${this.groups.size} grouped by scan coverage` : '';
            const summary = `${shown} ${label}${shown === 1 ? '' : 's'}${partial ? ' on this page' : ''}${grouped}.`;
            if (!quiet || recovered || (this.lastSummary && this.lastSummary !== summary)) this.setStatus(summary);
            this.lastSummary = summary;
        } catch (error) {
            if (controller?.signal.aborted || token !== this.loadToken) return;
            this.loadFailed = true;
            this.setStatus(LOAD_FAILED);
            this.renderRows();
        }
    }

    select(filter) {
        if (!FINDING_STATUSES.includes(filter) || filter === this.filter) return;
        this.externalRequest = null;
        this.externalSelection = null;
        this.filter = filter;
        this.resetPage([]);
        this.renderFilters();
        void this.load();
    }

    resetPage(cursors) {
        this.externalRequest = null;
        this.externalSelection = null;
        this.loadToken += 1;
        this.cursors = cursors;
        this.lastSummary = '';
        this.clearSelection();
        this.findings = [];
        this.groups.clear();
        this.renderRows();
        this.renderDetail();
        this.renderPager();
        const viewport = this.rows?.closest?.('.table-wrap');
        if (viewport) viewport.scrollTop = 0;
    }

    renderPager() {
        if (!this.pager) return;
        const last = this.findings.at(-1)?.id;
        const next = this.findings.length === FINDINGS_LIMIT && !this.cursors.includes(last);
        const signature = JSON.stringify([this.cursors.length, next, next && last]);
        if (signature === this.pagerSignature) return;
        this.pagerSignature = signature;
        this.pager.hidden = !this.cursors.length && !next;
        const go = (cursors) => {
            this.resetPage(cursors);
            return this.load();
        };
        clear(this.pager,
            el('span', { className: 'sm-hint', text: `Page ${this.cursors.length + 1} · Coverage groups include only findings on this page.` }),
            button('Previous', () => go(this.cursors.slice(0, -1)), { disabled: !this.cursors.length }),
            button('Next', () => go([...this.cursors, last]), { disabled: !next }));
    }

    renderFilters() {
        if (!this.filters) return;
        clear(this.filters, FINDING_STATUSES.map((status) => el('button', {
            className: `settings-tab${status === this.filter ? ' active' : ''}`, type: 'button', text: FILTER_LABELS[status],
            attrs: { 'aria-pressed': String(status === this.filter) }, data: { filter: status },
            on: { click: () => this.select(status) },
        })));
    }

    renderRows() {
        if (!this.rows) return;
        const focused = this.rows.querySelector('.sm-link:focus')?.closest('tr').dataset;
        const rows = [];
        if (this.externalSelection && this.selectedId === this.externalSelection.id && !this.findings.some(f => f.id === this.selectedId)) rows.push(this.row(this.externalSelection));
        for (const finding of this.findings) {
            const group = this.groups.get(finding.id);
            if (!group) rows.push(this.row(finding));
            else if (finding === group.members[0]) {
                rows.push(this.groupRow(group));
                if (group.expanded) rows.push(...group.members.map(member => this.row(member)));
            }
        }
        const index = rows.findIndex(row => row.dataset.findingId === this.selectedId);
        if (index < 0 || !this.detail) {
            this.clearSelection();
            clear(this.rows, rows);
        } else {
            // Keep the detail attached during polling so refreshing the surrounding rows preserves the note editor's focus.
            if (!this.detailRow) {
                this.detail.remove();
                this.detailRow = el('tr', { className: 'sm-detail-row' },
                    el('td', { attrs: { colspan: rows[index].children.length } }, this.detail));
                this.rows.replaceChildren(this.detailRow);
            } else {
                for (const row of [...this.rows.children]) if (row !== this.detailRow) row.remove();
            }
            this.detailRow.className = `sm-detail-row${this.selected().severity === 'high' ? ' sm-detail-high' : ''}`;
            this.detailRow.before(...rows.slice(0, index + 1));
            this.rows.append(...rows.slice(index + 1));
        }
        if (focused) {
            const key = focused.coverageGroup ? 'coverageGroup' : 'findingId';
            rows.find(row => row.dataset[key] === focused[key])?.querySelector('button').focus({ preventScroll: true });
        }
        if (this.empty) {
            this.empty.hidden = this.findings.length > 0;
            this.empty.textContent = this.loadFailed ? LOAD_FAILED : this.cursors.length ? 'No more findings on this page.' : EMPTY[this.filter];
        }
    }

    groupRow(group) {
        const toggle = () => {
            group.expanded = !group.expanded;
            this.renderRows();
            this.renderDetail();
        };
        return el('tr', { className: 'sm-coverage-group', data: { coverageGroup: group.key }, on: { click: toggle } },
            el('td', {}, severityBadge('medium')),
            el('td', {}, el('button', {
                type: 'button', className: 'sm-link', text: 'Scan coverage limited by unverified file mounts',
                attrs: { 'aria-expanded': String(group.expanded) },
            }), el('span', { className: 'sm-meta', text: `${group.members.length} findings · First seen ${formatTime(group.firstAt)}` })),
            el('td', { text: `${group.agents} agents` }),
            el('td', { text: String(group.count) }),
            el('td', { text: formatTime(group.members[0].lastAt) }));
    }

    row(finding) {
        const selected = finding.id === this.selectedId;
        // A High finding is the alert: its row is marked (the badge alone is easy to miss in a long list).
        const className = [selected ? 'selected' : '', finding.severity === 'high' ? 'sm-row-high' : '',
            this.groups.has(finding.id) ? 'sm-coverage-member' : ''].filter(Boolean).join(' ');
        const toggle = () => {
            if (selected) this.close();
            else this.open(finding.id);
        };
        return el('tr', { className, data: { findingId: finding.id }, on: { click: toggle } },
            el('td', {}, severityBadge(finding.severity)),
            el('td', {}, el('button', {
                type: 'button', className: 'sm-link', text: programNameAlert(finding)?.title || finding.title || finding.program.name || 'Finding',
                attrs: { 'aria-expanded': String(selected) },
            }), el('span', { className: 'sm-meta' },
                finding.rule || '—', finding.program.name ? ' · ' : '', el('span', { className: 'sm-sub', text: finding.program.name }))),
            el('td', {}, agentLabel(finding.agent)),
            el('td', { text: String(finding.count) }),
            el('td', { text: formatTime(finding.lastAt) }));
    }

    open(id) {
        this.externalRequest = null;
        this.externalSelection = null;
        this.clearSelection();
        this.selectedId = id;
        this.renderRows();
        this.renderDetail();
        const trigger = this.rows?.querySelector('.selected .sm-link');
        trigger?.focus({ preventScroll: true });
        trigger?.scrollIntoView({ block: 'nearest' });
    }

    async openById(id) {
        const request = this.externalRequest = Symbol();
        try {
            const result = await this.callMonitor(TOOLS.findingGet, { id });
            if (this.externalRequest !== request) return;
            const finding = normalizeFinding(result.finding);
            if (!finding.id || finding.id !== id) throw new Error('Finding unavailable');
            this.loadToken += 1;
            this.filter = FINDING_STATUSES.includes(finding.status) ? finding.status : 'open';
            this.resetPage([]);
            this.renderFilters();
            this.externalSelection = finding;
            this.selectedId = id;
            this.renderRows();
            this.renderDetail();
            await this.load({ quiet: true });
        } catch {
            if (this.externalRequest === request) this.setStatus('The finding could not be loaded.');
        }
    }

    clearSelection() {
        if (this.flows.get(this.selectedId)?.state === 'confirm') this.flows.delete(this.selectedId);
        this.selectedId = null;
        this.detailRow = null;
    }

    close() {
        const id = this.selectedId;
        this.externalRequest = null;
        this.externalSelection = null;
        this.clearSelection();
        this.renderRows();
        this.renderDetail();
        if (this.rows) [...this.rows.children].find(row => row.dataset.findingId === id)?.querySelector('button')?.focus?.();
    }

    selected() {
        return this.findings.find((finding) => finding.id === this.selectedId) || (this.externalSelection?.id === this.selectedId ? this.externalSelection : null);
    }

    renderDetail() {
        if (!this.detail) return;
        const finding = this.selected();
        this.detail.hidden = !finding;
        if (!finding) {
            this.signature = '';
            clear(this.detail);
            return;
        }
        const flow = this.flows.get(finding.id);
        const signature = JSON.stringify([finding, flow?.state, flow?.message]);
        // A refresh that changed nothing leaves the detail, and a note being typed, alone.
        if (signature === this.signature) return;
        this.signature = signature;
        const editing = this.detail.querySelector('textarea:focus');
        clear(this.detail,
            this.header(finding),
            this.overview(finding),
            this.behaviorSection(finding),
            this.commandSection(finding.program.cmd),
            this.programSection(finding),
            this.runtimeSection(finding),
            this.resultSection('Scan results', 'scan', finding.scan, 'No scan result for this finding.', scanIdFacts),
            this.resultSection('AI explanation', 'ai', finding.ai, isScanCoverageFinding(finding)
                ? 'Automatic AI review skips scan coverage findings.'
                : 'No AI opinion. Choose a robot and model in Settings for opinions on Low and Medium findings.'),
            this.notesSection(finding),
            this.stopSection(finding));
        if (editing) {
            const note = this.detail.querySelector('textarea');
            note.focus({ preventScroll: true });
            note.setSelectionRange(editing.selectionStart, editing.selectionEnd, editing.selectionDirection);
            note.scrollTop = editing.scrollTop;
        }
    }

    behaviorSection(finding) {
        if (finding.rule !== 'behavior-anomaly') return null;
        const section = el('section', { className: 'sm-section', data: { section: 'behavior' } },
            el('h3', { text: 'Behavior change' }),
            el('p', { text: 'Sustained measurements exceeded the approved profile. This aggregate is not an individual process.' }),
            factList(describeFacts(finding.facts.behavior, { maxEntries: 100, maxDepth: 5 })));
        if (!finding.facts.episodeId) return section;
        const detail = el('div');
        section.append(button('Show concurrent changes', async () => {
            detail.textContent = 'Loading episode…';
            try {
                const result = await this.callMonitor(TOOLS.behaviorGet, { agent: finding.agent, episodeId: finding.facts.episodeId });
                if (this.selectedId !== finding.id) return;
                const episode = result.episode || {};
                const content = [];
                if (episode.reviewRequired) content.push(el('p', { className: 'sm-warn', text: 'Historical evidence requires review because coverage was later found incomplete.' }));
                if (episode.concurrentTruncated) content.push(el('p', { text: 'Only the first 32 matching entries are shown.' }));
                for (const id of (Array.isArray(episode.relatedFindingIds) ? episode.relatedFindingIds : []).slice(0, 8)) {
                    if (typeof id === 'string') content.push(button(`Related finding ${id}`, () => this.openById(id)));
                }
                for (const item of (Array.isArray(episode.concurrent) ? episode.concurrent : []).slice(0, 32)) {
                    content.push(el('h4', { text: 'Concurrent changes' }), el('p', { text: `${item.metric || 'Metric'} at ${formatTime(item.minute)} · ${item.eligible ?? 'unknown'} agents had usable data` }));
                    for (const member of (Array.isArray(item.members) ? item.members : []).slice(0, 32)) {
                        if (typeof member.findingId === 'string') content.push(button(`${member.agent || 'Agent'} finding`, () => this.openById(member.findingId)));
                        else content.push(el('p', { text: `${member.agent || 'Agent'}: observation only` }));
                    }
                }
                clear(detail, content.length ? content : el('p', { text: 'No concurrent changes or related findings.' }));
            } catch { if (this.selectedId === finding.id) detail.textContent = 'Episode could not be loaded.'; }
        }), detail);
        return section;
    }

    // The toolbar of the expanded finding: its actions, then Close. The state is in the summary below.
    header(finding) {
        return el('section', { className: 'sm-detail-head' },
            el('h2', { className: 'sm-visually-hidden', text: finding.title || 'Finding' }),
            this.actions(finding),
            button('Close', () => this.close(), { attrs: { 'aria-label': 'Close finding details' } }));
    }

    // One line of the facts an administrator reads first, drawn as a strip of label-over-value cells.
    overview(finding) {
        const alert = programNameAlert(finding);
        return el('section', { className: 'sm-section sm-overview', data: { section: 'overview' } },
            el('h3', { className: 'sm-visually-hidden', text: 'Overview' }),
            factList([
                ['Status', STATUS_LABELS[finding.status] || finding.status],
                ['Rule', finding.rule],
                ['Times seen', String(finding.count)],
                ['First seen', formatTime(finding.firstAt)],
                ['Last seen', formatTime(finding.lastAt)],
            ], 'sm-facts sm-stats'),
            resourceMeasurement(finding),
            alert ? el('section', { className: 'sm-rule-reason', data: { role: 'rule-reason' } },
                el('h3', { text: 'Why this was flagged' }),
                el('p', { text: alert.explanation }),
                factList(alert.evidence)) : null);
    }

    programSection(finding) {
        const { program } = finding;
        const file = (label, facts) => {
            if (!facts.path && !facts.pathWithheld && !facts.sha256 && !facts.unavailable && !facts.status) return null;
            // A script the monitor looked for and did not find is one line, not three empty ones.
            if (label === 'Script' && facts.status === 'none' && !facts.path && !facts.pathWithheld && !facts.sha256 && !facts.unavailable) {
                return [['Script', 'none found']];
            }
            const fingerprint = facts.sha256 || (facts.unavailable ? `not available (${facts.unavailable}${facts.unavailableReason ? `: ${facts.unavailableReason}` : ''})` : '');
            return [
                [`${label} file`, facts.path || (facts.pathWithheld ? 'path withheld by Ploinky' : ''), { id: Boolean(facts.path) }],
                [`${label} SHA-256`, fingerprint, { id: Boolean(facts.sha256) }],
                ...(facts.location ? [[`${label} location`, facts.location]] : []),
                ...(facts.deleted ? [[`${label} state`, 'deleted from disk while running']] : []),
                ...(facts.memory ? [[`${label} state`, 'runs from a memory file']] : []),
                ...(facts.status && label === 'Script' ? [['Script status', facts.status]] : []),
            ];
        };
        const files = [file('Executable', program.exe), file('Script', program.script)].filter(Boolean).flat();
        return el('section', { className: 'sm-section', data: { section: 'program' } },
            el('h3', { text: 'Program' }),
            factList([
                ['Name', program.name],
                ['Process', program.pid === null ? '' : `pid ${program.pid}${program.uid ? `, uid ${program.uid}` : ''}`],
                ['Started from', [program.origin, program.nested ? 'nested container' : ''].filter(Boolean).join(', ')],
                ...files,
            ]));
    }

    // Where the program ran: the agent and the container, instance and image it belongs to.
    runtimeSection(finding) {
        const { owner } = finding;
        return el('section', { className: 'sm-section', data: { section: 'runtime' } },
            el('h3', { text: 'Runtime' }),
            factList([
                ['Agent', agentDisplayName(finding.agent)],
                ['Container', owner.container, { id: true }],
                ['Instance', owner.instance, { id: true }],
                ['Image', owner.imageRef, { id: true }],
            ]));
    }

    commandSection(cmd) {
        return el('section', { className: 'sm-section sm-command', data: { section: 'command' } },
            el('h3', { text: 'Command line' }),
            cmd.truncated || cmd.rawLength !== null
                ? el('p', { className: 'sm-hint', text: `${cmd.truncated ? 'Shortened by Ploinky. ' : ''}${cmd.rawLength !== null ? `Original length ${cmd.rawLength} characters.` : ''}${cmd.args !== null ? ` ${cmd.args} words.` : ''}` })
                : null,
            el('pre', { className: 'sm-code', text: cmd.text || '(not available)', data: { role: 'command-line' } }));
    }

    resultSection(title, key, value, emptyText, describe = describeFacts) {
        const facts = value ? describe(value) : [];
        return el('section', { className: 'sm-section', data: { section: key } },
            el('h3', { text: title }),
            facts.length ? factList(facts) : el('p', { className: 'sm-hint', text: emptyText }));
    }

    notesSection(finding) {
        const draft = this.drafts.get(finding.id) || '';
        const area = el('textarea', {
            className: 'form-input sm-note-input', value: draft, rows: 2,
            attrs: { 'aria-label': 'New note', maxlength: NOTE_MAX_LENGTH, placeholder: 'Add a note for other administrators' },
            on: { input: () => this.drafts.set(finding.id, area.value) },
        });
        return el('section', { className: 'sm-section', data: { section: 'notes' } },
            el('h3', { text: 'Notes' }),
            finding.notes.length
                ? el('ul', { className: 'sm-notes' }, finding.notes.map((note) => el('li', {},
                    el('span', { className: 'sm-sub', text: `${formatTime(note.at)}${note.by ? ` · ${note.by}` : ''}` }),
                    el('span', { text: note.text }))))
                : el('p', { className: 'sm-hint', text: 'No notes yet.' }),
            area,
            el('p', { className: 'sm-actions sm-note-actions' },
                button('Add note', () => this.addNote(finding, area), { disabled: this.busy.has(finding.id) })));
    }

    actions(finding) {
        const busy = this.busy.has(finding.id);
        return el('section', { className: 'sm-actions', data: { section: 'actions' } },
            finding.status !== 'open' ? button('Reopen', () => this.update(finding, 'reopen'), { disabled: busy }) : null,
            finding.status !== 'acknowledged' ? button('Acknowledge', () => this.update(finding, 'acknowledge'), { disabled: busy }) : null,
            finding.status !== 'dismissed' ? button('Dismiss', () => this.update(finding, 'dismiss'), { disabled: busy }) : null,
            finding.status !== 'false_positive' ? button('Mark as false positive', () => this.update(finding, 'false_positive'), {
                disabled: busy, attrs: { title: 'Move this finding to False positives. Monitoring stays on.' },
            }) : null);
    }

    async update(finding, action, extra = {}) {
        if (this.busy.has(finding.id)) return;
        this.busy.add(finding.id);
        this.signature = '';
        this.renderDetail();
        try {
            await this.callMonitor(TOOLS.findingUpdate, args.findingUpdate(finding.id, action, extra));
            if (action === 'note') this.drafts.delete(finding.id);
            this.lastSummary = '';
            this.setStatus(ACTION_MESSAGES[action]);
        } catch (error) {
            this.setStatus(`The change was not saved: ${displaySafe(error?.message, 200) || 'the monitor did not answer.'}`);
        } finally {
            this.busy.delete(finding.id);
            this.signature = '';
        }
        await this.load({ quiet: true });
        this.renderDetail();
    }

    async addNote(finding, area) {
        const note = String(area.value || '').trim();
        if (!note) {
            this.setStatus('Write a note first.');
            return;
        }
        await this.update(finding, 'note', { note: note.slice(0, NOTE_MAX_LENGTH) });
    }

    // The stop button (plan 4.4). The explanation for a missing button is part of the page, not a tooltip.
    stopSection(finding) {
        const eligibility = stopEligibility(finding);
        const section = el('section', { className: 'sm-section sm-stop', data: { section: 'stop' } }, el('h3', { text: 'Stop the agent' }));
        const state = stopState(finding);
        const flow = this.flows.get(finding.id);
        if (state.state === 'unknown') {
            section.append(el('p', { className: 'sm-warn', data: { role: 'stop-state' }, text: `Stop requested ${formatTime(finding.stop.requestedAt)}${finding.stop.requestedBy ? ` by ${finding.stop.requestedBy}` : ''}; outcome unknown. The monitor settles it from what it observes, and Ploinky's lifecycle log is the authoritative record.` }));
        } else if (state.state === 'disabled' && finding.stop.observed) {
            // The outcome was not known; the monitor saw the instance named in the request gone.
            section.append(el('p', { className: 'sm-ok', data: { role: 'stop-state' }, text: `Disabled (observed) ${formatTime(finding.stop.outcomeAt)}: the monitor saw the agent instance named in the stop request gone${finding.stop.requestedBy ? `; stop requested by ${finding.stop.requestedBy}` : ''}.` }));
        } else if (state.state === 'disabled') {
            section.append(el('p', { className: 'sm-ok', data: { role: 'stop-state' }, text: `Disabled ${formatTime(finding.stop.outcomeAt)}${finding.stop.requestedBy ? ` by ${finding.stop.requestedBy}` : ''}. ${STOP_MESSAGES.disabled}` }));
        } else if (state.state === 'recorded' && state.outcome === 'not_disabled') {
            // The outcome was not known; after a gap in the records the same instance was still running.
            section.append(el('p', { className: 'sm-warn', data: { role: 'stop-state' }, text: `Not disabled (observed) ${formatTime(finding.stop.outcomeAt)}: the agent instance named in the stop request was still running.` }));
        } else if (state.state === 'recorded') {
            section.append(el('p', { className: 'sm-warn', data: { role: 'stop-state' }, text: `${formatTime(finding.stop.outcomeAt)}: ${stopOutcomeMessage(state.outcome)}` }));
        }
        if (!eligibility.allowed) {
            section.append(el('p', { className: 'sm-hint', data: { role: 'stop-reason' }, text: eligibility.reason }));
            return section;
        }
        if (state.state === 'disabled' || (state.state === 'recorded' && [STOP_OUTCOMES.staleTarget, STOP_OUTCOMES.instanceGone].includes(state.outcome))) return section;
        // Only a section that still offers the button, its confirmation or its progress is drawn as a danger area.
        section.className = 'sm-section sm-stop sm-stop-available';
        if (flow?.state === 'confirm') {
            section.append(
                el('p', { className: 'sm-warn', text: `This disables ${agentDisplayName(eligibility.body.agentRef)} through Ploinky's Marketplace action. Its service stays down until an administrator enables it again. Nothing is stopped automatically.` }),
                el('div', { className: 'sm-actions' },
                    button('Confirm: disable agent', () => this.stop(finding), { variant: 'danger', attrs: { 'data-role': 'stop-confirm' } }),
                    button('Cancel', () => this.setFlow(finding.id, null))));
        } else if (flow?.state === 'running') {
            section.append(el('p', { className: 'sm-hint', text: 'Disabling…' }), button('Disable agent', () => {}, { variant: 'danger', disabled: true }));
        } else {
            if (flow?.message) section.append(el('p', { className: flow.warn ? 'sm-warn' : 'sm-ok', data: { role: 'stop-result' }, text: flow.message }));
            else section.append(el('p', { className: 'sm-hint', text: 'Disables this agent through Ploinky. It stays down until an administrator enables it again.' }));
            section.append(button('Disable agent', () => this.setFlow(finding.id, { state: 'confirm' }), { variant: 'danger', attrs: { 'data-role': 'stop-button' } }));
        }
        return section;
    }

    setFlow(id, flow) {
        if (flow) this.flows.set(id, flow); else this.flows.delete(id);
        this.signature = '';
        this.renderDetail();
    }

    // One press. The flow runs to its end whatever the user does with the page: it holds no abort signal.
    async stop(finding) {
        if (this.flows.get(finding.id)?.state === 'running') return;
        this.setFlow(finding.id, { state: 'running' });
        const result = await runStop(finding, { callMonitor: this.callMonitor, disable: this.disable });
        let message;
        let warn = true;
        if (result.phase === 'refused' || result.phase === 'audit') {
            message = result.message;
        } else {
            message = stopOutcomeMessage(result.outcome, result.code);
            warn = result.outcome !== STOP_OUTCOMES.disabled;
            if (!result.recorded) message = `${message} ${STOP_MESSAGES.unrecorded}`;
            else if (!result.applied) { message = `${message} ${STOP_MESSAGES.ignored}`; warn = true; }
        }
        this.setFlow(finding.id, { state: 'result', message, warn });
        this.setStatus(message);
        await this.load({ quiet: true });
        this.renderDetail();
    }
}
