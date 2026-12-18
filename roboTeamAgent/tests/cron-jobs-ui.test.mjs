import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { scheduleSummary, schedulePayload, cronJobPresentation, renderCronStatus, relativeRunTime } from '../public/cron-jobs.js';
import { executionStatePresentation } from '../public/workflow-execution-state.js';

test('Cron status follows the last actual workflow even after a skipped launch', async () => {
    const create = tag => ({ tag, children: [], attributes: {}, dataset: {},
        setAttribute(name, value) { this.attributes[name] = value; }, append(...children) { this.children.push(...children); },
        replaceChildren(...children) { this.children = children; } });
    const doc = { createElement: create, createElementNS(namespaceURI, tag) { return create(tag); } };
    for (const [job, state, label, active] of [
        [{ lastFlowStatus: 'running', lastOutcome: 'started' }, 'running', 'Running', true],
        [{ launching: true, lastFlowStatus: 'failed' }, 'starting', 'Launching', true],
        [{ lastFlowStatus: 'completed' }, 'completed', 'Completed', false],
        [{ lastFlowStatus: 'failed' }, 'failed', 'Failed', false],
        [{ lastOutcome: 'skipped', lastFlowStatus: 'running' }, 'running', 'Running', true],
        [{ lastFlowStatus: 'paused' }, 'paused', 'Paused', false]
    ]) {
        const status = doc.createElement('span');
        renderCronStatus(status, job, doc);
        assert.equal(status.hidden, false);
        assert.equal(status.dataset.executionState, state);
        assert.equal(status.children[1].textContent, label);
        assert.equal(status.children[0].children[0].attributes.d, active ? 'M21 12a9 9 0 1 1-9-9' : executionStatePresentation(state).path);
    }
    const hiddenStatus = doc.createElement('span');
    renderCronStatus(hiddenStatus, { lastOutcome: 'failed' }, doc);
    assert.equal(hiddenStatus.hidden, true);
    const css = await fs.readFile(new URL('../public/styles.css', import.meta.url), 'utf8');
    assert.match(css, /cron-run-status\[data-execution-state='running'\][^}]*animation: cron-run-spin/);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.cron-run-status\[data-execution-state\] \.execution-state-icon \{ animation: none;/);
});

