import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { removePreviousBootEntries, withSocketDirectory } from '../server/socket-directory.mjs';
import { createSoulGatewayService } from '../server/soul-gateway-service.mjs';
import { createGitCredentialSockets } from '../server/git-credential-socket.mjs';
import { listenCsvMailGit } from '../server/csv-mail-git.mjs';

// Socket paths stay under the 104 bytes a Unix socket allows on macOS.
async function tempRoot(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sd-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    return root;
}

const identity = async target => { const stat = await fs.lstat(target); return `${stat.dev}:${stat.ino}`; };
const code = (name, value) => Object.assign(new Error(name), { code: value });

// The real file system with the behaviour of a previous-boot entry added on top: a listed name whose lstat answers ENOENT
// and whose unlink either works or fails. Everything else, including rename, mkdir and the mode, is real.
function ghostOperations(ghosts, { unlinkWorks, ...overrides } = {}) {
    const names = new Set(ghosts);
    const real = async directory => {
        const handle = await fs.open(directory, 'r');
        return { entry: name => path.join(directory, name), close: () => handle.close() };
    };
    return {
        open: real,
        readdir: directory => fs.readdir(directory),
        lstat: async target => {
            if (names.has(path.basename(target))) throw code('ENOENT', 'ENOENT');
            return fs.lstat(target);
        },
        unlink: async target => {
            if (!names.has(path.basename(target))) return fs.unlink(target);
            if (!unlinkWorks) throw code('unsupported', 'ENOTSUP');
            names.delete(path.basename(target));
            return fs.unlink(target);
        },
        rename: (from, to) => fs.rename(from, to),
        mkdir: (directory, options) => fs.mkdir(directory, options),
        rm: (target, options) => fs.rm(target, options),
        ...overrides,
    };
}

async function robotFolders(root) {
    const robot = path.join(root, 'robots', 'robot-a');
    const folders = { robot, home: path.join(robot, 'home'), run: path.join(robot, 'run'), soul: path.join(robot, 'run', 'soul') };
    for (const directory of Object.values(folders)) await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(folders.home, 'keep.txt'), 'home');
    await fs.mkdir(path.join(folders.run, 'models-1'));
    return folders;
}

test('a folder without previous-boot entries is left exactly as it is, including a live socket', async t => {
    const root = await tempRoot(t);
    const { soul } = await robotFolders(root);
    const logs = [];
    const before = await identity(soul);
    assert.deepEqual(await removePreviousBootEntries(soul, { log: message => logs.push(message) }), { stale: [], removed: [], replaced: false });
    assert.equal(await identity(soul), before);
    const socketPath = path.join(soul, 'soul-gateway.sock');
    const server = net.createServer(connection => connection.end('alive'));
    await new Promise((resolve, reject) => server.once('error', reject).listen(socketPath, resolve));
    t.after(() => server.close());
    assert.deepEqual(await removePreviousBootEntries(soul, { log: message => logs.push(message) }), { stale: [], removed: [], replaced: false });
    assert.equal(await identity(soul), before);
    assert.equal((await fs.lstat(socketPath)).isSocket(), true);
    const answer = await new Promise((resolve, reject) => {
        const client = net.connect(socketPath); let text = '';
        client.on('data', chunk => { text += chunk; }).on('end', () => resolve(text)).on('error', reject);
    });
    assert.equal(answer, 'alive', 'the live socket still answers');
    assert.deepEqual(logs, []);
});

