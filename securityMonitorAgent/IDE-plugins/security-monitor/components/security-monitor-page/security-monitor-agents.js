import { MODES, RULE_IDS, TOOLS, args, normalizeAgents, policySaveMessage } from './security-monitor-contract.js';
import { agentLabel, button, clear, el } from './security-monitor-dom.js';
import { agentDisplayName, displaySafe, formatTime, learningText } from './security-monitor-model.js';

const ACTIONS = { start: 'Start observation', discard: 'Discard candidate', shadow: 'Switch to shadow', resume: 'Resume observation', off: 'Turn off observation', activate: 'Activate alerts', rollback: 'Restore previous profile' };
const FEATURES = {
    arrivals: ['Observed arrivals', '/min'], processes: ['Concurrent processes', ''],
    cpu: ['CPU use', '%'], rss: ['Sum of process RSS', 'MiB'], relationships: ['Process relationships', ''],
};
const readable = value => String(value || 'unknown').replace(/[-_]/g, ' ');
const utc = value => value == null ? '—' : formatTime(value);
const number = (value, unit = '') => Number.isFinite(value) ? `${Number(value.toFixed(2))}${unit ? ` ${unit}` : ''}` : '—';

function metricsTable(item, profile, label) {
    const headers = ['Measurement', 'Coverage', 'Current', 'Median', 'p99', 'Alert boundary', '24h median change', '24h p99 change'];
    const rows = [];
    for (const [key, metric] of Object.entries(item.metrics || {})) {
        if (!Object.hasOwn(FEATURES, key) || !metric) continue;
        const [name, unit] = FEATURES[key];
        const drift = item.digest && item.digest === (profile.active || profile.candidate)?.digest ? profile.drift?.metrics?.[key] : null;
        rows.push(el('tr', {},
            el('th', { attrs: { scope: 'row' }, text: name }),
            el('td', { text: `${metric.count ?? 0} usable minutes · ${metric.days ?? 0} UTC ${metric.days === 1 ? 'day' : 'days'}` }),
            ...[profile.current?.values?.[key], metric.median, metric.p99, metric.upper, drift?.medianDelta, drift?.p99Delta]
                .map(value => el('td', { text: number(value, unit) }))));
    }
    if (!rows.length) return null;
    return el('div', { className: 'sm-behavior-measurements' },
        el('table', { attrs: { 'aria-label': label + ' measurements' } },
            el('thead', {}, el('tr', {}, headers.map(text => el('th', { text, attrs: { scope: 'col' } })))),
            el('tbody', {}, rows)));
}

