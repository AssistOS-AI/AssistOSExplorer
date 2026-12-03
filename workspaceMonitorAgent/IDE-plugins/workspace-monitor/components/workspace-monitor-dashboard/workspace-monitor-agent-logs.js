import {
    EMPTY_MESSAGE,
    FAILED_MESSAGE,
    GENERIC_UNAVAILABLE_MESSAGE,
    LIST_FAILED_MESSAGE,
    LOADING_MESSAGE,
    LOG_FAILED_MESSAGE,
    NO_AGENTS_MESSAGE,
    STARTING_MESSAGE,
    UNSUPPORTED_MESSAGE,
    agentLabel,
    displayTime,
    downloadName,
    findMatches,
    followingMessage,
    instanceMessage,
    isNewInstance,
    lineText,
    metaText,
    optionLabel,
    PAUSED_NOTICE,
    pausedMessage,
    plainLabel,
    reasonCopy,
    reconcileTail,
    segmentText,
    staleMessage,
} from './workspace-monitor-agent-log-model.js';

const LIST_TOOL = 'workspace_monitor_agent_logs_list';
const GET_TOOL = 'workspace_monitor_agent_logs_get';
const POLL_INTERVAL_MS = 2_000;
const SEARCH_DEBOUNCE_MS = 150;
const DEFAULT_LINES = 500;
const LINE_CHOICES = [200, 500, 1_000, 5_000];
const MAX_LINES = 5_000;
const MAX_BYTES = 1_048_576;
const BOTTOM_TOLERANCE_PX = 24;

const ROLES = [
    'agents', 'search', 'counter', 'prev', 'next', 'reload', 'lines', 'pause', 'jump',
    'meta', 'notice', 'instance', 'viewport', 'rows',
    'streams', 'stream-all', 'stream-stdout', 'stream-stderr',
    'only-matches', 'wrap', 'timestamps', 'copy', 'download',
];

function defaultWriteClipboard(text) {
    if (!globalThis.navigator?.clipboard?.writeText) return Promise.reject(new Error('Clipboard is not available.'));
    return globalThis.navigator.clipboard.writeText(text);
}

function defaultSaveFile(name, text) {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = name;
    document.body?.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
}

function normalizeLines(lines) {
    return lines.slice(-MAX_LINES).map((line) => {
        const row = { text: String(line?.text ?? '') };
        if (line?.stream === 'stdout' || line?.stream === 'stderr') row.stream = line.stream;
        if (typeof line?.time === 'string') row.time = line.time;
        return row;
    });
}

function setText(target, text) {
    if (target && target.textContent !== text) target.textContent = text;
}

function setHidden(target, hidden) {
    if (target && Boolean(target.hidden) !== hidden) target.hidden = hidden;
}

function setPressed(target, pressed) {
    if (target && target.getAttribute('aria-pressed') !== String(pressed)) target.setAttribute('aria-pressed', String(pressed));
}

function setData(target, name, value) {
    if (target && target.dataset[name] !== value) target.dataset[name] = value;
}

// Controller for the Agent Logs tab. It reads a bounded tail of one agent's output every two seconds,
// reconciles it against the rows already shown and renders rows with text nodes and mark elements only.
export class WorkspaceMonitorAgentLogs {
    constructor(element, { callMonitor, setStatus, getStatus = null, now = () => new Date(), writeClipboard = defaultWriteClipboard, saveFile = defaultSaveFile }) {
        this.element = element;
        this.callMonitor = callMonitor;
        this.setStatus = setStatus;
        this.getStatus = getStatus;
        this.now = now;
        this.writeClipboard = writeClipboard;
        this.saveFile = saveFile;
        this.parts = new Map();
        this.generation = 0;
        this.controller = null;
        this.wake = null;
        this.searchTimer = null;
        this.visibilityAttached = false;
        this.onVisibility = () => {
            if (document.visibilityState !== 'hidden') this.wake?.();
        };
        this.agents = null;
        this.agentById = new Map();
        this.selectedId = '';
        this.lines = DEFAULT_LINES;
        this.paused = false;
        this.rows = [];
        this.query = '';
        this.matches = [];
        this.current = -1;
        this.currentRecord = null;
        this.streamFilter = 'all';
        this.onlyMatches = false;
        this.wrap = true;
        this.timestamps = false;
        this.capabilities = { streams: false, timestamps: false };
        this.pinned = true;
        this.newLines = 0;
        this.lastScrollTop = 0;
        this.lastSourceId = null;
        this.checkedAt = null;
        this.lastStatus = null;
        this.relistKey = null;
    }

