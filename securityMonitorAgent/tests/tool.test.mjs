import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { IPC_SECRET_ENV, IPC_SOCKET_ENV, startIpcServer } from '../lib/ipc.mjs';
import { OPS, accessOf } from '../lib/ops/index.mjs';
import { agentRoot, grant, sharedInvocationAuth, tempDir } from './helpers.mjs';

const toolPath = path.join(agentRoot, 'tools', 'security_monitor_tool.mjs');
const TOOL = 'security_monitor_findings_list';

// A stand-in core: records what reaches it, answers with a fixed result.
async function fakeCore(t) {
    const directory = await tempDir(t);
    const calls = [];
    const socket = path.join(directory, 'c.sock');
    const server = await startIpcServer({ path: socket, secret: 'test-secret', dispatch: async (request) => { calls.push(request); return { findings: [], echo: request.args }; } });
    t.after(() => server.close());
    return { calls, env: { [IPC_SOCKET_ENV]: socket, [IPC_SECRET_ENV]: 'test-secret' } };
}

function runTool({ env, envelope, toolName = TOOL }) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [toolPath], {
            env: { ...process.env, PLOINKY_INVOCATION_AUTH_MODULE: pathToFileURL(sharedInvocationAuth).href, TOOL_NAME: toolName, ...env },
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.once('error', reject);
        child.once('close', (code) => resolve({ code, stdout, stderr, payload: stdout ? JSON.parse(stdout) : null }));
        child.stdin.end(JSON.stringify(envelope));
    });
}

const envelopeFor = (invocation, input = {}) => ({ tool: TOOL, input, metadata: { invocation, invocationToken: 'raw-token' } });

test('A31: a user named admin without the admin role is refused at the dispatcher, before any request reaches the core', async (t) => {
    const core = await fakeCore(t);
    const invocation = grant({ tool: TOOL, sub: 'user:local:admin', actor: { kind: 'user', id: 'user:local:admin', roles: ['user'] } });
    const result = await runTool({ env: core.env, envelope: envelopeFor(invocation, { status: 'open' }) });
    assert.equal(result.code, 1);
    assert.equal(result.payload.ok, false);
    assert.equal(result.payload.error, 'access_denied');
    assert.equal(core.calls.length, 0);
});

test('A31: an SSO user with the admin role is accepted and the core receives the verified identity', async (t) => {
    const core = await fakeCore(t);
    const invocation = grant({ tool: TOOL, sub: 'user:sso:42', actor: { kind: 'user', id: 'user:sso:42', roles: ['admin'] }, usr: { id: 'sso:42', username: 'ana', roles: ['admin'] } });
    const result = await runTool({ env: core.env, envelope: envelopeFor(invocation, { status: 'open', limit: 5 }) });
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.equal(result.payload.ok, true);
    assert.deepEqual(result.payload.echo, { status: 'open', limit: 5 });
    assert.equal(core.calls.length, 1);
    assert.equal(core.calls[0].op, TOOL);
    assert.equal(core.calls[0].actor.user.id, 'sso:42');
    assert.deepEqual(core.calls[0].actor.user.roles, ['admin']);
    assert.equal(core.calls[0].actor.invocation.actor.kind, 'user');
});

test('A31: a guest with the admin role is refused, also when it carries delegated admin claims', async (t) => {
    const core = await fakeCore(t);
    for (const invocation of [
        grant({ tool: TOOL, sub: 'guest:abc', actor: { kind: 'guest', id: 'guest:abc', roles: ['admin'] } }),
        grant({ tool: TOOL, sub: 'guest:abc', actor: { kind: 'guest', id: 'guest:abc', roles: ['guest'] }, usr: { id: 'sso:1', username: 'root', roles: ['admin'] } }),
        grant({ tool: TOOL, sub: 'user:sso:9', actor: { kind: 'user', id: 'user:sso:9', roles: ['admin', 'guest'] } }),
    ]) {
        const result = await runTool({ env: core.env, envelope: envelopeFor(invocation) });
        assert.equal(result.code, 1);
        assert.equal(result.payload.error, 'access_denied');
    }
    assert.equal(core.calls.length, 0);
});

test('a request without a verified invocation, or with one for another tool, is refused', async (t) => {
    const core = await fakeCore(t);
    const admin = { kind: 'user', id: 'user:sso:42', roles: ['admin'] };
    const missing = await runTool({ env: core.env, envelope: { tool: TOOL, input: {}, metadata: {} } });
    assert.equal(missing.payload.error, 'access_denied');
    const otherTool = await runTool({ env: core.env, envelope: envelopeFor(grant({ tool: 'security_monitor_audit_list', sub: 'user:sso:42', actor: admin })) });
    assert.equal(otherTool.payload.error, 'access_denied');
    // An actor declared in the arguments or at the top of the envelope selects nothing.
    const declared = await runTool({ env: core.env, envelope: { tool: TOOL, input: { actor: admin, roles: ['admin'] }, actor: admin, roles: ['admin'], metadata: {} } });
    assert.equal(declared.payload.error, 'access_denied');
    assert.equal(core.calls.length, 0);
});

