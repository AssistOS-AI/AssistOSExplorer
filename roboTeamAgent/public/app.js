import { initRobotExecutionHistory } from './robot-execution-history.js';
import { api, endpoint, routeKey } from './roboflow-api.js';
import { openSkillsDialog, codingAgentLabel, openCodingAgentsDialog } from './skills-dialog.js';
import { openRobotTerminal } from './terminal.js';
import { initDashboardTabs } from './dashboard-tabs.js';
import { initCreateRobotDialog, initRobotMenu } from './robot-controls.js';
import { initPageNavigation, restoreNavigationFocus } from './page-navigation.js';
import { initCronJobs } from './cron-jobs.js';
import { initRobotImport } from './robot-import.js';
import { initScheduleFolderPicker } from './schedule-folder-picker.js';
import { filterRobots, filtersActive, loginSummary, readRobotFilters, writeRobotFilters } from './robot-filters.js';
import { initWorkflowFilter } from './workflow-filter.js';

const openRobotExecutionHistory = initRobotExecutionHistory({ api, endpoint, codingAgentLabel: agent => agent ? codingAgentLabel([agent]) : '', onSummary(robotId, summary) {
    const robot = allRobots.find(item => item.id === robotId);
    if (robot) robot.executionHistory = { total: summary.total, unseenCount: summary.unseenCount };
    const button = document.getElementById(`ala-failures-${robotId}`);
    if (button) updateHistoryWarning(button, robot || { name: robotId }, summary.unseenCount);
} });
function updateHistoryWarning(button, robot, count = 0) {
    button.hidden = !count;
    button.title = `View ${count} unseen ALA ${count === 1 ? 'error' : 'errors'} for ${robot.name}`;
    button.setAttribute('aria-label', button.title);
}

const robotsList = document.querySelector('#robotsList');
const robotTemplate = document.querySelector('#robotTemplate');
const robotCount = document.querySelector('#robotCount');
const createForm = document.querySelector('#createForm');
const formMessage = document.querySelector('#formMessage');
const createFormMessage = document.querySelector('#createFormMessage');
const createRobotButton = document.querySelector('#createRobotButton');
const useProxyField = document.querySelector('#useProxyField');
const useProxyToggle = document.querySelector('#useProxyToggle');
let canCreateRobots = false;
let allRobots = [];
let robotTotal = 0;
let robotLoadController = null;
let robotNextOffset = 0;
const robotsLoading = document.querySelector('#robotsLoading');
const robotsLoadMessage = document.querySelector('#robotsLoadMessage');
const robotsRetry = document.querySelector('#robotsRetry');
const robotFilters = readRobotFilters(location.search);
const robotSearch = document.querySelector('#robotSearch');
const robotLoginFilter = document.querySelector('#robotLoginFilter');
const robotAgentFilter = document.querySelector('#robotAgentFilter');
const robotFilterSummary = document.querySelector('#robotFilterSummary');
let filterWorkflows = [], workflowFilterState = 'loading', workflowLoadVersion = 0;
const workflowFilter = initWorkflowFilter({ root: document.querySelector('#robotWorkflowFilter'),
    onChange: workflow => updateRobotFilters({ workflow }),
    onRetry: () => loadWorkflows(canCreateRobots, undefined, robotLoadController?.signal),
});
let creatingRobot = false;
const workflowsList = document.querySelector('#workflowsList');
const workflowTemplate = document.querySelector('#workflowTemplate');
const workflowCount = document.querySelector('#workflowCount');
const workflowListMessage = document.querySelector('#workflowListMessage');
const workflowFileErrors = document.querySelector('#workflowFileErrors');
const addWorkflowButton = document.querySelector('#addWorkflowButton');
const launchingWorkflows = new Set();
let folderLaunch = null;
const workflowFolderPicker = initScheduleFolderPicker({
    api, prefix: 'run', input: { value: '' }, startAtDefault: false, rootLabel: '/Workspace',
    returnFocus: { focus: () => folderLaunch?.toggle.focus({ preventScroll: true }) },
    onSelect: folder => {
        const { workflow, button, remove, toggle } = folderLaunch;
        return runWorkflowNow(workflow, button, remove, toggle, folder);
    },
});

const warningText = 'No robot has these matching skillsets, add or edit a robot to ensure the workflow runs correctly';

const navigation = initPageNavigation({
    fallbackUrl: endpoint('?tab=workflow-types'),
    captureView: () => ({
        tabId: document.querySelector('[role="tab"][aria-selected="true"]')?.id,
        scrollX: window.scrollX, scrollY: window.scrollY,
        focusKey: document.activeElement?.dataset.navigationKey,
        keyboardFocus: Boolean(document.activeElement?.matches(':focus-visible') && !document.activeElement.classList.contains('pointer-restored-focus')),
        robotName: createForm.querySelector('input[name="name"]').value,
    }),
});
const initialView = navigation.view;
const cronJobs = initCronJobs({ api, endpoint, bindLink: navigation.bindLink, closeMenus: closeOpenMenus });
const requestedTab = new URL(location.href).searchParams.get('tab');
const requestedTabIds = { 'workflow-types': 'workflowTypesTab', 'cron-jobs': 'kronJobsTab' };
initDashboardTabs({ initialTabId: initialView?.tabId || requestedTabIds[requestedTab],
    onChange: () => { closeOpenMenus(); void cronJobs.refresh(); } });
