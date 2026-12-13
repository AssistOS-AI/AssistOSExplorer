import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const AGENT_ROOT = join(TEST_DIR, '..');
// RoboWork owns the nested Podman runtime, the storage initialization and the coding-agent version pins.
const WORK_ROOT = join(AGENT_ROOT, '..', 'roboWorkAgent');
// The shell that runs the launcher; set STARTAGENT_TEST_SHELL to `/bin/dash` or `bash --posix` to check another.
const TEST_SHELL = (process.env.STARTAGENT_TEST_SHELL || 'sh').split(' ');

function runScript(scriptPath, env, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
        const child = spawn(TEST_SHELL[0], [...TEST_SHELL.slice(1), scriptPath], {
            env: { ...process.env, ...env },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        const timeout = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error(`script timed out: ${scriptPath}`));
        }, timeoutMs);
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.once('error', reject);
        child.once('exit', (code, signal) => {
            clearTimeout(timeout);
            resolve({ code, signal, stdout, stderr });
        });
    });
}

async function writeFixture(directory, name, source) {
    const filePath = join(directory, name);
    await writeFile(filePath, source, { mode: 0o755 });
    return filePath;
}

async function storageInitFixture(directory) {
    await writeFixture(directory, 'roboteam-podman-init', '#!/bin/sh\nexit "${STORAGE_INIT_EXIT:-0}"\n');
    await writeFixture(directory, 'required-skills.mjs', 'process.exit(Number(process.env.REQUIRED_SKILLS_EXIT || 0));\n');
    return `${directory}:${process.env.PATH}`;
}

// Starts a long-running launcher in its own process group so cleanup also
// reaches children that a failed drain could leave behind.
function startLauncher(t, command, args, env) {
    const child = spawn(command, args, {
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const exited = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`launcher timed out: ${args.join(' ')}\n${stderr}`)), 10000);
        child.once('error', reject);
        child.once('exit', (code, signal) => {
            clearTimeout(timeout);
            resolve({ code, signal, stdout, stderr });
        });
    });
    t.after(() => {
        try {
            process.kill(-child.pid, 'SIGKILL');
        } catch {}
    });
    return { child, exited };
}

async function waitForFiles(paths, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (!paths.every((filePath) => existsSync(filePath))) {
        if (Date.now() > deadline) throw new Error(`fixture did not start: ${paths.join(', ')}`);
        await delay(20);
    }
}

// Each fake child records that its TERM handler is installed. On TERM it waits
// for its configured delay, records its exit and exits with its drain status,
// so a launcher that stops waiting early exits before the exit record exists.
async function drainFixture(directory) {
    const fixturePath = await storageInitFixture(directory);
    const childSource = (role, variablePrefix) => `
import { writeFileSync, readFileSync } from 'node:fs';
process.on('SIGTERM', () => {
    if (process.env.ROBOTEAM_LIFECYCLE_FILE) {
        writeFileSync(${JSON.stringify(join(directory, `${role}-lifecycle`))}, readFileSync(process.env.ROBOTEAM_LIFECYCLE_FILE));
    }
    setTimeout(() => {
        writeFileSync(${JSON.stringify(join(directory, `${role}-exited`))}, '');
        process.exit(Number(process.env.${variablePrefix}_DRAIN_EXIT || 0));
    }, Number(process.env.${variablePrefix}_DRAIN_DELAY_MS || 0));
});
writeFileSync(${JSON.stringify(join(directory, `${role}-ready`))}, '');
setInterval(() => {}, 1000);
`;
    const service = await writeFixture(directory, 'service.mjs', childSource('service', 'SERVICE'));
    const agentServerMain = await writeFixture(directory, 'agent-server.mjs', childSource('agent-server', 'AGENT_SERVER'));
    const agentServer = await writeFixture(directory, 'agent-server.sh', `#!/bin/sh\nexec node ${JSON.stringify(agentServerMain)}\n`);
    // The launcher runs its readiness check only after installing its traps.
    const check = await writeFixture(directory, 'check.mjs', `
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(directory, 'service-checked'))}, '');
`);
    return {
        env: {
            PATH: fixturePath,
            ROBOTEAM_REQUIRED_SKILLS_CHECK: join(directory, 'required-skills.mjs'),
            ROBOTEAM_AGENT_SERVER_SCRIPT: agentServer,
            ROBOTEAM_SERVICE_MAIN: service,
            ROBOTEAM_SERVICE_CHECK: check,
        },
        ready: [join(directory, 'service-ready'), join(directory, 'agent-server-ready'), join(directory, 'service-checked')],
        exited: [join(directory, 'service-exited'), join(directory, 'agent-server-exited')],
    };
}

async function drainLauncher(t, command, args, fixture, env = {}) {
    const { child, exited } = startLauncher(t, command, args, { ...fixture.env, ...env });
    await waitForFiles(fixture.ready);
    child.kill('SIGTERM');
    return exited;
}