test('a tool name outside the monitor\'s namespace is refused before anything is read', async (t) => {
    const core = await fakeCore(t);
    const invocation = grant({ tool: 'something_else', sub: 'user:sso:42', actor: { kind: 'user', id: 'user:sso:42', roles: ['admin'] } });
    const result = await runTool({ env: core.env, toolName: 'something_else', envelope: envelopeFor(invocation) });
    assert.equal(result.code, 1);
    assert.equal(result.payload.ok, false);
    assert.equal(core.calls.length, 0);
});

test('an administrator gets a clear error while the core is not reachable', async (t) => {
    const directory = await tempDir(t);
    const invocation = grant({ tool: TOOL, sub: 'user:sso:42', actor: { kind: 'user', id: 'user:sso:42', roles: ['admin'] } });
    const result = await runTool({ env: { [IPC_SOCKET_ENV]: path.join(directory, 'none.sock'), [IPC_SECRET_ENV]: 'x' }, envelope: envelopeFor(invocation) });
    assert.equal(result.code, 1);
    assert.equal(result.payload.error, 'core_unavailable');
});

test('mcp-config.json: every tool is tagged admin, maps TOOL_NAME to its own name and has a handler', async () => {
    const config = JSON.parse(await fs.readFile(path.join(agentRoot, 'mcp-config.json'), 'utf8'));
    const names = config.tools.map((tool) => tool.name);
    const pooled = config.tools.filter((tool) => tool.worker);
    const readNames = ['status_get', 'findings_list', 'finding_get', 'agents_list', 'programs_list', 'settings_get', 'audit_list', 'behavior_profile_get'];
    assert.deepEqual(pooled.map((tool) => tool.name).sort(), readNames.map((name) => 'security_monitor_' + name).sort());
    assert.ok(pooled.every((tool) => tool.worker === 'securityMonitorReads' && tool.timeoutMs === 30000 && tool.cwd === '/code'));
    assert.equal(config.toolWorkers.securityMonitorReads.size, 1);

    assert.equal(new Set(names).size, names.length);
    for (const tool of config.tools) {
        assert.deepEqual(tool.tags, ['admin'], tool.name);
        assert.equal(tool.env?.TOOL_NAME, tool.name, tool.name);
        assert.deepEqual(tool.args, ['tools/security_monitor_tool.sh'], tool.name);
        assert.equal(typeof OPS[tool.name], 'function', `no handler for ${tool.name}`);
        assert.equal(accessOf(tool.name), 'admin');
    }
    // The contract's tools, none missing (Phase 4 adds evidence_delete, Phase 6 the model tools, through the coordinator).
    // E-mail alerts are deferred (owner decision 2026-12-11): eighteen tools, none of the notifier's, and no e-mail setting in the schema.
    assert.equal(config.tools.length, 18);
    assert.equal(names.some((name) => /notif|mail/i.test(name)), false, 'no e-mail tool');
    assert.equal(names.includes('security_monitor_notify_status'), false);
    assert.equal(OPS.security_monitor_notify_status, undefined);
    const update = config.tools.find((tool) => tool.name === 'security_monitor_settings_update');
    assert.equal('email' in update.inputSchema.properties, false, 'the settings schema has no e-mail group');
    assert.doesNotMatch(update.description, /e-?mail|recipient/i);
    for (const name of ['status_get', 'findings_list', 'finding_get', 'finding_update', 'agents_list', 'agent_monitoring_set', 'agent_mode_set', 'agent_learn_again', 'programs_list', 'program_remove', 'settings_get', 'settings_update', 'audit_list', 'behavior_profile_get', 'behavior_profile_update']) {
        assert.ok(names.includes(`security_monitor_${name}`), name);
    }
});

test('the manifest pins the published Security Monitor scanner image and declares only the grant it needs', async () => {
    const manifest = JSON.parse(await fs.readFile(path.join(agentRoot, 'manifest.json'), 'utf8'));
    // The multi-architecture index published by container-image-builds run 48761473690 (licence-filtered YARA Forge core).
    assert.equal(manifest.container, 'docker.io/assistos/security-monitor@sha256:8f2eb262db260b0d06c90821d0e76cc48e0a077078e747c086dc16c74037b5b4');
    assert.equal(manifest.agent, 'node /code/server/supervisor.mjs');
    assert.deepEqual(manifest.routerAccess, { workspaceProcesses: true });
    assert.deepEqual(manifest.enable, ['roboTeamAgent global no-wait']);
    assert.equal(manifest.runtime.resources.env.SECURITY_MONITOR_DATA_ROOT, '/root');
    assert.deepEqual(Object.keys(manifest.profiles), ['default', 'dev', 'qa', 'prod']);
    assert.equal(manifest.volumes, undefined, 'the private home is automatic');
    assert.equal(JSON.stringify(manifest).includes('csvMailAgent'), false);
    assert.equal(JSON.stringify(manifest).includes('KEY'), false, 'no credential variable is declared');
});