test('a socket left by the same machine boot, which lstat sees, is not touched by the helper', async t => {
    const root = await tempRoot(t);
    const { soul } = await robotFolders(root);
    const socketPath = path.join(soul, 'soul-gateway.sock');
    // A process that exits without closing its server leaves the socket file behind, as a killed service does.
    const child = spawnSync(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(socketPath)}, () => process.exit(0))`]);
    assert.equal(child.status, 0);
    assert.equal((await fs.lstat(socketPath)).isSocket(), true);
    const before = await identity(soul), socketBefore = await identity(socketPath);
    const logs = [];
    assert.deepEqual(await removePreviousBootEntries(soul, { log: message => logs.push(message) }), { stale: [], removed: [], replaced: false });
    assert.equal(await identity(soul), before);
    assert.equal(await identity(socketPath), socketBefore);
    assert.deepEqual(logs, []);
});

test('a listed entry that lstat cannot see and unlink removes keeps the folder', async t => {
    const root = await tempRoot(t);
    const { soul } = await robotFolders(root);
    await fs.writeFile(path.join(soul, 'soul-gateway.sock'), '');
    await fs.writeFile(path.join(soul, 'git-credentials.sock'), '');
    const before = await identity(soul);
    const logs = [];
    const result = await removePreviousBootEntries(soul, { log: message => logs.push(message),
        operations: ghostOperations(['soul-gateway.sock', 'git-credentials.sock'], { unlinkWorks: true }) });
    assert.deepEqual(result, { stale: ['git-credentials.sock', 'soul-gateway.sock'], removed: ['git-credentials.sock', 'soul-gateway.sock'], replaced: false });
    assert.equal(await identity(soul), before, 'the folder is kept');
    assert.deepEqual(await fs.readdir(soul), []);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /removed previous-boot entries/u);
});

test('a listed entry that unlink cannot remove gets the folder replaced, with the robot\'s other folders untouched', async t => {
    const root = await tempRoot(t);
    const { robot, home, run, soul } = await robotFolders(root);
    await fs.writeFile(path.join(soul, 'soul-gateway.sock'), '');
    await fs.writeFile(path.join(soul, 'git-credentials.sock'), '');
    const [soulBefore, homeBefore, runBefore, robotBefore] = await Promise.all([soul, home, run, robot].map(identity));
    const logs = [];
    const result = await removePreviousBootEntries(soul, { log: message => logs.push(message), now: () => 1700000000000, random: () => 'abcd1234',
        operations: ghostOperations(['soul-gateway.sock', 'git-credentials.sock'], { unlinkWorks: false }) });
    assert.equal(result.replaced, true);
    assert.notEqual(await identity(soul), soulBefore, 'a fresh folder');
    assert.deepEqual(await fs.readdir(soul), []);
    assert.equal((await fs.lstat(soul)).mode & 0o777, 0o700);
    assert.equal((await fs.lstat(soul)).isDirectory(), true);
    assert.deepEqual([await identity(home), await identity(run), await identity(robot)], [homeBefore, runBefore, robotBefore]);
    assert.equal(await fs.readFile(path.join(home, 'keep.txt'), 'utf8'), 'home');
    await fs.lstat(path.join(run, 'models-1'));
    assert.deepEqual((await fs.readdir(run)).sort(), ['models-1', 'soul']);
    assert.equal(logs.length, 1, 'one line per replacement');
    assert.match(logs[0], /replaced .*soul because it listed previous-boot entries/u);
    assert.match(logs[0], /the old folder was removed/u);
});

test('a moved-aside folder that cannot be removed is left for the host and does not fail the replacement', async t => {
    const root = await tempRoot(t);
    const { run, soul } = await robotFolders(root);
    await fs.writeFile(path.join(soul, 'soul-gateway.sock'), '');
    const logs = [];
    const result = await removePreviousBootEntries(soul, { log: message => logs.push(message), now: () => 7, random: () => 'r1',
        operations: ghostOperations(['soul-gateway.sock'], { unlinkWorks: false, rm: async () => { throw code('busy', 'EBUSY'); } }) });
    assert.equal(result.replaced, true);
    assert.deepEqual(await fs.readdir(soul), []);
    assert.deepEqual((await fs.readdir(run)).sort(), ['.soul-stale-7-r1', 'models-1', 'soul']);
    assert.match(logs.join('\n'), /the old folder was left at .*\.soul-stale-7-r1/u);
});

test('a folder that also holds an entry lstat can see is kept, and so is a folder that cannot be replaced', async t => {
    const root = await tempRoot(t);
    const { soul } = await robotFolders(root);
    await fs.writeFile(path.join(soul, 'soul-gateway.sock'), '');
    await fs.writeFile(path.join(soul, 'git-credentials.sock'), 'visible');
    const before = await identity(soul);
    const logs = [];
    const operations = ghostOperations(['soul-gateway.sock'], { unlinkWorks: false });
    const mixed = await removePreviousBootEntries(soul, { log: message => logs.push(message), operations });
    assert.equal(mixed.replaced, false);
    assert.equal(await identity(soul), before);
    assert.deepEqual((await fs.readdir(soul)).sort(), ['git-credentials.sock', 'soul-gateway.sock']);
    assert.match(logs[0], /other entries are present, so the folder is kept/u);
    // A mount point is never replaced, whatever it holds.
    await fs.rm(path.join(soul, 'git-credentials.sock'));
    const mount = await removePreviousBootEntries(soul, { log: message => logs.push(message), operations, replace: false });
    assert.equal(mount.replaced, false);
    assert.equal(await identity(soul), before);
    assert.match(logs[1], /cannot be replaced/u);
});

test('a failed move leaves the folder, and a failed creation puts it back', async t => {
    const root = await tempRoot(t);
    const { soul } = await robotFolders(root);
    await fs.writeFile(path.join(soul, 'soul-gateway.sock'), '');
    const before = await identity(soul);
    const logs = [];
    const moved = await removePreviousBootEntries(soul, { log: message => logs.push(message),
        operations: ghostOperations(['soul-gateway.sock'], { rename: async () => { throw code('refused', 'EXDEV'); } }) });
    assert.equal(moved.replaced, false);
    assert.equal(await identity(soul), before);
    const created = await removePreviousBootEntries(soul, { log: message => logs.push(message),
        operations: ghostOperations(['soul-gateway.sock'], { mkdir: async () => { throw code('full', 'ENOSPC'); } }) });
    assert.equal(created.replaced, false);
    assert.equal(await identity(soul), before, 'the original folder is back in place');
    assert.deepEqual(await fs.readdir(soul), ['soul-gateway.sock']);
    assert.match(logs.join('\n'), /could not be replaced: EXDEV/u);
    assert.match(logs.join('\n'), /could not be replaced: ENOSPC/u);
});

test('a folder that the robot manager created between the move and the creation is the replacement', async t => {
    const root = await tempRoot(t);
    const { run, soul } = await robotFolders(root);
    await fs.writeFile(path.join(soul, 'soul-gateway.sock'), '');
    const before = await identity(soul);
    const logs = [];
    const operations = ghostOperations(['soul-gateway.sock'], { unlinkWorks: false,
        // realDirectory runs outside the helper's lock and can create the folder first.
        mkdir: async (directory, options) => { await fs.mkdir(directory, options); return fs.mkdir(directory, options); } });
    const result = await removePreviousBootEntries(soul, { log: message => logs.push(message), operations, now: () => 9, random: () => 'x' });
    assert.equal(result.replaced, true);
    assert.notEqual(await identity(soul), before, 'the stale folder was not moved back over the new one');
    assert.deepEqual(await fs.readdir(soul), []);
    assert.deepEqual((await fs.readdir(run)).sort(), ['models-1', 'soul']);
    assert.match(logs.join('\n'), /the old folder was removed/u);
});

test('a missing folder, a link and a failing listing are left to the caller', async t => {
    const root = await tempRoot(t);
    const { run, soul } = await robotFolders(root);
    const logs = [];
    const absent = path.join(root, 'absent');
    assert.deepEqual(await removePreviousBootEntries(absent, { log: message => logs.push(message) }), { stale: [], removed: [], replaced: false });
    await assert.rejects(fs.lstat(absent), { code: 'ENOENT' }, 'a missing folder is not created');
    const link = path.join(run, 'link');
    await fs.symlink(soul, link);
    assert.equal((await removePreviousBootEntries(link, { log: message => logs.push(message) })).replaced, false);
    assert.equal((await fs.lstat(link)).isSymbolicLink(), true);
    const failing = ghostOperations([], { readdir: async () => { throw code('denied', 'EACCES'); } });
    assert.equal((await removePreviousBootEntries(soul, { log: message => logs.push(message), operations: failing })).replaced, false);
    assert.deepEqual(logs, [`[socket-directory] ${soul} could not be checked for previous-boot entries: EACCES`]);
});

test('an entry that vanished between the listing and the lstat is not treated as a leftover', async t => {
    const root = await tempRoot(t);
    const { soul } = await robotFolders(root);
    await fs.writeFile(path.join(soul, 'soul-gateway.sock'), '');
    const before = await identity(soul);
    let listings = 0;
    const operations = ghostOperations([], {
        readdir: async directory => { listings += 1; return listings === 1 ? ['soul-gateway.sock'] : fs.readdir(directory); },
        lstat: async target => {
            if (listings === 1 && path.basename(target) === 'soul-gateway.sock') { await fs.rm(target); throw code('gone', 'ENOENT'); }
            return fs.lstat(target);
        },
    });
    const logs = [];
    const result = await removePreviousBootEntries(soul, { log: message => logs.push(message), operations });
    assert.deepEqual(result, { stale: ['soul-gateway.sock'], removed: [], replaced: false });
    assert.equal(await identity(soul), before);
    assert.deepEqual(logs, [], 'a name that vanished by itself is not logged as removed');
});

test('two preparations of one folder run one after the other and replace it once', async t => {
    const root = await tempRoot(t);
    const { soul } = await robotFolders(root);
    await fs.writeFile(path.join(soul, 'soul-gateway.sock'), '');
    const logs = [];
    const operations = ghostOperations(['soul-gateway.sock'], { unlinkWorks: false });
    const options = { log: message => logs.push(message), operations };
    const [first, second] = await Promise.all([removePreviousBootEntries(soul, options), removePreviousBootEntries(soul, options)]);
    assert.deepEqual([first.replaced, second.replaced].sort(), [false, true]);
    assert.equal(logs.filter(line => line.includes('replaced')).length, 1);
    assert.deepEqual(await fs.readdir(soul), []);
});

const flush = async () => { for (let turn = 0; turn < 100; turn += 1) await Promise.resolve(); };
const gate = () => { let open; const promise = new Promise(resolve => { open = resolve; }); return { promise, open }; };

// A folder held in memory, so that every step resolves in microtasks and the interleaving below is the same on every run.
function memoryFolder(directory, names) {
    const files = new Map(names.map(name => [name, 'stale']));
    const gates = { listed: gate(), unlink: gate() };
    let scans = 0;
    const operations = {
        open: async () => ({ entry: name => `${directory}/${name}`, close: async () => {} }),
        // Only the second scan waits: the first one belongs to the listener that is already inside the folder.
        readdir: async () => { const listing = [...files.keys()]; if (scans++ > 0) await gates.listed.promise; return listing; },
        lstat: async target => {
            if (target === directory) return { isDirectory: () => true, isSymbolicLink: () => false };
            if (!files.has(path.basename(target))) throw code('missing', 'ENOENT');
            return { isSocket: () => true };
        },
        unlink: async target => { await gates.unlink.promise; files.delete(path.basename(target)); },
    };
    // What a listener does: unlink the old socket it can see, then bind the name.
    const listener = (name, pause) => async () => {
        if (files.has(name)) { await pause.before.promise; files.delete(name); }
        await pause.between.promise;
        files.set(name, 'live');
    };
    return { files, gates, operations, listener };
}

test('the cleanup and the bind of one listener hold the folder\'s lock together', async () => {
    const folder = memoryFolder('/folder', []);
    const events = [], hold = gate();
    const first = withSocketDirectory('/folder', async () => { events.push('first starts'); await hold.promise; events.push('first ends'); },
        { operations: folder.operations });
    const second = withSocketDirectory('/folder', async () => { events.push('second starts'); }, { operations: folder.operations });
    folder.gates.listed.open();
    await flush();
    assert.deepEqual(events, ['first starts'], 'the second listener does not scan or bind while the first holds the folder');
    hold.open();
    await Promise.all([first, second]);
    assert.deepEqual(events, ['first starts', 'first ends', 'second starts']);
});

test('a scan cannot remove a socket that another listener binds between the scan\'s listing and its unlink', async () => {
    // The Soul Gateway unlinks its same-boot stale socket and binds a new one while the git credential preparation scans.
    const folder = memoryFolder('/folder', ['soul-gateway.sock', 'git-credentials.sock']);
    const soul = { before: gate(), between: gate() }, git = { before: gate(), between: gate() };
    const options = { operations: folder.operations, log: () => {} };
    const soulBind = withSocketDirectory('/folder', folder.listener('soul-gateway.sock', soul), options);
    await flush();
    const gitBind = withSocketDirectory('/folder', folder.listener('git-credentials.sock', git), options);
    await flush();
    soul.before.open(); await flush();      // the Soul Gateway removes its old socket
    folder.gates.listed.open(); await flush(); // the scan, if it runs now, sees that name missing
    soul.between.open(); await flush();     // the Soul Gateway binds the new socket
    folder.gates.unlink.open();             // the scan's unlink, if it ran, would remove the new socket
    git.before.open(); git.between.open();
    await Promise.all([soulBind, gitBind]);
    assert.deepEqual([...folder.files].sort(), [['git-credentials.sock', 'live'], ['soul-gateway.sock', 'live']]);
});

test('two services bind in one folder at once with real sockets, and both sockets exist and answer afterwards', async t => {
    const root = await tempRoot(t);
    const { soul } = await robotFolders(root);
    const names = ['soul-gateway.sock', 'git-credentials.sock'];
    for (const name of names) {
        // Same-boot leftovers: the socket files of a process that exited without closing its servers.
        const child = spawnSync(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(path.join(soul, name))}, () => process.exit(0))`]);
        assert.equal(child.status, 0);
    }
    const servers = [];
    // The same unlink-then-bind sequence the two listeners use, with a turn of the event loop between the steps.
    const bind = name => async () => {
        const socketPath = path.join(soul, name);
        if (await fs.lstat(socketPath).then(() => true, () => false)) {
            await new Promise(resolve => setImmediate(resolve));
            await fs.unlink(socketPath);
        }
        await new Promise(resolve => setImmediate(resolve));
        const server = net.createServer(connection => connection.end(name));
        servers.push(server);
        await new Promise((resolve, reject) => server.once('error', reject).listen(socketPath, resolve));
    };
    t.after(() => Promise.all(servers.map(server => new Promise(resolve => server.close(resolve)))));
    const slow = { ...ghostOperations([]), lstat: async target => { await new Promise(resolve => setImmediate(resolve)); return fs.lstat(target); },
        readdir: async directory => { await new Promise(resolve => setImmediate(resolve)); return fs.readdir(directory); } };
    await Promise.all(names.map(name => withSocketDirectory(soul, bind(name), { operations: slow, log: () => {} })));
    assert.deepEqual((await fs.readdir(soul)).sort(), [...names].sort());
    for (const name of names) {
        assert.equal((await fs.lstat(path.join(soul, name))).isSocket(), true);
        const answer = await new Promise((resolve, reject) => {
            const client = net.connect(path.join(soul, name)); let text = '';
            client.on('data', chunk => { text += chunk; }).on('end', () => resolve(text)).on('error', reject);
        });
        assert.equal(answer, name);
    }
});