navigation.bindLink(addWorkflowButton);
navigation.bindLink(document.querySelector('#flowsHistoryButton'));

function restoreDashboardView(view) {
    if (!view) return;
    if (typeof view.robotName === 'string') createForm.querySelector('input[name="name"]').value = view.robotName;
    requestAnimationFrame(() => {
        const focus = Array.from(document.querySelectorAll('[data-navigation-key]')).find(element => element.dataset.navigationKey === view.focusKey);
        restoreNavigationFocus(focus, view.keyboardFocus);
        window.scrollTo(view.scrollX || 0, view.scrollY || 0);
    });
}
const createDialog = initCreateRobotDialog({
    dialog: document.querySelector('#createRobotDialog'),
    trigger: createRobotButton,
    closeButton: document.querySelector('#createRobotClose'),
    cancelButton: document.querySelector('#createRobotCancel'),
    onOpen() {
        closeOpenMenus();
        createFormMessage.textContent = '';
    },
});

const robotImport = initRobotImport({
    button: document.querySelector('#importRobotsButton'),
    fileInput: document.querySelector('#robotCsvFile'),
    api,
    report(text, tone) { formMessage.textContent = text; formMessage.className = `message ${tone}`; },
    onImported: () => loadRobots(),
});

function closeOpenMenus(except) {
    for (const menu of document.querySelectorAll('.robot-open, .robot-manage')) {
        if (menu === except) continue;
        menu.querySelector('[data-robot-menu-toggle]').setAttribute('aria-expanded', 'false');
        menu.querySelector('[data-robot-menu-options]').hidden = true;
    }
}

document.addEventListener('click', event => closeOpenMenus(event.target.closest('.robot-open, .robot-manage')));
document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    const toggle = document.querySelector('[data-robot-menu-toggle][aria-expanded="true"]');
    if (toggle) { closeOpenMenus(); toggle.focus(); }
});

function prepareOpenMenu(card, robot) {
    initRobotMenu({ menu: card.querySelector('.robot-open'), id: `open-options-${robot.id}`, closeMenus: closeOpenMenus });
    initRobotMenu({ menu: card.querySelector('.robot-manage'), id: `manage-options-${robot.id}`,
        label: `More actions for ${robot.name}`, closeMenus: closeOpenMenus });
}

function initials(name) {
    return String(name || 'R').split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0].toUpperCase()).join('');
}

function showError(error) {
    formMessage.textContent = error.message;
    formMessage.className = 'message error';
}

function sessionUrl(run) {
    return new URL(String(run.sessionUrl || '').replace(/^\/+/, ''), location.origin).toString();
}

function openPendingSession(robot, mode) {
    const sessionWindow = window.open('', `_roboteam_${robot.id}`);
    if (!sessionWindow) return null;
    sessionWindow.opener = null;
    sessionWindow.document.title = `Starting ${robot.name}`;
    sessionWindow.document.body.textContent = `Starting ${mode} session for ${robot.name}…`;
    return sessionWindow;
}

function navigateToSession(sessionWindow, run) {
    const url = sessionUrl(run);
    if (sessionWindow && !sessionWindow.closed) sessionWindow.location.replace(url);
    else window.location.assign(url);
}

function reportSessionFailure(sessionWindow, error) {
    if (!sessionWindow || sessionWindow.closed) return;
    sessionWindow.document.title = 'RoboTeam session failed';
    sessionWindow.document.body.textContent = error.message;
}

async function startRobot(robot, mode, button) {
    const sessionWindow = openPendingSession(robot, mode);
    button.disabled = true;
    try {
        const result = await api(`api/robots/${robot.id}/run`, { method: 'POST', body: { mode } });
        navigateToSession(sessionWindow, result.robot.run);
        await loadRobots();
    } catch (error) {
        reportSessionFailure(sessionWindow, error);
        showError(error);
    } finally {
        button.disabled = false;
    }
}

async function stopRobot(robot, button) {
    button.disabled = true;
    button.textContent = `Stopping ${robot.run.mode === 'desktop' ? 'Desktop' : 'Browser'}…`;
    try {
        await api(`api/robots/${robot.id}/run`, { method: 'DELETE' });
        await loadRobots();
    } catch (error) {
        showError(error);
        button.textContent = robot.run.mode === 'desktop' ? 'Stop Desktop' : 'Stop Browser';
        button.disabled = false;
    }
}

// Git credentials a robot holds: the GitHub account stays on the card; who saved them and when are in the details.
// The token never reaches the page.
function gitCredentialsLabel(credentials) {
    const label = `GitHub: ${credentials.githubLogin || 'unknown account'}`;
    return credentials.readable === false ? `${label} (unreadable; save them again)` : label;
}