    part(role) { return this.parts.get(role) || null; }

    initialize() {
        for (const role of ROLES) this.parts.set(role, this.element.querySelector(`[data-role="agent-log-${role}"]`));
        this.part('agents')?.addEventListener('change', () => void this.selectAgent(this.part('agents').value));
        this.part('search')?.addEventListener('input', () => this.scheduleSearch());
        this.part('search')?.addEventListener('keydown', (event) => this.handleSearchKey(event));
        this.part('prev')?.addEventListener('click', () => this.navigate(-1));
        this.part('next')?.addEventListener('click', () => this.navigate(1));
        this.part('reload')?.addEventListener('click', () => void this.start({ keepWindow: true }));
        this.part('lines')?.addEventListener('change', () => void this.changeLines());
        this.part('pause')?.addEventListener('click', () => void this.togglePause());
        this.part('jump')?.addEventListener('click', () => this.jumpToLatest());
        this.part('viewport')?.addEventListener('scroll', () => this.handleScroll());
        for (const stream of ['all', 'stdout', 'stderr']) {
            this.part(`stream-${stream}`)?.addEventListener('click', () => this.setStreamFilter(stream));
        }
        this.part('only-matches')?.addEventListener('click', () => this.toggleOnlyMatches());
        this.part('wrap')?.addEventListener('click', () => this.toggleWrap());
        this.part('timestamps')?.addEventListener('click', () => this.toggleTimestamps());
        this.part('copy')?.addEventListener('click', () => void this.copyVisible());
        this.part('download')?.addEventListener('click', () => this.downloadVisible());
        this.renderToggles();
        this.renderPause();
        this.renderCounter();
        this.renderJump();
    }

    // Polling lifecycle

    begin() {
        this.interrupt();
        this.controller = new AbortController();
        this.attachVisibility();
        return this.generation;
    }

    interrupt() {
        this.generation += 1;
        this.controller?.abort();
        this.controller = null;
        this.part('viewport')?.setAttribute('aria-busy', 'false');
    }

    stop() {
        this.interrupt();
        clearTimeout(this.searchTimer);
        this.searchTimer = null;
        this.detachVisibility();
    }

    attachVisibility() {
        if (this.visibilityAttached) return;
        document.addEventListener?.('visibilitychange', this.onVisibility);
        this.visibilityAttached = true;
    }

    detachVisibility() {
        if (!this.visibilityAttached) return;
        document.removeEventListener?.('visibilitychange', this.onVisibility);
        this.visibilityAttached = false;
    }

    isStale(generation, signal) {
        return generation !== this.generation || signal.aborted;
    }

    waitForPoll(signal) {
        return new Promise((resolve) => {
            if (signal.aborted) { resolve(); return; }
            const done = () => {
                clearTimeout(timer);
                signal.removeEventListener('abort', done);
                this.wake = null;
                resolve();
            };
            const timer = setTimeout(done, POLL_INTERVAL_MS);
            signal.addEventListener('abort', done, { once: true });
            this.wake = done;
        });
    }

    async start({ keepWindow = false } = {}) {
        const generation = this.begin();
        if (!keepWindow) {
            this.lastStatus = null;
            this.resetSelectionState();
            this.clearRows();
            this.showLoading();
        }
        return this.follow(generation, this.controller.signal, true);
    }

    async selectAgent(id) {
        if (!id) return;
        this.selectedId = id;
        const generation = this.begin();
        this.resetSelectionState();
        this.clearRows();
        this.showLoading();
        return this.follow(generation, this.controller.signal, false);
    }

