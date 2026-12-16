import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRoboTeamServer } from '../server/http-server.mjs';
import { RobotStore } from '../server/robot-store.mjs';
import { RoboFlowService } from '../server/roboflow/roboflow-service.mjs';
import { authHeader, routerFetch as fetch } from './helpers/router-signed.mjs';

const headers = () => ({ 'x-ploinky-auth-info': authHeader('actor', ['admin']) });

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roboflow-pages-'));
    const robotStore = new RobotStore({ dataDir: path.join(root, 'data'), roboWork: { call: async () => ({}) } });
    await robotStore.initialize(); await robotStore.ensureDefaultRobot();
    const runtimeManager = { workspaceRoot: root, status: () => ({ state: 'stopped' }), resolveCwd: async () => root,
        startTask(robot, type, request) { return { taskId: request.runtimeTaskId, state: 'queued' }; }, stopTask() {}, activePort: () => null };
    const roboflow = new RoboFlowService({ robotStore, runtimeManager, skillsets: { repositoriesClient: { listRepositories: async () => [{ name: 'DocumentationSkills', source: root, origin: 'local' }] } }, databaseFile: path.join(root, 'roboflow.sqlite'), workflowsDirectory: path.join(root, 'old'), discoverSkillsets: async () => ({ skillsets: [], diagnostics: [] }) });
    await roboflow.initialize();
    const server = createRoboTeamServer({ robotStore, runtimeManager, roboflow, internalToken: 'test-token', publicBasePath: '/rt/' });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => { await new Promise(resolve => server.close(resolve)); await roboflow.close(); await fs.rm(root, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${server.address().port}`;
    return (url) => fetch(base + url, { headers: headers() });
}

test('the main page renders the RoboTeam breadcrumb and page links', async t => {
    const request = await fixture(t);
    const response = await request('/');
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /class="breadcrumbs"[\s\S]*aria-current="page"[^>]*>RoboTeam</);
    assert.match(html, /id="flowsHistoryButton"[^>]*href="flows"/);
    assert.match(html, /id="addWorkflowButton"[^>]*href="flow-types\/generate-new"[^>]*>[\s\S]*Create\s+workflow</);
    assert.equal(html.includes('id="workflowDialog"'), false);
    assert.equal(html.includes('id="flowsHistoryDialog"'), false);
});

test('the flows list and flow execution pages are served under /flows', async t => {
    const request = await fixture(t);
    const list = await request('/flows');
    assert.equal(list.status, 200);
    const listHtml = await list.text();
    assert.match(listHtml, /flows\.js/);
    assert.match(listHtml, /class="breadcrumbs"[\s\S]*href="\.\/\?tab=workflow-types"[^>]*data-return-control[^>]*>RoboTeam</);

    const execution = await request('/flows?flowId=flow_123456789012345678901234');
    assert.equal(execution.status, 200);
    const executionHtml = await execution.text();
    assert.match(executionHtml, /roboflow\.js/);
    assert.match(executionHtml, /id="breadcrumbLeaf"/);
    assert.match(executionHtml, /href="flows"[^>]*>flows</);

    assert.equal((await request('/roboflow')).status, 404);
});

test('flow type pages are served for new and existing editors', async t => {
    const request = await fixture(t);
    for (const url of ['/flow-types', '/flow-types/new', '/flow-types?id=example']) {
        const response = await request(url);
        assert.equal(response.status, 200, url);
        const html = await response.text();
        assert.match(html, /editor\.js/);
        assert.match(html, /id="workflowInputGuard"[^>]*> Input Guard/);
        assert.match(html, /flow-types/);
        assert.match(html, /id="breadcrumbLeaf"/);
        assert.match(html, /<base href="\/rt\/">/);
        assert.equal(html.includes('id="generationPage"'), false);
        assert.equal(html.includes('id="generateWorkflow"'), false);
    }
});

test('the flow type generation step is a separate page', async t => {
    const request = await fixture(t);
    const response = await request('/flow-types/generate-new');
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /generate\.js/);
    assert.match(html, /id="generationDescription"/);
    assert.match(html, /id="skipButton"/);
    assert.match(html, /id="cancelButton"/);
    assert.match(html, /id="generationLog"/);
    assert.match(html, /<base href="\/rt\/">/);
    assert.equal(html.includes('id="generationPage"'), false);
});

test('page modules are served as javascript', async t => {
    const request = await fixture(t);
    for (const asset of ['/flows.js', '/editor.js', '/generate.js', '/roboflow.js', '/roboflow-api.js', '/workflow-phase-list.js', '/workflow-execution-state.js', '/inputGuard-review.js', '/app.js', '/dashboard-tabs.js', '/robot-controls.js', '/page-navigation.js']) {
        const response = await request(asset);
        assert.equal(response.status, 200, asset);
        assert.match(response.headers.get('content-type') || '', /javascript/, asset);
    }
});
test('execution styling is served through the existing authenticated application', async t => {
    const request = await fixture(t);
    const response = await request('/workflow-execution.css');
    assert.equal(response.status, 200); assert.match(response.headers.get('content-type'), /text\/css/);
    assert.match(await response.text(), /\.flow-execution-page/);
});

test('RoboTeam data pages advertise loading before their modules run', async t => {
    const request = await fixture(t);
    for (const url of ['/', '/flows', '/flows?flowId=flow_123456789012345678901234', '/flow-types/new', '/summary']) {
        const response = await request(url);
        assert.equal(response.status, 200, url);
        const html = await response.text();
        assert.match(html, /<html[^>]+data-roboteam-ready="false"/, url);
        assert.match(html, /href="page-loading.css"/, url);
        assert.match(html, /class="page-loading" role="status"/, url);
    }
    const stylesheet = await request('/page-loading.css');
    assert.equal(stylesheet.status, 200);
    assert.match(stylesheet.headers.get('content-type'), /text\/css/);
    const module = await request('/page-loading.js');
    assert.equal(module.status, 200);
    assert.match(module.headers.get('content-type'), /javascript/);
});

test('agent pages mark an embeddable header and breadcrumbs', async t => {
    const request = await fixture(t);
    for (const url of ['/', '/flows', '/flows?flowId=flow_123456789012345678901234', '/flow-types/new', '/flow-types/generate-new']) {
        const response = await request(url);
        assert.equal(response.status, 200, url);
        const html = await response.text();
        assert.match(html, /data-embed-header/, url);
        assert.match(html, /data-embed-breadcrumbs/, url);
    }
});


test('the graph router module is served to browser clients', async t => {
    const request = await fixture(t);
    const response = await request('/workflow-routing.js');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /javascript/);
    assert.match(await response.text(), /export function edgeRoute/);
});
