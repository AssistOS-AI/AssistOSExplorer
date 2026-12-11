import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { IPC_SECRET_ENV, IPC_SOCKET_ENV, startIpcServer } from '../lib/ipc.mjs';
import { createReadHandler } from '../tools/security_monitor_tool_worker.mjs';
import { grant, sharedInvocationAuth, tempDir } from './helpers.mjs';

const statusTool = 'security_monitor_status_get';
const findingTool = 'security_monitor_finding_get';

function request(name, username, roles = ['admin'], options = {}) {
    const actor = { kind: 'user', id: 'user:sso:' + username, roles };
    const invocation = grant({ tool: name, sub: actor.id, actor, usr: { id: actor.id, username, roles } });
    return { toolName: name, toolEnv: { TOOL_NAME: name }, envelope: {
        tool: name, input: { id: username }, metadata: { invocation, invocationToken: 'test-token' },
    }, ...options };
}

async function call(handler, item) {
    let output = '';
    const { exitCode } = await handler({ ...item, stdout: { write: text => { output += text; } } });
    assert.ok(!output.includes('test-token') && !output.includes('synthetic-ipc-secret'));
    return { exitCode, result: JSON.parse(output) };
}

test('reused read handler derives the current administrator on each call and reconnects after core recovery', async t => {
    const dir = await tempDir(t);
    const socket = path.join(dir,'reads.sock');
    const secret = 'synthetic-ipc-secret';
    const calls = [];
    let version = 1;
    const start = () => startIpcServer({ path: socket, secret, dispatch: async ({ op, args, actor }) => {
        calls.push({ op, args, name: actor.user.username });
        return { version, name: actor.user.username };
    } });
    let server = await start();
    t.after(() => server?.close());
    const handler = createReadHandler({ [IPC_SOCKET_ENV]: socket, [IPC_SECRET_ENV]: secret, PLOINKY_INVOCATION_AUTH_MODULE: pathToFileURL(sharedInvocationAuth).href });

    const first = await call(handler, request(statusTool,'first'));
    assert.deepEqual(first, { exitCode: 0, result: { ok: true, version: 1, name: 'first' } });
    const invalid = [
        request(statusTool,'member',['user']),
        request(statusTool,'guest',['admin','guest']),
        request(statusTool,'unbound',['admin'],{ toolEnv: { TOOL_NAME: findingTool } }),
        request(statusTool,'unbound',['admin'],{ toolName: findingTool }),
        request(statusTool,'unbound',['admin'],{ envelope: { tool: statusTool, metadata: {} } }),
        request(statusTool,'unbound',['admin'],{ envelope: { ...request(findingTool,'first').envelope, tool: statusTool } }),
        request('security_monitor_settings_update','first'),
    ];
    for (const item of invalid) {
        const denied = await call(handler,item);
        assert.equal(denied.exitCode,1);
        assert.equal(denied.result.error,'access_denied');
    }
    const tooLarge = request(findingTool,'large');
    tooLarge.envelope.input.extra = 'x'.repeat(6_000_001);
    assert.equal((await call(handler,tooLarge)).result.error,'bad_request');
    assert.equal(calls.length,1);
    version++;
    assert.deepEqual(await call(handler,request(findingTool,'second')), { exitCode: 0, result: { ok: true, version: 2, name:'second' } });
    await server.close(); server = null;
    const offline = await call(handler,request(statusTool,'offline'));
    assert.equal(offline.exitCode,1); assert.equal(offline.result.ok,false);
    server = await start();
    assert.equal((await call(handler,request(statusTool,'third'))).result.name,'third');
    assert.deepEqual(calls.map(c=>[c.op,c.args.id,c.name]), [[statusTool,'first','first'],[findingTool,'second','second'],[statusTool,'third','third']]);
});
