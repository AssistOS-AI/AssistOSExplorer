import { safeChatEvent } from './coding-chat.mjs';
import { codingSessionInstructions } from './coding-session-instructions.mjs';
import fs from 'node:fs/promises';
import { createCodingSessionIndex } from './coding-session-index.mjs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { directoryIdentity, fail, robotId } from './robot-paths.mjs';
import { CODING_AGENT_NAMES, robotCodingAgents } from './coding-agents.mjs';
import { SKILL_CONTENT_LIMIT, SKILL_NAME } from './coding-agent-skill.mjs';
import { TOOL_SESSION_CHECK_MS } from './constants.mjs';
import { NATIVE_SESSION_ID, codingSessionArguments, codingSessionInterrupt, codingSessionCapabilities, presetsSessionId } from './coding-sessions.mjs';
import { readCodingPresentation } from './coding-session-presentation.mjs';

export const TERMINAL_PROFILE_ADMIN_REQUIRED = 'administrator access by a signed-in user is required';
// RoboTeam creates this robot and never deletes it; a launch without a robot name uses it.
export const DEFAULT_ROBOT_NAME = 'default';
const ROBOT_REFERENCE = /^[^\u0000-\u001f\u007f]{1,80}$/u;
const CONVERSATION_DESCRIPTOR_LIFETIME_MS = 24 * 60 * 60_000;
export function terminalProfileAccess(access) {
    return access?.ok === true && access.internal === false && access.canAdmin === true
        && typeof access.principal === 'string' && /^user:.+/u.test(access.principal)
        ? { ok: true } : { ok: false, status: 403, error: TERMINAL_PROFILE_ADMIN_REQUIRED };
}

// `<robot>.<environment>` opens the robot shell; `<robot>.<environment>.<coding agent>` opens that coding agent in the
// same sandbox instead of the shell. A fourth part names its conversation: `r-<id>` resumes the native session <id>,
// `n-<id>` opens a new one under the identifier <id> chosen in advance; `p-<id>` is an immutable launch descriptor.
export function parseTerminalProfile(value) {
    if (typeof value !== 'string' || value.length > 128) throw fail('INVALID_INPUT', 'Invalid terminal profile');
    const parts = value.split('.');
    if (parts.length < 2 || parts.length > 4 || !/^[A-Za-z0-9_-]{1,96}$/u.test(parts[1])
        || (parts.length >= 3 && !CODING_AGENT_NAMES.includes(parts[2]))) throw fail('INVALID_INPUT', 'Invalid terminal profile');
    const session = parts[3] === undefined ? null : parts[3].match(/^([rnp])-(.+)$/u);
    if (parts.length === 4 && (!session || !NATIVE_SESSION_ID.test(session[2]))) throw fail('INVALID_INPUT', 'Invalid terminal profile');
    return { id: robotId(parts[0]), key: parts[1], codingAgent: parts[2] || null,
        resume: session?.[1] === 'r' ? session[2] : null, sessionId: session?.[1] === 'n' ? session[2] : null,
        ...(session?.[1] === 'p' ? { launchId: session[2] } : {}) };
}

function plainBody(body, keys) {
    return body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).sort().join(',') === [...keys].sort().join(',');
}

const validRobot = robot => robot === null || (typeof robot === 'string' && ROBOT_REFERENCE.test(robot));
const validAgent = codingAgent => typeof codingAgent === 'string' && /^[a-z][a-z0-9-]{0,31}$/u.test(codingAgent);
// The workspace-relative folder the caller works in; '' is the workspace root.
const validDirectory = directory => typeof directory === 'string' && directory.length <= 4096 && !/[\u0000-\u001f\u007f\\]/u.test(directory)
    && !directory.startsWith('/') && !directory.split('/').some(segment => segment === '..' || segment === '.');

