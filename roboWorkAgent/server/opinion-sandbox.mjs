// Runs inside pasta's private network. Open the selected login here because pasta closes inherited descriptors.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyClaudeLogin } from './claude-opinion-login.mjs';
import { readPiLogin } from './pi-opinion-login.mjs';
import { openDirectory } from './robot-paths.mjs';

// Tells the resident service that the robot needs a new login. The code carries no detail about it.
export const LOGIN_EXIT_CODE = 77;
const loginUnusable = () => Object.assign(new Error('Unusable login'), { loginUnusable: true });

const piRestrictions = ['--no-tools', '--no-mcp', '--no-extensions', '--no-skills', '--no-prompt-templates',
    '--no-context-files', '--no-session', '--offline'];
const controls = {
    claude: ['--restricted', '--tools', '', '--disallowedTools', '*', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
        '--disable-slash-commands', '--no-session-persistence', '--print', '--output-format', 'json'],
    pi: [...piRestrictions, '--print', '--mode', 'json'],
};

export function nativeArgs(agent, model) {
    if (agent === 'claude') return [...controls.claude, '--model', model];
    const slash = model.indexOf('/');
    return [...controls.pi, '--provider', model.slice(0, slash), '--model', model.slice(slash + 1)];
}

export function checkCli(agent, version, help) {
    const match = version.trim().match(/^(?:(?:pi|pi-coding-agent)[ /]v?)?(\d+)\.(\d+)\.(\d+)(?: \(Claude Code\))?$/u);
    if (!match) throw new Error('Unrecognized CLI');
    const [major, minor, patch] = match.slice(1).map(Number);
    const supported = agent === 'claude' ? major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 248)))
        : major > 0 || minor > 85 || (minor === 85 && patch >= 1);
    const options = new Set(help.match(/--[a-z][a-zA-Z-]*/gu));
    if (!supported || nativeArgs(agent, 'provider/model').some(arg => arg.startsWith('--') && !options.has(arg))) {
        throw new Error('Unsupported CLI');
    }
}

export function answerText(agent, model, stdout) {
    let output;
    if (agent === 'claude') {
        const result = JSON.parse(stdout);
        if (result.type === 'result' && result.subtype === 'success' && result.is_error === false) output = result.result;
    } else {
        for (const line of stdout.trim().split('\n')) {
            const event = JSON.parse(line);
            if (event.type !== 'message_end' || event.message?.role !== 'assistant') continue;
            const message = event.message;
            if (`${message.provider}/${message.model}` !== model || message.stopReason !== 'stop') throw new Error('Unexpected Pi result');
            output = message.content.filter(part => part.type === 'text').map(part => part.text).join('');
        }
    }
    if (typeof output !== 'string' || !output || output.length > 4000) throw new Error('Missing or invalid opinion');
    return output;
}

function sandbox(generation, home) {
    const args = ['--die-with-parent', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--cap-drop', 'ALL',
        '--clearenv', '--ro-bind', '/usr', '/usr', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
        '--tmpfs', home, '--tmpfs', '/work', '--chdir', '/work', '--ro-bind', generation, generation,
        '--setenv', 'PATH', '/usr/local/bin:/usr/bin:/bin', '--setenv', 'HOME', home, '--setenv', 'LANG', 'C.UTF-8',
        '--setenv', 'CLAUDE_CONFIG_DIR', home + '/.claude', '--setenv', 'PI_CODING_AGENT_DIR', home + '/.pi/agent',
        '--setenv', 'PI_OFFLINE', '1', '--setenv', 'PI_SKIP_VERSION_CHECK', '1'];
    for (const dir of ['/bin', '/lib', '/lib64']) {
        if (!fs.existsSync(dir)) continue;
        if (fs.lstatSync(dir).isSymbolicLink()) args.push('--symlink', fs.readlinkSync(dir), dir);
        else args.push('--ro-bind', dir, dir);
    }
    for (const file of ['/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf', '/etc/ssl', '/etc/pki', '/etc/ca-certificates']) {
        if (fs.existsSync(file)) args.push('--ro-bind', file, file);
    }
    return args;
}

// Claude Code gets the original read-only file, Pi a projection of the selected provider.
export async function selectLogin(agent, handle, model, destination, { now = Date.now(), descriptors } = {}) {
    try {
        if (agent === 'pi') return { handle, destination, data: await readPiLogin(handle, model.split('/')[0], now, descriptors) };
        await verifyClaudeLogin(handle, now, descriptors);
        return { handle, destination };
    } catch { throw loginUnusable(); }
}

async function run({ agent, model, deadline, generation, binary, home, visibleHome }) {
    const base = sandbox(generation, visibleHome);
    function execute(args, login, input = false) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('Deadline');
        const mounts = login ? [login.data ? '--ro-bind-data' : '--ro-bind-fd', '3', login.destination] : [];
        return new Promise((resolve, reject) => {
            const child = spawn('/usr/bin/bwrap', [...base, ...mounts, '--', binary, ...args], {
                stdio: [input ? 'inherit' : 'ignore', 'pipe', 'ignore', ...(login ? [login.data ? 'pipe' : login.handle.fd] : [])],
                timeout: remaining, killSignal: 'SIGKILL',
            });
            const chunks = [];
            let bytes = 0, failed = false;
            const stop = () => {
                failed = true;
                child.kill('SIGKILL');
            };
            child.once('error', stop);
            child.stdout.on('error', stop);
            child.stdout.on('data', chunk => {
                bytes += chunk.length;
                if (bytes > 512 * 1024) stop();
                else chunks.push(chunk);
            });
            if (login?.data) {
                // A fresh pipe for each mount. No credential is passed in argv, the environment or a disk file.
                child.stdio[3].on('error', stop);
                child.stdio[3].end(login.data);
            }
            child.once('close', code => {
                if (failed || code !== 0) reject(new Error('Native operation unavailable'));
                else resolve(Buffer.concat(chunks).toString('utf8'));
            });
        });
    }
    checkCli(agent, await execute(['--version']), await execute(['--help']));
    const relative = agent === 'claude' ? '.claude/.credentials.json' : '.pi/agent/auth.json';
    const directory = await openDirectory(path.join(home, path.dirname(relative))).catch(() => { throw loginUnusable(); });
    try {
        // O_PATH avoids opening a device or waiting on a FIFO. Never follow a final login symlink.
        const handle = await fs.promises.open(`/proc/self/fd/${directory.fd}/${path.basename(relative)}`, 0o10000000 | fs.constants.O_NOFOLLOW)
            .catch(() => { throw loginUnusable(); });
        try {
            const stat = await handle.stat();
            if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > 1024 * 1024) throw loginUnusable();
            const login = await selectLogin(agent, handle, model, path.join(visibleHome, relative));
            // Pi supports fuzzy matches. Confirm the full id in the clean sandbox, without any custom provider config.
            if (agent === 'pi') {
                const catalog = await execute(['--list-models', ...piRestrictions], login);
                if (!catalog.split('\n').some(line => line.trim().split(/\s+/u).slice(0, 2).join('/') === model)) throw new Error('Missing model');
            }
            const stdout = await execute(nativeArgs(agent, model), login, true);
            process.stdout.write(answerText(agent, model, stdout));
        } finally { await handle.close(); }
    } finally { await directory.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try { await run(JSON.parse(process.argv[2])); }
    catch (error) { process.exitCode = error?.loginUnusable ? LOGIN_EXIT_CODE : 1; }
}
