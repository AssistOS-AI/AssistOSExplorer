import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ToolCache, toolCacheInternals } from '../../roboWorkAgent/server/tool-cache.mjs';

// The uv release archive the fakes serve, and its digest, so the downloaded asset verifies.
const UV_ARCHIVE = Buffer.from('fake uv archive');
const UV_DIGEST = `sha256:${(await import('node:crypto')).createHash('sha256').update(UV_ARCHIVE).digest('hex')}`;

// The Antigravity CLI release archive the fakes serve, and its SHA-512 digest.
const KIRO_ARCHIVE = Buffer.from('fake kiro archive');
const KIRO_SHA256 = (await import('node:crypto')).createHash('sha256').update(KIRO_ARCHIVE).digest('hex');
const AGY_ARCHIVE = Buffer.from('fake agy archive');
const AGY_SHA512 = (await import('node:crypto')).createHash('sha512').update(AGY_ARCHIVE).digest('hex');

// Answers the tar extractions and the uv installation that Mistral Vibe and the Antigravity CLI perform.
async function fakeUvInstall(command, args, options, installs) {
    if (command.endsWith('/tar') && args.at(-1) === 'libexec/devin-telemetry') {
        installs.push('devin-cli');
        await writeExecutable(path.join(args[args.indexOf('-C') + 1], 'bin/devin'));
        return true;
    }
    if (command.endsWith('/tar') && args.at(-1) === 'kirocli/bin/kiro-cli') {
        installs.push('kiro-cli');
        await writeExecutable(path.join(args[args.indexOf('-C') + 1], 'kiro-cli'));
        return true;
    }
    if (command.endsWith('/tar') && args.at(-1) === 'antigravity') {
        installs.push('antigravity-cli');
        await writeExecutable(path.join(args[args.indexOf('-C') + 1], 'antigravity'));
        return true;
    }
    if (command.endsWith('/tar')) {
        await writeExecutable(path.join(args[args.indexOf('-C') + 1], 'uv'));
        return true;
    }
    if (command.endsWith('/uv') && args[0] === 'tool') {
        installs.push(args.at(-1));
        await writeExecutable(path.join(options.env.UV_TOOL_BIN_DIR, args.at(-1).split('==')[0] === 'mistral-vibe' ? 'vibe' : 'unknown'));
        return true;
    }
    return false;
}