// The bodies of the coding session routes: exactly these keys, robot a name, an id or null for the default robot.
export function codingSessionInput(route, body) {
    if (route === 'presentation') return plainBody(body, ['robot', 'codingAgent', 'directory', 'observationId'])
        && validRobot(body.robot) && validAgent(body.codingAgent) && validDirectory(body.directory)
        && /^[a-f0-9-]{36}$/u.test(body.observationId || '') ? body : null;
    if (route === 'index') return plainBody(body, ['directory']) && validDirectory(body.directory) ? { directory: body.directory } : null;
    if (route === 'robots' || route === 'readiness') return plainBody(body, []) ? {} : null;
    if (route === 'agents') return plainBody(body, ['robot']) && validRobot(body.robot) ? { robot: body.robot } : null;
    if (['history', 'sync-history', 'login'].includes(route)) {
        return plainBody(body, ['robot', 'codingAgent', 'directory']) && validRobot(body.robot) && validAgent(body.codingAgent)
            && validDirectory(body.directory) ? { robot: body.robot, codingAgent: body.codingAgent, directory: body.directory } : null;
    }
    if (route === 'models') {
        const request = body?.request;
        const model = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\s\u0000-\u001f\u007f]/u.test(value);
        const valid = ['status', 'usage'].includes(request?.action) ? plainBody(request, ['action'])
            : request?.action === 'set' ? plainBody(request, ['action', 'model', ...(Object.hasOwn(request, 'effort') ? ['effort'] : [])])
                && model(request.model) && (!Object.hasOwn(request, 'effort') || request.effort === null
                    || typeof request.effort === 'string' && /^[A-Za-z0-9_-]{1,32}$/u.test(request.effort))
            : request?.action === 'list' && plainBody(request, ['action', 'query', 'offset'])
                && typeof request.query === 'string' && request.query.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(request.query)
                && Number.isSafeInteger(request.offset) && request.offset >= 0 && request.offset <= 10000;
        return valid && plainBody(body, ['robot', 'codingAgent', 'directory', 'observationId', 'request'])
            && validRobot(body.robot) && validAgent(body.codingAgent) && validDirectory(body.directory)
            && /^[a-f0-9-]{36}$/u.test(body.observationId || '') ? body : null;
    }
    if (route === 'control') {
        const request = body?.request;
        const valid = request?.action === 'interrupt' ? plainBody(request, ['action'])
            : request?.action === 'send' && plainBody(request, ['action', 'text'])
                && typeof request.text === 'string' && request.text.trim().length > 0
                && Buffer.byteLength(request.text) <= 12000 && !request.text.trimStart().startsWith('/')
                && !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(request.text);
        return valid && plainBody(body, ['robot', 'codingAgent', 'directory', 'observationId', 'request'])
            && validRobot(body.robot) && validAgent(body.codingAgent) && validDirectory(body.directory)
            && /^[a-f0-9-]{36}$/u.test(body.observationId || '') ? body : null;
    }
    if (route === 'chat') {
        return plainBody(body, ['robot', 'codingAgent', 'directory', 'observationId', 'cursor', 'pending',
            ...(Object.hasOwn(body || {}, 'history') ? ['history'] : [])])
            && (body.history === undefined || typeof body.history === 'boolean')
            && validRobot(body.robot) && validAgent(body.codingAgent) && validDirectory(body.directory)
            && /^[a-f0-9-]{36}$/u.test(body.observationId || '')
            && Number.isSafeInteger(body.cursor) && body.cursor >= 0 && body.cursor <= 65 * 1024 * 1024
            && (body.pending === null || plainBody(body.pending, ['type', 'sessionId', 'turnId', 'text'])
                && body.pending.type === 'prompt' && safeChatEvent(body.pending)) ? body : null;
    }
    if (route === 'observe') {
        return plainBody(body, ['robot', 'codingAgent', 'directory', 'observationId', 'cursor', 'prompt'])
            && validRobot(body.robot) && validAgent(body.codingAgent) && validDirectory(body.directory)
            && /^[a-f0-9-]{36}$/u.test(body.observationId || '')
            && (body.cursor === null || Number.isSafeInteger(body.cursor) && body.cursor >= 0)
            && (body.prompt === null || typeof body.prompt === 'string' && body.prompt.length <= 16384) ? body : null;
    }
    if (route === 'launch') {
        // Instructions configure the native session without submitting a user turn.
        if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
        const optional = ['skill', 'systemPrompt', 'controlId', 'surface'];
        if (body.surface !== undefined && !['terminal', 'webchat'].includes(body.surface)) return null;
        if (body.controlId !== undefined && !/^[a-f0-9-]{36}$/u.test(body.controlId)) return null;
        const systemPrompt = body.systemPrompt ?? null;
        if (systemPrompt !== null && (typeof systemPrompt !== 'string' || systemPrompt.includes('\0')
            || Buffer.byteLength(systemPrompt) > 16384)) return null;
        if (Object.keys(body).some(key => !['robot', 'codingAgent', 'directory', 'resume', ...optional].includes(key))) return null;
        const skill = body.skill === undefined ? null : body.skill;
        if (skill !== null && !(plainBody(skill, ['name', 'text']) && SKILL_NAME.test(skill.name)
            && typeof skill.text === 'string' && Buffer.byteLength(skill.text) <= SKILL_CONTENT_LIMIT)) return null;
        return plainBody(body, ['robot', 'codingAgent', 'directory', 'resume', ...optional].filter(key => key in body))
            && validRobot(body.robot) && validAgent(body.codingAgent) && validDirectory(body.directory)
            && (body.resume === null || (typeof body.resume === 'string' && NATIVE_SESSION_ID.test(body.resume)))
            ? { robot: body.robot, codingAgent: body.codingAgent, directory: body.directory, resume: body.resume, skill, ...(body.surface ? { surface: body.surface } : {}), ...(body.controlId ? { controlId: body.controlId } : {}), ...(systemPrompt !== null ? { systemPrompt } : {}) }
            : null;
    }
    return null;
}