function profileSummary(profile) {
    const result = [];
    const coverage = profile.coverage || {};
    const detail = coverage.reason ? ` · ${readable(coverage.reason)}` : '';
    if (profile.mode !== 'off') result.push(el('p', {
        text: `Coverage: ${readable(coverage.state)}${coverage.limited ? ' · limited' : ''}${detail}. Last sample: ${utc(coverage.lastUsageAt)}.`,
    }));
    if (profile.current?.reasons?.length) result.push(el('p', { text: `Coverage limitations: ${profile.current.reasons.map(readable).join(', ')}.` }));
    if (profile.exceptions?.length) result.push(el('p', { text: `Exceptions: ${profile.exceptions.map(readable).join(', ')}.` }));
    if (coverage.retentionShort) result.push(el('p', { className: 'sm-warn', text: 'Observation requires at least three days of record retention.' }));
    if (profile.mode === 'off' && !coverage.retentionShort) {
        const waiting = {
            'incomplete-identity': 'Observation requires a single verified primary instance. Wait for a complete inventory.',
            'policy-not-acknowledged': 'Wait for the Router to confirm the monitoring policy before starting observation.',
            'storage-limit': 'Observation is unavailable while the monitor is under storage pressure.',
        };
        const hint = !profile.readyToStart && Object.hasOwn(waiting, coverage.reason) ? waiting[coverage.reason] :
            'Start a 72-hour observation window after the agent finishes learning and warming up. You can compare future activity without raising alerts or requesting AI opinions.';
        result.push(el('p', { className: 'sm-hint', text: hint }));
    }
    for (const [label, item] of [['Active profile', profile.active], ['Candidate', profile.candidate], ['Previous profile', profile.rollback]]) {
        if (!item) continue;
        const age = Number.isFinite(item.ageDays) ? ` · ${item.ageDays} days since sealing` : '';
        const elapsed = Number.isFinite(item.elapsedMinutes) ? ` · ${item.elapsedMinutes} of 4,320 minutes elapsed` : '';
        result.push(el('h4', { text: `${label} · ${readable(item.state)}${age}${elapsed}` }));
        if (item.startedAt != null) result.push(el('p', { className: 'sm-hint', text: `${utc(item.startedAt)} – ${utc(item.until)}` }));
        if (item.assurance) {
            const { contributors = 0, unscanned = 0, unresolved = 0 } = item.assurance;
            result.push(el('p', { text: `${contributors} contributing ${contributors === 1 ? 'hash' : 'hashes'} · ${unscanned} unscanned · ${unresolved} unresolved file observations` }));
            if (unresolved) result.push(el('p', { className: 'sm-warn', text: 'Missing file proof prevents alert activation. Numerical comparisons can continue in shadow mode.' }));
        }
        if (item.churnMinutes) result.push(el('p', { text: `Minutes with incomplete process samples · ${item.churnMinutes}. Other samples may still qualify.` }));
        if (item.ageDays >= 14) result.push(el('p', { className: 'sm-hint', text: 'Review recent changes before this reference expires.' }));
        if (item.state === 'waiting') result.push(el('p', { text: 'Waiting for learning, warm-up and a fresh inventory to complete.' }));
        if (item.expiresAt && item.sealedAt) result.push(el('p', { text: `Expires ${utc(item.rollbackUntil ?? item.expiresAt)}` }));
        if (item.digest) result.push(el('p', { className: 'sm-id', text: `Image ${item.imageRef} · Profile ${item.digest}` }));
        const table = metricsTable(item, profile, label);
        if (table) result.push(table, el('p', { className: 'sm-hint', text: 'Each series needs 2,880 usable minutes across three UTC dates. CPU is measured against one core. A dash means insufficient data.' }));
        if (item.relationships) {
            const r = item.relationships;
            result.push(el('p', { text: `Parent–child relationships · ${r.ready ? 'ready' : 'not ready'} · ${r.resolved ?? 0} of ${r.opportunities ?? 0} observations resolved · ${r.distinct ?? 0} distinct pairs` }));
        }
        const delta = profile.drift?.relationships?.resolutionDelta;
        if (item.digest && item.digest === (profile.active || profile.candidate)?.digest && Number.isFinite(delta)) {
            result.push(el('p', { text: `24-hour change in relationship resolution: ${number(delta * 100, 'percentage points')}.` }));
        }
        if (item.limited || item.highDuringTraining || item.tainted) {
            result.push(el('p', { className: 'sm-warn', text: item.tainted ? 'A contributor matched a known threat. This profile cannot be activated.' :
                item.limited ? 'The profile reached a collection limit.' : 'An unresolved High finding overlaps this training period.' }));
        }
    }
    return result;
}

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
    constructor(root, { callMonitor, setStatus = () => {}, onChanged = () => {}, openFinding = () => {} }) {
        this.root = root;
        this.callMonitor = callMonitor;
        this.setStatus = setStatus;
        this.onChanged = onChanged;
        this.openFinding = openFinding;
        this.agents = [];
        this.confirming = new Set();
        this.busy = new Set();
        // Edits to mode and exceptions that are not saved yet, per agent.
        this.edits = new Map();
        this.failed = false;
        this.behaviorRequests = new Map();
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
        this.behaviorRequests.clear();
        const ordered = [...this.agents.filter((agent) => !agent.isPloinky), ...this.agents.filter((agent) => agent.isPloinky)];
        clear(this.rows, ordered.map(agent => agent.isPloinky ? this.ploinkyRow(agent) : this.agentRow(agent)));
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
        const row = el('tr', { data: { agent: agent.agent, kind: 'agent' } },
            el('td', {}, el('strong', {}, agentLabel(agent.agent)),
                agent.monitoringEnabled ? null : el('span', { className: 'sm-warn sm-block', data: { role: 'off-since' }, text: offText(agent) })),
            el('td', {}, this.switchControl(agent, busy)),
            el('td', {}, modeSelect),
            el('td', {}, this.exceptionDetails(summary, boxes)),
            el('td', {}, learningBadge(agent.learning)),
            el('td', { className: 'sm-num', text: String(agent.knownPrograms) }),
            el('td', { className: 'sm-time', text: formatTime(agent.lastSeenAt) }),
            el('td', { className: 'sm-row-actions' }, save, button('Learn again', () => this.learnAgain(agent), { disabled: busy || !agent.monitoringEnabled })));
        row.children[4].append(this.behaviorControl(agent, row));
        return row;
    }

    behaviorControl(agent, row = null) {
        const details = el('details', { className: 'sm-behavior' }, el('summary', { text: 'Behavior profile' }));
        const content = el('div', { text: 'Open to load the profile.' });
        content.className = 'sm-behavior-content';
        const expansion = row ? el('tr', { className: 'sm-behavior-row' }, el('td', { attrs: { colspan: '8' } }, content)) : null;
        if (!row) details.append(content);
        details.addEventListener('toggle', () => {
            if (details.open) {
                if (row) {
                    const position = [...this.rows.children].indexOf(row);
                    if (position < 0) return;
                    const next = this.rows.children[position + 1];
                    if (next) next.before(expansion);
                    else this.rows.append(expansion);
                }
                this.loadBehavior(agent, content);
            } else {
                expansion?.remove();
                this.behaviorRequests.delete(agent.agent);
            }
        });
        return details;
    }

    async loadBehavior(agent, content) {
        const request = Symbol();
        this.behaviorRequests.set(agent.agent, request);
        content.textContent = 'Loading behavior profile…';
        try {
            const { profile } = await this.callMonitor(TOOLS.behaviorGet, { agent: agent.agent });
            if (this.behaviorRequests.get(agent.agent) !== request) return;
            if (!profile || !Number.isSafeInteger(profile.revision)) throw new Error('Invalid profile response');
            const controls = el('div', { className: 'sm-actions' });
            const lines = [el('div', { className: 'sm-behavior-head' },
                el('strong', { text: `Behavior profile · ${readable(profile.mode)}${profile.reason ? ` · ${readable(profile.reason)}` : ''}` }), controls),
                ...profileSummary(profile)];
            lines.push(el('p', { className: 'sm-hint', text: 'Mounted code can change without an image update. “Learn again” affects only the normal program list.' }));
            const canActivate = item => item?.state === 'sealed' && !item.assurance?.unresolved &&
                !item.limited && !item.tainted && !item.highDuringTraining;
            let activationControl = null;
            const selected = new Set((profile.features || []).filter(key => profile.candidate?.readyFeatures?.includes(key)));
            const autoOpinion = el('input', { type: 'checkbox', checked: profile.autoOpinion && selected.has('relationships'),
                disabled: !profile.release?.ai || !selected.has('relationships') });
            if (profile.release?.alerts && canActivate(profile.candidate)) {
                lines.push(el('h4', { text: 'Features for activation' }), el('div', { className: 'sm-actions' },
                    Object.entries(FEATURES).map(([name, [label]]) => {
                        const box = el('input', { type: 'checkbox', checked: selected.has(name),
                            disabled: !profile.candidate.readyFeatures?.includes(name),
                            on: { change: () => {
                                if (box.checked) selected.add(name);
                                else selected.delete(name);
                                if (activationControl) activationControl.disabled = !agent.monitoringEnabled || ![...selected].some(key => key !== 'relationships');
                                if (name === 'relationships') {
                                    autoOpinion.disabled = !profile.release.ai || !box.checked;
                                    if (!box.checked) autoOpinion.checked = false;
                                }
                            } } });
                        return el('label', { className: 'sm-check' }, box, label);
                    })));
                if (profile.release.ai) lines.push(el('label', { className: 'sm-check' }, autoOpinion, 'Request an automatic second opinion when eligible'));
            }
            if (!profile.release?.alerts) lines.push(el('p', { className: 'sm-hint', text: 'Alert activation, rollback and automatic opinions are unavailable until the pilot is complete.' }));
            const episodes = Array.isArray(profile.episodes?.recent) ? profile.episodes.recent : [];
            if (episodes.length) lines.push(el('h4', { text: 'Episode history' }));
            if (profile.episodes?.suppressed) lines.push(el('p', { text: `Suppressed episodes: ${profile.episodes.suppressed}` }));
            for (const episode of episodes.slice(0, 20)) {
                if (typeof episode.episodeId !== 'string') continue;
                const detail = el('div');
                lines.push(el('section', {}, button(`${utc(episode.start)} · ${episode.state || 'episode'}`, async () => {
                    detail.textContent = 'Loading episode…';
                    try {
                        const answer = await this.callMonitor(TOOLS.behaviorGet, { agent: agent.agent, episodeId: episode.episodeId });
                        if (this.behaviorRequests.get(agent.agent) !== request) return;
                        this.renderEpisode(detail, answer.episode);
                    } catch { detail.textContent = 'Episode could not be loaded.'; }
                }), detail));
            }
            const actions = [];
            if (!profile.candidate && profile.readyToStart) actions.push('start');
            if (profile.candidate) actions.push('discard');
            if (profile.mode === 'alert') actions.push('shadow');
            if (profile.mode === 'paused') actions.push('resume');
            if (profile.mode !== 'off') actions.push('off');
            if (profile.release?.alerts && canActivate(profile.candidate)) actions.push('activate');
            if (profile.release?.alerts && canActivate(profile.rollback)) actions.push('rollback');
            if (profile.release?.alerts && profile.mode === 'shadow' && canActivate(profile.active) && profile.active.digest) {
                const activeFeatures = (profile.features || []).filter(key => profile.active.readyFeatures?.includes(key));
                const numeric = activeFeatures.some(key => key !== 'relationships');
                controls.append(button('Reactivate retained profile', () => {
                    const allowOpinion = profile.release.ai && activeFeatures.includes('relationships');
                    const optIn = el('input', { type: 'checkbox', checked: false });
                    const confirm = button('Confirm', async () => {
                        confirm.disabled = true;
                        try {
                            await this.callMonitor(TOOLS.behaviorUpdate, { agent: agent.agent, action: 'activate', expectedRevision: profile.revision, digest: profile.active.digest, features: activeFeatures,
                                ...(allowOpinion ? { autoOpinion: optIn.checked } : {}) });
                            this.setStatus('Behavior profile updated.');
                            this.onChanged();
                        } catch (error) { this.setStatus(`Behavior profile was not updated: ${displaySafe(error?.message, 200)}`); }
                        if (this.behaviorRequests.get(agent.agent) === request) await this.loadBehavior(agent, content);
                    });
                    clear(content, el('p', { text: `Reactivate retained profile for ${agent.agent}?` }),
                        el('p', { className: 'sm-id', text: `Profile ${profile.active.digest}` }),
                        el('p', { text: activeFeatures.map(key => FEATURES[key]?.[0] || key).join(', ') }),
                        allowOpinion ? el('label', { className: 'sm-check' }, optIn, 'Request an automatic second opinion when eligible') : null,
                        confirm, button('Cancel', () => this.loadBehavior(agent, content)));
                    confirm.focus?.();
                }, { disabled: !agent.monitoringEnabled || !numeric }));
            }
            for (const action of actions) {
                const digest = action === 'activate' ? profile.candidate?.digest : action === 'rollback' ? profile.rollback?.digest : null;
                const control = button(ACTIONS[action], () => {
                    const confirm = button('Confirm', async () => {
                            confirm.disabled = true;
                            try {
                                await this.callMonitor(TOOLS.behaviorUpdate, { agent: agent.agent, action, expectedRevision: profile.revision, ...(digest ? { digest } : {}), ...(action === 'activate' ? { features: [...selected], ...(profile.release?.ai ? { autoOpinion: autoOpinion.checked } : {}) } : {}) });
                                this.setStatus('Behavior profile updated.');
                                this.onChanged();
                            } catch (error) {
                                this.setStatus(`Behavior profile was not updated: ${displaySafe(error?.message, 200)}`);
                            }
                            if (this.behaviorRequests.get(agent.agent) === request) await this.loadBehavior(agent, content);
                        });
                    clear(content, el('p', { text: `${ACTIONS[action]} for ${agent.agent}?` }),
                        digest ? el('p', { className: 'sm-id', text: `Profile ${digest}` }) : null,
                        action === 'activate' ? el('p', { text: [...selected].map(key => FEATURES[key][0]).join(', ') }) : null,
                        confirm, button('Cancel', () => this.loadBehavior(agent, content)));
                    confirm.focus?.();
                }, { disabled: !agent.monitoringEnabled || ((action === 'activate' || action === 'rollback') && !digest) || (action === 'activate' && ![...selected].some(key => key !== 'relationships')) });
                if (action === 'activate') activationControl = control;
                controls.append(control);
            }
            clear(content, lines);
        } catch {
            if (this.behaviorRequests.get(agent.agent) === request) content.textContent = 'Behavior profile could not be loaded.';
        }
    }

    renderEpisode(content, episode) {
        if (!episode || typeof episode !== 'object') { content.textContent = 'Episode unavailable.'; return; }
        const { concurrent, relatedFindingIds, findingId, ...summary } = episode;
        const children = [el('p', { text: `Status: ${readable(summary.state)} · started ${utc(summary.start)} · ended ${utc(summary.end)} · ${summary.validMinutes ?? 0} usable minutes${summary.shadow ? ' · observation only' : ''}.` })];
        for (const metric of (Array.isArray(summary.metrics) ? summary.metrics : [])) {
            const [name, unit] = FEATURES[metric.metric] || [readable(metric.metric), ''];
            children.push(el('p', { text: `${name}: current ${number(metric.value, unit)} · peak ${number(metric.peak, unit)} · threshold ${number(metric.upper, unit)}.` }));
        }
        const link = (id, label) => button(label, () => this.openFinding(id));
        if (typeof findingId === 'string') children.push(link(findingId, 'Open episode finding'));
        for (const id of (Array.isArray(relatedFindingIds) ? relatedFindingIds : []).slice(0, 8)) {
            if (typeof id === 'string') children.push(link(id, `Related finding ${id}`));
        }
        if (summary.reviewRequired) children.push(el('p', { className: 'sm-warn', text: 'Historical evidence requires review because coverage was later found incomplete.' }));
        if (summary.concurrentTruncated) children.push(el('p', { text: 'Only the first 32 matching entries are shown.' }));
        for (const item of (Array.isArray(concurrent) ? concurrent : []).slice(0, 32)) {
            children.push(el('h4', { text: 'Concurrent changes' }), el('p', { text: `${item.metric || 'Metric'} at ${utc(item.minute)} · ${item.eligible ?? 'unknown'} agents had usable data` }));
            for (const member of (Array.isArray(item.members) ? item.members : []).slice(0, 32)) {
                if (typeof member.findingId === 'string') children.push(link(member.findingId, `${member.agent || 'Agent'} finding`));
                else children.push(el('p', { text: `${member.agent || 'Agent'}: observation only` }));
            }
        }
        clear(content, children);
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