// GitHub and PyPI release answers for the uv installer.
function fakeUvFetch(url, version = '1.2.3') {
    const value = String(url);
    if (value === 'https://static.devin.ai/cli/current/manifest.json') return { ok: true, json: async () => ({ version: '3000.17.16', platforms: {
        'x86_64-unknown-linux': { url: 'https://static.devin.ai/cli/3000.17.16/devin-3000.17.16-x86_64-unknown-linux.tar.gz', sha256: KIRO_SHA256 },
    } }) };
    if (value.startsWith('https://static.devin.ai/cli/') && value.endsWith('.tar.gz')) return { ok: true, arrayBuffer: async () => KIRO_ARCHIVE };
    if (value.endsWith('/latest/manifest.json')) return { ok: true, json: async () => ({ version: '3.10.2', packages: [{
        download: '3.10.2/kirocli-x86_64-linux.tar.gz', targetTriple: 'x86_64-unknown-linux-gnu', fileType: 'tarGz', sha256: KIRO_SHA256,
    }] }) };
    if (value.endsWith('/kirocli-x86_64-linux.tar.gz')) return { ok: true, arrayBuffer: async () => KIRO_ARCHIVE };
    if (value.includes('pypi.org/pypi/')) return { ok: true, json: async () => ({ info: { version } }) };
    if (value.includes('astral-sh/uv/releases/latest')) {
        return { ok: true, json: async () => ({ tag_name: '0.9.0', assets: [{ name: 'uv-x86_64-unknown-linux-gnu.tar.gz',
            browser_download_url: 'https://downloads.invalid/uv.tar.gz', digest: UV_DIGEST }] }) };
    }
    if (value === 'https://downloads.invalid/uv.tar.gz') return { ok: true, arrayBuffer: async () => UV_ARCHIVE };
    if (value.includes('antigravity-cli-auto-updater')) {
        return { ok: true, json: async () => ({ version: '1.5.15', sha512: AGY_SHA512,
            url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.15/linux-x64/cli_linux_x64.tar.gz' }) };
    }
    if (value.startsWith('https://storage.googleapis.com/antigravity-public/')) return { ok: true, arrayBuffer: async () => AGY_ARCHIVE };
    return null;
}

async function writeExecutable(filePath) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await fs.chmod(filePath, 0o755);
}

// Builds what a service leaves on disk: per-agent generations with current.json and
// stamp.json, plus the shell selection whose bin symlinks point at those generations.
async function writePreparedShell(cacheRoot, versions = { codex: '1.0.0', opencode: '2.4.1', pi: '1.0.0', omp: '1.0.0', claude: '1.0.0', vibe: '1.0.0', agy: '1.0.0', kiro: '3.10.2', devin: '3000.17.16' }, tag = 'a') {
    const schema = toolCacheInternals.CACHE_SCHEMA;
    const generation = path.join(cacheRoot, 'shell-generations', `g-${tag}`);
    await fs.mkdir(path.join(generation, 'bin'), { recursive: true });
    await fs.mkdir(path.join(cacheRoot, 'shell-selections'), { recursive: true });
    for (const [name, definition] of Object.entries(toolCacheInternals.CODING_AGENT_PACKAGES)) {
        const id = (tag + name).padEnd(64, '0').replace(/[^0-9a-f]/g, 'f');
        const directory = path.join(cacheRoot, name, 'generations', id);
        const binary = path.join(directory, 'bin', definition.executable);
        await writeExecutable(binary);
        for (const alias of definition.aliases || []) {
            await fs.symlink(definition.executable, path.join(directory, 'bin', alias));
            await fs.symlink(path.relative(path.join(generation, 'bin'), path.join(directory, 'bin', alias)), path.join(generation, 'bin', alias));
        }
        for (const companion of definition.companions || []) {
            const companionBinary = path.join(directory, 'bin', companion.executable);
            await writeExecutable(companionBinary);
            await fs.symlink(path.relative(path.join(generation, 'bin'), companionBinary), path.join(generation, 'bin', companion.executable));
        }
        const stamp = { schema, name, generation: id, versions: { [name]: versions[name] },
            ...(['opencode', 'kiro', 'devin'].includes(name) ? { identity: { package: name === 'kiro' ? 'kiro-cli' : name === 'devin' ? 'devin-cli' : '@opencode/cli' } } : {}) };
        await fs.writeFile(path.join(directory, 'stamp.json'), JSON.stringify(stamp));
        await fs.writeFile(path.join(cacheRoot, name, 'current.json'), JSON.stringify(stamp));
        await fs.symlink(path.relative(path.join(generation, 'bin'), binary), path.join(generation, 'bin', name));
    }
    const selection = path.join(cacheRoot, 'shell-selections', 'shell');
    await fs.rm(selection, { force: true });
    await fs.symlink(path.relative(path.dirname(selection), generation), selection);
}

test('startup warms every tool and concurrent requests reuse the same installations', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roboteam-startup-cache-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const installs = [];
    const cache = new ToolCache({
        root, arch: 'x64', log: () => {},
        execFileImpl: async (command, args, options) => {
            if (command.endsWith('/devin') && args[0] === '--version') return { stdout: 'devin 3000.17.16' };
            if (command.endsWith('/kiro-cli') && args[0] === '--version') return { stdout: 'kiro-cli 3.10.2' };
            if (await fakeUvInstall(command, args, options, installs)) return { stdout: '', stderr: '' };
            if (args[0] === 'view') return { stdout: args.includes('@opencode/cli@latest') ? '"2.4.1"' : '"1.2.3"' };
            if (args[0] === 'install') {
                const prefix = args[args.indexOf('--prefix') + 1];
                const packages = Object.values(toolCacheInternals.CODING_AGENT_PACKAGES)
                    .flatMap(value => [value, ...(value.companions || [])]);
                for (const specification of args.slice(args.indexOf('--prefix') + 2)) {
                    installs.push(specification);
                    const definition = packages.find(value => specification.startsWith(`${value.packageName}@`));
                    await writeExecutable(path.join(prefix, 'bin', definition.executable));
                }
            } else if (args[0] === 'run' && args.includes('/usr/local/bin/npm')) {
                installs.push(args.at(-1));
                const prefix = args[args.indexOf('-v') + 1].slice(0, -':/install'.length);
                const executable = args.at(-1).startsWith('@playwright/mcp@') ? 'playwright-mcp' : 'supergateway';
                await writeExecutable(path.join(prefix, 'node_modules', '.bin', executable));
            }
            return { stdout: '', stderr: '' };
        },
        fetchImpl: async url => fakeUvFetch(url) || (String(url).includes('/releases/latest') ? {
            ok: true,
            json: async () => ({ tag_name: 'v1.2.3', assets: [{
                name: 'computer-use-linux-x86_64-unknown-linux-gnu',
                browser_download_url: 'https://downloads.invalid/computer-use-linux',
            }] }),
        } : { ok: true, arrayBuffer: async () => Buffer.from('#!/bin/sh\nexit 0\n') }),
    });
    const [results, desktop, browser, shell] = await Promise.all([
        cache.warmup(), cache.prepareMode('desktop'), cache.prepareMode('browser'), cache.prepareShellTools(),
    ]);
    assert.ok(results.every(result => result.status === 'fulfilled'));
    assert.equal(results[0].value, shell);
    assert.equal(results[1].value, desktop);
    assert.equal(results[2].value, browser);
    assert.deepEqual(installs.sort(), [
        '@anthropic-ai/claude-code@1.2.3', '@earendil-works/pi-coding-agent@1.2.3', '@oh-my-pi/pi-coding-agent@1.2.3',
        '@openai/codex@1.2.3', '@opencode/cli@2.4.1', '@playwright/mcp@1.2.3', 'antigravity-cli', 'bun@1.2.3', 'devin-cli', 'kiro-cli', 'mistral-vibe==1.2.3', 'supergateway@1.2.3',
    ]);
    await fs.access(path.join(desktop.path, 'computer-use-linux'));
    for (const name of ['codex', 'opencode', 'pi', 'omp', 'bun', 'claude', 'vibe', 'agy', 'kiro', 'devin']) await fs.access(path.join(shell.binPath, name));
    await cache.warmup();
    assert.equal(installs.length, 12);
});

test('startup failure leaves other families available and failed preparation can retry', async () => {
    const messages = [];
    const cache = new ToolCache({ log: message => messages.push(message) });
    let attempts = 0;
    cache.prepareShellTools = async () => ({ agents: {} });
    cache._prepareDesktop = async () => ({ path: '/cache/desktop' });
    cache._prepareBrowser = async () => {
        if (++attempts === 1) throw new Error('registry unavailable');
        return { path: '/cache/browser' };
    };
    const results = await cache.warmup();
    assert.deepEqual(results.map(result => result.status), ['fulfilled', 'fulfilled', 'rejected']);
    assert.ok(messages.some(message => message.includes('startup browser preparation failed: registry unavailable')));
    assert.deepEqual(await cache.prepareMode('desktop'), { path: '/cache/desktop' });
    assert.deepEqual(await cache.prepareMode('browser'), { path: '/cache/browser' });
    assert.equal(attempts, 2);
});

test('prepares coding agents once and reuses persistent generations', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roboteam-tool-cache-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const calls = [];
    const execFileImpl = async (command, args, options) => {
        calls.push([command, ...args]);
        if (args[0] === 'view' || args[0] === 'install' || args[0] === '--version') {
            assert.equal(options.env.NODE_OPTIONS, undefined);
        }
        if (args[0] === 'view') return { stdout: '"9.8.7"\n', stderr: '' };
        if (args[0] === 'install') {
            const prefix = args[args.indexOf('--prefix') + 1];
            const packageSpec = args.at(-1);
            assert.ok(args.includes('--global'));
            const executable = packageSpec.startsWith('@openai/codex@')
                ? 'codex'
                : packageSpec.startsWith('@opencode/cli@') ? 'opencode' : 'pi';
            await writeExecutable(path.join(prefix, 'bin', executable));
        }
        return { stdout: '', stderr: '' };
    };
    const cache = new ToolCache({ root, execFileImpl, processEnv: { PATH: '/bin', NODE_OPTIONS: '--preserve-symlinks-main' }, log: () => {} });

    const [first, simultaneous] = await Promise.all([cache.prepareCodex(), cache.prepareCodingAgent('codex')]);
    assert.equal(first.path, simultaneous.path);
    assert.equal(first.versions.codex, '9.8.7');
    assert.equal(calls.filter((call) => call[1] === 'view').length, 1);
    assert.equal(calls.filter((call) => call[1] === 'install').length, 1);

    const offline = new ToolCache({
        root,
        execFileImpl: async () => { throw new Error('offline'); },
        log: () => {},
    });
    const fallback = await offline.prepareCodex();
    assert.equal(fallback.path, first.path);
    assert.equal(fallback.fallback, true);

    const agents = await cache.prepareCodingAgents(['opencode', 'pi']);
    assert.equal(agents.opencode.versions.opencode, '9.8.7');
    assert.equal(agents.pi.versions.pi, '9.8.7');
    assert.equal(await fs.access(path.join(agents.opencode.binPath, 'opencode')).then(() => true), true);
    assert.equal(await fs.access(path.join(agents.pi.binPath, 'pi')).then(() => true), true);
    assert.throws(() => cache.prepareCodingAgent('unknown'), /unsupported coding agent/);
});