test('launcher generates a fresh shared token without logging or accepting a configured token', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'roboteam-bootstrap-token-'));
    const fixturePath = await storageInitFixture(directory);
    t.after(() => rm(directory, { recursive: true, force: true }));
    const fixture = await writeFixture(directory, 'token.mjs', `
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const token = process.env.ROBOTEAM_INTERNAL_TOKEN;
if (!/^[a-f0-9]{64}$/.test(token) || token === 'a'.repeat(64)) process.exit(9);
writeFileSync(process.env.TOKEN_CHECK_DIR + '/' + process.argv[2], createHash('sha256').update(token).digest('hex'));
setTimeout(() => process.exit(7), 200);
`);
    const service = await writeFixture(directory, 'service.mjs', `process.argv[2] = 'service'; await import(${JSON.stringify(new URL('file://' + fixture).href)});`);
    const agent = await writeFixture(directory, 'agent.sh', '#!/bin/sh\nexec node "$TOKEN_FIXTURE" mcp\n');
    const check = await writeFixture(directory, 'check.mjs', 'process.exit(0);');
    let previous;
    for (let run = 0; run < 2; run++) {
        const result = await runScript(join(AGENT_ROOT, 'scripts/startAgent.sh'), {
            PATH: fixturePath,
            ROBOTEAM_REQUIRED_SKILLS_CHECK: join(directory, 'required-skills.mjs'),
            ROBOTEAM_INTERNAL_TOKEN: 'a'.repeat(64), TOKEN_CHECK_DIR: directory, TOKEN_FIXTURE: fixture,
            ROBOTEAM_AGENT_SERVER_SCRIPT: agent, ROBOTEAM_SERVICE_MAIN: service, ROBOTEAM_SERVICE_CHECK: check,
        });
        assert.equal(result.code, 7, result.stderr);
        const digest = await readFile(join(directory, 'service'), 'utf8');
        assert.equal(await readFile(join(directory, 'mcp'), 'utf8'), digest);
        assert.notEqual(digest, previous);
        assert.doesNotMatch(result.stdout + result.stderr, /[a-f0-9]{64}/);
        previous = digest;
    }
});

test('manifest follows the operator-managed runtime channel', async () => {
    const manifest = JSON.parse(await readFile(join(AGENT_ROOT, 'manifest.json'), 'utf8'));

    assert.equal(manifest.container, 'docker.io/assistos/roboteam-agent:runtime');
});

test('manifest readiness waits for the RoboTeam service, within the launcher startup budget', async () => {
    const manifest = JSON.parse(await readFile(join(AGENT_ROOT, 'manifest.json'), 'utf8'));

    // AgentServer answers MCP within a second; the service listens only after every robot is prepared through
    // RoboWork, which took about 39 seconds on bizanso.com. Ploinky reports ready only once the service listens.
    assert.deepEqual(manifest.readiness, {
        protocol: 'tcp',
        port: Number(manifest.profiles.default.openPorts.find(entry => entry.startsWith('3001:')).split(':')[1]),
    });
    assert.deepEqual(manifest.health.readiness, {
        interval: 1,
        timeout: 1,
        failureThreshold: 300,
        successThreshold: 1,
    });
    // Ploinky's budget is failureThreshold * (interval + timeout) seconds, as long as the launcher waits for the
    // service; it reads no readiness.timeoutSeconds.
    const launcher = await readFile(join(AGENT_ROOT, 'scripts/startAgent.sh'), 'utf8');
    const launcherWait = Number(launcher.match(/ROBOTEAM_STARTUP_WAIT_SECONDS:-(\d+)/)[1]);
    const { interval, timeout, failureThreshold } = manifest.health.readiness;
    assert.equal(failureThreshold * (interval + timeout), launcherWait);
});

test('manifest requests the bounded nested Podman capability', async () => {
    const manifest = JSON.parse(await readFile(join(WORK_ROOT, 'manifest.json'), 'utf8'));

    assert.deepEqual(manifest.containerSecurity, { nestedPodman: true });
    assert.equal(manifest.network, undefined);
    assert.deepEqual(manifest.profiles.default.openPorts, ['17100:7000', '13101:3001']);
    const roboTeam = JSON.parse(await readFile(join(AGENT_ROOT, 'manifest.json'), 'utf8'));
    assert.equal(roboTeam.containerSecurity, undefined);
    assert.deepEqual(roboTeam.profiles.default.openPorts, ['7000:7000', '3001:3001']);
});

test('manifest stores RoboTeam state in the workspace private data tree', async () => {
    const manifest = JSON.parse(await readFile(join(AGENT_ROOT, 'manifest.json'), 'utf8'));

    assert.equal(Object.values(manifest.volumes || {}).includes('/data'), false);
    assert.equal(Object.values(manifest.volumes || {}).includes('/root'), false);
});