    async changeLines() {
        const value = Number(this.part('lines')?.value);
        this.lines = LINE_CHOICES.includes(value) ? value : DEFAULT_LINES;
        const generation = this.begin();
        return this.follow(generation, this.controller.signal, false);
    }

    resetSelectionState() {
        this.lastSourceId = null;
        this.checkedAt = null;
        this.relistKey = null;
        this.pinned = true;
        this.newLines = 0;
        setText(this.part('instance'), '');
        setHidden(this.part('instance'), true);
    }

    async togglePause() {
        this.paused = !this.paused;
        this.renderPause();
        if (this.paused) {
            this.interrupt();
            const known = this.agentById.has(this.selectedId);
            if (this.part('viewport')?.dataset.state === 'loading') this.setView('paused', { notice: PAUSED_NOTICE });
            this.setStatusText(pausedMessage(known ? this.currentLabel() : ''));
            return;
        }
        if (this.part('viewport')?.dataset.state === 'paused') this.showLoading();
        const generation = this.begin();
        await this.follow(generation, this.controller.signal, !this.agents);
    }

    async follow(generation, signal, listFirst) {
        let needList = listFirst;
        for (;;) {
            if (this.isStale(generation, signal)) return;
            if (this.paused || document.visibilityState !== 'hidden') {
                let keepPolling = true;
                try {
                    keepPolling = await this.tick(generation, signal, needList);
                } catch (_) {
                    if (this.isStale(generation, signal)) return;
                    this.showFailure('log');
                }
                needList = false;
                if (!keepPolling) return;
            }
            if (this.paused) return;
            await this.waitForPoll(signal);
        }
    }

    // One poll. Resolves false when polling must stop (unsupported Ploinky or a superseded request).
    async tick(generation, signal, forceList) {
        if (forceList || !this.agents?.length) {
            const outcome = await this.loadList(generation, signal);
            if (outcome === 'stale' || outcome === 'unsupported') return false;
            if (outcome !== 'ok') return true;
        }
        if (!this.selectedId) return true;
        return this.readLog(generation, signal);
    }

    async loadList(generation, signal) {
        let payload;
        try {
            payload = await this.callMonitor(LIST_TOOL, {}, { signal });
        } catch (_) {
            if (this.isStale(generation, signal)) return 'stale';
            this.showFailure('list');
            return 'failed';
        }
        if (this.isStale(generation, signal)) return 'stale';
        if (payload?.supported === false) {
            this.showUnsupported();
            return 'unsupported';
        }
        if (!Array.isArray(payload?.agents)) {
            this.showFailure('list');
            return 'failed';
        }
        this.applyList(payload.agents.filter((agent) => typeof agent?.id === 'string' && agent.id));
        if (!this.agents.length) {
            this.clearRows();
            this.setView('no-agents', { notice: NO_AGENTS_MESSAGE });
            this.setStatusText(NO_AGENTS_MESSAGE);
            return 'empty';
        }
        return 'ok';
    }

    async readLog(generation, signal) {
        const id = this.selectedId;
        let payload;
        try {
            payload = await this.callMonitor(GET_TOOL, { agent: id, lines: this.lines, maxBytes: MAX_BYTES }, { signal });
        } catch (_) {
            if (this.isStale(generation, signal)) return false;
            this.showFailure('log');
            return true;
        }
        if (this.isStale(generation, signal) || id !== this.selectedId) return false;
        if (payload?.supported === false) {
            this.showUnsupported();
            return false;
        }
        if (!payload?.item || !Array.isArray(payload.item.lines)) {
            this.showFailure('log');
            return true;
        }
        return (await this.applyItem(generation, signal, id, payload)) !== false;
    }

    // Picker