test('retries a fallback preparation after the fallback delay and rechecks for a session after its shorter age', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roboteam-tool-cache-retry-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    let clock = 0;
    let online = true;
    let views = 0;
    const execFileImpl = async (command, args) => {
        if (args[0] === 'view') {
            views += 1;
            if (!online) throw new Error('registry unreachable');
            return { stdout: '"1.0.0"\n', stderr: '' };
        }
        if (args[0] === 'install') await writeExecutable(path.join(args[args.indexOf('--prefix') + 1], 'bin', 'codex'));
        return { stdout: '', stderr: '' };
    };
    const cache = new ToolCache({ root, execFileImpl, now: () => clock, refreshIntervalMs: 6 * 60 * 60 * 1000,
        fallbackRetryMs: 5 * 60 * 1000, log: () => {} });
    assert.equal((await cache.prepareCodex()).fallback, undefined);
    assert.equal(views, 1);

    // A fresh result is reused for the refresh interval, unless a session asks for a recheck after a shorter age.
    clock = 60 * 1000;
    await cache.prepareCodex();
    assert.equal(views, 1);
    await cache.prepareCodingAgent('codex', { maxAgeMs: 30 * 1000 });
    assert.equal(views, 2);

    // An unreachable registry gives the last generation, and the lookup is retried after the fallback delay.
    online = false;
    clock = 7 * 60 * 60 * 1000;
    assert.equal((await cache.prepareCodex()).fallback, true);
    assert.equal(views, 3);
    clock += 60 * 1000;
    await cache.prepareCodex();
    assert.equal(views, 3);
    online = true;
    clock += 5 * 60 * 1000;
    assert.equal((await cache.prepareCodex()).fallback, undefined);
    assert.equal(views, 4);
});

test('removes Ploinky symlink options only from managed tool processes', () => {
    const source = { PATH: '/usr/local/bin:/usr/bin', LANG: 'C.UTF-8', NODE_OPTIONS: '--preserve-symlinks --preserve-symlinks-main', KEEP: 'yes' };
    const sanitized = toolCacheInternals.toolProcessEnv(source);
    // Only the listed variables reach a managed tool process.
    assert.deepEqual(sanitized, { PATH: source.PATH, LANG: 'C.UTF-8' });
    assert.equal(source.NODE_OPTIONS, '--preserve-symlinks --preserve-symlinks-main');
});

test('prepares desktop npm and binary tools outside the image', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roboteam-desktop-cache-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const payload = Buffer.from('#!/bin/sh\nexit 0\n');
    const podmanRuns = [];
    const execFileImpl = async (_command, args) => {
        if (args[0] === 'view') return { stdout: '"7.6.5"\n', stderr: '' };
        if (args[0] === 'run') podmanRuns.push(args);
        if (args[0] === 'run' && args.includes('/usr/local/bin/npm')) {
            const volume = args[args.indexOf('-v') + 1].split(':')[0];
            await writeExecutable(path.join(volume, 'node_modules', '.bin', 'supergateway'));
        }
        return { stdout: '', stderr: '' };
    };
    const fetchImpl = async (url) => {
        if (String(url).includes('/releases/latest')) {
            return {
                ok: true,
                json: async () => ({
                    tag_name: 'v6.5.4',
                    assets: [{
                        name: 'computer-use-linux-x86_64-unknown-linux-gnu',
                        browser_download_url: 'https://downloads.invalid/computer-use-linux',
                    }],
                }),
            };
        }
        return { ok: true, arrayBuffer: async () => payload };
    };
    const cache = new ToolCache({ root, execFileImpl, fetchImpl, arch: 'x64', log: () => {} });

    const desktop = await cache.prepareMode('desktop');
    assert.deepEqual(desktop.versions, { supergateway: '7.6.5', computerUseLinux: '6.5.4' });
    assert.ok(podmanRuns.length >= 3);
    assert.ok(podmanRuns.every((args) => args.includes('--ipc') && args[args.indexOf('--ipc') + 1] === 'none'));
    assert.equal(await fs.readFile(path.join(desktop.path, 'computer-use-linux'), 'utf8'), payload.toString());
    assert.equal(await fs.readFile(path.join(desktop.path, 'stamp.json'), 'utf8').then((value) => JSON.parse(value).schema), 'roboteam-tool-cache-v1');
});

// ---- Operator version pins (ROBOTEAM_{CODEX,OPENCODE,PI}_VERSION) ----

const PIN = '0.160.0';
const OTHER = '0.160.1';
const RUNTIME = process.versions.node;
const CODEX = '@openai/codex';