test('manifest declares the required report repository alongside ALA', async () => {
    const manifest = JSON.parse(await readFile(join(AGENT_ROOT, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest['link-install'], [
        'https://github.com/AssistOS-AI/AdvancedLanguageAgent.git',
        'https://github.com/AssistOS-AI/DocumentationSkills.git',
    ]);
});

test('manifest selects runtime-only GUI images and the persistent tool cache', async () => {
    const manifest = JSON.parse(await readFile(join(WORK_ROOT, 'manifest.json'), 'utf8'));
    const constants = await import('../server/constants.mjs');
    // The manifest declares only the optional exact coding-agent version pins; proxy secrets live in proxyAgent.
    assert.deepEqual(manifest.profiles.default.env, [
        'ROBOTEAM_CODEX_VERSION', 'ROBOTEAM_OPENCODE_VERSION', 'ROBOTEAM_PI_VERSION', 'ROBOTEAM_OMP_VERSION', 'ROBOTEAM_CLAUDE_VERSION', 'ROBOTEAM_VIBE_VERSION', 'ROBOTEAM_AGY_VERSION',
    ]);

    assert.equal(constants.DESKTOP_IMAGE, 'docker.io/assistos/roboteam-desktop:runtime');
    assert.equal(constants.BROWSER_IMAGE, 'docker.io/assistos/roboteam-browser:runtime');
    assert.equal(constants.TOOL_CACHE_DIR, '/root/tool-cache');
    assert.equal(constants.TOOL_REFRESH_INTERVAL_MS, 21600000);
});

test('install hook verifies the runtime and prepares the persistent tool-cache root', async () => {
    const source = await readFile(join(WORK_ROOT, 'scripts', 'install.sh'), 'utf8');

    assert.match(source, /\/opt\/roboteam-runtime\/contract-v6/);
    assert.match(source, /roboteam-runtime-v6/);
    assert.match(source, /runtime_initializer="\/usr\/local\/bin\/roboteam-podman-init"/);
    assert.match(source, /if \[ ! -x "\$runtime_initializer" \]; then/);
    assert.match(source, /if ! "\$runtime_initializer"; then/);
    assert.ok(source.indexOf('if ! "$runtime_initializer"; then') > source.indexOf('if [ -n "$missing" ]; then'));
    assert.ok(source.indexOf('if ! "$runtime_initializer"; then') < source.indexOf('node "$script_dir/prepare-data.mjs"'));
    for (const command of ['podman', 'fuse-overlayfs', 'pasta', 'node', 'npm', 'bwrap']) {
        assert.match(source, new RegExp(`\\b${command}\\b`));
    }
    assert.doesNotMatch(source, /command:codex/);
    assert.match(source, /prepare-data\.mjs/);
    assert.match(source, /NODE_OPTIONS= npm --version/);
    for (const requiredPath of ['/opt/roboteam-runtime/storage.conf']) {
        assert.match(source, new RegExp(requiredPath.replaceAll('/', '\\/')));
    }
    assert.match(source, /if ! podman_version=\$\(podman --version 2>\/dev\/null\) \|\| \[ "\$podman_version" != "podman version 5\.8\.7" \]; then/);
    assert.match(source, /podman-version:5\.8\.7/);
    assert.match(source, /force_mask = \"0700\"/);
    assert.match(source, /\/var\/lib\/roboteam-podman\/storage/);
    assert.ok(source.includes('/(data|root)/podman/images'));
    assert.match(source, /CONTAINERS_STORAGE_CONF=\$\(node "\$script_dir\/prepare-podman-storage\.mjs"\)/);
    assert.match(source, /transient_store = true/);
    assert.match(source, /podman version 5\.8\.7/);
    assert.doesNotMatch(source, /podman-major|podman version 6/);
    assert.doesNotMatch(source, /\b(?:apt|apt-get|curl|wget|pnpm|yarn|git)\b/);
    assert.doesNotMatch(source, /npm\s+(?:install|ci)/);
});

test('AgentServer failure terminates the service and fails the container', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'roboteam-bootstrap-mcp-'));
    const fixturePath = await storageInitFixture(directory);
    t.after(() => rm(directory, { recursive: true, force: true }));
    const peerStoppedPath = join(directory, 'service-stopped');
    const agentServer = await writeFixture(directory, 'agent-server.sh', '#!/bin/sh\nsleep 0.2\nexit 7\n');
    const service = await writeFixture(directory, 'service.mjs', `
import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => {
    writeFileSync(process.env.PEER_STOPPED_PATH, 'service');
    process.exit(0);
});
setInterval(() => {}, 1000);
`);
    const check = await writeFixture(directory, 'check.mjs', 'process.exit(0);\n');

    const result = await runScript(join(AGENT_ROOT, 'scripts', 'startAgent.sh'), {
        PATH: fixturePath,
        ROBOTEAM_REQUIRED_SKILLS_CHECK: join(directory, 'required-skills.mjs'),
        PEER_STOPPED_PATH: peerStoppedPath,
        ROBOTEAM_AGENT_SERVER_SCRIPT: agentServer,
        ROBOTEAM_SERVICE_MAIN: service,
        ROBOTEAM_SERVICE_CHECK: check,
    });

    assert.equal(result.code, 7, result.stderr);
    assert.match(result.stderr, /AgentServer exited; stopping service/);
    assert.equal(await readFile(peerStoppedPath, 'utf8'), 'service');
});

test('even a clean service exit terminates AgentServer and fails the container', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'roboteam-bootstrap-service-'));
    const fixturePath = await storageInitFixture(directory);
    t.after(() => rm(directory, { recursive: true, force: true }));
    const peerStoppedPath = join(directory, 'agent-server-stopped');
    const agentServer = await writeFixture(directory, 'agent-server.sh', `#!/bin/sh
trap 'printf agent-server > "$PEER_STOPPED_PATH"; exit 0' TERM INT
while :; do sleep 0.05; done
`);
    const service = await writeFixture(directory, 'service.mjs', 'setTimeout(() => process.exit(0), 200);\n');
    const check = await writeFixture(directory, 'check.mjs', 'process.exit(0);\n');

    const result = await runScript(join(AGENT_ROOT, 'scripts', 'startAgent.sh'), {
        PATH: fixturePath,
        ROBOTEAM_REQUIRED_SKILLS_CHECK: join(directory, 'required-skills.mjs'),
        PEER_STOPPED_PATH: peerStoppedPath,
        ROBOTEAM_AGENT_SERVER_SCRIPT: agentServer,
        ROBOTEAM_SERVICE_MAIN: service,
        ROBOTEAM_SERVICE_CHECK: check,
    });

    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /service exited; stopping AgentServer/);
    assert.equal(await readFile(peerStoppedPath, 'utf8'), 'agent-server');
});