    applyList(agents) {
        this.agents = agents;
        this.agentById = new Map();
        const select = this.part('agents');
        if (this.selectedId === '' && agents.length) this.selectedId = agents[0].id;
        if (!select) {
            for (const agent of agents) this.agentById.set(agent.id, { agent, option: null });
            return;
        }
        select.replaceChildren();
        const stillThere = agents.some((agent) => agent.id === this.selectedId);
        if (!stillThere) {
            const placeholder = document.createElement('option');
            placeholder.value = '';
            placeholder.disabled = true;
            placeholder.textContent = agents.length ? 'Select an agent' : 'No agents';
            select.append(placeholder);
        }
        const groups = new Map();
        for (const agent of agents) {
            const repo = String(agent.repoName || '');
            if (!groups.has(repo)) {
                const group = document.createElement('optgroup');
                group.label = repo;
                groups.set(repo, group);
                select.append(group);
            }
            const option = document.createElement('option');
            option.value = agent.id;
            option.textContent = optionLabel(agent);
            option.title = agent.id;
            groups.get(repo).append(option);
            this.agentById.set(agent.id, { agent, option });
        }
        select.value = stillThere ? this.selectedId : '';
    }

    updateAgent(agent) {
        const entry = this.agentById.get(agent.id);
        if (!entry) return;
        entry.agent = agent;
        if (entry.option) setText(entry.option, optionLabel(agent));
    }

    currentLabel() {
        const agent = this.agentById.get(this.selectedId)?.agent;
        return agent ? plainLabel(agent) : this.selectedId;
    }

    // Applying a response

    async applyItem(generation, signal, id, payload) {
        const { item } = payload;
        const agent = payload.agent?.id === id ? payload.agent : null;
        if (agent) this.updateAgent(agent);
        // An agent the picker does not offer is looked up again once per change between "not registered" and
        // "readable", so a removed agent does not make every poll refresh the list and rebuild the picker.
        const notRegistered = item.state === 'unavailable' && item.reason === 'agent_not_found';
        const missing = notRegistered || !this.agentById.has(id);
        const relistKey = `${id}:${notRegistered}`;
        if (missing && this.relistKey !== relistKey) {
            this.relistKey = relistKey;
            const outcome = await this.loadList(generation, signal);
            if (this.isStale(generation, signal) || outcome === 'unsupported') return outcome !== 'unsupported';
        } else if (!missing) {
            this.relistKey = null;
        }
        const label = this.currentLabel();
        const incoming = normalizeLines(item.lines);
        switch (item.state) {
            case 'available':
            case 'starting':
            case 'failed': {
                this.showSource(id, agent, item);
                const reset = isNewInstance(this.lastSourceId, item.sourceId);
                if (item.sourceId) this.lastSourceId = item.sourceId;
                this.checkedAt = this.now().toLocaleTimeString();
                this.applyWindow(incoming, reset);
                let status;
                let notice = '';
                let state;
                if (item.state === 'failed') {
                    state = 'failed';
                    status = [FAILED_MESSAGE, typeof item.summary === 'string' ? item.summary : ''].filter(Boolean).join(' ');
                    notice = status;
                } else if (item.state === 'starting') {
                    state = 'starting';
                    status = STARTING_MESSAGE;
                    if (!this.rows.length) notice = status;
                } else if (this.rows.length) {
                    state = 'populated';
                    status = this.paused ? pausedMessage(label) : followingMessage(label);
                } else {
                    state = 'empty';
                    status = EMPTY_MESSAGE;
                    notice = EMPTY_MESSAGE;
                }
                if (reset) {
                    const note = instanceMessage(this.checkedAt);
                    setText(this.part('instance'), note);
                    setHidden(this.part('instance'), false);
                    if (state === 'populated') status = note;
                }
                this.setView(state, { notice });
                this.setStatusText(status);
                return;
            }
            case 'error': {
                // A transient error says nothing about the source, so capabilities and the meta line stay as they were.
                const copy = reasonCopy(item.reason);
                if (!this.rows.length) this.showSource(id, agent, null, false);
                if (this.rows.length) {
                    this.setView('stale', { notice: copy });
                    this.setStatusText(staleMessage(this.checkedAt));
                } else {
                    this.setView('error', { notice: copy });
                    this.setStatusText(copy);
                }
                return;
            }
            default: {
                const copy = item.state === 'unavailable' ? reasonCopy(item.reason) : GENERIC_UNAVAILABLE_MESSAGE;
                this.showSource(id, agent, item);
                this.clearRows();
                this.setView('unavailable', { notice: copy });
                this.setStatusText(copy);
            }
        }
    }