async function tempRoot(t, prefix = 'roboteam-pin-') {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    return root;
}

// Fake npm/CLI. `latest` is what `npm view` answers; the options make installs or `--version` probes fail.
function fakeExec({ latest = OTHER, failInstall = false, failProbe = false, calls = [] } = {}) {
    const execFileImpl = async (command, args) => {
        calls.push([command, ...args]);
        if (args[0] === 'view') return { stdout: JSON.stringify(latest), stderr: '' };
        if (args[0] === 'install') {
            if (failInstall) throw new Error('registry install failed');
            const prefix = args[args.indexOf('--prefix') + 1];
            const spec = args.at(-1);
            const executable = spec.startsWith(`${CODEX}@`) ? 'codex' : spec.startsWith('@opencode/cli@') ? 'opencode' : 'pi';
            await writeExecutable(path.join(prefix, 'bin', executable));
        }
        if (args[0] === '--version' && failProbe) throw new Error('probe failed');
        return { stdout: '', stderr: '' };
    };
    return { execFileImpl, calls };
}

const views = (calls, packageName = CODEX) => calls.filter(call => call[1] === 'view' && call[2] === `${packageName}@latest`);
const installs = (calls) => calls.filter(call => call[1] === 'install');
const makeCache = (root, env, exec, extra = {}) => new ToolCache({ root, processEnv: { PATH: '/bin', ...env }, execFileImpl: exec.execFileImpl, log: () => {}, ...extra });
const identityOf = (version, runtime = RUNTIME) => ({ package: CODEX, version, runtime });
const generationOf = (version, runtime = RUNTIME) => toolCacheInternals.generationName(identityOf(version, runtime));

// Writes a stamped, executable codex generation and a current.json pointing at it, by hand.
async function seedGeneration(root, { version, runtime = RUNTIME, descriptorVersion = version, stampVersion = version, stamp = true, point = true }) {
    const generation = generationOf(version, runtime);
    const directory = path.join(root, 'codex', 'generations', generation);
    await writeExecutable(path.join(directory, 'bin', 'codex'));
    if (stamp) {
        await fs.writeFile(path.join(directory, 'stamp.json'), JSON.stringify({
            schema: toolCacheInternals.CACHE_SCHEMA, name: 'codex', generation, identity: identityOf(stampVersion, runtime), versions: { codex: stampVersion },
        }));
    }
    if (point) {
        await fs.writeFile(path.join(root, 'codex', 'current.json'), JSON.stringify({
            schema: toolCacheInternals.CACHE_SCHEMA, name: 'codex', generation, versions: { codex: descriptorVersion },
        }));
    }
    return directory;
}

test('T5 pin parsing: empty means unpinned, exact versions are accepted, everything else throws in the constructor', () => {
    const exec = fakeExec();
    const unpinned = [{}, { ROBOTEAM_CODEX_VERSION: '' }, { ROBOTEAM_CODEX_VERSION: undefined }];
    for (const env of unpinned) {
        assert.deepEqual(makeCache('/tmp/unused-pin-root', env, exec).versionPins, {});
        assert.deepEqual({ ...toolCacheInternals.codingAgentVersionPins(env) }, {});
    }
    for (const value of [PIN, '0.0.0', '999999.0.0', '1.2.3-rc.1', '1.2.3-beta-2', '1.2.3-0', '1.2.3-rc.0', '1.2.3-0a', '1.2.3--', '10.20.30']) {
        assert.equal(makeCache('/tmp/unused-pin-root', { ROBOTEAM_CODEX_VERSION: value }, exec).versionPins.codex, value);
    }
    const bad = ['latest', '^0.160.0', '~0.160.0', '0.160', '0', 'v0.160.0', ' 0.160.0', '0.160.0 ', '0.160.0\n', '0.160.0;x', '0.160.0+build',
        '１.160.0', '０.160.0', '0.160.0-', '0.160.00', '00.160.0', '01.2.3', '1.2.3-', '1.2.3-a..b', '1.2.3-a.', '1.2.3-.a', '1.2.3-01', '1.2.3-rc.01', '1.2.3-rc_1', '>=0.160.0', '0.160.x', '1.2.3-' + 'a'.repeat(60), 'a'.repeat(200)];
    for (const variable of ['ROBOTEAM_CODEX_VERSION', 'ROBOTEAM_OPENCODE_VERSION', 'ROBOTEAM_PI_VERSION', 'ROBOTEAM_CLAUDE_VERSION']) {
        for (const value of bad) {
            assert.throws(() => makeCache('/tmp/unused-pin-root', { [variable]: value }, exec), { name: 'TypeError', message: `invalid ${variable}` }, `${variable}=${JSON.stringify(value)}`);
        }
    }
    assert.throws(() => makeCache('/tmp/unused-pin-root', { ROBOTEAM_CODEX_VERSION: PIN }, exec, { versionPins: { codex: 'latest' } }), /invalid ROBOTEAM_CODEX_VERSION/);
    assert.throws(() => makeCache('/tmp/unused-pin-root', {}, exec, { versionPins: { codex: PIN, gemini: PIN } }), { name: 'TypeError', message: 'unknown version pin: gemini' });
    assert.equal(makeCache('/tmp/unused-pin-root', {}, exec, { versionPins: { claude: PIN } }).versionPins.claude, PIN);
    assert.equal(makeCache('/tmp/unused-pin-root', {}, exec, { versionPins: { pi: '2.0.0' } }).versionPins.pi, '2.0.0');
    assert.ok(Object.isFrozen(toolCacheInternals.codingAgentVersionPins({ ROBOTEAM_CODEX_VERSION: PIN })));
});

test('T5 a bad pin fails before any tool preparation runs', async (t) => {
    const root = await tempRoot(t);
    const exec = fakeExec();
    assert.throws(() => makeCache(root, { ROBOTEAM_PI_VERSION: 'latest' }, exec), /invalid ROBOTEAM_PI_VERSION/);
    assert.equal(exec.calls.length, 0);
    await assert.rejects(fs.access(path.join(root, 'codex')), { code: 'ENOENT' });
});

