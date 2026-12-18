import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ToolCache } from '../server/tool-cache.mjs';

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

test('host and container npm installations each run FIFO and recover independently from rejection', { timeout: 5000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'npm-queue-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const firstHost = deferred();
    const firstContainer = deferred();
    const hostStarted = deferred();
    const containerStarted = deferred();
    const order = { host: [], container: [] };
    const active = { host: 0, container: 0 };
    const peak = { host: 0, container: 0 };
    const cache = new ToolCache({
        root,
        npmCommand: 'npm-test',
        podmanCommand: 'podman-test',
        execFileImpl: async (cmd, args) => {
            const lane = cmd === 'npm-test' ? 'host' : 'container';
            order[lane].push(args.at(-1));
            peak[lane] = Math.max(peak[lane], ++active[lane]);
            try {
                if (order[lane].length === 1) {
                    const host = lane === 'host';
                    (host ? hostStarted : containerStarted).resolve();
                    await (host ? firstHost : firstContainer).promise;
                    throw new Error(lane + ' failed');
                }
            } finally {
                active[lane]--;
            }
        },
    });
    const nested = [1, 2].map(n => cache._npmInstallContainer(root, 'image', 'c', String(n)));
    const hosts = [1, 2, 3, 4, 5].map(n => cache._npmInstallHost(root, 'h', String(n)));
    const failedHost = assert.rejects(hosts[0], /host failed/);
    const failedContainer = assert.rejects(nested[0], /container failed/);
    try {
        await Promise.all([hostStarted.promise, containerStarted.promise]);
        firstHost.resolve();
        await Promise.all([failedHost, ...hosts.slice(1)]);
        assert.deepEqual(order.container, ['c@1'], 'a blocked GUI install cannot hold up coding installs');
        firstContainer.resolve();
        await Promise.all([failedContainer, nested[1]]);
        assert.deepEqual(peak, { host: 1, container: 1 });
        assert.deepEqual(order.host, ['h@1', 'h@2', 'h@3', 'h@4', 'h@5']);
        assert.deepEqual(order.container, ['c@1', 'c@2']);
    } finally {
        firstHost.resolve();
        firstContainer.resolve();
        await Promise.allSettled([...hosts, ...nested, failedHost, failedContainer]);
    }
});

test('queued coding install rechecks space before npm starts and shares the pending preparation', { timeout: 5000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'npm-space-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const gate = deferred();
    const started = deferred();
    const checked = deferred();
    let free = 50;
    const installs = [];
    const cache = new ToolCache({
        root, versionPins: { opencode: '2.4.2' }, minInstallFreeBytes: 50, log: () => {},
        freeBytes: async () => { checked.resolve(); return free; },
        execFileImpl: async (_cmd, args) => {
            installs.push(args.at(-1));
            started.resolve();
            await gate.promise;
        },
    });
    const first = cache._npmInstallHost(root, ['first'], null);
    try {
        await started.promise;
        const second = cache.prepareCodingAgent('opencode');
        assert.equal(cache.prepareCodingAgent('opencode'), second);
        const rejected = assert.rejects(second, { code: 'INSUFFICIENT_SPACE', freeBytes: 49, neededBytes: 50 });
        await checked.promise;
        free = 49;
        gate.resolve();
        await Promise.all([first, rejected]);
        assert.deepEqual(installs, ['first']);
        assert.deepEqual(await fs.readdir(path.join(root, 'opencode', 'staging')), []);
    } finally {
        gate.resolve();
        await first;
    }
});