    // Capabilities and the meta line follow a response that read lines or cleared the window.
    showSource(id, agent, item, withCapabilities = true) {
        if (withCapabilities) this.applyCapabilities(item?.capabilities);
        const meta = this.part('meta');
        setText(meta, metaText(this.agentById.get(id)?.agent || agent, item || {}, this.lines));
        if (meta && meta.title !== id) meta.title = id;
    }

    applyCapabilities(capabilities) {
        this.capabilities = { streams: capabilities?.streams === true, timestamps: capabilities?.timestamps === true };
        setHidden(this.part('streams'), !this.capabilities.streams);
        setHidden(this.part('timestamps'), !this.capabilities.timestamps);
        if (!this.capabilities.streams && this.streamFilter !== 'all') this.setStreamFilter('all');
        this.renderToggles();
    }

    // View states

    setView(state, { notice = '', busy = false } = {}) {
        const viewport = this.part('viewport');
        setData(viewport, 'state', state);
        viewport?.setAttribute('aria-busy', String(busy));
        setText(this.part('notice'), notice);
        setHidden(this.part('notice'), !notice);
    }

    showLoading() {
        this.setView('loading', { notice: LOADING_MESSAGE, busy: true });
        this.setStatusText(LOADING_MESSAGE);
    }

    showUnsupported() {
        this.clearRows();
        this.setView('unsupported', { notice: UNSUPPORTED_MESSAGE });
        this.setStatusText(UNSUPPORTED_MESSAGE);
    }

    showFailure(kind) {
        if (this.rows.length) {
            this.setView('stale');
            this.setStatusText(staleMessage(this.checkedAt));
            return;
        }
        const message = kind === 'list' ? LIST_FAILED_MESSAGE : LOG_FAILED_MESSAGE;
        this.setView('error', { notice: message });
        this.setStatusText(message);
    }

    setStatusText(message) {
        // Compare with what the shared status element shows, so a write by another part of the dashboard is corrected
        // on the next poll while an unchanged poll still writes nothing.
        const shown = this.getStatus ? this.getStatus() : this.lastStatus;
        if (message === shown) return;
        this.lastStatus = message;
        this.setStatus(message);
    }

    // Window of rows

    createRow(line) {
        const el = document.createElement('div');
        el.className = 'agent-log-row';
        if (line.stream) el.dataset.stream = line.stream;
        if (line.time) {
            const time = document.createElement('span');
            time.className = 'agent-log-time';
            time.textContent = displayTime(line.time);
            time.title = line.time;
            el.append(time);
        }
        const textEl = document.createElement('span');
        textEl.className = 'agent-log-text';
        textEl.append(document.createTextNode(line.text));
        el.append(textEl);
        return { line, el, textEl, ranges: null, marked: false };
    }

    renderText(record) {
        if (!record.ranges && !record.marked) return;
        const nodes = segmentText(record.line.text, record.ranges || []).map((segment) => {
            if (!segment.match) return document.createTextNode(segment.text);
            const mark = document.createElement('mark');
            mark.textContent = segment.text;
            return mark;
        });
        record.textEl.replaceChildren(...nodes);
        record.marked = Boolean(record.ranges);
    }

    streamVisible(record) {
        return this.streamFilter === 'all' || !record.line.stream || record.line.stream === this.streamFilter;
    }

    isVisible(record) {
        return this.streamVisible(record) && (!this.onlyMatches || !this.query || Boolean(record.ranges));
    }

    applyVisibility(record) {
        const hidden = !this.isVisible(record);
        if (Boolean(record.el.hidden) !== hidden) record.el.hidden = hidden;
    }