// The service prepares every robot before it listens, so its start takes longer the more robots a workspace has.
test('startup keeps waiting for a live service beyond the former limit of 100 checks', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'roboteam-bootstrap-wait-'));
    const fixturePath = await storageInitFixture(directory);
    t.after(() => rm(directory, { recursive: true, force: true }));
    const attemptsPath = join(directory, 'attempts');
    const passedPath = join(directory, 'check-passed');
    const agentServer = await writeFixture(directory, 'agent-server.sh', `#!/bin/sh
trap 'exit 0' TERM INT
while :; do sleep 0.05; done
`);
    // Alive until its check has passed, then gone: by then the launcher has left the startup wait.
    const service = await writeFixture(directory, 'service.mjs', `
import { existsSync } from 'node:fs';
setInterval(() => { if (existsSync(${JSON.stringify(passedPath)})) process.exit(0); }, 50);
`);
    const check = await writeFixture(directory, 'check.mjs', `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(attemptsPath)}, 'x');
if (readFileSync(${JSON.stringify(attemptsPath)}, 'utf8').length < 105) process.exit(1);
writeFileSync(${JSON.stringify(passedPath)}, '');
`);

    const result = await runScript(join(AGENT_ROOT, 'scripts', 'startAgent.sh'), {
        PATH: fixturePath,
        ROBOTEAM_REQUIRED_SKILLS_CHECK: join(directory, 'required-skills.mjs'),
        ROBOTEAM_AGENT_SERVER_SCRIPT: agentServer,
        ROBOTEAM_SERVICE_MAIN: service,
        ROBOTEAM_SERVICE_CHECK: check,
    }, 90000);

    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /service exited; stopping AgentServer/);
    assert.doesNotMatch(result.stderr, /did not become ready|exited during startup/);
    assert.ok((await readFile(attemptsPath, 'utf8')).length >= 105);
});

test('a service that never becomes ready fails the container when the configured wait ends', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'roboteam-bootstrap-never-'));
    const fixturePath = await storageInitFixture(directory);
    t.after(() => rm(directory, { recursive: true, force: true }));
    const serviceStoppedPath = join(directory, 'service-stopped');
    const agentServer = await writeFixture(directory, 'agent-server.sh', `#!/bin/sh
trap 'exit 0' TERM INT
while :; do sleep 0.05; done
`);
    const service = await writeFixture(directory, 'service.mjs', `
import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => { writeFileSync(${JSON.stringify(serviceStoppedPath)}, 'service'); process.exit(0); });
setInterval(() => {}, 1000);
`);
    const check = await writeFixture(directory, 'check.mjs', 'process.exit(1);\n');

    const result = await runScript(join(AGENT_ROOT, 'scripts', 'startAgent.sh'), {
        PATH: fixturePath,
        ROBOTEAM_REQUIRED_SKILLS_CHECK: join(directory, 'required-skills.mjs'),
        ROBOTEAM_AGENT_SERVER_SCRIPT: agentServer,
        ROBOTEAM_SERVICE_MAIN: service,
        ROBOTEAM_SERVICE_CHECK: check,
        ROBOTEAM_STARTUP_WAIT_SECONDS: '2',
    }, 30000);

    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /RoboTeam service did not become ready within 2 seconds/);
    assert.equal(await readFile(serviceStoppedPath, 'utf8'), 'service');
});

test('a startup wait that is not a whole number from 1 to 999999 is refused before either service starts', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'roboteam-bootstrap-waitvalue-'));
    const fixturePath = await storageInitFixture(directory);
    t.after(() => rm(directory, { recursive: true, force: true }));
    for (const value of ['5s', '-1', '1.5', '0', '08', '0600', '1000000', '99999999999999999999', ' 5']) {
        const result = await runScript(join(AGENT_ROOT, 'scripts', 'startAgent.sh'), {
            PATH: fixturePath,
            ROBOTEAM_REQUIRED_SKILLS_CHECK: join(directory, 'required-skills.mjs'),
            ROBOTEAM_AGENT_SERVER_SCRIPT: '/nonexistent-agent-server',
            ROBOTEAM_SERVICE_MAIN: '/nonexistent-service',
            ROBOTEAM_STARTUP_WAIT_SECONDS: value,
        });
        assert.equal(result.code, 1, `${value}: ${result.stderr}`);
        assert.equal(result.stderr, 'ROBOTEAM_STARTUP_WAIT_SECONDS must be a whole number of seconds from 1 to 999999, without a leading zero\n');
        assert.equal(result.stdout, '');
    }
});

test('TERM stops the service and AgentServer and acknowledges a clean drain with exit 0', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'roboteam-bootstrap-drain-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const fixture = await drainFixture(directory);

    const result = await drainLauncher(t, TEST_SHELL[0], [...TEST_SHELL.slice(1), join(AGENT_ROOT, 'scripts', 'startAgent.sh')], fixture,
        { SERVICE_DRAIN_DELAY_MS: '150', AGENT_SERVER_DRAIN_DELAY_MS: '300' });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.signal, null);
    for (const filePath of fixture.exited) await access(filePath);
    assert.match(result.stderr, /RoboTeam received TERM; stopping service and AgentServer/);
    for (const role of ['service', 'agent-server']) assert.equal((await readFile(join(directory, `${role}-lifecycle`), 'utf8')).trim(), 'stopping');
    assert.doesNotMatch(result.stderr, /RoboTeam drain failed/);
});

