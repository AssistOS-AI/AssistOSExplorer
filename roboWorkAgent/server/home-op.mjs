import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { homeTarget, fail } from './robot-paths.mjs';
import { nativeEnvironment } from './native-environment.mjs';

const execFileAsync = promisify(execFile);
const codeRoot = fileURLToPath(new URL('..', import.meta.url));

// The service never traverses a home. The helper receives exactly one home and no workspace.
export function createHomeOperations({ paths, alaEntry, toolCache, execFileImpl = execFileAsync, bwrap = 'bwrap' }) {
    return async (id, operation, input = {}) => {
        const target = homeTarget(id);
        const alaRoot = path.dirname(path.dirname(alaEntry));
        const env = nativeEnvironment({ PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', ...input.runtimeEnv }, target);
        const args = ['--die-with-parent', '--unshare-all', '--new-session', '--clearenv'];
        for (const root of ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc']) {
            try { await fs.access(root); args.push('--ro-bind', root, root); } catch { /* Optional system root. */ }
        }
        args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/home',
            '--ro-bind', process.execPath, process.execPath,
            '--bind', paths.home(id), target, '--ro-bind', codeRoot, '/code', '--ro-bind', alaRoot, '/opt/ala',
            '--ro-bind', toolCache.root, toolCache.root);
        if (operation === 'opencode_migrate') {
            const expected = path.join(paths.dataDir, 'server-state', 'migrations', 'opencode-v2-1', id);
            if (input.migrationBackup !== expected) throw new Error('Invalid migration backup path');
            args.push('--bind', expected, '/migration');
        }
        for (const [key, value] of Object.entries(env)) args.push('--setenv', key, value);
        args.push('--setenv', 'ROBOWORK_HELPER', '1', '--setenv', 'ROBOWORK_ALA_ENTRY', '/opt/ala/bin/ala.mjs',
            '--chdir', target, '--', process.execPath, '/code/server/home-op.mjs', operation, JSON.stringify(input));
        try {
            const result = await execFileImpl(bwrap, args, { env,
                timeout: operation === 'opencode_migrate' ? 15 * 60 * 1000 : 90000, maxBuffer: 8 * 1024 * 1024 });
            return JSON.parse(result.stdout);
        } catch (error) { throw fail('HOME_OPERATION_FAILED', 'Robot home operation failed', 500); }
    };
}

const CONFIG_LIMIT = 1024 * 1024;
const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// Without ALA the saved choice is read directly. An unsafe path or a file ALA would reject still fails, so a refused home never looks empty.
async function savedConfig(home, agentConfigPath, names) {
    const file = await agentConfigPath(home);
    let config;
    try { config = JSON.parse(await fs.readFile(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
    // The same rules as ALA's own loadConfig.
    const agents = names;
    const models = config?.models ?? {};
    const efforts = config?.efforts ?? {};
    const valid = isRecord(config) && Object.keys(config).every(key => ['codingAgent', 'models', 'efforts'].includes(key))
        && (config.codingAgent == null || agents.includes(config.codingAgent))
        && isRecord(models) && Object.entries(models).every(([name, model]) => agents.includes(name) && typeof model === 'string' && model.trim())
        && isRecord(efforts) && Object.entries(efforts).every(([name, effort]) => agents.includes(name) && typeof models[name] === 'string'
            && typeof effort === 'string' && /^[a-zA-Z0-9_-]+$/u.test(effort));
    if (!valid) throw new Error('Invalid ALA model configuration');
    return config;
}

// Whether a directory, or the nearest part of it that exists, resolves inside the home. A login directory
// reached through a link to another home or anywhere else counts as no login.
async function insideHome(directory, homeReal) {
    for (let current = directory; ; current = path.dirname(current)) {
        try {
            const real = await fs.realpath(current);
            return real === homeReal || real.startsWith(homeReal + path.sep);
        } catch (error) {
            if (error.code !== 'ENOENT' || current === path.dirname(current)) return false;
        }
    }
}

// The status of one home only reads it: the configured agent through the same refusals as ALA, and each
// login through ALA's passive detection, which opens only bounded regular files and follows no final link.
// It runs in the service, so `env` must be the robot's own environment and never the service's.
export async function robotStatus(home, input = {}, { env, api = null, unavailable = false, alaEntry } = {}) {
    const { agentConfigPath } = await import('./agent-model-config.mjs');
    const { resolveAlaInstallation } = await import('./ala-installation.mjs');
    const { CODING_AGENT_NAMES, normalizeCodingAgents } = await import('./coding-agents.mjs');
    if (!api && !unavailable) {
        try { api = await resolveAlaInstallation({ entry: alaEntry }); }
        catch { unavailable = true; }
    }
    const enabled = input.codingAgents === undefined ? CODING_AGENT_NAMES : normalizeCodingAgents(input.codingAgents);
    const configFile = await agentConfigPath(home);
    const configEntry = await fs.lstat(configFile).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    if (configEntry && configEntry.size > CONFIG_LIMIT) throw new Error('Invalid ALA model configuration');
    const config = (unavailable ? await savedConfig(home, agentConfigPath, CODING_AGENT_NAMES) : await api.loadConfig(await agentConfigPath(home))) || {};
    const activeAgent = enabled.includes(config.codingAgent) ? config.codingAgent : enabled[0];
    // The model and effort the active agent runs with; null means the agent's own default.
    const activeModel = isRecord(config.models) && typeof config.models[activeAgent] === 'string' ? config.models[activeAgent] : null;
    const activeEffort = activeModel && isRecord(config.efforts) && typeof config.efforts[activeAgent] === 'string' ? config.efforts[activeAgent] : null;
    const active = { activeAgent, activeModel, activeEffort };
    if (unavailable) return { ...active, alaUnavailable: true,
        ...(input.includeLogins ? { logins: Object.fromEntries(CODING_AGENT_NAMES.map(name => [name, false])) } : {}) };
    if (!input.includeLogins) return active;
    const homeReal = await fs.realpath(home);
    const logins = Object.fromEntries(await Promise.all(CODING_AGENT_NAMES.map(async name => {
        // A linked ALA may lack this adapter. Keep the failure local to its passive login check.
        try {
            const files = await api.codingAgentLoginFiles(name, { env });
            const contained = (await Promise.all(files.map(file => insideHome(path.dirname(file), homeReal)))).every(Boolean);
            return [name, contained && (await api.detectCodingAgentLogin(name, { env })).loggedIn === true];
        } catch {
            return [name, false];
        }
    })));
    return { ...active, logins };
}

export async function homeOperation(operation, input, home = process.env.HOME) {
    if (operation === 'opencode_migrate') {
        const { migrateOpenCodeHome } = await import('./opencode-home-migration.mjs');
        return migrateOpenCodeHome({ home, backup: '/migration', binary: input.binary });
    }
    if (operation === 'delete') {
        for (const entry of await fs.readdir(home)) await fs.rm(path.join(home, entry), { recursive: true, force: true });
        return { ok: true };
    }
    if (operation === 'coding_agent_skill') {
        const { installCodingAgentSkill } = await import('./coding-agent-skill.mjs');
        return installCodingAgentSkill(home, input);
    }
    if (operation === 'coding_control') {
        const alaRoot = path.dirname(path.dirname(process.env.ROBOWORK_ALA_ENTRY));
        const { requestNativeControl } = await import(pathToFileURL(path.join(alaRoot, 'src/coding-agents/native-models.mjs')).href);
        try { return await requestNativeControl({ home, id: input.observationId, request: input.request }); }
        catch { return { ok: false, message: 'The agent did not confirm the request. Check the session before retrying.' }; }
    }
    if (operation === 'coding_models') {
        const alaRoot = path.dirname(path.dirname(process.env.ROBOWORK_ALA_ENTRY));
        if (input.request?.action === 'status') {
            const { readNativeModelState } = await import(pathToFileURL(path.join(alaRoot, 'src/coding-agents/native-model-state.mjs')).href);
            return readNativeModelState({ home, id: input.observationId, agent: input.codingAgent });
        }
        const { requestNativeModels } = await import(pathToFileURL(path.join(alaRoot, 'src/coding-agents/native-models.mjs')).href);
        try { return await requestNativeModels({ home, id: input.observationId, request: input.request }); }
        catch (error) { return { ok: false, message: error.code ? 'Model controls are unavailable. Reopen this coding session.' : error.message }; }
    }
    if (operation === 'coding_chat') {
        const { readCodingChat } = await import('./coding-chat.mjs');
        return readCodingChat(home, input, { alaRoot: path.dirname(path.dirname(process.env.ROBOWORK_ALA_ENTRY)) });
    }
    if (operation === 'coding_observation') {
        const alaRoot = path.dirname(path.dirname(process.env.ROBOWORK_ALA_ENTRY));
        const { readNativeAnswer } = await import(pathToFileURL(path.join(alaRoot, 'src/coding-agents/native-observation.mjs')).href);
        return readNativeAnswer({ home, ...input });
    }
    if (operation === 'coding_sessions') {
        const { listCodingSessions } = await import('./coding-sessions.mjs');
        return listCodingSessions(home, input, { alaRoot: path.dirname(path.dirname(process.env.ROBOWORK_ALA_ENTRY)) });
    }
    if (operation === 'git_config_set') {
        const { setGitHomeConfig } = await import('./git-home-config.mjs');
        return setGitHomeConfig(home, { name: input.name, email: input.email });
    }
    if (operation === 'git_config_delete') {
        const { deleteGitHomeConfig } = await import('./git-home-config.mjs');
        return deleteGitHomeConfig(home);
    }
    const { prepareRobotShell } = await import('./robot-shell.mjs');
    const { ensureAgentConfig, DEFAULT_OPENCODE_MODEL, agentConfigPath } = await import('./agent-model-config.mjs');
    const { resolveAlaInstallation } = await import('./ala-installation.mjs');
    if (operation === 'desktop-launchers') {
        const { prepareDesktopLaunchers } = await import('./desktop-launchers.mjs');
        return await prepareDesktopLaunchers(home, input) || { ok: true };
    }
    if (operation === 'ensure' || operation === 'shell') {
        await prepareRobotShell(home, input);
        return { homeTarget: home };
    }
    if (operation === 'config_set') return { record: await ensureAgentConfig(home, input) };
    // Only the status listing outlives an unavailable ALA, and only for that reason.
    let api;
    let unavailable = false;
    try { api = await resolveAlaInstallation({ entry: process.env.ROBOWORK_ALA_ENTRY }); }
    catch (error) { if (operation !== 'status') throw error; unavailable = true; }
    if (operation === 'status') return robotStatus(home, input, { env: process.env, api, unavailable });
    const config = await api.loadConfig(await agentConfigPath(home));
    const agents = await api.discoverCodingAgents({ env: process.env });
    if (operation === 'config') return { homeTarget: home, ...config, defaultModels: { opencode: DEFAULT_OPENCODE_MODEL },
        agents: agents.map(({ name, available }) => ({ name, available })) };
    throw fail('INVALID_INPUT', 'Unknown home operation');
}

if (process.env.ROBOWORK_HELPER === '1' && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try { process.stdout.write(JSON.stringify(await homeOperation(process.argv[2], JSON.parse(process.argv[3] || '{}')))); }
    catch { process.stderr.write('Robot home operation failed\n'); process.exitCode = 1; }
}
