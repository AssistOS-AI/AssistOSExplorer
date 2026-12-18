import { initCreateRobotDialog, initRobotMenu } from './robot-controls.js';
import { initScheduleFolderPicker } from './schedule-folder-picker.js';
import { renderExecutionState } from './workflow-execution-state.js';

export function scheduleSummary(timing) {
    if (timing.kind === 'daily') return `Daily at ${timing.times.join(', ')} · ${timing.timeZone}`;
    const minutes = timing.everyMinutes;
    const [value, unit] = minutes % 1440 === 0 ? [minutes / 1440, 'day'] : minutes % 60 === 0 ? [minutes / 60, 'hour'] : [minutes, 'minute'];
    return `Every ${value} ${unit}${value === 1 ? '' : 's'}`;
}
export function schedulePayload(values, times) {
    const timing = values.scheduleKind === 'daily'
        ? { kind: 'daily', times, timeZone: values.timeZone.trim() }
        : { kind: 'interval', everyMinutes: Number(values.intervalValue) * Number(values.intervalUnit) };
    const title = values.title?.trim() || '';
    return { workflowTypeId: values.workflowTypeId, title: title === (values.defaultTitle || values.workflowName) ? '' : title, folder: values.folder.trim(), objective: values.objective.trim(),
        enabled: values.enabled, timing, ...(values.defaultWorkflow ? { executionType: values.executionType } : {}) };
}
export function cronJobPresentation(job) {
    const workflow = job.workflowName || job.workflowTypeId;
    const objective = job.effectiveObjective || job.objective || '';
    const title = job.title || workflow;
    return { title, workflow, objective, label: [title, objective].filter(Boolean).join(' · ') };
}
export function relativeRunTime(value, now) {
    const delta = Date.parse(value) - now;
    const minutes = Math.abs(delta) / 60000;
    if (minutes < 1) return delta > 0 ? 'In under a minute' : 'Just now';
    const total = Math.round(minutes);
    const hours = Math.floor(total / 60);
    const amount = (n, unit) => n + ' ' + unit + (n === 1 ? '' : 's');
    const duration = hours >= 24
        ? [amount(Math.floor(hours / 24), 'day'), hours % 24 && amount(hours % 24, 'hour')].filter(Boolean).join(' ')
        : [hours && amount(hours, 'hour'), total % 60 && amount(total % 60, 'minute')].filter(Boolean).join(' ');
    return delta > 0 ? `In ${duration}` : `${duration} ago`;
}

export function renderCronStatus(status, job, ownerDocument = document) {
    const outcome = job.launching ? 'starting' : job.lastFlowStatus;
    status.hidden = !outcome;
    if (!outcome) return;
    renderExecutionState(status, outcome, ownerDocument);
    if (job.launching) status.children[1].textContent = 'Launching';
    if (outcome === 'running' || outcome === 'starting') {
        status.children[0].children[0].setAttribute('d', 'M21 12a9 9 0 1 1-9-9');
    }
}

function renderSchedule(card, job, now, root) {
    const { timing, lastRunAt } = job;
    const daily = timing.kind === 'daily';
    const format = new Intl.DateTimeFormat('en-GB', {
        dateStyle: 'medium', timeStyle: 'short', timeZone: daily ? timing.timeZone : undefined,
    });
    const date = value => format.format(new Date(value));
    const showTime = (selector, value, empty, upcoming = false) => {
        const element = card.querySelector(selector);
        if (!value) {
            element.textContent = empty;
            return;
        }
        element.dateTime = value;
        element.textContent = upcoming && Date.parse(value) <= now ? 'Due now' : relativeRunTime(value, now);
        element.closest('dd').querySelector('.cron-date').textContent = date(value);
    };
    showTime('.cron-last', lastRunAt, job.lastFlowId ? 'Time unavailable' : 'Not run yet');
    showTime('.cron-next', job.enabled && job.nextRunAt, 'No upcoming run', true);
    card.querySelector('.cron-timing-label').textContent = daily ? 'Daily times' : 'Interval';
    card.querySelector('.cron-timing').textContent = daily ? timing.times.join(', ') : scheduleSummary(timing);
    card.querySelector('.cron-zone').textContent = format.resolvedOptions().timeZone;
    renderCronStatus(card.querySelector('.cron-run-status'), job, root);
    // A missed launch has its own timestamp, independent of the last created workflow.
    const attempt = !job.launching && job.lastAttemptAt && ['skipped', 'failed'].includes(job.lastOutcome)
        ? `Launch ${job.lastOutcome} · ${date(job.lastAttemptAt)}` : '';
    const error = card.querySelector('.cron-error');
    error.textContent = [attempt, job.lastError || job.lastFlowError].filter(Boolean).join(' — ');
    error.hidden = !error.textContent;
}