function gitCredentialsDetails(credentials) {
    if (credentials?.configured !== true) return 'GitHub: no credentials';
    const savedAt = credentials.savedAt ? new Date(credentials.savedAt) : null;
    const date = savedAt && !Number.isNaN(savedAt.getTime()) ? ` on ${savedAt.toLocaleString()}` : '';
    const saver = credentials.savedBy?.username || credentials.savedBy?.id || 'unknown user';
    return `GitHub: ${credentials.githubLogin || 'unknown account'}, saved by ${saver}${date}`;
}

// The active coding agent with the model and effort it runs with; an agent without a chosen model uses its own default.
function showRobotCodingSettings(card, robot, codingAgents) {
    const agent = robot.codingAgent || codingAgents[0];
    card.querySelector('.robot-agent-chip').textContent = codingAgentLabel([agent]);
    // null is the agent's own default; a missing field is a service that does not report the model yet.
    const model = card.querySelector('.robot-model-chip');
    model.hidden = robot.codingModel === undefined;
    model.textContent = robot.codingModel || 'default model';
    model.classList.toggle('muted', !robot.codingModel);
    const effort = card.querySelector('.robot-effort-chip');
    effort.hidden = !robot.codingEffort;
    effort.textContent = robot.codingEffort ? `effort: ${robot.codingEffort}` : '';
}

// The robot's id and the less frequent details, shown when the pointer or focus is on the info icon.
function showRobotDetails(card, robot, codingAgents) {
    const lines = [`ID: ${robot.id}`];
    if (codingAgents.length > 1) lines.push(`Enabled coding agents: ${codingAgentLabel(codingAgents)}`);
    if (robot.gitCredentials) lines.push(gitCredentialsDetails(robot.gitCredentials));
    const details = card.querySelector('.robot-details');
    details.querySelector('.robot-details-tip').textContent = lines.join('\n');
    details.setAttribute('aria-label', `Details of ${robot.name}: ${lines.join('; ')}`);
}

function showRobotGitCredentials(card, robot) {
    const credentials = robot.gitCredentials;
    const configured = credentials?.configured === true;
    const label = card.querySelector('.robot-git-credentials');
    label.hidden = !configured;
    label.textContent = configured ? gitCredentialsLabel(credentials) : '';
    label.classList.toggle('unreadable', configured && credentials.readable === false);
    label.title = configured ? 'Anyone with access to this robot can use these credentials for GitHub.' : '';
    const remove = card.querySelector('.remove-git-credentials');
    // The server decides again: only the user who saved the credentials or an administrator may remove them.
    remove.hidden = !(configured && credentials.canRemove === true);
    remove.addEventListener('click', async () => {
        const updateNote = robot.name === 'default' ? ' ploinky update will no longer use them for private repositories.' : '';
        if (!confirm(`Remove the GitHub credentials of ${credentials.githubLogin || 'this account'} from robot ${robot.name}? The robot can no longer use them for git.${updateNote}`)) return;
        remove.disabled = true;
        try {
            await api(`api/robots/${encodeURIComponent(robot.id)}/git-credentials`, { method: 'DELETE' });
            formMessage.textContent = `Git credentials removed from ${robot.name}.`;
            formMessage.className = 'message success';
            await loadRobots();
        } catch (error) { showError(error); remove.disabled = false; }
    });
}

function applyRobotFilters(append = false) {
    // Only administrators receive login state, so the login filter does not apply to anyone else.
    document.querySelector('#robotLoginFilterField').hidden = !canCreateRobots;
    if (!canCreateRobots) robotFilters.login = '';
    robotSearch.value = robotFilters.query;
    robotLoginFilter.value = robotFilters.login;
    robotAgentFilter.value = robotFilters.agent;
    workflowFilter.setValue(robotFilters.workflow);
    const visible = filterRobots(allRobots, robotFilters, filterWorkflows);
    robotFilterSummary.hidden = !filtersActive(robotFilters);
    robotFilterSummary.querySelector('span').textContent = `Showing ${visible.length} of ${robotTotal} ${robotTotal === 1 ? 'robot' : 'robots'}`;
    renderRobots(visible, canCreateRobots, robotTotal, append);
    if (!visible.length && robotFilters.workflow && workflowFilterState !== 'ready') {
        const empty = robotsList.querySelector('.empty-state');
        empty.querySelector('h3').textContent = workflowFilterState === 'loading' ? 'Loading workflow compatibility…' : 'Could not load workflow compatibility';
        empty.querySelector('p').textContent = workflowFilterState === 'loading' ? 'Matching robots will appear as they load.' : 'Open Can run to retry, or clear this filter.';
    }
    showRobotProxies();
}

function updateRobotFilters(change) {
    Object.assign(robotFilters, change);
    history.replaceState(history.state, '', writeRobotFilters(location.href, robotFilters));
    applyRobotFilters();
}

robotSearch.addEventListener('input', () => updateRobotFilters({ query: robotSearch.value }));
robotLoginFilter.addEventListener('change', () => updateRobotFilters({ login: robotLoginFilter.value }));
robotAgentFilter.addEventListener('change', () => updateRobotFilters({ agent: robotAgentFilter.value }));
document.querySelector('#robotFilterClear').addEventListener('click', () => updateRobotFilters({ query: '', login: '', agent: '', workflow: '' }));