test('Cron job summaries show clear intervals and daily times with their time zone', () => {
    for (const [minutes, label] of [[1, 'Every 1 minute'], [15, 'Every 15 minutes'], [60, 'Every 1 hour'], [120, 'Every 2 hours'], [1440, 'Every 1 day'], [2880, 'Every 2 days']]) assert.equal(scheduleSummary({ kind: 'interval', everyMinutes: minutes }), label);
    assert.equal(scheduleSummary({ kind: 'daily', times: ['09:00', '18:00'], timeZone: 'Europe/Bucharest' }), 'Daily at 09:00, 18:00 · Europe/Bucharest');
});
test('form payload keeps task objective and folder, converts intervals and limits mode overrides to default workflows', () => {
    const values = { title: ' Report ', workflowName: 'Research', objective: ' Work ', folder: ' /workspace/project ', workflowTypeId: 'example', enabled: true, scheduleKind: 'interval', intervalValue: '2', intervalUnit: '60', executionType: 'browser', defaultWorkflow: false };
    const input = schedulePayload(values, []);
    assert.equal(input.title, 'Report');
    assert.equal(schedulePayload({ ...values, title: 'Research' }, []).title, '');
    assert.equal(schedulePayload({ ...values, defaultTitle: 'Report' }, []).title, '');
    assert.equal(schedulePayload({ ...values, title: '   ' }, []).title, '');
    assert.equal(input.timing.everyMinutes, 120); assert.equal(input.folder, '/workspace/project'); assert.equal(input.objective, 'Work'); assert.equal(input.executionType, undefined);
    assert.deepEqual(schedulePayload({ ...values, scheduleKind: 'daily', timeZone: ' Europe/Bucharest ', defaultWorkflow: true }, ['09:00']).timing, { kind: 'daily', times: ['09:00'], timeZone: 'Europe/Bucharest' });
    assert.equal(schedulePayload({ ...values, defaultWorkflow: true }, []).executionType, 'browser');
});
test('dashboard uses matching cards, discreet status and metadata, grouped editing and an accessible dialog', async () => {
    const [html, js, app, server] = await Promise.all(['../public/index.html', '../public/cron-jobs.js', '../public/app.js', '../server/http-server.mjs'].map(file => fs.readFile(new URL(file, import.meta.url), 'utf8')));
    assert.match(html, /class="robot-card cron-card"/); assert.match(html, /class="run-state cron-state"/);
    assert.doesNotMatch(html, /cron-id/); assert.doesNotMatch(js, /querySelector\('\.cron-id'\)/);
    assert.match(html, /id="cronDialog"[^>]*aria-labelledby="cronDialogTitle"/);
    assert.match(html, /id="cronObjectiveField"><span id="cronObjectiveLabel">Prompt</); assert.doesNotMatch(js, /cronObjectiveField.\).hidden/); assert.doesNotMatch(html, /name="objective"[^>]*required/);
    assert.match(js, /control\('objective'\)\.required = requiresObjective/);
    assert.match(js, /!workflow\?\.defaultObjective/);
    assert.match(html, /name="folder" type="hidden"/); assert.doesNotMatch(html, /Absolute path to a workspace folder/);
    assert.match(html, /id="cronFolderLabel">workflow-runs/);
    assert.match(html, /id="cronFolderDialog"[^>]*aria-labelledby="cronFolderDialogTitle"/);
    assert.match(html, /id="cronFolderNew"/); assert.match(html, /id="cronFolderUse"/);
    assert.match(html, /id="cronExecutionField" hidden/);
    assert.match(js, /revision: job\.revision/); assert.match(js, /initRobotMenu/); assert.match(js, /initCreateRobotDialog/);
    assert.match(js, /bindLink\(run\)/); assert.match(js, /requestController\?\.abort\(\); clearInterval\(timer\)/);
    assert.match(js, /epoch !== requestEpoch/);
    assert.match(js, /timer = setInterval\(\(\) => \{ if \(!root\.hidden\) void refresh\(\); \}, 60_000\)/);
    assert.match(js, /if \(saved\) \{[^\n]*await refresh\(true, false\)/);
    assert.match(js, /pendingMutations\.delete\(job\.id\); await refresh\(true, false\)/);
    assert.match(js, /panel\.hidden \|\| dialog\.open/); assert.match(js, /if \(!admin \|\| busy\) return/);
    assert.match(app, /'cron-jobs': 'kronJobsTab'/);
    assert.match(server, /pathname === '\/cron-jobs\.js'/);
});
test('Cron job title defaults to the workflow and a custom title identifies the job in actions', async () => {
    assert.deepEqual(cronJobPresentation({ name: 'Legacy name', workflowName: 'Research', workflowTypeId: 'research', objective: '', effectiveObjective: 'Prepare a report' }),
        { title: 'Research', workflow: 'Research', objective: 'Prepare a report', label: 'Research · Prepare a report' });
    assert.equal(cronJobPresentation({ workflowName: 'Research', title: 'Morning review' }).label, 'Morning review');
    assert.equal(cronJobPresentation({ workflowTypeId: 'research', objective: 'Explicit request' }).label, 'research · Explicit request');
    const [html, js, css] = await Promise.all(['../public/index.html', '../public/cron-jobs.js', '../public/styles.css'].map(file => fs.readFile(new URL(file, import.meta.url), 'utf8')));
    const form = html.match(/<form id="cronForm"[\s\S]*?<\/form>/)[0];
    assert.doesNotMatch(form, /name="name"/); assert.doesNotMatch(js, /job\.name|control\('name'\)/);
    assert.match(form, /name="workflowTypeId" required autofocus/);
    assert.match(form, /name="title" type="text" maxlength="160"/);
    assert.match(html, /<h3 class="cron-title"><\/h3>/); assert.match(html, /class="cron-objective"/);
    assert.match(js, /workflow\.title = presentation\.workflow/); assert.match(js, /objective\.title = presentation\.objective/);
    assert.match(css, /cron-title, .*cron-workflow, .*cron-objective .*text-overflow: ellipsis; white-space: nowrap/);
});
test('all Cron job actions live in the menu, with guarded immediate execution', async () => {
    const [html, js] = await Promise.all(['../public/index.html', '../public/cron-jobs.js'].map(file => fs.readFile(new URL(file, import.meta.url), 'utf8')));
    const actions = html.match(/<div class="robot-actions cron-actions">([\s\S]*?)<\/article>/)[1];
    const menu = actions.slice(actions.indexOf('data-robot-menu-options'));
    for (const name of ['cron-run-now', 'cron-toggle', 'cron-edit', 'cron-delete']) {
        assert.equal(actions.indexOf(name), menu.indexOf(name) + actions.indexOf('data-robot-menu-options'));
    }
    assert.match(js, /schedules\/\$\{job\.id\}\/run-now/);
    assert.match(js, /runNow\.disabled = held/);
    assert.match(js, /pendingMutations\.has\(job\.id\)/);
    assert.match(js, /\['pending', 'running'\]\.includes\(job\.lastFlowStatus\)/);
});
test('Cron cards show the run times and cadence separately and the disabled overlay allows interaction', async () => {
    const [html, css] = await Promise.all(['../public/index.html', '../public/styles.css'].map(file => fs.readFile(new URL(file, import.meta.url), 'utf8')));
    assert.doesNotMatch(html, /Run a workflow at regular intervals/);
    assert.match(html, /<dt>Last run<\/dt>[\s\S]*<time class="cron-last">[\s\S]*View last run/);
    assert.match(html, /<dt>Next run<\/dt>[\s\S]*<time class="cron-next">/);
    assert.match(html, /<dt class="cron-timing-label">Interval/);
    assert.match(css, /\.cron-card\.is-disabled::after \{[^}]*pointer-events: none;[^}]*background:/);
    assert.match(css, /\.cron-schedule \{[^}]*display: grid/);
    assert.match(css, /@media \(max-width: 720px\) \{\s*\.cron-schedule \{ grid-template-columns: minmax\(0, 1fr\)/);
});

test('relative times distinguish past and upcoming launches', () => {
    const now = Date.parse('2026-10-12T10:00:00Z');
    assert.equal(relativeRunTime('2026-10-12T09:55:00Z', now), '5 minutes ago');
    assert.equal(relativeRunTime('2026-10-12T10:00:20Z', now), 'In under a minute');
    assert.equal(relativeRunTime('2026-10-12T11:00:00Z', now), 'In 1 hour');
    assert.equal(relativeRunTime('2026-10-12T11:45:00Z', now), 'In 1 hour 45 minutes');
    assert.equal(relativeRunTime('2026-10-11T10:00:00Z', now), '1 day ago');
});

test('Cron job and folder dialogs share stable responsive dimensions and pinned actions', async () => {
    const [html, css] = await Promise.all(['../public/index.html', '../public/styles.css'].map(file => fs.readFile(new URL(file, import.meta.url), 'utf8')));
    assert.match(html, /id="cronDialog" class="create-robot-dialog cron-dialog"/);
    assert.match(html, /id="cronFolderDialog" class="create-robot-dialog cron-dialog folder-dialog"/);
    assert.match(html, /class="cron-form-fields"/);
    assert.match(css, /\.cron-dialog \{ width: min\(840px, calc\(100vw - 48px\)\); height: min\(760px, calc\(100dvh - 48px\)\)/);
    assert.doesNotMatch(css, /\.folder-dialog \{[^}]*(?:width|height):/);
    assert.match(css, /\.cron-form-fields \{[^}]*overflow-y: auto; scrollbar-gutter: stable/);
    assert.match(css, /\.cron-dialog \.create-robot-actions \{ flex: 0 0 auto;/);
    assert.match(css, /\.folder-footer \{[^}]*flex: 0 0 auto;/);
    assert.match(css, /\.cron-form-fields \{ grid-template-columns: minmax\(0, 1fr\);/);
});