// A restart can arrive while the launcher still waits for a service that is preparing its robots.
test('TERM during the startup wait stops both children and acknowledges with exit 0', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'roboteam-bootstrap-drain-wait-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const fixture = await drainFixture(directory);
    await writeFile(fixture.env.ROBOTEAM_SERVICE_CHECK, `
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(directory, 'service-checked'))}, '');
process.exit(1);
`);

    const result = await drainLauncher(t, TEST_SHELL[0], [...TEST_SHELL.slice(1), join(AGENT_ROOT, 'scripts', 'startAgent.sh')], fixture,
        { SERVICE_DRAIN_DELAY_MS: '150', AGENT_SERVER_DRAIN_DELAY_MS: '300' });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.signal, null);
    for (const filePath of fixture.exited) await access(filePath);
    assert.match(result.stderr, /RoboTeam received TERM; stopping service and AgentServer/);
    assert.doesNotMatch(result.stderr, /RoboTeam drain failed|did not become ready|exited during startup/);
});

for (const { name, env, status } of [
    { name: 'the service shutdown fails', env: { SERVICE_DRAIN_EXIT: '5', AGENT_SERVER_DRAIN_DELAY_MS: '300' }, status: 5 },
    { name: 'the AgentServer shutdown fails', env: { AGENT_SERVER_DRAIN_EXIT: '6', SERVICE_DRAIN_DELAY_MS: '300' }, status: 6 },
    {
        name: 'both shutdowns fail, reporting the service first',
        env: { SERVICE_DRAIN_EXIT: '5', SERVICE_DRAIN_DELAY_MS: '300', AGENT_SERVER_DRAIN_EXIT: '6' },
        status: 5,
    },
]) {
    test(`TERM waits for both children and fails the drain when ${name}`, async (t) => {
        const directory = await mkdtemp(join(tmpdir(), 'roboteam-bootstrap-drain-failure-'));
        t.after(() => rm(directory, { recursive: true, force: true }));
        const fixture = await drainFixture(directory);

        const result = await drainLauncher(t, TEST_SHELL[0], [...TEST_SHELL.slice(1), join(AGENT_ROOT, 'scripts', 'startAgent.sh')], fixture, env);

        assert.equal(result.code, status, result.stderr);
        for (const filePath of fixture.exited) await access(filePath);
        assert.match(result.stderr, new RegExp(`RoboTeam drain failed with status ${status}\\n`));
    });
}

test('manifest runs the install hook and then execs the start script so the drain reaches it', async (t) => {
    const manifest = JSON.parse(await readFile(join(AGENT_ROOT, 'manifest.json'), 'utf8'));
    assert.equal(manifest.agent, 'exec sh /code/scripts/startAgent.sh');
    assert.equal(manifest.profiles.default.install, 'sh /code/scripts/install.sh');

    const directory = await mkdtemp(join(tmpdir(), 'roboteam-bootstrap-exec-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const fixture = await drainFixture(directory);
    const installedPath = join(directory, 'installed');
    const install = await writeFixture(directory, 'install.sh', `#!/bin/sh\n: > ${JSON.stringify(installedPath)}\n`);
    const installCommand = manifest.profiles.default.install.replace('/code/scripts/install.sh', install);
    const agentCommand = manifest.agent.replace('/code/scripts/startAgent.sh', join(AGENT_ROOT, 'scripts', 'startAgent.sh'));
    // Ploinky composes `<shell> -c "cd <cwd> && <install> && <agent>"` and prefers /bin/bash.
    const shell = existsSync('/bin/bash') ? '/bin/bash' : 'sh';

    const result = await drainLauncher(t, shell, ['-c', `cd ${directory} && ${installCommand} && ${agentCommand}`], fixture);

    assert.equal(result.code, 0, result.stderr);
    await access(installedPath);
    for (const filePath of fixture.exited) await access(filePath);
});

test('storage initialization failure stops startup before either service', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'roboteam-bootstrap-storage-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const fixturePath = await storageInitFixture(directory);
    const result = await runScript(join(WORK_ROOT, 'scripts/startAgent.sh'), {
        PATH: fixturePath, STORAGE_INIT_EXIT: '19',
        ROBOWORK_AGENT_SERVER_SCRIPT: '/nonexistent-agent-server',
        ROBOWORK_SERVICE_MAIN: '/nonexistent-service',
    });
    assert.equal(result.code, 19);
    assert.equal(result.stdout + result.stderr, '');
});

test('required skill failure stops startup before MCP or HTTP can become ready', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'roboteam-bootstrap-skills-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const fixturePath = await storageInitFixture(directory);
    const result = await runScript(join(AGENT_ROOT, 'scripts/startAgent.sh'), {
        PATH: fixturePath, REQUIRED_SKILLS_EXIT: '23',
        ROBOTEAM_REQUIRED_SKILLS_CHECK: join(directory, 'required-skills.mjs'),
        ROBOTEAM_AGENT_SERVER_SCRIPT: '/nonexistent-agent-server',
        ROBOTEAM_SERVICE_MAIN: '/nonexistent-service',
    });
    assert.equal(result.code, 23, result.stderr);
    assert.equal(result.stdout + result.stderr, '');
    const source = await readFile(join(AGENT_ROOT, 'scripts/startAgent.sh'), 'utf8');
    assert.ok(source.indexOf('node "$required_skills_check"') < source.indexOf('sh "$agent_server_script"'));
    assert.ok(source.indexOf('node "$required_skills_check"') < source.indexOf('node "$service_main"'));
});

// Steady-state supervision. The launcher blocks on exit notices from the watcher of each child, so it starts no
// process while both children run. Run with STARTAGENT_TEST_SHELL set to `/bin/dash` or `bash --posix` to check
// another shell.
const SCRIPT = join(AGENT_ROOT, 'scripts', 'startAgent.sh');