// Mirrors server/robot-email.mjs: a robot whose name is an email address uses it as its mailbox in Browser and
// Desktop tasks, so renaming such a robot also changes the address it presents.
const EMAIL_NAME = /^[^\s@]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/u;

const renameDialog = document.querySelector('#renameRobotDialog');
const renameForm = document.querySelector('#renameRobotForm');
const renameInput = renameForm.querySelector('input[name="name"]');
const renameNote = document.querySelector('#renameRobotNote');
const renameMessage = document.querySelector('#renameRobotMessage');
let renameTarget = null;
let renameBusy = false;

// The note appears while the old or the typed name is an email address, so the person sees the mailbox effect before
// renaming, without a second confirmation.
function updateRenameNote() {
    const name = renameInput.value.trim();
    const changesAddress = renameTarget && name && name !== renameTarget.name
        && (EMAIL_NAME.test(renameTarget.name) || EMAIL_NAME.test(name));
    renameNote.hidden = !changesAddress;
    if (!changesAddress) return;
    renameNote.textContent = `A robot whose name is an email address uses it as its own mailbox in Browser and Desktop tasks. After the rename it `
        + `${EMAIL_NAME.test(name) ? `presents itself as ${name}` : 'no longer has an email address'}, even if its Chromium is still signed in to `
        + `${EMAIL_NAME.test(renameTarget.name) ? renameTarget.name : 'another mailbox'}.`;
}

function closeRenameDialog() {
    if (renameBusy || !renameDialog.open) return;
    renameDialog.close();
    renameTarget?.button.focus();
    renameTarget = null;
}

function renameRobot(robot, button) {
    renameTarget = { id: robot.id, name: robot.name, button };
    renameInput.value = robot.name;
    renameMessage.textContent = '';
    renameMessage.className = 'message';
    updateRenameNote();
    renameDialog.showModal();
    renameInput.select();
}

renameInput.addEventListener('input', updateRenameNote);
document.querySelector('#renameRobotClose').addEventListener('click', closeRenameDialog);
document.querySelector('#renameRobotCancel').addEventListener('click', closeRenameDialog);
renameDialog.addEventListener('cancel', event => { event.preventDefault(); closeRenameDialog(); });
renameForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (!renameTarget || renameBusy) return;
    const name = renameInput.value.trim();
    if (name === renameTarget.name) return closeRenameDialog();
    renameBusy = true;
    renameDialog.setAttribute('aria-busy', 'true');
    for (const control of renameForm.querySelectorAll('button, input')) control.disabled = true;
    try {
        await api(`api/robots/${encodeURIComponent(renameTarget.id)}/name`, { method: 'PATCH', body: { name } });
        formMessage.textContent = `Robot ${renameTarget.name} renamed to ${name}.`;
        formMessage.className = 'message success';
        renameBusy = false;
        closeRenameDialog();
        await loadRobots();
    } catch (error) {
        renameMessage.textContent = error.message;
        renameMessage.className = 'message error';
    } finally {
        renameBusy = false;
        renameDialog.setAttribute('aria-busy', 'false');
        for (const control of renameForm.querySelectorAll('button, input')) control.disabled = false;
    }
});