// These directories are service-owned. No robot-controlled home is traversed here.
export async function terminalDirectory(directory, { create = false, empty = false } = {}) {
    if (create) await fs.mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(directory) !== directory
        || typeof process.getuid === 'function' && stat.uid !== process.getuid()
        || empty && (await fs.readdir(directory)).length) throw fail('UNSAFE_STORAGE', 'Terminal storage is unavailable', 409);
    return stat;
}

export async function ensureTerminalStub(paths, id, { empty = true } = {}) {
    robotId(id);
    let directory = paths.robotsDir;
    await terminalDirectory(directory);
    for (const segment of [id, 'terminal']) {
        directory = path.join(directory, segment);
        await terminalDirectory(directory, { create: true, empty: empty && segment === 'terminal' });
    }
    return directory;
}

// Removes the stub folder and the prepared descriptors of a deleted robot.
export async function removeTerminalState(paths, id) {
    robotId(id);
    await fs.rm(path.join(paths.robot(id), 'terminal'), { recursive: true, force: true });
    const stateRoot = path.join(paths.dataDir, 'server-state', 'terminal');
    for (const name of await fs.readdir(stateRoot).catch(() => [])) if (name.startsWith(id + '.')) await fs.rm(path.join(stateRoot, name), { force: true });
}

export function createTerminalProfiles({ workerControl = null, paths, robots, toolCache, homeOperation, environment, runtimeBundle,
    codingReadiness = { read: () => ({ ok: true, ready: false, phase: 'preparing' }) },
    sessionCatalogs = { argumentsFor: codingSessionArguments, interruptFor: codingSessionInterrupt, capabilitiesFor: codingSessionCapabilities, presetsSessionId } }) {
    const stateRoot = path.join(paths.dataDir, 'server-state', 'terminal');
    const stub = id => path.join(paths.robot(id), 'terminal');
    const recordPath = profile => path.join(stateRoot, profile + '.json');
    const prepareOperations = new Map();
    const indexRoot = path.join(paths.dataDir, 'server-state', 'coding-session-index');
    const sessionIndex = createCodingSessionIndex({ root: indexRoot,
        ensureDirectory: async () => {
            await terminalDirectory(path.dirname(indexRoot), { create: true });
            await terminalDirectory(indexRoot, { create: true });
        },
        robots: async () => (await sessionRobots()).robots, agents: CODING_AGENT_NAMES,
        history: async (robot, codingAgent, directory, { all, launches }) => {
            await requireWorkingFolder(directory);
            return homeOperation(robot, 'coding_sessions', { codingAgent, cwd: absoluteFolder(directory),
                ...(all ? { all: true } : {}), ...(launches.length ? { launches } : {}) });
        },
    });
    async function indexedSessions(input) {
        await requireWorkingFolder(input.directory);
        return sessionIndex.list(input.directory);
    }

    async function selection(profile) {
        const { id, key, codingAgent, resume, sessionId } = parseTerminalProfile(profile);
        // Every supported coding agent is installed in the robot shell, so a terminal may open any of them.
        const robot = await robots.require(id);
        const selected = key === 'default' ? null : (await environment.list()).find(entry => entry.key === key);
        if (key !== 'default' && !selected) throw fail('ENVIRONMENT_UNAVAILABLE', 'Terminal environment is unavailable', 409);
        if (selected) await environment.require(selected.ref, { retry: true });
        return { id, key, codingAgent, resume, sessionId, robot, environment: selected?.ref || null };
    }

    async function knownRobots() {
        const records = [];
        for (const id of await fs.readdir(paths.robotsDir)) {
            if (id.startsWith('.')) continue;
            const record = await robots.require(id).catch(error => { if (error.code !== 'UNKNOWN_ROBOT') throw error; return null; });
            if (record) records.push(record);
        }
        return records;
    }

    // A robot is named by its id or by its name; no name selects the default robot.
    async function findRobot(reference) {
        const records = await knownRobots();
        const wanted = reference === null ? DEFAULT_ROBOT_NAME : reference.trim();
        const byId = reference === null ? undefined : records.find(record => record.id === wanted);
        if (byId) return byId;
        const byName = records.filter(record => String(record.name || '').toLowerCase() === wanted.toLowerCase());
        if (byName.length === 1) return byName[0];
        if (byName.length > 1) {
            throw fail('ROBOT_AMBIGUOUS', `Several robots are named ${wanted}; use one of their ids: ${byName.map(record => record.id).join(', ')}`, 409);
        }
        const known = records.map(record => record.name).sort((a, b) => a.localeCompare(b)).join(', ') || 'none';
        throw fail('UNKNOWN_ROBOT', reference === null
            ? `The default robot does not exist yet; open RoboTeam once to create it. Robots: ${known}`
            : `Unknown robot ${wanted}. Robots: ${known}`, 404);
    }

    async function activeCodingAgent(robot) {
        const enabled = robotCodingAgents(robot);
        try {
            const status = await robots.status({ robotIds: [robot.id] });
            const active = status?.robots?.[0]?.activeAgent;
            return enabled.includes(active) ? active : enabled[0];
        } catch { return enabled[0]; }
    }

    // The same check the robot terminal makes once it starts, answered before anything opens.
    async function requireWorkingFolder(directory) {
        try {
            await paths.interactiveCwd(directory ? path.join(paths.workspaceRoot, ...directory.split('/')) : paths.workspaceRoot, { allowWorkspaceRoot: true });
        } catch (error) {
            throw fail('CWD_REFUSED', `A robot cannot open in ${directory || 'the workspace root'} (${error.message}). `
                + 'Choose the workspace root or a non-private folder inside the workspace.', 409);
        }
    }

    // Coding sessions offer every supported coding agent, whatever the robot's own runs use.
    function supportedCodingAgent(codingAgent) {
        if (!CODING_AGENT_NAMES.includes(codingAgent)) {
            throw fail('UNKNOWN_CODING_AGENT', `Unknown coding agent ${codingAgent}. Coding agents: ${CODING_AGENT_NAMES.join(', ')}`, 404);
        }
        return codingAgent;
    }

    const absoluteFolder = directory => directory ? path.join(paths.workspaceRoot, ...directory.split('/')) : paths.workspaceRoot;

    // The robots a person may open coding sessions for, the default robot first.
    async function sessionRobots() {
        const records = await knownRobots();
        const isDefault = record => String(record.name || '').toLowerCase() === DEFAULT_ROBOT_NAME;
        records.sort((a, b) => Number(isDefault(b)) - Number(isDefault(a)) || String(a.name).localeCompare(String(b.name)) || a.id.localeCompare(b.id));
        return { ok: true, robots: records.map(record => ({ id: record.id, name: record.name, default: isDefault(record) })),
            codingAgents: [...CODING_AGENT_NAMES] };
    }

    async function sessionAgents(input) {
        const robot = await findRobot(input.robot);
        return { ok: true, robot: { id: robot.id, name: robot.name }, active: await activeCodingAgent(robot),
            codingAgents: [...CODING_AGENT_NAMES] };
    }

    // The conversations a person started with this coding agent of the robot in the folder, read from the robot
    // home by the confined home helper.
    async function sessionHistory(input) {
        await requireWorkingFolder(input.directory);
        const robot = await findRobot(input.robot);
        const codingAgent = supportedCodingAgent(input.codingAgent);
        const { sessions, sessionBindingSupported } = await sessionIndex.refresh(input.directory, robot, codingAgent, false);
        return { ok: true, robot: { id: robot.id, name: robot.name }, codingAgent, sessions: Array.isArray(sessions) ? sessions : [],
            ...(sessionBindingSupported ? { sessionBindingSupported: true } : {}) };
    }

    async function chat(input) {
        await requireWorkingFolder(input.directory);
        const robot = await findRobot(input.robot);
        supportedCodingAgent(input.codingAgent);
        let launchHistory = null;
        if (input.history) {
            const profile = `${robot.id}.default.${input.codingAgent}.p-${input.observationId}`;
            let handle;
            try {
                handle = await fs.open(recordPath(profile), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
                const stat = await handle.stat();
                if (!stat.isFile() || stat.size > 65536) throw new Error('Invalid launch descriptor');
                const descriptor = JSON.parse(await handle.readFile('utf8'));
                if (descriptor.profile !== profile) throw new Error('Launch profile mismatch');
                launchHistory = { args: descriptor.codingAgentArgs || [], before: Math.floor(stat.mtimeMs),
                    cwd: absoluteFolder(input.directory) };
            } catch { /* The live stream remains available when saved history cannot be read. */ }
            finally { await handle?.close(); }
        }
        return { ...await homeOperation(robot.id, 'coding_chat', { ...input, ...(input.history ? { launchHistory } : {}) }), ok: true };
    }

    async function models(input) {
        await requireWorkingFolder(input.directory);
        const robot = await findRobot(input.robot);
        supportedCodingAgent(input.codingAgent);
        return homeOperation(robot.id, 'coding_models', input);
    }

    async function control(input) {
        await requireWorkingFolder(input.directory);
        const robot = await findRobot(input.robot);
        supportedCodingAgent(input.codingAgent);
        return homeOperation(robot.id, 'coding_control', input);
    }

    async function login(input) {
        await requireWorkingFolder(input.directory);
        const robot = await findRobot(input.robot);
        const agent = supportedCodingAgent(input.codingAgent);
        // The same native, unobserved profile used by RoboTeam's login action.
        return prepareNow(`${robot.id}.default.${agent}`);
    }

    async function observe(input) {
        await requireWorkingFolder(input.directory);
        const robot = await findRobot(input.robot);
        const codingAgent = supportedCodingAgent(input.codingAgent);
        const result = await homeOperation(robot.id, 'coding_observation', {
            id: input.observationId, cursor: input.cursor, prompt: input.prompt, agent: codingAgent,
        });
        return { ...result, ok: true };
    }

    async function syncHistory(input) {
        await requireWorkingFolder(input.directory);
        const robot = await findRobot(input.robot);
        const codingAgent = supportedCodingAgent(input.codingAgent);
        await sessionIndex.refresh(input.directory, robot, codingAgent);
        return { ok: true };
    }

    // Prepares a coding session for a robot: the caller opens the returned profile like any other terminal profile,
    // in the folder of its choice. A new conversation of an agent that accepts an identifier chosen in advance
    // carries it, so the caller knows which native session the terminal holds.
    async function presentation(input) {
        await requireWorkingFolder(input.directory);
        const robot = await findRobot(input.robot), agent = supportedCodingAgent(input.codingAgent);
        const ala = await runtimeBundle.prepareAla();
        const capabilities = await sessionCatalogs.capabilitiesFor(ala.path || path.dirname(path.dirname(ala.entry)), agent);
        const profile = `${robot.id}.default.${agent}.p-${input.observationId}`;
        return readCodingPresentation(recordPath(profile), { profile, directory: input.directory }, capabilities);
    }

    async function launch(input, principal = null) {
        await requireWorkingFolder(input.directory);
        const systemPrompt = codingSessionInstructions({ workspaceRoot: paths.workspaceRoot,
            directory: input.directory, systemPrompt: input.systemPrompt || '' });
        const robot = await findRobot(input.robot);
        const codingAgent = supportedCodingAgent(input.codingAgent);
        const ala = await runtimeBundle.prepareAla();
        const alaPath = ala.path || path.dirname(path.dirname(ala.entry));
        let saved = input.resume ? await sessionIndex.lookup(input.directory, robot.id, codingAgent, input.resume) : null;
        if (saved?.nativePending) {
            // Resolve any native history written since the last scan before deciding
            // that an empty saved session needs a fresh native conversation.
            await sessionIndex.refresh(input.directory, robot, codingAgent);
            saved = await sessionIndex.lookup(input.directory, robot.id, codingAgent, input.resume);
        }
        const resume = saved?.nativePending ? null : saved?.id || input.resume;
        const presetsId = await sessionCatalogs.presetsSessionId(alaPath, codingAgent);
        const nativeSessionId = resume || (presetsId ? saved?.id || randomUUID() : null);
        let historyBefore = null;
        if (!nativeSessionId) {
            // History helps retain timer preferences, but an unavailable catalog must not prevent launch.
            try {
                const { sessions } = await homeOperation(robot.id, 'coding_sessions', { codingAgent, cwd: absoluteFolder(input.directory), all: true });
                if (Array.isArray(sessions) && sessions.length <= 1000) historyBefore = sessions.map(entry => entry.id);
            } catch { /* Leave the native conversation unbound when its baseline is unknown. */ }
        }
        // The role skill is installed before the terminal starts, so the agent
        // discovers it as its own instructions.
        const skill = input.skill
            ? (await homeOperation(robot.id, 'coding_agent_skill', { codingAgent, ...input.skill })).installed === true
            : false;
        const observationId = randomUUID();
        const profile = `${robot.id}.default.${codingAgent}.p-${observationId}`;
        const controlDirectory = input.controlId ? workerControl?.claim(input.controlId, principal, profile) : null;
        if (input.controlId && !controlDirectory) throw fail('CONTROL_UNAVAILABLE', 'Worker control unavailable', 409);
        await prepareNow(profile, { systemPrompt, controlDirectory, observationId, surface: input.surface || 'webchat', directory: input.directory,
            resume, sessionId: resume ? null : nativeSessionId });
        await sessionIndex.launched(input.directory, robot, codingAgent, {
            id: saved?.id || nativeSessionId || `pending-${observationId}`, observationId, pending: !resume,
        });
        return { ok: true, profile, robot: { id: robot.id, name: robot.name }, codingAgent, nativeSessionId, skill, historyBefore,
            ...(sessionCatalogs.interruptFor ? { interruptInput: await sessionCatalogs.interruptFor(alaPath, codingAgent) } : {}) };
    }

    async function catalog() {
        const profiles = [];
        for (const id of await fs.readdir(paths.robotsDir)) {
            if (id.startsWith('.')) continue;
            const record = await robots.require(id).catch(error => { if (error.code !== 'UNKNOWN_ROBOT') throw error; return null; });
            if (!record) continue;
            profiles.push({ id: record.id, label: record.name });
        }
        profiles.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
        const environments = [{ key: 'default', label: 'RoboWork (default)', available: true, reason: '' },
            ...(await environment.list()).map(({ key, name, available, reason }) => ({ key, label: name, available, reason }))];
        return { ok: true, profiles, environments };
    }

    async function resolve(profile) {
        try {
            const { id, robot } = await selection(profile);
            await terminalDirectory(stub(id), { empty: true });
            return { allowed: true, profile: { id: profile, label: robot.name, home: { root: 'robots', path: `${id}/terminal` } } };
        } catch { return { allowed: false }; }
    }

    async function resolveLive(profile) {
        try {
            const { id, key, codingAgent } = parseTerminalProfile(profile);
            if (key !== 'default' || codingAgent) return { allowed: false };
            const robot = await robots.require(id);
            await directoryIdentity(paths.home(id));
            return { allowed: true, profile: { id: profile, label: robot.name,
                home: { root: 'robots', path: `${id}/home` } } };
        } catch { return { allowed: false }; }
    }

    // A conversation profile is prepared once per launch; its descriptor is only read when that terminal starts.
    async function pruneConversationDescriptors(now = Date.now()) {
        for (const name of await fs.readdir(stateRoot).catch(() => [])) {
            if (!/^[^.]+\.[^.]+\.[^.]+\.[rnp]-[A-Za-z0-9_-]+\.json$/u.test(name)) continue;
            const file = path.join(stateRoot, name);
            const stat = await fs.lstat(file).catch(() => null);
            if (stat?.isFile() && now - stat.mtimeMs > CONVERSATION_DESCRIPTOR_LIFETIME_MS) await fs.rm(file, { force: true });
        }
    }

    async function prepareNow(profile, instructions = null) {
        if (prepareOperations.has(profile)) return prepareOperations.get(profile);
        const operation = (async () => {
            const selected = await selection(profile);
            if (parseTerminalProfile(profile).launchId && !instructions) {
                // Prepared prompt-bearing profiles are immutable. WebTTY prepares a returned profile again.
                const stored = JSON.parse(await fs.readFile(recordPath(profile), 'utf8'));
                if (stored.profile !== profile || typeof stored.systemPrompt !== 'string') {
                    throw fail('PROFILE_REFUSED', 'Terminal profile is unavailable', 409);
                }
                return { ok: true, id: profile, label: selected.robot.name,
                    root: `.data/robots/${selected.id}/terminal` };
            }
            if (instructions) Object.assign(selected, instructions);
            const tools = await toolCache.prepareShellTools(undefined, { maxAgeMs: TOOL_SESSION_CHECK_MS });
            const bundle = selected.environment ? await runtimeBundle.prepare()
                : { ala: await runtimeBundle.prepareAla(), bwrap: { bin: '/usr/bin/bwrap' } };
            if (selected.environment) await environment.prepare(selected.environment);
            await homeOperation(selected.id, 'shell', { codingAgents: selected.robot.codingAgents,
                binPath: tools.binPath, cacheRoot: toolCache.root });
            await ensureTerminalStub(paths, selected.id);
            for (const directory of [path.dirname(stateRoot), stateRoot]) await terminalDirectory(directory, { create: true });
            const stat = await terminalDirectory(stub(selected.id), { empty: true });
            const alaPath = bundle.ala.path || path.dirname(path.dirname(bundle.ala.entry));
            const codingAgentArgs = selected.resume || selected.sessionId
                ? await sessionCatalogs.argumentsFor(alaPath, selected.codingAgent, { resume: selected.resume, sessionId: selected.sessionId }) : [];
            await pruneConversationDescriptors();
            const descriptor = { profile, id: selected.id, environment: selected.environment,
                workspaceRoot: paths.workspaceRoot, dataDir: paths.dataDir, robotsDir: paths.robotsDir, binPath: tools.binPath,
                cacheRoot: toolCache.root, alaEntry: bundle.ala.entry || path.join(bundle.ala.path, 'bin', 'ala.mjs'), bwrap: bundle.bwrap.bin,
                stub: { path: stub(selected.id), dev: stat.dev, ino: stat.ino },
                ...(selected.codingAgent ? { codingAgent: selected.codingAgent, codingAgentArgs } : {}),
                ...(instructions ? { systemPrompt: instructions.systemPrompt, observationId: instructions.observationId, surface: instructions.surface, directory: instructions.directory, ...(instructions.controlDirectory ? { controlDirectory: instructions.controlDirectory } : {}) } : {}) };
            const temporary = path.join(stateRoot, '.' + randomUUID());
            await fs.writeFile(temporary, JSON.stringify(descriptor), { mode: 0o600, flag: 'wx' });
            await fs.rename(temporary, recordPath(profile));
            return { ok: true, id: profile, label: selected.robot.name,
                root: `.data/robots/${selected.id}/terminal` };
        })();
        prepareOperations.set(profile, operation);
        try { return await operation; } finally { prepareOperations.delete(profile); }
    }

    const selectedPreparations = new Map();
    async function prepare(profile) {
        const { key } = parseTerminalProfile(profile);
        if (key === 'default') return prepareNow(profile);
        let entry = selectedPreparations.get(profile);
        if (entry?.state === 'ready') { selectedPreparations.delete(profile); return entry.result; }
        if (entry?.state === 'failed') { selectedPreparations.delete(profile); throw entry.error; }
        if (!entry) {
            // Validate the choice before returning a retry response.
            await selection(profile);
            entry = { state: 'preparing' };
            selectedPreparations.set(profile, entry);
            void prepareNow(profile).then(result => { entry.state = 'ready'; entry.result = result; },
                error => { entry.state = 'failed'; entry.error = error; });
        }
        throw fail('TERMINAL_PREPARING', 'Terminal environment is preparing; retry shortly.', 409);
    }

    async function handle(req, res, url, access) {
        const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
        const authority = terminalProfileAccess(access);
        if (!authority.ok) return reply(403, { ok: false, error: authority.error });
        const pathname = url.pathname.replace(/^\/base-agent-additional-server\/roboWorkAgent\/3001/u, '');
        const body = access.body ? JSON.parse(access.body.toString('utf8') || '{}') : {};
        if (pathname === '/api/terminal-profiles' && req.method === 'GET') return reply(200, await catalog());
        const controlRoute = pathname.match(/^\/api\/coding-sessions\/control-(create|poll|close)$/u);
        if (controlRoute && req.method === 'POST' && workerControl) {
            const operation = controlRoute[1];
            if (operation === 'create' && plainBody(body, [])) return reply(200, await workerControl.create(access.principal));
            if (operation === 'poll' && (plainBody(body, ['id', 'results', 'profile'])
                || plainBody(body, ['id', 'results', 'profile', 'validateOnly']) && body.validateOnly === true)
                && typeof body.profile === 'string') return reply(200, workerControl.poll(body.id, access.principal, body.results, body.profile, body.validateOnly === true));
            if (operation === 'close' && plainBody(body, ['id'])) return reply(200, await workerControl.remove(body.id, access.principal));
            return reply(400, { ok: false, error: 'Invalid control request' });
        }
        const sessionRoute = pathname.match(/^\/api\/coding-sessions\/(readiness|robots|agents|history|sync-history|launch|presentation|index|observe|chat|models|control|login)$/u);
        if (sessionRoute && req.method === 'POST') {
            const input = codingSessionInput(sessionRoute[1], body);
            if (!input) return reply(400, { ok: false, error: 'Invalid coding session request' });
            const operation = { readiness: () => codingReadiness.read(), robots: sessionRobots, agents: sessionAgents, history: sessionHistory, observe, chat, models, control, login, 'sync-history': syncHistory, launch, presentation,
                index: input => indexedSessions(input) }[sessionRoute[1]];
            try { return reply(200, await operation(input, access.principal)); }
            catch (error) {
                if (!error.statusCode) throw error;
                return reply(error.statusCode, { ok: false, code: error.code, error: error.message });
            }
        }
        if (pathname === '/api/terminal-profiles/resolve' && req.method === 'POST') {
            if (body && !Array.isArray(body) && Object.keys(body).sort().join(',') === 'id,version' && body.version === 1) return reply(200, await resolve(body.id));
            if (body && !Array.isArray(body) && Object.keys(body).sort().join(',') === 'action,id,mode,version'
                && body.version === 2 && body.action === 'resolve' && body.mode === 'live-agent') return reply(200, await resolveLive(body.id));
            return reply(400, { ok: false, error: 'Invalid terminal profile request' });
        }
        const match = pathname.match(/^\/api\/terminal-profiles\/([^/]+)\/prepare$/u);
        if (match && req.method === 'POST') {
            if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) return reply(400, { ok: false, error: 'Invalid terminal preparation request' });
            try { return reply(200, await prepare(decodeURIComponent(match[1]))); }
            catch (error) {
                if (error.code === 'TERMINAL_PREPARING') return reply(409, { ok: false, error: 'TERMINAL_PREPARING', message: error.message });
                throw error;
            }
        }
        return reply(404, { ok: false, error: 'not_found' });
    }
    return { handle, catalog, resolve, resolveLive, prepare, launch, sessionRobots, sessionAgents, sessionHistory, indexedSessions, sessionIndex };
}