function spawnLauncher(t, env) {
    const child = spawn(TEST_SHELL[0], [...TEST_SHELL.slice(1), SCRIPT], {
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.resume();
    const exited = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`launcher hung\n${stderr}`)), 15000);
        child.once('error', reject);
        child.once('exit', (code, signal) => {
            clearTimeout(timeout);
            resolve({ code, signal, stderr, at: Date.now() });
        });
    });
    exited.catch(() => {});
    t.after(() => {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    });
    return { child, exited };
}

// Both children record readiness with a timestamp. `serviceBody` and `agentBody` run after the startup wait ends.
async function supervisorFixture(directory, { serviceBody = '', agentBody = '' } = {}) {
    const fixturePath = await storageInitFixture(directory);
    const childSource = (role, body) => `
import { writeFileSync, existsSync } from 'node:fs';
const stamp = () => String(Date.now());
const sentinel = ${JSON.stringify(join(directory, 'service-checked'))};
process.on('SIGTERM', () => { writeFileSync(${JSON.stringify(join(directory, `${role}-termed`))}, stamp()); process.exit(0); });
writeFileSync(${JSON.stringify(join(directory, `${role}-ready`))}, stamp());
// Start the body only once the launcher has finished its startup wait.
const timer = setInterval(() => {
    if (!existsSync(sentinel)) return;
    clearInterval(timer);
    setInterval(() => {}, 1000);
    ${body}
}, 5);
`;
    const service = await writeFixture(directory, 'service.mjs', childSource('service', serviceBody));
    const agentMain = await writeFixture(directory, 'agent-server.mjs', childSource('agent-server', agentBody));
    const agent = await writeFixture(directory, 'agent-server.sh', `#!/bin/sh\nexec node ${JSON.stringify(agentMain)}\n`);
    const check = await writeFixture(directory, 'check.mjs', `
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(directory, 'service-checked'))}, String(Date.now()));
`);
    return {
        env: {
            PATH: fixturePath,
            ROBOTEAM_REQUIRED_SKILLS_CHECK: join(directory, 'required-skills.mjs'),
            ROBOTEAM_AGENT_SERVER_SCRIPT: agent,
            ROBOTEAM_SERVICE_MAIN: service,
            ROBOTEAM_SERVICE_CHECK: check,
        },
        ready: [join(directory, 'service-ready'), join(directory, 'agent-server-ready'), join(directory, 'service-checked')],
    };
}

async function sandbox(t, prefix) {
    const directory = await mkdtemp(join(tmpdir(), prefix));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return directory;
}

test('the steady-state loop starts no sleep process while both children run', async (t) => {
    const directory = await sandbox(t, 'roboteam-sup-nosleep-');
    const fixture = await supervisorFixture(directory);
    const counter = join(directory, 'sleep-calls');
    const realSleep = ['/bin/sleep', '/usr/bin/sleep'].find((candidate) => existsSync(candidate));
    const shimDir = join(directory, 'shim');
    await mkdir(shimDir);
    await writeFixture(shimDir, 'sleep', `#!/bin/sh\necho "$*" >> ${JSON.stringify(counter)}\nexec ${realSleep} "$@"\n`);
    const { child, exited } = spawnLauncher(t, { ...fixture.env, PATH: `${shimDir}:${fixture.env.PATH ?? process.env.PATH}` });
    await waitForFiles(fixture.ready);
    await delay(300);
    const calls = async () => (existsSync(counter) ? (await readFile(counter, 'utf8')).split('\n').filter(Boolean).length : 0);
    const before = await calls();
    await delay(5000);
    assert.equal((await calls()) - before, 0);
    assert.equal(child.exitCode, null);
    child.kill('SIGTERM');
    assert.equal((await exited).code, 0);
});

test('AgentServer exiting after readiness ends the launcher with its status and stops the service', async (t) => {
    const directory = await sandbox(t, 'roboteam-sup-agent-exit-');
    const fixture = await supervisorFixture(directory, { agentBody: 'setTimeout(() => process.exit(7), 200);' });
    const { exited } = spawnLauncher(t, fixture.env);
    const result = await exited;
    const readyAt = Number(await readFile(join(directory, 'agent-server-ready'), 'utf8'));
    assert.equal(result.code, 7, result.stderr);
    assert.ok(result.at - readyAt - 200 < 1000, `exit took ${result.at - readyAt - 200} ms after the AgentServer exit`);
    assert.match(result.stderr, /RoboTeam AgentServer exited; stopping service/);
    await access(join(directory, 'service-termed'));
});

test('a clean service exit after readiness fails the launcher with status 1 and stops AgentServer', async (t) => {
    const directory = await sandbox(t, 'roboteam-sup-service-exit-');
    const fixture = await supervisorFixture(directory, { serviceBody: 'setTimeout(() => process.exit(0), 200);' });
    const { exited } = spawnLauncher(t, fixture.env);
    const result = await exited;
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /RoboTeam service exited; stopping AgentServer/);
    await access(join(directory, 'agent-server-termed'));
});