test('T1/T2 a pinned coding agent skips npm view, installs the exact version and keeps the generation identity', async (t) => {
    const root = await tempRoot(t);
    const exec = fakeExec({ latest: OTHER });
    const cache = makeCache(root, { ROBOTEAM_CODEX_VERSION: PIN }, exec);
    const result = await cache.prepareCodingAgent('codex');
    assert.equal(views(exec.calls).length, 0);
    assert.equal(installs(exec.calls).length, 1);
    assert.equal(installs(exec.calls)[0].at(-1), `${CODEX}@${PIN}`);
    assert.deepEqual(result.versions, { codex: PIN });
    assert.equal(result.path, path.join(root, 'codex', 'generations', generationOf(PIN)));
    const stamp = JSON.parse(await fs.readFile(path.join(result.path, 'stamp.json'), 'utf8'));
    assert.deepEqual(stamp.identity, identityOf(PIN));
    assert.deepEqual(stamp.versions, { codex: PIN });
    const current = JSON.parse(await fs.readFile(path.join(root, 'codex', 'current.json'), 'utf8'));
    assert.deepEqual(current, { schema: toolCacheInternals.CACHE_SCHEMA, name: 'codex', generation: generationOf(PIN), versions: { codex: PIN } });
    // The identity hashes exactly as in the accepted qualification run (Node 24.18.1).
    assert.equal(toolCacheInternals.generationName({ package: CODEX, version: PIN, runtime: '24.18.1' }).slice(0, 12), '4766a1b2276f');
});

test('T1 a pin affects only its own coding agent', async (t) => {
    const root = await tempRoot(t);
    const exec = fakeExec({ latest: '5.4.3' });
    const cache = makeCache(root, { ROBOTEAM_OPENCODE_VERSION: '2.4.1' }, exec);
    const agents = await cache.prepareCodingAgents(['codex', 'opencode', 'pi']);
    assert.equal(agents.opencode.versions.opencode, '2.4.1');
    assert.equal(agents.codex.versions.codex, '5.4.3');
    assert.equal(agents.pi.versions.pi, '5.4.3');
    assert.equal(views(exec.calls, '@opencode/cli').length, 0);
    assert.equal(views(exec.calls).length, 1);
    assert.equal(views(exec.calls, '@earendil-works/pi-coding-agent').length, 1);
});

test('T3 unpinned and empty-pin behaviour is unchanged: one view lookup, newest version installed, same identity', async (t) => {
    const root = await tempRoot(t);
    const exec = fakeExec({ latest: OTHER });
    const cache = makeCache(root, { ROBOTEAM_CODEX_VERSION: '' }, exec);
    const [first, second] = await Promise.all([cache.prepareCodex(), cache.prepareCodingAgent('codex')]);
    assert.equal(first.path, second.path);
    assert.equal(views(exec.calls).length, 1);
    assert.equal(first.versions.codex, OTHER);
    assert.equal(installs(exec.calls)[0].at(-1), `${CODEX}@${OTHER}`);
    assert.equal(first.path, path.join(root, 'codex', 'generations', generationOf(OTHER)));
});

test('a pin and the same version resolved from upstream yield the identical generation', async (t) => {
    const root = await tempRoot(t);
    const viaLatest = await makeCache(root, {}, fakeExec({ latest: PIN })).prepareCodex();
    const exec = fakeExec({ latest: OTHER });
    const viaPin = await makeCache(root, { ROBOTEAM_CODEX_VERSION: PIN }, exec).prepareCodex();
    assert.equal(viaPin.path, viaLatest.path);
    assert.equal(installs(exec.calls).length, 0);
});

test('T4 pinned install failure enters the fallback and reuses a stamped generation of the same version', async (t) => {
    const root = await tempRoot(t);
    const ok = await makeCache(root, { ROBOTEAM_CODEX_VERSION: PIN }, fakeExec()).prepareCodex();
    // Same-version generation exists, but it cannot pass validation now and the reinstall fails: the fallback path is taken.
    const messages = [];
    const exec = fakeExec({ failInstall: true, failProbe: true });
    const cache = makeCache(root, { ROBOTEAM_CODEX_VERSION: PIN }, exec, { log: message => messages.push(message) });
    const result = await cache.prepareCodex();
    assert.equal(installs(exec.calls).length, 1, 'the normal path was attempted and failed before falling back');
    assert.equal(result.fallback, true);
    assert.equal(result.path, ok.path);
    assert.deepEqual(result.versions, { codex: PIN });
    assert.ok(messages.some(message => message.includes('update unavailable (registry install failed)')));
    assert.equal(views(exec.calls).length, 0);
});

test('T4 pinned fallback may reuse a same-version generation built under another runtime', async (t) => {
    const root = await tempRoot(t);
    const directory = await seedGeneration(root, { version: PIN, runtime: '0.0.1-other-runtime' });
    const exec = fakeExec({ failInstall: true });
    const result = await makeCache(root, { ROBOTEAM_CODEX_VERSION: PIN }, exec).prepareCodex();
    assert.equal(installs(exec.calls).length, 1);
    assert.equal(result.fallback, true);
    assert.equal(result.path, directory);
    assert.notEqual(path.basename(directory), generationOf(PIN));
});

test('T4 pinned fallback rejects a cache that only holds a different version', async (t) => {
    const root = await tempRoot(t);
    await makeCache(root, {}, fakeExec({ latest: OTHER })).prepareCodex();
    const exec = fakeExec({ failInstall: true });
    const cache = makeCache(root, { ROBOTEAM_CODEX_VERSION: PIN }, exec);
    await assert.rejects(cache.prepareCodex(), /could not prepare codex tools: registry install failed; no valid fallback cache: cached generation is not the pinned codex version 0\.160\.0/);
    assert.equal(views(exec.calls).length, 0);
    // The same cache still serves an unpinned instance: only the pin removes the cross-version fallback.
    const offline = await makeCache(root, {}, { execFileImpl: async () => { throw new Error('offline'); } }).prepareCodex();
    assert.equal(offline.fallback, true);
    assert.deepEqual(offline.versions, { codex: OTHER });
});