export function initCronJobs({ root = document, api, endpoint, bindLink, closeMenus }) {
    const panel = root.querySelector('#kronJobsPanel'), list = root.querySelector('#cronList'), template = root.querySelector('#cronTemplate');
    const trigger = root.querySelector('#createCronButton'), dialog = root.querySelector('#cronDialog'), form = root.querySelector('#cronForm');
    const message = root.querySelector('#cronMessage'), formMessage = root.querySelector('#cronFormMessage'), timesList = root.querySelector('#cronTimes');
    const control = name => form.elements.namedItem(name);
    const pendingMutations = new Set();
    const folderPicker = initScheduleFolderPicker({ root, api, input: control('folder') });
    let workflows = [], jobs = [], admin = false, editing = null, loading = null, busy = false, stopped = false, timer = null, newDraft = null, opener = trigger, savedClose = false, requestEpoch = 0, requestController = null;
    const close = root.querySelector('#cronClose'), cancel = root.querySelector('#cronCancel');
    const owner = initCreateRobotDialog({ dialog, trigger, closeButton: close, cancelButton: cancel, onOpen: () => open(null, trigger, false) });
    function setBusy(value) {
        busy = value; owner.setBusy(value);
        for (const input of form.querySelectorAll('input, select, textarea, button')) input.disabled = value;
        if (!value) syncFields();
    }
    function values() { return Object.fromEntries(['workflowTypeId', 'title', 'folder', 'objective', 'scheduleKind', 'timeZone', 'intervalValue', 'intervalUnit', 'executionType'].map(name => [name, control(name).value])); }
    function captureDraft() {
        if (!editing && !busy) newDraft = { ...values(), enabled: control('enabled').checked, times: [...timesList.querySelectorAll('input')].map(input => input.value) };
    }
    dialog.addEventListener('close', () => { if (!savedClose) captureDraft(); savedClose = false; if (opener?.isConnected) opener.focus(); });
    function addTime(value = '09:00') {
        if (timesList.children.length >= 24) return;
        const row = root.createElement('div'); row.className = 'cron-time';
        const input = root.createElement('input'); input.type = 'time'; input.value = value; input.required = true; input.setAttribute('aria-label', `Daily time ${timesList.children.length + 1}`);
        const remove = root.createElement('button'); remove.type = 'button'; remove.className = 'button secondary icon-button'; remove.textContent = '×'; remove.title = 'Remove time'; remove.setAttribute('aria-label', 'Remove daily time');
        remove.onclick = () => { row.remove(); if (!timesList.children.length) addTime(); syncFields(); };
        row.append(input, remove); timesList.append(row); syncFields();
    }
    function syncFields() {
        const daily = control('scheduleKind').value === 'daily';
        root.querySelector('#cronInterval').hidden = daily; root.querySelector('#cronDaily').hidden = !daily;
        control('intervalValue').disabled = daily || busy; control('intervalValue').required = !daily;
        control('intervalUnit').disabled = daily || busy; control('timeZone').required = daily; control('timeZone').disabled = !daily || busy;
        [...timesList.querySelectorAll('input')].forEach((input, index) => { input.disabled = !daily || busy; input.setAttribute('aria-label', `Daily time ${index + 1}`); });
        control('intervalValue').max = String(Math.floor(525600 / Number(control('intervalUnit').value)));
        root.querySelector('#cronAddTime').disabled = busy || timesList.children.length >= 24;
        const workflow = workflows.find(workflow => workflow.id === control('workflowTypeId').value);
        const title = control('title');
        title.placeholder = (workflow?.id === editing?.workflowTypeId && editing?.defaultTitle) || workflow?.name || '';
        const defaultWorkflow = workflow?.kind === 'default';
        root.querySelector('#cronExecutionField').hidden = !defaultWorkflow; control('executionType').disabled = !defaultWorkflow || busy;
        // The prompt each scheduled run starts with (the run's objective). It is always shown; it is required only when
        // the workflow has no default objective (its generation request or description) to fall back on.
        const requiresObjective = !workflow?.defaultObjective;
        control('objective').required = requiresObjective; control('objective').disabled = busy;
        root.querySelector('#cronObjectiveLabel').textContent = requiresObjective ? 'Prompt' : 'Prompt (optional)';
        root.querySelector('#cronObjectiveHint').hidden = requiresObjective;
        root.querySelector('#cronObjectiveHint').textContent = 'Left empty, each run starts with the workflow’s default objective, taken from its description.';
    }
    function open(job, invoking = trigger, show = true) {
        if (!admin || busy) return;
        closeMenus(); editing = job; opener = invoking; form.reset(); formMessage.textContent = '';
        root.querySelector('#cronDialogTitle').textContent = job ? 'Edit Cron job' : 'Create Cron job';
        root.querySelector('#cronSave').textContent = job ? 'Save changes' : 'Create job';
        const select = control('workflowTypeId'); select.replaceChildren();
        for (const workflow of workflows) { const option = root.createElement('option'); option.value = workflow.id; option.textContent = workflow.name; select.append(option); }
        control('timeZone').value = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
        timesList.replaceChildren();
        if (job) {
            for (const name of ['workflowTypeId', 'folder', 'objective']) control(name).value = job[name];
            control('enabled').checked = job.enabled; control('scheduleKind').value = job.timing.kind; control('executionType').value = job.executionType || 'terminal';
            if (job.timing.kind === 'daily') control('timeZone').value = job.timing.timeZone;
            else {
                const minutes = job.timing.everyMinutes, unit = minutes % 1440 === 0 ? 1440 : minutes % 60 === 0 ? 60 : 1;
                control('intervalUnit').value = String(unit); control('intervalValue').value = String(minutes / unit);
            }
        } else if (newDraft) {
            for (const [name, value] of Object.entries(newDraft)) if (name !== 'times' && name !== 'enabled') control(name).value = value;
            control('enabled').checked = newDraft.enabled;
        }
        control('title').value = job?.title || (!job && newDraft?.title) || select.selectedOptions[0]?.textContent || '';
        for (const time of (job?.timing.kind === 'daily' ? job.timing.times : !job && newDraft?.times || ['09:00'])) addTime(time);
        folderPicker.setFolder(control('folder').value, job?.folderLabel);
        root.querySelector('#cronFolderNote').textContent = job?.jobFolder
            ? `Every run of this job works in its subfolder ${job.jobFolder}, so each run sees what earlier runs left there.`
            : 'Every run of this job works in one subfolder named after the workflow and the job, so each run sees what earlier runs left there.';
        syncFields();
        if (show && !dialog.open) dialog.showModal();
        control('workflowTypeId').focus();
    }
    root.querySelector('#cronAddTime').onclick = () => { addTime(''); timesList.lastElementChild.querySelector('input').focus(); };
    control('scheduleKind').onchange = syncFields;
    control('workflowTypeId').onchange = () => {
        const title = control('title');
        const inherited = !title.value.trim() || title.value.trim() === title.placeholder;
        syncFields();
        if (inherited) title.value = title.placeholder;
    };
    control('intervalUnit').onchange = syncFields;
    const zones = root.querySelector('#cronTimeZones');
    for (const timeZone of [...new Set(['UTC', Intl.DateTimeFormat().resolvedOptions().timeZone, ...(Intl.supportedValuesOf?.('timeZone') || [])])].filter(Boolean)) {
        const option = root.createElement('option'); option.value = timeZone; zones.append(option);
    }
    form.onsubmit = async event => {
        event.preventDefault(); if (!admin || busy) return;
        const job = editing;
        const workflow = workflows.find(item => item.id === control('workflowTypeId').value);
        const payload = schedulePayload({
            ...values(), defaultTitle: control('title').placeholder, enabled: control('enabled').checked, defaultWorkflow: workflow?.kind === 'default',
        }, [...timesList.querySelectorAll('input')].map(input => input.value));
        setBusy(true); formMessage.textContent = '';
        let saved = false;
        try {
            await api(`api/roboflow/schedules${job ? `/${job.id}` : ''}`, { method: job ? 'PUT' : 'POST', body: { ...payload, ...(job ? { revision: job.revision } : {}) } });
            saved = true; if (!job) newDraft = null;
            message.textContent = job ? 'Cron job updated.' : 'Cron job created.'; message.className = 'message success';
        } catch (error) { formMessage.textContent = error.message; formMessage.className = 'message error'; }
        finally { setBusy(false); }
        if (saved) { savedClose = true; editing = null; owner.complete(); await refresh(true, false); }
    };
    async function mutate(job, button, operation) {
        if (!admin || button.disabled || pendingMutations.has(job.id)) return;
        const label = cronJobPresentation(job).label.replace(/\s+/g, ' ');
        if (operation === 'delete' && !confirm(`Delete Cron job “${label.length > 200 ? `${label.slice(0, 199)}…` : label}”? Any already running workflow will remain unchanged.`)) return;
        pendingMutations.add(job.id);
        const card = button.closest('.cron-card'), menuToggle = card.querySelector('.manage-toggle');
        closeMenus(); menuToggle.focus({ preventScroll: true });
        card.querySelectorAll('[data-robot-menu-options] button').forEach(control => { control.disabled = true; });
        try {
            if (operation === 'delete') {
                await api(`api/roboflow/schedules/${job.id}`, { method: 'DELETE' });
            } else if (operation === 'run-now') {
                await api(`api/roboflow/schedules/${job.id}/run-now`, { method: 'POST', body: { revision: job.revision } });
            } else await api(`api/roboflow/schedules/${job.id}`, { method: 'PUT', body: { revision: job.revision, enabled: !job.enabled } });
            message.textContent = operation === 'run-now' ? (job.enabled ? 'Workflow started. The next scheduled run has been recalculated.' : 'Workflow started. Automatic scheduling remains disabled.') : '';
            message.className = 'message success';
        } catch (error) { message.textContent = error.message; message.className = 'message error'; }
        finally { pendingMutations.delete(job.id); await refresh(true, false); if (!stopped) render(); }
    }
    function render() {
        const focused = root.activeElement?.dataset.navigationKey;
        list.replaceChildren(); root.querySelector('#cronCount').textContent = `${jobs.length} ${jobs.length === 1 ? 'job' : 'jobs'}`;
        if (!jobs.length) {
            const empty = root.createElement('div'); empty.className = 'empty-state';
            const heading = root.createElement('h3'); heading.textContent = 'No Cron jobs yet';
            const hint = root.createElement('p'); hint.textContent = admin ? 'Create a job to run a workflow automatically.' : 'An administrator can create scheduled workflows.';
            empty.append(heading, hint); list.append(empty);
        }
        const now = Date.now();
        for (const job of jobs) {
            const card = template.content.firstElementChild.cloneNode(true);
            const presentation = cronJobPresentation(job);
            card.classList.toggle('is-disabled', !job.enabled);
            const title = card.querySelector('.cron-title'); title.textContent = presentation.title; title.title = presentation.title;
            const workflow = card.querySelector('.cron-workflow'); workflow.textContent = presentation.workflow; workflow.title = presentation.workflow;
            workflow.hidden = presentation.title === presentation.workflow;
            const objective = card.querySelector('.cron-objective'); objective.textContent = presentation.objective; objective.title = presentation.objective; objective.hidden = !presentation.objective;
            const state = card.querySelector('.cron-state'); state.textContent = job.enabled ? 'Enabled' : 'Disabled'; state.classList.add(job.enabled ? 'enabled' : 'disabled');
            renderSchedule(card, job, now, root);
            const run = card.querySelector('.cron-view-run'); run.hidden = !job.lastFlowId;
            if (job.lastFlowId) { run.href = endpoint(`flows?flowId=${encodeURIComponent(job.lastFlowId)}`); run.dataset.navigationKey = `cron-run:${job.id}`; bindLink(run); }
            const toggle = card.querySelector('.cron-toggle'); toggle.textContent = job.enabled ? 'Disable' : 'Enable'; toggle.dataset.navigationKey = `cron-toggle:${job.id}`;
            toggle.setAttribute('aria-label', `${job.enabled ? 'Disable' : 'Enable'} ${presentation.title}`); toggle.onclick = () => mutate(job, toggle, 'toggle');
            const edit = card.querySelector('.cron-edit'); edit.onclick = () => open(job, card.querySelector('.manage-toggle'));
            const remove = card.querySelector('.cron-delete'); remove.onclick = () => mutate(job, remove, 'delete');
            const runNow = card.querySelector('.cron-run-now'); runNow.onclick = () => mutate(job, runNow, 'run-now');
            const held = job.launching || ['pending', 'running'].includes(job.lastFlowStatus);
            runNow.disabled = held;
            if (held) runNow.title = 'This job already has a pending or running workflow';
            if (pendingMutations.has(job.id)) card.querySelectorAll('[data-robot-menu-options] button').forEach(control => { control.disabled = true; });
            card.querySelector('.manage-toggle').dataset.navigationKey = `cron-menu:${job.id}`;
            card.querySelector('.cron-actions').hidden = !admin;
            initRobotMenu({ menu: card.querySelector('.robot-manage'), id: `cron-options-${job.id}`, label: `More actions for ${presentation.title}`, closeMenus });
            list.append(card);
        }
        if (focused) [...list.querySelectorAll('[data-navigation-key]')].find(element => element.dataset.navigationKey === focused)?.focus({ preventScroll: true });
    }
    async function refresh(force = false, clearError = true) {
        if (stopped || loading) return loading;
        if (!force && (panel.hidden || dialog.open || root.querySelector('.cron-card [data-robot-menu-toggle][aria-expanded="true"]'))) return;
        const epoch = requestEpoch, controller = new AbortController(); requestController = controller;
        loading = (async () => {
            try {
                const response = await api('api/roboflow/schedules', { signal: controller.signal }); if (stopped || epoch !== requestEpoch) return;
                jobs = response.schedules; if (clearError) { message.textContent = ''; message.className = 'message'; } render();
            } catch (error) { if (!stopped && epoch === requestEpoch && !controller.signal.aborted) { message.textContent = `Cron jobs unavailable: ${error.message}`; message.className = 'message error'; } }
        })();
        try { await loading; } finally { loading = null; if (requestController === controller) requestController = null; }
    }
    function resume() { stopped = false; clearInterval(timer); timer = setInterval(() => { if (!root.hidden) void refresh(); }, 60_000); void refresh(); }
    window.addEventListener('pagehide', () => { stopped = true; requestEpoch++; requestController?.abort(); clearInterval(timer); });
    window.addEventListener('pageshow', resume);
    resume();
    return { refresh, setContext(catalog, canAdmin) { workflows = catalog; admin = canAdmin; trigger.disabled = !admin || !workflows.length; if (!admin) { folderPicker.close(); if (dialog.open) dialog.close(); } void refresh(true); } };
}
