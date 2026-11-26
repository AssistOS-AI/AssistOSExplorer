import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RunChannels } from '../server/run-channels.mjs';

test('RoboWork relays updates through the current run’s capability socket only', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'update-channel-'));
    const runtime = path.join(directory, 'ploinky-runtime');
    let receive;
    t.mock.method(http, 'createServer', handler => {
        receive = handler;
        return Object.assign(new EventEmitter(), {
            listen: async (_address, callback) => {
                await fs.writeFile(path.join(runtime, 'request.sock'), '');
                callback();
            },
            close: callback => callback(),
            closeAllConnections() {},
        });
    });
    const channels = new RunChannels({ directory, definitions: [{ name: 'ploinky-runtime' }],
        changed() {
            const [callback] = channels.list();
            void channels.reply({ id: callback.id, body: { path: callback.path, request: callback.body } });
        },
    });
    t.after(async () => {
        await channels.close();
        await fs.rm(directory, { recursive: true, force: true });
    });
    await channels.prepare();
    const { token } = JSON.parse(await fs.readFile(path.join(runtime, 'context.json'), 'utf8'));
    const payload = { repo: 'repo', agent: 'agent' };
    const post = (pathname, capability) => new Promise((resolve, reject) => {
        let status;
        const request = { url: pathname, method: 'POST', headers: { 'x-task-capability': capability },
            async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(payload)); } };
        void receive(request, { writeHead: code => { status = code; },
            end: body => resolve({ status, body: JSON.parse(body) }) }).catch(reject);
    });
    assert.equal((await post('/update-agent', 'foreign-capability')).status, 403);
    assert.equal((await post('/update-agent/confirm', token)).status, 403);
    assert.deepEqual(await post('/update-agent', token), { status: 200, body: { path: '/update-agent', request: payload } });
});