test('T4 pinned fallback refuses mismatched descriptors, mismatched stamps, missing stamps and malformed current.json', async (t) => {
    const cases = {
        'descriptor names another version': { version: PIN, descriptorVersion: OTHER },
        'stamp names another version': { version: PIN, stampVersion: OTHER },
        'generation has no stamp': { version: PIN, stamp: false },
    };
    for (const [label, seed] of Object.entries(cases)) {
        const root = await tempRoot(t);
        await seedGeneration(root, seed);
        const exec = fakeExec({ failInstall: true, failProbe: true });
        await assert.rejects(makeCache(root, { ROBOTEAM_CODEX_VERSION: PIN }, exec).prepareCodex(), /no valid fallback cache/, label);
    }
    const root = await tempRoot(t);
    await seedGeneration(root, { version: PIN });
    await fs.writeFile(path.join(root, 'codex', 'current.json'), '{not json');
    await assert.rejects(makeCache(root, { ROBOTEAM_CODEX_VERSION: PIN }, fakeExec({ failInstall: true, failProbe: true })).prepareCodex(), /no valid fallback cache/);
});

test('pinned fallback does not weaken the unpinned stamped-generation fallback', async (t) => {
    const root = await tempRoot(t);
    const directory = await seedGeneration(root, { version: OTHER });
    const result = await makeCache(root, {}, { execFileImpl: async () => { throw new Error('offline'); } }).prepareCodex();
    assert.equal(result.fallback, true);
    assert.equal(result.path, directory);
    const unstamped = await tempRoot(t);
    await seedGeneration(unstamped, { version: OTHER, stamp: false });
    await assert.rejects(makeCache(unstamped, {}, { execFileImpl: async () => { throw new Error('offline'); } }).prepareCodex(), /no valid fallback cache/);
});

test('orphan pin: a version that cannot be installed errors clearly and creates no generation of another version', async (t) => {
    const root = await tempRoot(t);
    const exec = fakeExec({ latest: OTHER, failInstall: true });
    const cache = makeCache(root, { ROBOTEAM_CODEX_VERSION: '0.0.0-doesnotexist' }, exec);
    await assert.rejects(cache.prepareCodex(), /could not prepare codex tools: registry install failed; no valid fallback cache/);
    assert.equal(views(exec.calls).length, 0);
    assert.deepEqual(await fs.readdir(path.join(root, 'codex', 'generations')), []);
    await assert.rejects(fs.access(path.join(root, 'codex', 'current.json')), { code: 'ENOENT' });
});

test('T6 separate instances with the same pin on one root agree and install once', async (t) => {
    const root = await tempRoot(t);
    const exec = fakeExec();
    const env = { ROBOTEAM_CODEX_VERSION: PIN };
    const first = await makeCache(root, env, exec).prepareCodex();
    const second = await makeCache(root, env, exec).prepareCodex();
    assert.equal(second.path, first.path);
    assert.equal(installs(exec.calls).length, 1);
    assert.equal(views(exec.calls).length, 0);
});

test('concurrent pinned preparation from two instances converges on one valid generation', async (t) => {
    const root = await tempRoot(t);
    const exec = fakeExec();
    const env = { ROBOTEAM_CODEX_VERSION: PIN };
    const [a, b] = await Promise.all([makeCache(root, env, exec).prepareCodex(), makeCache(root, env, exec).prepareCodex()]);
    assert.equal(a.path, b.path);
    assert.equal(a.path, path.join(root, 'codex', 'generations', generationOf(PIN)));
    assert.ok(installs(exec.calls).length >= 1 && installs(exec.calls).length <= 2);
    assert.equal(views(exec.calls).length, 0);
    assert.deepEqual(await fs.readdir(path.join(root, 'codex', 'generations')), [generationOf(PIN)]);
    const current = JSON.parse(await fs.readFile(path.join(root, 'codex', 'current.json'), 'utf8'));
    assert.deepEqual(current.versions, { codex: PIN });
});

test('T7 shell selection for a pinned codex resolves into the pinned generation', async (t) => {
    const root = await tempRoot(t);
    const exec = fakeExec({ latest: OTHER });
    const env = { ROBOTEAM_CODEX_VERSION: PIN };
    const shell = await makeCache(root, env, exec).prepareShellTools(['codex']);
    const real = await fs.realpath(path.join(shell.binPath, 'codex'));
    const generations = await fs.realpath(path.join(root, 'codex', 'generations', generationOf(PIN)));
    assert.ok(real.startsWith(generations + path.sep), `${real} is under ${generations}`);
    assert.equal(shell.agents.codex.versions.codex, PIN);
    assert.equal(views(exec.calls).length, 0);
    // A second, separate instance (a robot CLI start) selects the same launcher and installs nothing more.
    const again = await makeCache(root, env, exec).prepareShellTools(['codex']);
    assert.equal(await fs.realpath(path.join(again.binPath, 'codex')), real);
    assert.equal(again.path, shell.path);
    assert.equal(installs(exec.calls).length, 1);
});

test('idempotency: repeated warm-ups and shell selections from separate instances give one install and one generation', async (t) => {
    const root = await tempRoot(t);
    const exec = fakeExec({ latest: '5.4.3' });
    const env = { ROBOTEAM_CODEX_VERSION: PIN };
    const caches = [makeCache(root, env, exec), makeCache(root, env, exec)];
    for (const cache of caches) { await cache.prepareShellTools(['codex']); await cache.prepareShellTools(['codex']); }
    assert.equal(installs(exec.calls).filter(call => call.at(-1).startsWith(`${CODEX}@`)).length, 1);
    assert.deepEqual(await fs.readdir(path.join(root, 'codex', 'generations')), [generationOf(PIN)]);
});

