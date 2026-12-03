import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { writeCurrentSnapshot } from '../lib/currentSnapshot.mjs';

const agentRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const toolPath = path.join(agentRoot, 'tools', 'workspace_monitor_tool.mjs');

async function temporaryEnvironment(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-monitor-tool-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const authModule = path.join(root, 'invocation-auth.mjs');
    await fs.writeFile(authModule, 'export async function authInfoFromInvocation(invocation) { return invocation; }\n', 'utf8');
    return {
        ...process.env,
        TOOL_NAME: 'workspace_monitor_snapshot_get',
        WORKSPACE_MONITOR_DATA_ROOT: root,
        PLOINKY_INVOCATION_AUTH_MODULE: pathToFileURL(authModule).href,
    };
}

function runTool(env, invocation, input) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [toolPath], { env, stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.once('error', reject);
        child.once('close', (code) => resolve({ code, stdout, stderr }));
        child.stdin.end(JSON.stringify(input === undefined ? { metadata: { invocation } } : { metadata: { invocation }, input }));
    });
}

test('current snapshot tool returns the sanitized snapshot to an administrator', async (t) => {
    const env = await temporaryEnvironment(t);
    await writeCurrentSnapshot({
        sampledAt: new Date().toISOString(),
        router: { status: 'running', pid: 123, metrics: { available: true, cpuPercent: 1, memoryBytes: 2 } },
        runtimes: [],
        total: { cpuPercent: 1, memoryBytes: 2 },
        secret: 'not persisted',
    }, env);

    const result = await runTool(env, { roles: ['admin'] });
    assert.equal(result.code, 0, result.stderr || result.stdout);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.available, true);
    assert.equal(payload.stale, false);
    assert.equal(Object.hasOwn(payload.snapshot, 'secret'), false);
    assert.equal(Object.hasOwn(payload.snapshot.router, 'pid'), false);
});

test('current snapshot tool rejects a non-administrator', async (t) => {
    const env = await temporaryEnvironment(t);
    const result = await runTool(env, { roles: ['user'] });
    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, false);
    assert.match(payload.message, /requires an administrator/);
});

const agentLogTools = ['workspace_monitor_agent_logs_list', 'workspace_monitor_agent_logs_get'];

async function fakeRouter(t) {
    const requests = [];
    const server = http.createServer((request, response) => {
        requests.push(request.url);
        request.resume();
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"ok":true}');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    return { requests, url: `http://127.0.0.1:${server.address().port}` };
}

for (const toolName of agentLogTools) {
    test(`${toolName} rejects a non-administrator before any Router request`, async (t) => {
        const env = await temporaryEnvironment(t);
        const router = await fakeRouter(t);
        const result = await runTool({ ...env, TOOL_NAME: toolName, PLOINKY_INTERNAL_ROUTER_URL: router.url }, { roles: ['user'] }, { agent: 'explorer' });
        assert.equal(result.code, 1);
        const payload = JSON.parse(result.stdout);
        assert.equal(payload.ok, false);
        assert.match(payload.message, /requires an administrator/);
        assert.equal(router.requests.length, 0);
    });

    test(`${toolName} is dispatched for an administrator`, async (t) => {
        const env = await temporaryEnvironment(t);
        delete env.PLOINKY_INTERNAL_ROUTER_URL;
        const result = await runTool({ ...env, TOOL_NAME: toolName }, { roles: ['admin'] }, { agent: 'explorer' });
        assert.equal(result.code, 1);
        const payload = JSON.parse(result.stdout);
        assert.notEqual(payload.message, 'Unsupported Workspace Monitor tool.');
        assert.match(payload.message, /PLOINKY_INTERNAL_ROUTER_URL is required/);
    });
}

test('workspace_monitor_agent_logs_get validates the agent before any Router request', async (t) => {
    const env = await temporaryEnvironment(t);
    const router = await fakeRouter(t);
    const result = await runTool({
        ...env,
        TOOL_NAME: 'workspace_monitor_agent_logs_get',
        PLOINKY_INTERNAL_ROUTER_URL: router.url,
    }, { roles: ['admin'] }, { agent: '../x' });
    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.message, 'Invalid agent log request.');
    assert.equal(router.requests.length, 0);
});

test('every MCP tool maps TOOL_NAME to its own name and a dispatch case', async () => {
    const config = JSON.parse(await fs.readFile(path.join(agentRoot, 'mcp-config.json'), 'utf8'));
    const wrapper = await fs.readFile(toolPath, 'utf8');
    const names = config.tools.map((tool) => tool.name);
    for (const tool of config.tools) {
        assert.equal(tool.env?.TOOL_NAME, tool.name, tool.name);
        assert.equal(tool.command, 'tools/workspace_monitor_tool.sh', tool.name);
        assert.ok(wrapper.includes(`case '${tool.name}':`), `missing dispatch case for ${tool.name}`);
    }
    for (const name of agentLogTools) assert.ok(names.includes(name), `missing tool ${name}`);
    assert.equal(new Set(names).size, names.length);
});
