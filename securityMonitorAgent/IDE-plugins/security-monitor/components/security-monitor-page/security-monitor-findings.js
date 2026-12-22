import {
    FINDINGS_LIMIT, FINDING_STATUSES, NOTE_MAX_LENGTH, STOP_OUTCOMES, TOOLS, args, normalizeFinding, normalizeFindings,
} from './security-monitor-contract.js';
import { agentLabel, button, clear, el, factList } from './security-monitor-dom.js';
import {
    STOP_MESSAGES, agentDisplayName, compareFindings, coverageGroups, describeFacts, displaySafe, formatTime, hasLowAiOpinion,
    isAiSuggestion, isLikelyBenign, isScanCoverageFinding, programNameAlert, scanFacts, stopEligibility, stopOutcomeMessage, stopState,
} from './security-monitor-model.js';
import { runStop } from './security-monitor-stop.js';

const POLL_INTERVAL_MS = 10_000;
const STATUS_LABELS = Object.freeze({ open: 'Open', acknowledged: 'Acknowledged', dismissed: 'Dismissed', false_positive: 'False positive' });
const FILTER_LABELS = Object.freeze({ ...STATUS_LABELS, false_positive: 'False positives' });
const ACTION_MESSAGES = Object.freeze({
    acknowledge: 'Finding acknowledged.',
    dismiss: 'Finding dismissed.',
    false_positive: 'Finding marked as a false positive.',
    learn: 'Program added to the normal list; finding marked as a false positive.',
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
        el('h3', { text: 'Resource measurement' }), el('p', { text: details.join(' ') }),
        el('p', { className: 'sm-hint', text: 'This finding covers every process of the program. After you acknowledge or dismiss it, it opens again when a process that started later goes over the limit. To silence a program that keeps restarting, mark it as a false positive or add an exception for this rule on the Agents tab.' }));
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
        // AI suggestions (DS005): the ones the administrator ticked, and whether an approval is running.
        this.suggestionChecks = new Set();
        this.approving = false;
        this.suggestionsSignature = '';
        this.learnConfirmId = null;
    }

    initialize() {
        this.filters = role(this.root, 'findings-filters');
        this.rows = role(this.root, 'findings-rows');
        this.pager = role(this.root, 'findings-pager');
        this.pagerSignature = '';
        this.empty = role(this.root, 'findings-empty');
        this.detail = role(this.root, 'finding-detail');
        this.suggestions = role(this.root, 'findings-suggestions');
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
            this.renderSuggestions();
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
            this.renderSuggestions();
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
        this.renderSuggestions();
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
                finding.rule || '—', finding.program.name ? ' · ' : '', el('span', { className: 'sm-sub', text: finding.program.name })),
            isLikelyBenign(finding) ? el('span', { className: 'status-badge sm-ai-benign', data: { role: 'ai-benign-badge' }, text: 'Likely benign (AI)' }) : null),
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
        this.learnConfirmId = null;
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
        // The High finding is gone: the confirmation it asked for goes with it.
        if (this.learnConfirmId === finding.id && !(finding.learn.eligible && finding.learn.relatedHigh)) this.learnConfirmId = null;
        const flow = this.flows.get(finding.id);
        const signature = JSON.stringify([finding, flow?.state, flow?.message, this.busy.has(finding.id), this.approving, this.learnConfirmId === finding.id]);
        // A refresh that changed nothing leaves the detail, and a note being typed, alone.
        if (signature === this.signature) return;
        this.signature = signature;
        const editing = this.detail.querySelector('textarea:focus');
        clear(this.detail,
            this.header(finding),
            this.learnConfirmSection(finding),
            this.overview(finding),
            this.behaviorSection(finding),
            this.commandSection(finding.program.cmd),
            this.otherCommandsSection(finding),
            this.programSection(finding),
            this.runtimeSection(finding),
            this.resultSection('Scan results', 'scan', finding.scan, 'No scan result for this finding.', scanIdFacts),
            this.aiSection(finding),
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

    // What else ran under this finding: closing it covers these commands too, so they are shown whole.
    otherCommandsSection(finding) {
        if (!finding.commands.length && !finding.moreCommands) return null;
        return el('section', { className: 'sm-section sm-command', data: { section: 'commands', role: 'other-commands' } },
            el('h3', { text: 'Other commands since this finding was last closed' }),
            el('p', { className: 'sm-hint', text: 'Closing or acknowledging this finding covers the command above and the complete ones listed here.' }),
            finding.commands.map((entry) => [
                el('p', { className: 'sm-sub', text: `First seen ${formatTime(entry.firstAt)}, last seen ${formatTime(entry.lastAt)}.${entry.partial ? ' Ploinky published it incomplete, so it opens this finding again each time it runs.' : ''}` }),
                el('pre', { className: 'sm-code', text: entry.text || '(not published)' }),
            ]).flat(),
            finding.moreCommands ? el('p', { className: 'sm-warn', text: 'More commands ran than are listed. One that is not listed opens this finding again when it runs after you close it.' }) : null);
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
            }) : null,
            // Offered only where the monitor said it would accept it (DS004 "Learning from a finding").
            finding.learn.eligible ? button(finding.status === 'false_positive' ? 'Add to normal list' : 'False positive: add to normal list', () => {
                if (finding.learn.relatedHigh) {
                    this.learnConfirmId = finding.id;
                    this.renderDetail();
                    return;
                }
                void this.update(finding, 'learn');
            }, {
                disabled: busy || this.approving || this.learnConfirmId === finding.id,
                attrs: {
                    'data-role': 'learn',
                    title: finding.learn.relatedHigh
                        ? 'A High finding exists for this program. Confirm before adding it to the normal list.'
                        : 'Add this exact program, by its fingerprints, to the agent\'s normal list and mark the finding as a false positive. Remove it and reopen the finding to undo.',
                },
            }) : null);
    }

    learnConfirmSection(finding) {
        if (this.learnConfirmId !== finding.id || !finding.learn.eligible || !finding.learn.relatedHigh) return null;
        return el('section', { className: 'sm-section sm-learn-confirm', data: { role: 'learn-high-warning' } },
            el('p', { className: 'sm-warn', text: 'A High finding exists for this program (not marked as a false positive). Adding it to the normal list will not close other High findings, and R6, R7 and program-changed checks will treat these exact bytes as known.' }),
            el('p', { className: 'sm-actions' },
                button('Confirm: add to normal list', () => {
                    this.learnConfirmId = null;
                    void this.update(finding, 'learn', { allowHigh: true });
                }, { variant: 'danger', disabled: this.busy.has(finding.id) || this.approving, attrs: { 'data-role': 'learn-confirm' } }),
                button('Cancel', () => {
                    this.learnConfirmId = null;
                    this.renderDetail();
                }, { disabled: this.busy.has(finding.id), attrs: { 'data-role': 'learn-cancel' } })));
    }

    // The stored AI answer, with the likely-benign label and, for an open never-seen-program finding with a clean scan and no
    // related High finding, the single approval of the AI's suggestion. Nothing changes until the administrator presses it.
    aiSection(finding) {
        const section = this.resultSection('AI explanation', 'ai', finding.ai, isScanCoverageFinding(finding)
            ? 'Automatic AI review skips scan coverage findings.'
            : 'No AI opinion. Choose a robot and model in Settings for opinions on Low and Medium findings.');
        if (!hasLowAiOpinion(finding)) return section;
        if (finding.learn.relatedHigh) {
            section.append(el('p', { className: 'sm-ai-note sm-warn', data: { role: 'ai-benign' }, text: 'The AI rated this program low risk, but a High finding exists for the same program (not marked as a false positive), so it is neither labelled benign nor offered as an AI suggestion.' }));
            return section;
        }
        const suggestion = isAiSuggestion(finding);
        const needsCleanScan = !suggestion && finding.status === 'open' && finding.learn.eligible && !finding.learn.scanClean;
        section.append(el('p', { className: 'sm-ai-note', data: { role: 'ai-benign' } },
            el('span', { className: 'status-badge sm-ai-benign', text: 'Likely benign (AI)' }), ' ',
            suggestion
                ? 'The AI rated this program low risk and suggests adding it to the normal list. Approving adds this exact program, by its fingerprints, and marks the finding as a false positive.'
                : needsCleanScan
                    ? 'The AI rated this program low risk, but every fingerprinted file must pass a clean YARA scan before it can be offered as an AI suggestion.'
                    : 'The AI rated this program low risk. The finding keeps its severity and status until an administrator decides.'));
        if (suggestion) {
            section.append(el('p', { className: 'sm-actions' }, button('Approve: add to normal list', () => this.update(finding, 'learn'), {
                disabled: this.busy.has(finding.id) || this.approving, attrs: { 'data-role': 'ai-approve' },
            })));
        }
        return section;
    }

    // The "AI suggestions" panel above the Open list (DS005): each suggestion with its file paths, fingerprints, command line,
    // AI explanation, and an unchecked box; one approval submits `learn` for each ticked finding in turn. Agent text goes into
    // text nodes only, never an attribute.
    renderSuggestions() {
        if (!this.suggestions) return;
        const items = this.filter === 'open' && !this.loadFailed ? this.findings.filter(isAiSuggestion) : [];
        const ids = new Set(items.map((item) => item.id));
        for (const id of [...this.suggestionChecks]) if (!ids.has(id)) this.suggestionChecks.delete(id);
        const signature = JSON.stringify([items.map((item) => [
            item.id, item.agent, item.program.name, item.program.exe.path, item.program.exe.pathWithheld, item.program.exe.sha256,
            item.program.script.status, item.program.script.path, item.program.script.pathWithheld, item.program.script.sha256,
            item.program.cmd.text, item.program.cmd.truncated, item.ai?.explanation,
        ]), [...this.suggestionChecks], [...this.busy].sort(), this.approving]);
        if (signature === this.suggestionsSignature) return;
        this.suggestionsSignature = signature;
        this.suggestions.hidden = items.length === 0;
        if (!items.length) { clear(this.suggestions); return; }
        const ticked = this.suggestionChecks.size;
        const actionable = [...this.suggestionChecks].filter((id) => !this.busy.has(id)).length;
        const suggestionFacts = (item) => {
            const exePath = item.program.exe.path || (item.program.exe.pathWithheld ? 'path withheld by Ploinky' : '');
            const facts = [
                ['Executable', exePath, { id: Boolean(item.program.exe.path) }],
                ['Executable SHA-256', item.program.exe.sha256, { id: Boolean(item.program.exe.sha256) }],
            ];
            const script = item.program.script;
            if (script.status !== 'none' || script.path || script.pathWithheld || script.sha256) {
                const scriptValue = script.path || (script.pathWithheld ? 'path withheld by Ploinky' : script.status);
                facts.push(['Script', scriptValue, { id: Boolean(script.path) }]);
                if (script.sha256) facts.push(['Script SHA-256', script.sha256, { id: true }]);
            }
            const cmdText = item.program.cmd.text
                ? (item.program.cmd.truncated ? `${item.program.cmd.text} (truncated)` : item.program.cmd.text)
                : '(not available)';
            facts.push(['Command line', cmdText, { id: Boolean(item.program.cmd.text) }]);
            return facts;
        };
        clear(this.suggestions,
            el('h3', { text: `AI suggestions (${items.length})` }),
            el('p', { className: 'sm-hint', text: 'The AI rated these never-seen programs low risk and their YARA scans are clean. Review each program, tick the ones you agree with, and approve to add those exact fingerprints to the normal list and mark the findings as false positives.' }),
            el('ul', { className: 'sm-suggestion-list' }, items.map((item) => el('li', { className: 'sm-suggestion', data: { findingId: item.id } },
                el('label', { className: 'sm-suggestion-pick' },
                    el('input', {
                        type: 'checkbox', checked: this.suggestionChecks.has(item.id), disabled: this.approving,
                        on: { change: (event) => this.toggleSuggestion(item.id, event.target.checked === true) },
                    }),
                    el('span', { className: 'sm-suggestion-title', text: item.program.name || item.title || 'Program' }),
                    el('span', { className: 'sm-meta', text: ` · ${agentDisplayName(item.agent)} · ${item.rule}` })),
                factList(suggestionFacts(item), 'sm-facts sm-suggestion-facts'),
                el('p', { className: 'sm-suggestion-why', text: typeof item.ai?.explanation === 'string' ? item.ai.explanation : '' }),
                button('Show finding', () => this.open(item.id), { attrs: { 'data-role': 'suggestion-open' } })))),
            el('p', { className: 'sm-actions' },
                ticked > 0 ? button('Clear selection', () => this.tickAll([]), { disabled: this.approving }) : null,
                button(this.approving ? 'Approving…' : `Approve selected (${ticked})`, () => this.approveSelected(), {
                    variant: 'primary', disabled: this.approving || actionable === 0, attrs: { 'data-role': 'suggestions-approve' },
                })));
    }

    toggleSuggestion(id, on) {
        if (this.approving) return;
        if (on) this.suggestionChecks.add(id); else this.suggestionChecks.delete(id);
        this.renderSuggestions();
    }

    tickAll(ids) {
        if (this.approving) return;
        this.suggestionChecks = new Set(ids);
        this.renderSuggestions();
    }

    // One `learn` call per ticked finding, in turn: each is checked by the monitor on its own, and a refusal leaves that finding
    // open and the others unaffected.
    async approveSelected() {
        if (this.approving || !this.suggestionChecks.size) return;
        const ids = [...this.suggestionChecks].filter((id) => !this.busy.has(id));
        if (!ids.length) return;
        this.approving = true;
        for (const id of ids) this.busy.add(id);
        this.signature = '';
        this.renderSuggestions();
        this.renderDetail();
        let added = 0;
        const refused = [];
        try {
            for (const id of ids) {
                try {
                    await this.callMonitor(TOOLS.findingUpdate, args.learn(id));
                    added += 1;
                    this.suggestionChecks.delete(id);
                } catch (error) {
                    refused.push(displaySafe(error?.message, 200) || 'the monitor did not answer');
                }
            }
        } finally {
            for (const id of ids) this.busy.delete(id);
            this.approving = false;
            this.signature = '';
        }
        this.lastSummary = '';
        const tail = refused.length ? ` ${refused.length} refused: ${refused[0]}${refused.length > 1 ? ' (and others)' : ''}` : '';
        this.setStatus(`${added} program${added === 1 ? '' : 's'} added to the normal list.${tail}`);
        await this.load({ quiet: true });
        this.renderDetail();
        this.renderSuggestions();
    }

    async update(finding, action, extra = {}) {
        if (this.busy.has(finding.id) || (action === 'learn' && this.approving)) return;
        this.busy.add(finding.id);
        this.signature = '';
        this.renderDetail();
        this.renderSuggestions();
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
        this.renderSuggestions();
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
            const next = finding.stop.expiredAt
                ? 'The monitor stopped waiting for it. Check the agent in the Marketplace before pressing again; Ploinky\'s lifecycle log is the authoritative record.'
                : 'The monitor settles it from what it observes, and Ploinky\'s lifecycle log is the authoritative record.';
            section.append(el('p', { className: 'sm-warn', data: { role: 'stop-state' }, text: `Stop requested ${formatTime(finding.stop.requestedAt)}${finding.stop.requestedBy ? ` by ${finding.stop.requestedBy}` : ''}; outcome unknown. ${next}` }));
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
        // A finding that opened again can be about a newer instance than the one that was stopped: that one can be stopped too.
        const settled = !finding.stop?.instance || finding.stop.instance === finding.owner.instance;
        if (settled && (state.state === 'disabled' || (state.state === 'recorded' && [STOP_OUTCOMES.staleTarget, STOP_OUTCOMES.instanceGone].includes(state.outcome)))) return section;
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