    clearRows() {
        if (this.rows.length) this.part('rows')?.replaceChildren();
        this.rows = [];
        this.newLines = 0;
        this.pinned = true;
        this.rebuildMatches('first');
        this.renderJump();
    }

    // Applies the reconciled window. An unchanged window makes no DOM or state writes at all.
    applyWindow(incoming, forceReset) {
        const previous = this.rows.map((record) => record.line);
        const result = forceReset
            ? { drop: previous.length, append: incoming, reset: true }
            : reconcileTail(previous, incoming);
        if (!result.reset && result.drop === 0 && result.append.length === 0) return;
        if (result.reset) {
            const wasPinned = this.pinned;
            this.clearRows();
            this.pinned = forceReset ? true : wasPinned;
        } else {
            for (let index = 0; index < result.drop; index += 1) this.rows[index].el.remove();
            this.rows.splice(0, result.drop);
        }
        const created = result.append.map((line) => this.createRow(line));
        if (this.query && created.length) {
            const found = findMatches(created.map((record) => record.line), this.query);
            for (const match of found) {
                created[match.index].ranges = match.ranges;
                this.renderText(created[match.index]);
            }
        }
        for (const record of created) this.applyVisibility(record);
        if (created.length) {
            this.part('rows')?.append(...created.map((record) => record.el));
            this.rows.push(...created);
        }
        if (!this.pinned) this.newLines += created.length;
        this.rebuildMatches('keep');
        this.renderJump();
        if (this.pinned) this.scrollToBottom();
    }

    scrollToBottom() {
        const viewport = this.part('viewport');
        if (!viewport) return;
        viewport.scrollTop = viewport.scrollHeight;
        this.lastScrollTop = viewport.scrollTop;
        if (typeof globalThis.requestAnimationFrame === 'function') {
            globalThis.requestAnimationFrame(() => {
                if (!this.pinned) return;
                viewport.scrollTop = viewport.scrollHeight;
                this.lastScrollTop = viewport.scrollTop;
            });
        }
    }

    handleScroll() {
        const viewport = this.part('viewport');
        const atBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= BOTTOM_TOLERANCE_PX;
        if (atBottom) {
            this.pinned = true;
            this.newLines = 0;
        } else if (viewport.scrollTop < this.lastScrollTop) {
            this.pinned = false;
        }
        this.lastScrollTop = viewport.scrollTop;
        this.renderJump();
    }

    jumpToLatest() {
        this.pinned = true;
        this.newLines = 0;
        this.scrollToBottom();
        this.renderJump();
    }

    renderJump() {
        const jump = this.part('jump');
        if (!jump) return;
        setHidden(jump, this.pinned || this.rows.length === 0);
        setText(jump, this.newLines > 0 ? `Jump to latest (${this.newLines})` : 'Jump to latest');
    }

    // Search

    scheduleSearch() {
        clearTimeout(this.searchTimer);
        this.searchTimer = setTimeout(() => this.applySearch(), SEARCH_DEBOUNCE_MS);
    }

    applySearch() {
        clearTimeout(this.searchTimer);
        this.searchTimer = null;
        this.setQuery(this.part('search')?.value ?? '');
    }

    handleSearchKey(event) {
        if (event.key === 'Enter') {
            event.preventDefault();
            if (this.searchTimer) {
                this.applySearch();
                return;
            }
            this.navigate(event.shiftKey ? -1 : 1);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            const search = this.part('search');
            if (search) search.value = '';
            this.applySearch();
        }
    }

    setQuery(query) {
        this.query = query;
        const found = findMatches(this.rows.map((record) => record.line), query);
        const ranges = new Map(found.map((match) => [match.index, match.ranges]));
        this.rows.forEach((record, index) => {
            const next = ranges.get(index) || null;
            if (next || record.ranges) {
                record.ranges = next;
                this.renderText(record);
            }
            this.applyVisibility(record);
        });
        this.rebuildMatches('first');
        if (this.currentRecord) this.scrollToCurrent();
    }