function renderRobots(robots, canAdmin = false, total = robots.length, append = false) {
    const existing = new Set(append ? Array.from(robotsList.querySelectorAll('[data-robot-id]'), card => card.dataset.robotId) : []);
    if (!append || !existing.size) robotsList.replaceChildren();
    robotCount.textContent = `${total} ${total === 1 ? 'robot' : 'robots'}`;
    if (!robots.length) {
        const empty = document.createElement('div');
        empty.className = 'empty-state';
        empty.innerHTML = total ? '<h3>No robots match these filters</h3><p>Change the search or the filters, or clear them.</p>'
            : '<h3>No robots yet</h3><p>Use Create robot to add your first persistent robot.</p>';
        robotsList.append(empty);
        return;
    }
    for (const robot of robots) {
        if (existing.has(robot.id)) continue;
        const card = robotTemplate.content.firstElementChild.cloneNode(true);
        const failureButton = card.querySelector('.robot-ala-failures');
        failureButton.id = `ala-failures-${robot.id}`;
        updateHistoryWarning(failureButton, robot, robot.executionHistory?.unseenCount);
        const openHistory = () => { closeOpenMenus(); void openRobotExecutionHistory(robot); };
        failureButton.addEventListener('click', openHistory);
        card.querySelector('.robot-execution-history').addEventListener('click', openHistory);
        card.querySelector('.manage-toggle').id = `history-toggle-${robot.id}`;
        prepareOpenMenu(card, robot);
        const terminalButton = card.querySelector('.open-terminal');
        terminalButton.hidden = !canAdmin;
        terminalButton.addEventListener('click', async () => {
            terminalButton.disabled = true;
            try { await openRobotTerminal(robot, api); }
            catch (error) { showError(error); }
            finally { terminalButton.disabled = false; }
        });
        card.querySelector('.open-chat').addEventListener('click', () => {
            // robot-id selects the robot; robot is only the label WebChat shows.
            // The default robot, whose name never changes, keeps achilles-cli/default, the folder Explorer opens too.
            const params = new URLSearchParams({ agent: routeKey, 'robot-id': robot.id, robot: robot.name,
                'workspace-dir': `achilles-cli/${robot.name === 'default' ? 'default' : robot.id}`, 'forward-envelope': '1' });
            window.open(`/webchat?${params}`, '_blank', 'noopener');
        });
        card.querySelector('.manage-skills').addEventListener('click', () => openSkillsDialog(robot, { api, onChanged: loadRobots, canAdmin }));
        const renameButton = card.querySelector('.rename-robot');
        // The default robot keeps its name; the server refuses its rename as well.
        renameButton.hidden = !(canAdmin && robot.name !== 'default');
        renameButton.addEventListener('click', () => renameRobot(robot, renameButton));
        const deleteButton = card.querySelector('.delete-robot');
        // The default robot is permanent; the server refuses its deletion as well.
        const deletable = canAdmin && robot.name !== 'default';
        deleteButton.hidden = !deletable;
        card.querySelector('.robot-danger-actions').hidden = !deletable;
        deleteButton.disabled = robot.run.state !== 'stopped'
            || ['queued', 'starting', 'running', 'pausing'].includes(robot.run.task?.state);
        deleteButton.title = 'Stop the container and all unfinished tasks before deleting this robot.';
        deleteButton.addEventListener('click', async () => {
            if (!confirm(`Permanently delete ${robot.name}, its saved logins, files and skillsets? This cannot be undone.`)) return;
            deleteButton.disabled = true;
            try {
                await api('api/control', { method: 'POST', body: { operation: 'robot-delete', robotId: robot.id } });
                await loadRobots();
            } catch (error) { showError(error); deleteButton.disabled = false; }
        });
        card.querySelector('.avatar').textContent = initials(robot.name);
        card.querySelector('h3').textContent = robot.name;
        const codingAgents = robot.codingAgents || ['codex', 'opencode', 'pi', 'omp', 'claude', 'vibe', 'agy', 'kiro', 'devin'];
        const agentLine = card.querySelector('.active-coding-agent');
        showRobotCodingSettings(card, robot, codingAgents);
        showRobotDetails(card, robot, codingAgents);
        const logins = loginSummary(robot);
        if (logins) {
            const marker = document.createElement('span');
            marker.className = 'robot-logins';
            marker.textContent = ` · ${logins.text}`;
            marker.title = logins.title;
            agentLine.append(marker);
        }
        card.dataset.robotId = robot.id;
        showRobotGitCredentials(card, robot);
        const releaseProxy = card.querySelector('.release-proxy');
        releaseProxy.disabled = robot.run.state !== 'stopped';
        releaseProxy.title = robot.run.state === 'stopped' ? 'The robot receives a proxy again when its workstation next starts' : 'Stop the workstation before releasing its proxy';
        releaseProxy.addEventListener('click', async () => {
            releaseProxy.disabled = true;
            try {
                await api(`api/robots/${encodeURIComponent(robot.id)}/proxy`, { method: 'DELETE' });
                formMessage.textContent = `${robot.name} no longer holds a proxy.`;
                formMessage.className = 'message success';
                await loadRobotProxies();
            } catch (error) { showError(error); releaseProxy.disabled = false; }
        });
        const codingButton = card.querySelector('.configure-coding-agent');
        codingButton.hidden = !canAdmin;
        codingButton.addEventListener('click', () => openCodingAgentsDialog(robot, { api, onChanged: loadRobots }));
        const mode = card.querySelector('.robot-mode');
        mode.textContent = robot.run.mode || '';
        mode.hidden = !robot.run.mode;
        const running = robot.run.state !== 'stopped';
        const ready = robot.run.state === 'running' && robot.run.sessionUrl;
        const browserButton = card.querySelector('.open-browser');
        const desktopButton = card.querySelector('.open-desktop');
        const browserRunning = running && robot.run.mode === 'browser';
        const desktopRunning = running && robot.run.mode === 'desktop';
        browserButton.disabled = running && !(ready && robot.run.mode === 'browser');
        desktopButton.disabled = running && !(ready && robot.run.mode === 'desktop');
        const stopButton = card.querySelector('.stop-workstation');
        stopButton.hidden = !running;
        stopButton.disabled = !ready;
        stopButton.textContent = desktopRunning ? 'Stop Desktop' : 'Stop Browser';
        stopButton.addEventListener('click', event => stopRobot(robot, event.currentTarget));
        const session = card.querySelector('.robot-session');
        if (ready) {
            const url = sessionUrl(robot.run);
            session.querySelector('span').textContent = 'Container running:';
            const link = session.querySelector('.session-url');
            link.href = url;
            link.textContent = url;
            link.target = `_roboteam_${robot.id}`;
            session.hidden = false;
        }
        browserButton.addEventListener('click', (event) => {
            if (ready && browserRunning) navigateToSession(openPendingSession(robot, 'browser'), robot.run);
            else startRobot(robot, 'browser', event.currentTarget);
        });
        desktopButton.addEventListener('click', (event) => {
            if (ready && desktopRunning) navigateToSession(openPendingSession(robot, 'desktop'), robot.run);
            else startRobot(robot, 'desktop', event.currentTarget);
        });
        const logsLink = card.querySelector('.robot-logs-link');
        logsLink.href = endpoint(`robots/${encodeURIComponent(robot.id)}/logs`);
        logsLink.setAttribute('aria-label', `Open logs for ${robot.name} (new tab)`);
        robotsList.append(card);
    }
}