test('peekShellTools reuses a consistent prepared shell and rejects pin or selection mismatches without network', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roboteam-peek-cache-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const calls = [];
    const make = (versionPins = {}) => new ToolCache({ root, log: () => {}, versionPins,
        execFileImpl: async (...call) => { calls.push(call); return { stdout: '"9.9.9"' }; } });
    await writePreparedShell(root);
    const peeked = await make().peekShellTools();
    assert.ok(peeked);
    for (const [name, agent] of Object.entries(peeked.agents)) {
        const id = (`a${name}`).padEnd(64, '0').replace(/[^0-9a-f]/g, 'f');
        const directory = path.join(root, name, 'generations', id);
        assert.deepEqual(agent, { path: directory, binPath: path.join(directory, 'bin'), versions: { [name]: name === 'opencode' ? '2.4.1' : name === 'kiro' ? '3.10.2' : name === 'devin' ? '3000.17.16' : '1.0.0' } }, name);
    }
    assert.equal(peeked.binPath, path.join(root, 'shell-selections', 'shell', 'bin'));
    assert.ok(await make({ codex: '1.0.0' }).peekShellTools(), 'matching pin reuses');
    assert.equal(await make({ codex: '2.0.0' }).peekShellTools(), null, 'pin mismatch');

    // current.json advanced (e.g. by prepareCodingAgents([agent])) without relinking the selection.
    const stale = JSON.parse(await fs.readFile(path.join(root, 'pi', 'current.json'), 'utf8'));
    const newer = 'b'.repeat(64);
    const newerDir = path.join(root, 'pi', 'generations', newer);
    await writeExecutable(path.join(newerDir, 'bin', 'pi'));
    const stamp = { ...stale, generation: newer, versions: { pi: '2.0.0' } };
    await fs.writeFile(path.join(newerDir, 'stamp.json'), JSON.stringify(stamp));
    await fs.writeFile(path.join(root, 'pi', 'current.json'), JSON.stringify(stamp));
    assert.equal(await make().peekShellTools(), null, 'current.json ahead of a stale selection');
    assert.equal(await make({ pi: '2.0.0' }).peekShellTools(), null, 'pinned version not what the selection resolves to');

    await writePreparedShell(root, { codex: '1.0.0', opencode: '2.4.1', pi: '2.0.0', omp: '1.0.0', claude: '1.0.0', vibe: '1.0.0', agy: '1.0.0', kiro: '3.10.2', devin: '3000.17.16' }, 'c');
    assert.ok(await make({ pi: '2.0.0' }).peekShellTools(), 'relinked selection is consistent again');
    await fs.rm(path.join(root, 'codex', 'current.json'));
    assert.equal(await make().peekShellTools(), null, 'missing descriptor');
    assert.deepEqual(calls, []);
});

test('Mistral Vibe is installed by uv at its final generation path, under a lock, with its managed Python', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roboteam-vibe-cache-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const installs = [];
    const calls = [];
    let failInstall = false;
    const make = (options = {}) => new ToolCache({ root, arch: 'x64', log: () => {}, ...options,
        execFileImpl: async (command, args, execOptions) => {
            calls.push({ command, args, env: execOptions?.env });
            if (failInstall && command.endsWith('/uv')) throw new Error('uv failed');
            if (await fakeUvInstall(command, args, execOptions, installs)) return { stdout: '', stderr: '' };
            return { stdout: 'vibe 3.1.3', stderr: '' };
        },
        fetchImpl: async (url) => fakeUvFetch(url, '3.1.3') || { ok: false, status: 404 } });
    const vibe = await make().prepareCodingAgent('vibe');
    assert.deepEqual(vibe.versions, { vibe: '3.1.3', uv: '0.9.0' });
    assert.equal(vibe.binPath, path.join(vibe.path, 'bin'));
    assert.equal(path.dirname(vibe.path), path.join(root, 'vibe', 'generations'), 'installed where it is used, not renamed from staging');
    const install = calls.find(call => call.command.endsWith('/uv'));
    assert.deepEqual(install.args, ['tool', 'install', '--no-config', '--python', '3.12', 'mistral-vibe==3.1.3']);
    assert.equal(install.command, path.join(vibe.path, '.uv', 'uv'));
    assert.equal(install.env.UV_TOOL_DIR, path.join(vibe.path, 'tools'));
    assert.equal(install.env.UV_TOOL_BIN_DIR, path.join(vibe.path, 'bin'));
    assert.equal(install.env.UV_PYTHON_INSTALL_DIR, path.join(vibe.path, 'python'));
    assert.equal(install.env.UV_PYTHON_PREFERENCE, 'only-managed');
    assert.equal(await fs.stat(path.join(vibe.path, '.uv')).catch(() => null), null, 'uv and its cache are removed');
    assert.equal(await fs.stat(`${vibe.path}.lock`).catch(() => null), null, 'the lock is released');
    const stamp = JSON.parse(await fs.readFile(path.join(vibe.path, 'stamp.json'), 'utf8'));
    assert.deepEqual(stamp.identity, { package: 'mistral-vibe', version: '3.1.3', installer: 'uv', uv: '0.9.0', python: '3.12', arch: 'x64' });
    assert.equal(installs.length, 1);
    assert.equal((await make().prepareCodingAgent('vibe')).path, vibe.path);
    assert.equal(installs.length, 1, 'a stamped generation is reused');

    // An operator pin selects another generation; a failed installation leaves nothing behind and falls back.
    failInstall = true;
    const pinned = await make({ versionPins: { vibe: '3.0.0' } }).prepareCodingAgent('vibe').catch(error => error);
    assert.match(pinned.message, /could not prepare vibe tools: uv failed; no valid fallback cache: cached generation is not the pinned vibe version 3\.0\.0/u);
    assert.deepEqual((await fs.readdir(path.join(root, 'vibe', 'generations'))).sort(), [path.basename(vibe.path)]);
    const fallback = await make().prepareCodingAgent('vibe');
    assert.equal(fallback.path, vibe.path);

    // A generation another process is installing is not touched while its lock is fresh.
    failInstall = false;
    const busy = make({ versionPins: { vibe: '3.0.1' } });
    await fs.mkdir(path.join(root, 'vibe', 'generations'), { recursive: true });
    const generation = toolCacheInternals.generationName({ package: 'mistral-vibe', version: '3.0.1', installer: 'uv', uv: '0.9.0', python: '3.12', arch: 'x64' });
    await fs.writeFile(path.join(root, 'vibe', 'generations', `${generation}.lock`), '');
    const refused = await busy.prepareCodingAgent('vibe').catch(error => error);
    assert.match(refused.message, /vibe preparation is already in progress/u);
});