test('TERM after readiness and TERM during startup are handled within 0.3 seconds', async (t) => {
    const directory = await sandbox(t, 'roboteam-sup-term-fast-');
    const fixture = await supervisorFixture(directory);
    const { child, exited } = spawnLauncher(t, fixture.env);
    await waitForFiles(fixture.ready);
    await delay(100);
    const sent = Date.now();
    child.kill('SIGTERM');
    const result = await exited;
    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.at - sent < 300, `drain took ${result.at - sent} ms`);
    for (const role of ['service', 'agent-server']) await access(join(directory, `${role}-termed`));

    const waiting = await sandbox(t, 'roboteam-sup-term-startup-');
    const startup = await supervisorFixture(waiting);
    await writeFile(startup.env.ROBOTEAM_SERVICE_CHECK, 'process.exit(1);\n');
    const second = spawnLauncher(t, startup.env);
    await waitForFiles([join(waiting, 'service-ready'), join(waiting, 'agent-server-ready')]);
    await delay(100);
    const sentDuringStartup = Date.now();
    second.child.kill('SIGTERM');
    const secondResult = await second.exited;
    assert.equal(secondResult.code, 0, secondResult.stderr);
    assert.ok(secondResult.at - sentDuringStartup < 300, `startup drain took ${secondResult.at - sentDuringStartup} ms`);
});

// The watcher is exercised alone: a growing delay before TERM (0 to 12 ms, longer than the mktemp before the child's fork) moves its arrival across the span from its fork to the child's start, and the
// child traps TERM, which only works when TERM was not ignored when the child started.
test('a stop requested right after a watcher starts ends it promptly and leaves no child behind', async (t) => {
    const directory = await sandbox(t, 'roboteam-sup-watcher-');
    const source = await readFile(SCRIPT, 'utf8');
    const start = source.indexOf('start_watched() {');
    assert.ok(start >= 0, 'start_watched is missing');
    const stopStart = source.indexOf('stop_watched() {');
    assert.ok(stopStart > start, 'stop_watched is missing');
    const end = source.indexOf('\n}\n', stopStart) + 3;
    const harness = await writeFixture(directory, 'harness.sh', `#!/bin/sh
${source.slice(start, end)}
exec 3>>"$NOTICES"
start_watched mcp sh "$CHILD" "$ROUND"
if [ "$DELAY" != 0 ]; then sleep "$DELAY"; fi
stop_watched "$WATCHED_DIR"
wait "$WATCHED_PID"
status=$?
rm -rf "$WATCHED_DIR"
echo "$status" > "$STATUS"
`);
    const child = await writeFixture(directory, 'child.sh', `#!/bin/sh
echo "$$" > "${directory}/child-pid-$1"
trap 'echo termed > "${directory}/child-term-$1"; exit 5' TERM
while :; do :; done
`);
    let started = 0;
    for (let round = 0; round < 81; round++) {
        const status = join(directory, `status-${round}`);
        const run = spawn(TEST_SHELL[0], [...TEST_SHELL.slice(1), harness], {
            env: { ...process.env, NOTICES: join(directory, 'notices'), CHILD: child, ROUND: String(round), STATUS: status, DELAY: round === 0 ? '0' : (round * 0.00015).toFixed(5) },
            stdio: 'ignore',
            detached: true,
        });
        // The watcher and the child share the harness's process group; remove any survivor when the test ends.
        t.after(() => { try { process.kill(-run.pid, 'SIGKILL'); } catch {} });
        const code = await new Promise((resolve) => {
            const timer = setTimeout(() => { try { process.kill(-run.pid, 'SIGKILL'); } catch {} resolve('hung'); }, 1000);
            run.once('exit', (value) => { clearTimeout(timer); resolve(value); });
        });
        assert.equal(code, 0, `round ${round} did not finish`);
        const watcherStatus = Number((await readFile(status, 'utf8')).trim());
        assert.ok([5, 143].includes(watcherStatus), `round ${round}: status ${watcherStatus}`);
        const pidFile = join(directory, `child-pid-${round}`);
        // The child may have been stopped after it created its pid file but before it wrote its pid.
        const pid = existsSync(pidFile) ? Number((await readFile(pidFile, 'utf8')).trim()) : 0;
        if (pid > 0) {
            started += 1;
            await delay(20);
            let alive = true;
            try { process.kill(pid, 0); } catch { alive = false; }
            assert.equal(alive, false, `round ${round}: the child outlived its watcher`);
        }
    }
    // A watcher that ran its child reports it; one stopped before the child started has nothing to report.
    const notices = existsSync(join(directory, 'notices')) ? (await readFile(join(directory, 'notices'), 'utf8')).split('\n').filter(Boolean) : [];
    assert.ok(notices.length >= started && notices.every((line) => line === 'mcp'), `${notices.length} notices for ${started} started children`);
});