async function runWorkflowNow(workflow, button, remove, toggle, folder) {
    if (launchingWorkflows.has(workflow.id)) return;
    toggle.focus({ preventScroll: true });
    launchingWorkflows.add(workflow.id);
    button.disabled = true;
    remove.disabled = true;
    const label = folder === undefined ? 'Run now' : 'Run in folder';
    for (const card of workflowsList.children) {
        if (card.querySelector('.workflow-run-now')?.dataset.navigationKey !== `workflow-run:${workflow.id}`) continue;
        card.querySelector('.workflow-run-now').disabled = true;
        card.querySelector('.workflow-run-folder').disabled = true;
    }
    button.textContent = 'Starting…';
    workflowListMessage.textContent = '';
    try {
        const { flow } = await api('api/roboflow/flows', {
            method: 'POST', body: { workflowTypeId: workflow.id, ...(folder === undefined ? {} : { folder }) },
        });
        navigation.navigate(endpoint(`flows?flowId=${encodeURIComponent(flow.id)}`));
    } catch (error) {
        workflowListMessage.textContent = error.message;
        if (folder !== undefined) throw error;
    } finally {
        launchingWorkflows.delete(workflow.id);
        button.disabled = false;
        remove.disabled = false;
        button.textContent = label;
        for (const card of workflowsList.children) {
            const current = card.querySelector('.workflow-run-now');
            if (current?.dataset.navigationKey !== `workflow-run:${workflow.id}`) continue;
            current.disabled = false;
            current.textContent = 'Run now';
            card.querySelector('.workflow-run-folder').disabled = false;
            card.querySelector('.workflow-run-folder').textContent = 'Run in folder';
            card.querySelector('.delete-workflow').disabled = false;
        }
    }
}

function renderWorkflows(workflows, canAdmin) {
    workflowCount.textContent = `${workflows.length} ${workflows.length === 1 ? 'workflow' : 'workflows'}`;
    workflowsList.replaceChildren();
    if (!workflows.length) {
        const empty = document.createElement('div');
        empty.className = 'empty-state';
        empty.innerHTML = '<h3>No workflow types yet</h3><p>Workflow types will appear here once created.</p>';
        workflowsList.append(empty);
        return;
    }
    for (const workflow of workflows) {
        const card = workflowTemplate.content.firstElementChild.cloneNode(true);
        const builtIn = workflow.readOnly || workflow.id === 'default' || workflow.kind === 'default';
        card.querySelector('.avatar').textContent = initials(workflow.name);
        card.querySelector('h3').textContent = workflow.name;
        card.querySelector('.robot-id').textContent = workflow.id;
        card.querySelector('.workflow-kind').textContent = builtIn ? 'Built-in' : 'Custom';
        const description = card.querySelector('.workflow-description');
        description.textContent = workflow.description;
        description.hidden = !workflow.description;
        // Only workflows from workspace files show where they come from.
        const source = card.querySelector('.workflow-source');
        source.textContent = workflow.source?.path || '';
        source.hidden = !workflow.source?.path;
        if (workflow.coverage?.warning) {
            const warning = card.querySelector('.workflow-coverage-warning');
            warning.hidden = false;
            warning.textContent = '⚠ Missing matching robots';
            warning.title = warningText;
            warning.setAttribute('aria-label', warningText);
        }
        const counts = card.querySelector('.workflow-counts');
        counts.textContent = `${workflow.tasks.length} ${workflow.tasks.length === 1 ? 'task' : 'tasks'} · ${workflow.edges.length} ${workflow.edges.length === 1 ? 'connection' : 'connections'}`;
        const link = card.querySelector('.workflow-open');
        link.href = endpoint(`flow-types?id=${encodeURIComponent(workflow.id)}`);
        const action = canAdmin && !workflow.readOnly && workflow.kind !== 'default' ? 'Edit workflow' : 'View workflow';
        link.setAttribute('aria-label', `${action} ${workflow.name}`);
        link.title = 'View workflow';
        link.dataset.navigationKey = `workflow:${workflow.id}`;
        navigation.bindLink(link);
        if (canAdmin && !workflow.readOnly && workflow.id !== 'default' && workflow.kind !== 'default') {
            card.classList.add('workflow-card-manageable');
            const menu = card.querySelector('.robot-manage');
            menu.hidden = false;
            initRobotMenu({ menu, id: `workflow-options-${workflow.id}`,
                label: `More actions for workflow ${workflow.name}`, closeMenus: closeOpenMenus });
            const remove = card.querySelector('.delete-workflow');
            const runNow = card.querySelector('.workflow-run-now');
            const runFolder = card.querySelector('.workflow-run-folder');
            const toggle = card.querySelector('.manage-toggle');
            toggle.dataset.navigationKey = `workflow-menu:${workflow.id}`;
            runNow.dataset.navigationKey = `workflow-run:${workflow.id}`;
            runNow.setAttribute('aria-label', `Run workflow ${workflow.name} now`);
            runNow.disabled = runFolder.disabled = remove.disabled = launchingWorkflows.has(workflow.id);
            runNow.textContent = runNow.disabled ? 'Starting…' : 'Run now';
            runNow.addEventListener('click', () => runWorkflowNow(workflow, runNow, remove, toggle));
            runFolder.setAttribute('aria-label', `Run workflow ${workflow.name} in folder`);
            runFolder.addEventListener('click', () => {
                if (launchingWorkflows.has(workflow.id)) return;
                closeOpenMenus();
                folderLaunch = { workflow, button: runFolder, remove, toggle };
                document.querySelector('#runFolderDialogTitle').textContent = `Run ${workflow.name} in folder`;
                document.querySelector('#runFolderUse').dataset.navigationKey = toggle.dataset.navigationKey;
                workflowFolderPicker.setFolder('');
                workflowFolderPicker.open();
            });
            remove.setAttribute('aria-label', `Delete workflow type ${workflow.name}`);
            remove.addEventListener('click', async () => {
                const file = workflow.source?.path ? ` This deletes its file ${workflow.source.path}.` : '';
                if (remove.disabled || !confirm(`Delete workflow type "${workflow.name}"?${file} Existing runs and their history will be kept.`)) return;
                remove.disabled = true;
                remove.textContent = 'Deleting…';
                workflowListMessage.textContent = '';
                try {
                    await api(`api/roboflow/workflows/${encodeURIComponent(workflow.id)}`, { method: 'DELETE' });
                    await loadWorkflows(canAdmin);
                } catch (error) {
                    workflowListMessage.textContent = error.message;
                } finally {
                    remove.disabled = false;
                    remove.textContent = 'Delete workflow';
                }
            });
        }
        workflowsList.append(card);
    }
}