    rebuildMatches(mode) {
        const previous = this.currentRecord;
        this.matches = this.query ? this.rows.filter((record) => record.ranges && this.streamVisible(record)) : [];
        let index = -1;
        if (this.matches.length) index = mode === 'keep' ? Math.max(0, this.matches.indexOf(previous)) : 0;
        this.setCurrent(index);
    }

    setCurrent(index) {
        const next = index >= 0 ? this.matches[index] : null;
        if (this.currentRecord && this.currentRecord !== next) delete this.currentRecord.el.dataset.current;
        if (next) next.el.dataset.current = 'true';
        this.currentRecord = next || null;
        this.current = index;
        this.renderCounter();
    }

    renderCounter() {
        let text = '';
        if (this.query) text = this.matches.length ? `${this.current + 1} of ${this.matches.length} lines` : 'No matching lines';
        setText(this.part('counter'), text);
        for (const role of ['prev', 'next']) {
            const button = this.part(role);
            if (button && Boolean(button.disabled) !== (this.matches.length === 0)) button.disabled = this.matches.length === 0;
        }
    }

    navigate(delta) {
        if (!this.matches.length) return;
        this.setCurrent((this.current + delta + this.matches.length) % this.matches.length);
        this.scrollToCurrent();
    }

    scrollToCurrent() {
        this.currentRecord?.el.scrollIntoView?.({ block: 'center' });
        const viewport = this.part('viewport');
        if (viewport && viewport.scrollHeight > viewport.clientHeight) {
            this.pinned = false;
            this.renderJump();
        }
    }

    // Optional controls

    renderToggles() {
        setPressed(this.part('only-matches'), this.onlyMatches);
        setPressed(this.part('wrap'), this.wrap);
        setPressed(this.part('timestamps'), this.timestamps);
        for (const stream of ['all', 'stdout', 'stderr']) setPressed(this.part(`stream-${stream}`), this.streamFilter === stream);
        const viewport = this.part('viewport');
        setData(viewport, 'wrap', String(this.wrap));
        setData(viewport, 'timestamps', String(this.timestamps && this.capabilities.timestamps));
    }

    renderPause() {
        const pause = this.part('pause');
        if (!pause) return;
        setText(pause, 'Pause');
        setPressed(pause, this.paused);
    }

    refreshVisibility() {
        for (const record of this.rows) this.applyVisibility(record);
        this.rebuildMatches('keep');
    }

    setStreamFilter(stream) {
        this.streamFilter = stream;
        this.renderToggles();
        this.refreshVisibility();
    }

    toggleOnlyMatches() {
        this.onlyMatches = !this.onlyMatches;
        this.renderToggles();
        this.refreshVisibility();
    }

    toggleWrap() {
        this.wrap = !this.wrap;
        this.renderToggles();
    }

    toggleTimestamps() {
        this.timestamps = !this.timestamps;
        this.renderToggles();
    }

    visibleLines() {
        const withTime = this.timestamps && this.capabilities.timestamps;
        return this.rows.filter((record) => this.isVisible(record)).map((record) => lineText(record.line, withTime));
    }

    async copyVisible() {
        const lines = this.visibleLines();
        try {
            await this.writeClipboard(lines.join('\n'));
            this.setStatusText(`Copied ${lines.length} ${lines.length === 1 ? 'line' : 'lines'}.`);
        } catch (_) {
            this.setStatusText('Copy failed. Select the lines and copy them manually.');
        }
    }

    downloadVisible() {
        const lines = this.visibleLines();
        const agent = this.agentById.get(this.selectedId)?.agent;
        const name = downloadName(agent ? plainLabel(agent) : agentLabel({ id: this.selectedId }), this.now());
        try {
            this.saveFile(name, `${lines.join('\n')}\n`);
            this.setStatusText(`Saved ${lines.length} ${lines.length === 1 ? 'line' : 'lines'} to ${name}.`);
        } catch (_) {
            this.setStatusText('Download failed.');
        }
    }
}