// Ploinky accepts only exit 0 as the drain acknowledgement: TERM reaching the watcher and a child that exits 0 at once
// must not turn the child's 0 into the interrupted wait's 143.
test('a clean drain is reported as 0 when TERM reaches the child directly and through the stop request', async (t) => {
    const directory = await sandbox(t, 'roboteam-sup-clean-');
    const source = await readFile(SCRIPT, 'utf8');
    const start = source.indexOf('start_watched() {');
    assert.ok(start >= 0, 'start_watched is missing');
    const stopStart = source.indexOf('stop_watched() {');
    assert.ok(stopStart > start, 'stop_watched is missing');
    const end = source.indexOf('\n}\n', stopStart) + 3;
    const harness = await writeFixture(directory, 'harness.sh', `#!/bin/sh
${source.slice(start, end)}
exec 3>>"$DIR/notices"
start_watched mcp sh "$CHILD"
n=0
while [ ! -s "$DIR/child-pid" ]; do n=$((n + 1)); if [ "$n" -gt 3000000 ]; then break; fi; done
kill -TERM "$(cat "$DIR/child-pid")"
stop_watched "$WATCHED_DIR"
wait "$WATCHED_PID"
status=$?
rm -rf "$WATCHED_DIR"
echo "$status" > "$DIR/result"
`);
    const cleanChild = await writeFixture(directory, 'child.sh', `#!/bin/sh
trap 'exit 0' TERM
echo "$$" > "$DIR/child-pid"
while :; do :; done
`);
    const statuses = {};
    for (let round = 0; round < 120; round++) {
        const roundDir = join(directory, `r${round}`);
        await mkdir(roundDir);
        const run = spawn(TEST_SHELL[0], [...TEST_SHELL.slice(1), harness], { env: { ...process.env, DIR: roundDir, CHILD: cleanChild }, stdio: 'ignore', detached: true });
        t.after(() => { try { process.kill(-run.pid, 'SIGKILL'); } catch {} });
        const code = await new Promise((resolve) => {
            const timer = setTimeout(() => { try { process.kill(-run.pid, 'SIGKILL'); } catch {} resolve('hung'); }, 2000);
            run.once('exit', (value) => { clearTimeout(timer); resolve(value); });
        });
        assert.equal(code, 0, `round ${round} did not finish`);
        const status = (await readFile(join(roundDir, 'result'), 'utf8')).trim();
        statuses[status] = (statuses[status] || 0) + 1;
    }
    assert.deepEqual(statuses, { 0: 120 });
});

test('AgentServer exiting 0 to 20 ms after readiness always ends the launcher with status 7 without hanging', async (t) => {
    for (let run = 0; run < 30; run++) {
        const directory = await sandbox(t, 'roboteam-sup-window-');
        const fixture = await supervisorFixture(directory, { agentBody: `setTimeout(() => process.exit(7), ${run % 21});` });
        const { exited } = spawnLauncher(t, fixture.env);
        const result = await exited;
        assert.equal(result.code, 7, `run ${run}: ${result.stderr}`);
        assert.ok(result.at - Number(await readFile(join(directory, 'service-checked'), 'utf8')) < 1000, `run ${run} was slow`);
    }
});

test('both children dying while the launcher is paused reports the service first', async (t) => {
    const directory = await sandbox(t, 'roboteam-sup-both-');
    const go = join(directory, 'go');
    const fixture = await supervisorFixture(directory, {
        serviceBody: `setInterval(() => { if (existsSync(${JSON.stringify(go)})) setTimeout(() => process.exit(5), 40); }, 5);`,
        agentBody: `setInterval(() => { if (existsSync(${JSON.stringify(go)})) process.exit(7); }, 5);`,
    });
    const { child, exited } = spawnLauncher(t, fixture.env);
    await waitForFiles(fixture.ready);
    await delay(100);
    child.kill('SIGSTOP');
    await writeFile(go, '');
    await delay(500);
    child.kill('SIGCONT');
    const result = await exited;
    assert.equal(result.code, 5, result.stderr);
    assert.match(result.stderr, /RoboTeam service exited; stopping AgentServer/);
    assert.doesNotMatch(result.stderr, /AgentServer exited; stopping service/);
});

// Both children die within a few milliseconds of each other: the service is still reported first although the
// AgentServer notice arrives first.
test('AgentServer dying 0, 1 or 3 ms before the service still reports the service first', async (t) => {
    for (const offset of [0, 1, 3]) {
        for (let run = 0; run < 25; run++) {
            const directory = await sandbox(t, 'roboteam-sup-near-');
            const go = join(directory, 'go');
            const fixture = await supervisorFixture(directory, {
                serviceBody: `setInterval(() => { if (existsSync(${JSON.stringify(go)})) setTimeout(() => process.exit(5), ${offset}); }, 1);`,
                agentBody: `setInterval(() => { if (existsSync(${JSON.stringify(go)})) process.exit(7); }, 1);`,
            });
            const { exited } = spawnLauncher(t, fixture.env);
            await waitForFiles(fixture.ready);
            await delay(50 + (run % 7) * 13);
            await writeFile(go, '');
            const result = await exited;
            assert.equal(result.code, 5, `offset ${offset} run ${run}: ${result.stderr}`);
            assert.match(result.stderr, /RoboTeam service exited; stopping AgentServer/);
        }
    }
});

// A second TERM (the launcher's cleanup after a child died, then the restart's TERM) must not end the watcher
// while its child is still draining.
test('a second TERM does not end the launcher while the service is still draining', async (t) => {
    const directory = await sandbox(t, 'roboteam-sup-term2-');
    const go = join(directory, 'go');
    const fixture = await supervisorFixture(directory, {
        agentBody: `setInterval(() => { if (existsSync(${JSON.stringify(go)})) process.exit(7); }, 2);`,
    });
    await writeFixture(directory, 'service.mjs', `
import { writeFileSync } from 'node:fs';
let draining = false;
process.on('SIGTERM', () => {
    if (draining) return;
    draining = true;
    setTimeout(() => { writeFileSync(${JSON.stringify(join(directory, 'service-drained'))}, ''); process.exit(0); }, 500);
});
writeFileSync(${JSON.stringify(join(directory, 'service-ready'))}, String(Date.now()));
setInterval(() => {}, 1000);
`);
    const { child, exited } = spawnLauncher(t, fixture.env);
    await waitForFiles(fixture.ready);
    await delay(100);
    await writeFile(go, '');
    await delay(150);
    child.kill('SIGTERM');
    await exited;
    await access(join(directory, 'service-drained'));
});