// Files found in flows folders that are not workflows: they do not validate or reuse an id.
function renderWorkflowFileErrors(errors) {
    const list = workflowFileErrors.querySelector('ul');
    list.replaceChildren(...errors.map(({ path, message }) => {
        const item = document.createElement('li');
        const file = document.createElement('code');
        file.textContent = path;
        item.append(file, `: ${message}`);
        return item;
    }));
    workflowFileErrors.hidden = !errors.length;
}

async function loadWorkflows(canAdmin, request = api('api/roboflow/workflows'), signal) {
    const version = ++workflowLoadVersion;
    addWorkflowButton.hidden = !canAdmin;
    filterWorkflows = []; workflowFilterState = 'loading';
    workflowFilter.setWorkflows([], workflowFilterState);
    if (robotFilters.workflow) applyRobotFilters();
    try {
        const { workflows, workflowFileErrors: fileErrors = [] } = await request;
        if (signal?.aborted || version !== workflowLoadVersion) return;
        filterWorkflows = workflows; workflowFilterState = 'ready';
        workflowFilter.setWorkflows(workflows);
        if (robotFilters.workflow) applyRobotFilters();
        cronJobs.setContext(workflows, canAdmin);
        workflowListMessage.textContent = '';
        renderWorkflows(workflows, canAdmin);
        renderWorkflowFileErrors(fileErrors);
    } catch (error) {
        if (signal?.aborted || version !== workflowLoadVersion) return;
        workflowFilterState = 'error';
        workflowFilter.setWorkflows([], workflowFilterState);
        if (robotFilters.workflow) applyRobotFilters();
        workflowsList.replaceChildren();
        workflowCount.textContent = '';
        cronJobs.setContext([], false);
        workflowListMessage.textContent = error.message;
    }
}

function robotProxyLabel(proxy) {
    const place = [proxy.country, proxy.city].filter(Boolean).join(' · ');
    const locale = proxy.locale ? `${proxy.locale.timezone} · ${proxy.locale.lang}` : '';
    const label = ['Proxy:', [place, `${proxy.host}:${proxy.port}`, proxy.exitIp, locale].filter(Boolean).join(' · ')].join(' ');
    return proxy.usable === false ? `${label} (unusable; replaced at the next start)` : label;
}

let robotProxies = {};
let useProxy = true;

// The global Use Proxy switch appears only to administrators while proxyAgent is reachable.
async function loadRobotProxies() {
    if (!canCreateRobots) { useProxyField.hidden = true; return; }
    let listing;
    try { listing = await api('api/robot-proxies'); } catch { return; }
    robotProxies = listing.proxies || {};
    useProxy = listing.useProxy !== false;
    showUseProxy();
    useProxyField.hidden = listing.available !== true;
    showRobotProxies();
}

// A workstation picks its connection when it starts, so the switch reaches running robots only after a restart.
function showUseProxy() {
    useProxyToggle.checked = useProxy;
    useProxyField.title = useProxy
        ? 'On for every robot: robots connect through their proxy. A running robot switches at its next start; stop and start it to apply now.'
        : 'Off for every robot: robots connect directly and keep their proxy reserved. A running robot switches at its next start; stop and start it to apply now.';
}