test('the Soul Gateway service clears the folder before the listener opens it, and a failure there stops the bind', async t => {
    const events = [];
    const adapter = () => ({ listen: async socketPath => { events.push(`listen ${socketPath}`); return true; }, close: async () => { events.push('close'); } });
    const service = createSoulGatewayService({ adapter, socketDirectory: async (directory, work) => { events.push(`prepare ${directory}`); return work(); } });
    t.after(() => service.close());
    await service.prepare('/robots/robot-a/run/soul');
    await service.prepare('/robots/robot-a/run/soul');
    assert.deepEqual(events, ['prepare /robots/robot-a/run/soul', `listen ${path.join('/robots/robot-a/run/soul', 'soul-gateway.sock')}`], 'once per folder, before the listener');
    const sentinel = new Error('sentinel');
    const failing = createSoulGatewayService({ adapter, socketDirectory: async () => { throw sentinel; } });
    events.length = 0;
    await assert.rejects(failing.prepare('/robots/robot-b/run/soul'), sentinel);
    assert.deepEqual(events, [], 'no listener was started');
});

test('the git credential sockets clear the folder before the listener opens it, and a failure there stops the bind', async t => {
    const root = await tempRoot(t);
    const soul = path.join(root, 'soul');
    await fs.mkdir(soul);
    const calls = [];
    const store = { read: async () => ({ readable: false }) };
    const sockets = createGitCredentialSockets({ store, log: () => {}, socketDirectory: async (directory, work) => { calls.push(directory); return work(); } });
    t.after(() => sockets.close());
    // Where the platform cannot bind through a directory descriptor the listener fails afterwards, which this test does not need.
    await sockets.prepare('robot-a', soul).catch(() => {});
    assert.deepEqual(calls, [soul]);
    const sentinel = new Error('sentinel');
    const failing = createGitCredentialSockets({ store, log: () => {}, socketDirectory: async () => { throw sentinel; } });
    const other = path.join(root, 'other');
    await fs.mkdir(other);
    await assert.rejects(failing.prepare('robot-a', other), sentinel);
    assert.deepEqual(await fs.readdir(other), [], 'no socket was created');
    assert.equal(failing.has('robot-a'), false);
});

test('the CSV Mail git listener only unlinks leftovers, because its folder is a mount point, and does so before it binds', async t => {
    const root = await tempRoot(t);
    const calls = [];
    const socketPath = path.join(root, 'git.sock');
    const server = await listenCsvMailGit(socketPath, async () => null, { socketDirectory: async (directory, work, options) => { calls.push({ directory, options }); return work(); } });
    t.after(() => server.close());
    assert.deepEqual(calls, [{ directory: root, options: { replace: false } }]);
    assert.equal((await fs.lstat(socketPath)).isSocket(), true);
    await new Promise(resolve => server.close(resolve));
    const sentinel = new Error('sentinel');
    await assert.rejects(listenCsvMailGit(socketPath, async () => null, { socketDirectory: async () => { throw sentinel; } }), sentinel);
    await assert.rejects(fs.lstat(socketPath), { code: 'ENOENT' });
});
