export function initRobotExecutionHistory({ api, endpoint, documentRef = document, codingAgentLabel = name => name, onSummary = () => {} }) {
    const dialog = documentRef.querySelector('#robotExecutionHistoryDialog');
    const title = documentRef.querySelector('#robotExecutionHistoryTitle');
    const status = documentRef.querySelector('#robotExecutionHistoryStatus');
    const list = documentRef.querySelector('#robotExecutionHistoryList');
    const close = documentRef.querySelector('#robotExecutionHistoryClose');
    const more = documentRef.querySelector('#robotExecutionHistoryMore');
    const progress = documentRef.querySelector('#robotExecutionHistoryLoading');
    const search = documentRef.querySelector('#robotExecutionHistorySearch');
    const empty = documentRef.querySelector('#robotExecutionHistoryEmpty');
    const scroll = dialog.querySelector('.robot-history-scroll');
    let searchTimer;
    let activeRobot, request = 0, cursor = null, loading = false, saving = false, seenRevision = 0;
    const pending = new Map(), viewed = new Set();
    const key = (robotId, taskId) => `${robotId}/${taskId}`;
    const element = (tag, text, className) => {
        const node = documentRef.createElement(tag);
        if (text !== undefined) node.textContent = text;
        if (className) node.className = className;
        return node;
    };
    const categories = { authentication: 'Authentication', credits: 'Credits / quota', 'rate-limit': 'Rate limit' };
    async function flushSeen() {
        if (saving || !pending.size) return;
        saving = true;
        const [robotId, values] = pending.entries().next().value;
        const taskIds = [...values].slice(0, 100);
        try {
            const summary = await api(`api/robots/${encodeURIComponent(robotId)}/execution-history/seen`,
                { method: 'POST', body: { taskIds }, keepalive: true });
            seenRevision++;
            for (const id of taskIds) viewed.add(key(robotId, id));
            onSummary(robotId, summary);
            if (activeRobot?.id === robotId) for (const row of list.children) {
                if (!viewed.has(key(robotId, row.dataset.taskId))) continue;
                row.classList.remove('unseen');
                row.querySelector('.history-unseen')?.remove();
            }
        } catch {
            if (activeRobot?.id === robotId && dialog.open) status.textContent = 'Could not save viewed status. Hover over the error again to retry.';
        } finally {
            for (const id of taskIds) values.delete(id);
            if (!values.size) pending.delete(robotId);
            saving = false;
            void flushSeen();
        }
    }
    function markSeen(robotId, entry) {
        if (!entry.unseen || viewed.has(key(robotId, entry.taskId))) return;
        if (!pending.has(robotId)) pending.set(robotId, new Set());
        pending.get(robotId).add(entry.taskId);
        void flushSeen();
    }
    function renderEntry(entry, robotId) {
        const unseen = entry.unseen && !viewed.has(key(robotId, entry.taskId));
        const item = element('li', undefined, `robot-history-entry${entry.category ? ' has-ala-error' : ''}${unseen ? ' unseen' : ''}`);
        item.dataset.taskId = entry.taskId;
        if (entry.category) {
            item.tabIndex = 0;
            // Pointer movement avoids acknowledging rows that merely appear beneath a stationary cursor.
            item.addEventListener('pointermove', () => markSeen(robotId, entry));
            item.addEventListener('focusin', () => markSeen(robotId, entry));
            item.addEventListener('click', () => markSeen(robotId, entry));
        }
        const date = new Date(entry.occurredAt);
        const metadata = [Number.isNaN(date.getTime()) ? '' : date.toLocaleString(), codingAgentLabel(entry.agent), categories[entry.category]].filter(Boolean);
        const heading = element('div', undefined, 'robot-history-entry-heading');
        heading.append(element('p', metadata.join(' · '), 'robot-history-meta'));
        const badge = element('span', entry.state || 'unknown', 'robot-history-state');
        badge.dataset.state = entry.state;
        heading.append(badge);
        if (unseen) heading.append(element('span', 'Unseen ALA error', 'history-unseen'));
        item.append(heading);
        const description = element('p');
        description.append(documentRef.createTextNode(entry.state === 'failed' ? 'This robot tried to execute ' : 'Workflow: '));
        if (entry.workflow && /^flow_[a-f0-9]{24}$/.test(entry.workflow.id)) {
            const link = element('a', entry.workflow.name || entry.workflow.id);
            link.href = endpoint(`flows?flowId=${encodeURIComponent(entry.workflow.id)}`);
            description.append(link);
        } else description.append(documentRef.createTextNode('Direct task'));
        if (entry.state === 'failed') description.append(documentRef.createTextNode(' and failed.'));
        item.append(description);
        if (entry.workflow?.phaseName) item.append(element('p', `Phase: ${entry.workflow.phaseName}`, 'robot-history-meta'));
        if (entry.message) item.append(element('pre', entry.message, 'robot-history-message'));
        if (entry.category) {
            const outcome = entry.replacement ? `Replaced by ${entry.replacement.robotName || entry.replacement.robotId}.`
                : entry.replacementStatus === 'pending' ? 'A replacement has not been confirmed yet.' : 'No replacement was started.';
            item.append(element('p', outcome, 'robot-history-outcome'));
        }
        return item;
    }
    async function load(append = false) {
        const current = request, robot = activeRobot, revision = seenRevision;
        loading = true;
        more.disabled = true;
        more.hidden = true;
        progress.hidden = !append;
        scroll.setAttribute('aria-busy', 'true');
        try {
            const params = new URLSearchParams();
            if (search.value.trim()) params.set('q', search.value.trim());
            if (append && cursor) params.set('cursor', cursor);
            const result = await api(`api/robots/${encodeURIComponent(robot.id)}/execution-history${params.size ? `?${params}` : ''}`);
            if (current !== request || !dialog.open) return;
            if (!append) list.replaceChildren();
            list.append(...result.entries.map(entry => renderEntry(entry, robot.id)));
            empty.hidden = list.children.length > 0;
            if (!append) scroll.scrollTop = 0;
            cursor = result.nextCursor;
            status.textContent = `${result.total} ${result.total === 1 ? 'execution' : 'executions'}`;
            if (revision === seenRevision) onSummary(robot.id, result);
        } catch (error) {
            if (current === request && dialog.open) {
                status.textContent = error.message || 'Could not load execution history.';
                more.hidden = false;
            }
        } finally {
            if (current === request) {
                loading = false;
                more.disabled = false;
                progress.hidden = true;
                scroll.setAttribute('aria-busy', 'false');
            }
        }
    }
    function loadAtEnd() {
        if (dialog.open && !loading && cursor && more.hidden && scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 32) void load(true);
    }
    scroll.addEventListener('scroll', loadAtEnd, { passive: true });
    // Wheel also handles lists that fit in a very tall viewport and cannot scroll yet.
    scroll.addEventListener('wheel', event => { if (event.deltaY > 0) loadAtEnd(); }, { passive: true });
    more.addEventListener('click', () => { if (!loading) void load(Boolean(cursor)); });
    search.addEventListener('input', () => {
        clearTimeout(searchTimer);
        request++;
        cursor = null;
        list.replaceChildren();
        empty.hidden = true;
        more.hidden = true;
        progress.hidden = true;
        scroll.setAttribute('aria-busy', 'true');
        status.textContent = 'Searching…';
        searchTimer = setTimeout(() => { if (dialog.open) void load(); }, 200);
    });
    close.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => {
        clearTimeout(searchTimer);
        request++;
        const warning = documentRef.getElementById(`ala-failures-${activeRobot?.id}`);
        const target = warning && !warning.hidden ? warning : documentRef.getElementById(`history-toggle-${activeRobot?.id}`);
        target?.focus();
    });
    dialog.addEventListener('click', event => {
        if (event.target !== dialog) return;
        const bounds = dialog.getBoundingClientRect();
        if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
    });
    return async function open(robot) {
        request++;
        activeRobot = robot;
        clearTimeout(searchTimer);
        search.value = '';
        empty.hidden = true;
        cursor = null;
        progress.hidden = true;
        title.textContent = `Execution history · ${robot.name}`;
        status.textContent = 'Loading execution history…';
        list.replaceChildren();
        more.hidden = true;
        if (!dialog.open) dialog.showModal();
        close.focus();
        await load();
    };
}