useProxyToggle.addEventListener('change', async () => {
    const requested = useProxyToggle.checked;
    useProxyToggle.disabled = true;
    try {
        useProxy = (await api('api/proxy-settings', { method: 'PUT', body: { useProxy: requested } })).useProxy !== false;
        showUseProxy();
        showRobotProxies();
    } catch (error) { useProxyToggle.checked = !requested; showError(error); }
    finally { useProxyToggle.disabled = false; }
});

function showRobotProxies() {
    for (const card of robotsList.querySelectorAll('[data-robot-id]')) {
        const proxy = robotProxies[card.dataset.robotId];
        const label = card.querySelector('.robot-proxy');
        label.hidden = !proxy;
        label.textContent = proxy ? `${robotProxyLabel(proxy)}${useProxy ? '' : ' (not used: Use Proxy is off)'}` : '';
        if (proxy) label.title = `Account: ${proxy.account}`;
        card.querySelector('.release-proxy').hidden = !proxy;
    }
}

async function loadRobots() {
    robotLoadController?.abort();
    const controller = robotLoadController = new AbortController();
    robotNextOffset = 0;
    const workflowsRequest = api('api/roboflow/workflows', { signal: controller.signal });
    workflowsRequest.catch(() => {});
    await loadRobotBatch(controller, workflowsRequest);
}

async function loadRobotBatch(controller, workflowsRequest) {
    const first = robotNextOffset === 0;
    robotsLoading.hidden = false;
    robotsLoading.textContent = first ? 'Loading robots…' : `Loading more robots… ${allRobots.length} of ${robotTotal}`;
    robotsLoadMessage.textContent = '';
    robotsRetry.hidden = true;
    try {
        const result = await api(`api/robots?limit=10&offset=${robotNextOffset}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        canCreateRobots = result.canAdmin === true;
        robotImport.setContext(canCreateRobots);
        updateCreateControls();
        allRobots = first ? result.robots : [...allRobots, ...result.robots];
        robotTotal = result.total ?? allRobots.length;
        robotNextOffset = result.nextOffset ?? null;
        applyRobotFilters(!first);
        if (first) {
            // Optional proxies and workflow discovery never hold the first batch of cards.
            void loadRobotProxies();
            void loadWorkflows(canCreateRobots, workflowsRequest, controller.signal);
        }
        robotsLoading.hidden = robotNextOffset === null;
        if (robotNextOffset !== null) void loadRobotBatch(controller);
    } catch (error) {
        if (controller.signal.aborted) return;
        robotsLoading.hidden = true;
        robotsLoadMessage.textContent = `Could not load ${first ? 'robots' : 'more robots'}: ${error.message}`;
        robotsRetry.hidden = false;
        if (first) {
            allRobots = []; robotTotal = 0;
            canCreateRobots = false;
            useProxyField.hidden = true;
            robotImport.setContext(false);
            updateCreateControls();
            applyRobotFilters();
            robotsList.textContent = `Robots unavailable: ${error.message}`;
            // Preserve workflow controls through the signed access check when robot status is unavailable.
            const access = await api('api/robots?view=access', { signal: controller.signal }).catch(() => null);
            if (controller.signal.aborted) return;
            await loadWorkflows(access?.canAdmin === true, workflowsRequest, controller.signal);
        }
    }
}

robotsRetry.addEventListener('click', () => {
    if (robotNextOffset === 0) void loadRobots();
    else void loadRobotBatch(robotLoadController);
});
window.addEventListener('pagehide', () => robotLoadController?.abort());

function updateCreateControls() {
    const disabled = !canCreateRobots || creatingRobot;
    createRobotButton.disabled = disabled;
    createForm.querySelector('input[name="name"]').disabled = disabled;
    const submit = createForm.querySelector('button[type="submit"]');
    submit.disabled = disabled;
    submit.textContent = creatingRobot ? 'Creating…' : 'Create robot';
}

createForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (creatingRobot || !canCreateRobots) return;
    const data = new FormData(createForm);
    creatingRobot = true;
    createDialog.setBusy(true);
    updateCreateControls();
    let created = false;
    createFormMessage.textContent = '';
    try {
        await api('api/robots', { method: 'POST', body: { name: data.get('name') } });
        created = true;
        createForm.reset();
        formMessage.textContent = 'Robot created.';
        formMessage.className = 'message success';
        await loadRobots();
    } catch (error) {
        createFormMessage.textContent = error.message;
        createFormMessage.className = 'message error';
    } finally {
        creatingRobot = false;
        createDialog.setBusy(false);
        updateCreateControls();
        if (created) createDialog.complete();
        else createForm.querySelector('input[name="name"]').focus();
    }
});

await loadRobots();
restoreDashboardView(initialView);
requestAnimationFrame(() => {
    document.documentElement.dataset.roboteamReady = 'true';
});
window.addEventListener('pageshow', async event => {
    if (!event.persisted) return;
    await loadRobots();
    restoreDashboardView(navigation.view);
});