test('an installation that a service restart interrupted starts again at once', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roboteam-vibe-restart-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const installs = [];
    const cache = new ToolCache({ root, arch: 'x64', log: () => {},
        execFileImpl: async (command, args, options) => {
            await fakeUvInstall(command, args, options, installs);
            return { stdout: 'vibe 3.1.3', stderr: '' };
        },
        fetchImpl: async (url) => fakeUvFetch(url, '3.1.3') || { ok: false, status: 404 } });
    const generation = toolCacheInternals.generationName({ package: 'mistral-vibe', version: '3.1.3', installer: 'uv', uv: '0.9.0', python: '3.12', arch: 'x64' });
    const target = path.join(root, 'vibe', 'generations', generation);
    // What a killed service leaves: a partial generation without a stamp, and its lock from before this process started.
    await fs.mkdir(path.join(target, 'python'), { recursive: true });
    await fs.writeFile(path.join(target, 'python', 'partial'), '');
    await fs.writeFile(`${target}.lock`, '');
    const before = new Date(performance.timeOrigin - 1000);
    assert.ok(Date.now() - before.getTime() < toolCacheInternals.IN_PLACE_LOCK_STALE_MS, 'the lock is still fresh by age');
    await fs.utimes(`${target}.lock`, before, before);
    const vibe = await cache.prepareCodingAgent('vibe');
    assert.equal(vibe.path, target);
    assert.deepEqual(installs, ['mistral-vibe==3.1.3']);
    assert.equal(await fs.stat(path.join(target, 'python', 'partial')).catch(() => null), null, 'the partial installation is replaced');
    assert.equal(await fs.stat(`${target}.lock`).catch(() => null), null, 'the lock is released');
});

test('a uv release whose digest does not match is never unpacked', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roboteam-uv-digest-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const calls = [];
    const cache = new ToolCache({ root, arch: 'x64', log: () => {},
        execFileImpl: async (command, args) => { calls.push(command); return { stdout: '', stderr: '' }; },
        fetchImpl: async (url) => String(url) === 'https://downloads.invalid/uv.tar.gz'
            ? { ok: true, arrayBuffer: async () => Buffer.from('tampered') } : fakeUvFetch(url) });
    await assert.rejects(cache.prepareCodingAgent('vibe'), /uv release digest did not match/u);
    assert.deepEqual(calls, []);
});

test('the Antigravity CLI comes from Google\'s release manifest, checked against its SHA-512, as bin/agy', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roboteam-agy-cache-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const installs = [];
    const calls = [];
    let fetchImpl = async (url) => fakeUvFetch(url) || { ok: false, status: 404 };
    const make = (options = {}) => new ToolCache({ root, arch: 'x64', log: () => {}, ...options,
        execFileImpl: async (command, args, execOptions) => {
            calls.push({ command, args, env: execOptions?.env });
            if (await fakeUvInstall(command, args, execOptions, installs)) return { stdout: '', stderr: '' };
            return { stdout: '1.5.15', stderr: '' };
        },
        fetchImpl: (url) => fetchImpl(url) });
    const agy = await make().prepareCodingAgent('agy');
    assert.deepEqual(agy.versions, { agy: '1.5.15' });
    assert.equal(agy.binPath, path.join(agy.path, 'bin'));
    await fs.access(path.join(agy.path, 'bin', 'agy'));
    assert.equal(await fs.stat(path.join(agy.path, 'bin', 'antigravity')).catch(() => null), null);
    assert.equal(await fs.stat(path.join(agy.path, 'release.tar.gz')).catch(() => null), null, 'the archive is removed');
    // Probed in staging before activation and again where it is used.
    const probe = calls.find(call => call.args[0] === '--version' && call.command === path.join(agy.path, 'bin', 'agy'));
    assert.ok(probe);
    assert.equal(probe.env.AGY_CLI_DISABLE_AUTO_UPDATE, '1');
    assert.deepEqual(installs, ['antigravity-cli']);
    assert.equal((await make().prepareCodingAgent('agy')).path, agy.path, 'a stamped generation is reused');

    // A pin the manifest does not offer falls back to the last generation only when that one is the pinned version.
    await assert.rejects(make({ versionPins: { agy: '1.4.0' } }).prepareCodingAgent('agy'),
        /manifest offers 1\.5\.15, not the pinned 1\.4\.0; no valid fallback cache: cached generation is not the pinned agy version 1\.4\.0/u);
    assert.equal((await make({ versionPins: { agy: '1.5.15' } }).prepareCodingAgent('agy')).path, agy.path);

    const fresh = await fs.mkdtemp(path.join(os.tmpdir(), 'roboteam-agy-refused-'));
    t.after(() => fs.rm(fresh, { recursive: true, force: true }));
    const refuse = (manifest, archive = null) => new ToolCache({ root: fresh, arch: 'x64', log: () => {},
        execFileImpl: async () => ({ stdout: '', stderr: '' }),
        fetchImpl: async (url) => String(url).includes('antigravity-cli-auto-updater') ? { ok: true, json: async () => manifest }
            : { ok: true, arrayBuffer: async () => archive || Buffer.from('tampered') } }).prepareCodingAgent('agy');
    await assert.rejects(refuse({ version: '1.5.15', sha512: 'a'.repeat(128), url: 'https://example.com/cli.tar.gz' }), /does not reference a release archive on Google storage/u);
    await assert.rejects(refuse({ version: '1.5.15', sha512: 'short', url: 'https://storage.googleapis.com/a/cli.tar.gz' }), /has no SHA-512 digest/u);
    await assert.rejects(refuse({ version: '1.5.15', sha512: 'a'.repeat(128), url: 'https://storage.googleapis.com/a/cli.tar.gz' }), /digest did not match/u);
    await assert.rejects(new ToolCache({ root: fresh, arch: 'ia32', log: () => {}, fetchImpl: async () => ({ ok: true }) }).prepareCodingAgent('agy'),
        /does not support architecture ia32/u);
});
