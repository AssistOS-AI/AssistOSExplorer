import { loadCreateAgentClient } from './agent-client.mjs';
import { stateFile, readJsonFile, writeJsonFile } from './robot-state.mjs';
const DEFAULT_ROBOTEAM_ROUTE = 'roboTeamAgent';
export const ROBOTEAM_DELEGATION_KEY = 'roboTeamGitCredentials';

export const ROBOT_CREDENTIAL_CODES = Object.freeze({
    occupied: 'ROBOT_CREDENTIALS_OCCUPIED',
    forbidden: 'ROBOT_CREDENTIALS_FORBIDDEN',
    invalid: 'ROBOT_CREDENTIALS_INVALID',
    notFound: 'ROBOT_NOT_FOUND',
    unavailable: 'ROBOTEAM_UNAVAILABLE',
    signInRequired: 'GIT_SIGN_IN_REQUIRED',
    tokenMissing: 'GIT_TOKEN_MISSING',
    githubLoginUnknown: 'GITHUB_LOGIN_UNKNOWN',
    failed: 'ROBOT_CREDENTIALS_FAILED'
});

const KNOWN_ROBOTEAM_CODES = new Set([
    ROBOT_CREDENTIAL_CODES.occupied,
    ROBOT_CREDENTIAL_CODES.forbidden,
    ROBOT_CREDENTIAL_CODES.invalid,
    ROBOT_CREDENTIAL_CODES.notFound
]);

const UNAVAILABLE_MESSAGE = 'RoboTeam is not available, so git credentials cannot be saved to a robot right now.';

function text(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function isGuest(authInfo) {
    const roles = Array.isArray(authInfo?.user?.roles) ? authInfo.user.roles : [];
    return roles.some((role) => String(role || '').trim().toLowerCase() === 'guest');
}

function hasWorkspaceUser(authInfo) {
    return Boolean(text(authInfo?.user?.id) || text(authInfo?.user?.username)) && !isGuest(authInfo);
}

export function extractRoboTeamDelegationToken(authInfo, key = ROBOTEAM_DELEGATION_KEY) {
    const delegations = authInfo?.delegations && typeof authInfo.delegations === 'object' ? authInfo.delegations : {};
    const direct = text(delegations[key]?.token);
    if (direct) return direct;
    for (const entry of Object.values(delegations)) {
        const target = text(entry?.targetAgentId);
        const token = text(entry?.token);
        if (token && /\/roboTeamAgent$/i.test(target)) return token;
    }
    return '';
}

function resolveRoboTeamRoute() {
    return text(process.env.PLOINKY_ROBOTEAM_ROUTE) || DEFAULT_ROBOTEAM_ROUTE;
}

function failure(code, message, extra = {}) {
    return { ok: false, code, message, ...extra };
}

// Removes every occurrence of the secret from a message, in case a downstream error echoed it.
function redact(message, secret) {
    const value = String(message || '');
    return secret ? value.split(secret).join('[redacted]') : value;
}

function safeParseJson(raw) {
    try { return JSON.parse(raw); } catch { return null; }
}

// Reads the JSON payload of an MCP tool result in any of the shapes AgentServer produces.
export function readToolPayload(result) {
    if (!result || typeof result !== 'object') return null;
    const blocks = Array.isArray(result.content) ? result.content : [];
    const jsonBlock = blocks.find((block) => block?.type === 'json' && block.json && typeof block.json === 'object');
    if (jsonBlock) return { payload: jsonBlock.json, isError: Boolean(result.isError) };
    if (result.structuredContent && typeof result.structuredContent === 'object') {
        return { payload: result.structuredContent, isError: Boolean(result.isError) };
    }
    const textBlock = blocks.find((block) => block?.type === 'text' && typeof block.text === 'string');
    if (textBlock) {
        const parsed = safeParseJson(textBlock.text);
        if (parsed && typeof parsed === 'object') return { payload: parsed, isError: Boolean(result.isError) };
        return { payload: { ok: !result.isError, message: textBlock.text }, isError: Boolean(result.isError) };
    }
    if (!Array.isArray(result.content)) return { payload: result, isError: Boolean(result.isError) };
    return null;
}

function codeFromText(message) {
    for (const code of KNOWN_ROBOTEAM_CODES) {
        if (message.includes(code)) return code;
    }
    if (/already holds git credentials/i.test(message)) return ROBOT_CREDENTIAL_CODES.occupied;
    if (/^robot .+ was not found$/i.test(message)) return ROBOT_CREDENTIAL_CODES.notFound;
    return '';
}

// Maps a RoboTeam error payload or thrown error to a structured failure.
// AgentServer turns a failed RoboTeam tool into an MCP error whose message is the tool's stderr envelope,
// e.g. `MCP error -32603: {"ok":false,"code":"ROBOT_CREDENTIALS_OCCUPIED",...}`; recover that envelope.
function embeddedFailureEnvelope(source) {
    if (!(source instanceof Error)) return null;
    const message = String(source.message || '');
    const start = message.indexOf('{');
    const end = message.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    const parsed = safeParseJson(message.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && parsed.ok === false ? parsed : null;
}

export function mapRoboTeamFailure(source, secret = '') {
    const embedded = embeddedFailureEnvelope(source);
    if (embedded) return mapRoboTeamFailure(embedded, secret);
    const payload = source && typeof source === 'object' ? source : {};
    const nested = payload.error && typeof payload.error === 'object' ? payload.error : null;
    const rawMessage = text(nested?.message) || text(typeof payload.error === 'string' ? payload.error : '')
        || text(payload.message) || text(String(source instanceof Error ? source.message : ''));
    const message = redact(rawMessage, secret);
    const declaredCode = text(nested?.code) || text(payload.code) || text(payload.data?.code);
    const statusCode = Number(payload.statusCode || nested?.statusCode || 0);
    let code = KNOWN_ROBOTEAM_CODES.has(declaredCode) ? declaredCode : codeFromText(message);
    if (!code) {
        const unavailable = declaredCode === 'TARGET_INACTIVE'
            || declaredCode === 'ROBOWORK_UNAVAILABLE'
            || statusCode === 502 || statusCode === 503 || statusCode === 504 || statusCode === 404
            || /ECONNREFUSED|fetch failed|inactive|not installed|unable to load ploinky agent-to-agent client|no route/i.test(message);
        if (unavailable) return failure(ROBOT_CREDENTIAL_CODES.unavailable, UNAVAILABLE_MESSAGE, { available: false });
        if (statusCode === 409) code = ROBOT_CREDENTIAL_CODES.occupied;
        else if (statusCode === 403) code = ROBOT_CREDENTIAL_CODES.forbidden;
    }
    return failure(code || ROBOT_CREDENTIAL_CODES.failed, message || 'The robot credential request failed.');
}

export async function callRoboTeam(toolName, args, { authInfo, createAgentClient, secret = '' }) {
    const userDelegationToken = extractRoboTeamDelegationToken(authInfo);
    if (!userDelegationToken) {
        return failure(ROBOT_CREDENTIAL_CODES.unavailable, UNAVAILABLE_MESSAGE, { available: false });
    }
    let client = null;
    try {
        const factory = createAgentClient || await loadCreateAgentClient();
        client = await factory(resolveRoboTeamRoute(), { userDelegationToken });
        const read = readToolPayload(await client.callTool(toolName, args));
        if (!read) return failure(ROBOT_CREDENTIAL_CODES.failed, 'RoboTeam returned an invalid response.');
        if (read.isError || read.payload?.ok === false) return mapRoboTeamFailure(read.payload, secret);
        return { ok: true, payload: read.payload };
    } catch (error) {
        return mapRoboTeamFailure(error, secret);
    } finally {
        if (client && typeof client.close === 'function') {
            await client.close().catch(() => {});
        }
    }
}

function normalizeSavedBy(value) {
    const savedBy = value && typeof value === 'object' ? value : {};
    return { id: text(String(savedBy.id ?? '')), username: text(savedBy.username) };
}

function normalizeCredentials(value) {
    const credentials = value && typeof value === 'object' ? value : {};
    if (credentials.configured !== true) return { configured: false };
    return {
        name: text(credentials.name), email: text(credentials.email),
        activeMethod: credentials.activeMethod || 'token',
        methods: credentials.methods || { token: false, github: false },
        githubUser: credentials.githubUser || null,
        configured: true,
        readable: credentials.readable !== false,
        githubLogin: text(credentials.githubLogin),
        savedBy: normalizeSavedBy(credentials.savedBy),
        savedAt: text(credentials.savedAt)
    };
}

function normalizeRobotReference(value) {
    const robot = value && typeof value === 'object' ? value : {};
    return { id: text(String(robot.id ?? '')), name: text(robot.name), isDefault: robot.isDefault === true };
}

export async function listRobotCredentialTargets({ authInfo, createAgentClient } = {}) {
    if (!hasWorkspaceUser(authInfo)) {
        return failure(ROBOT_CREDENTIAL_CODES.signInRequired, 'Saving git credentials to a robot requires a signed-in workspace user.', { available: false });
    }
    const response = await callRoboTeam('robot_git_credentials_targets', {}, { authInfo, createAgentClient });
    if (!response.ok) return response;
    const payload = response.payload || {};
    const robots = (Array.isArray(payload.robots) ? payload.robots : [])
        .map((robot) => ({ ...normalizeRobotReference(robot), credentials: normalizeCredentials(robot?.credentials) }))
        .filter((robot) => robot.name);
    return {
        ok: true,
        available: true,
        robots,
        canAdmin: payload.canAdmin === true,
        userId: text(String(payload.userId ?? ''))
    };
}


function checked(response) {
    if (!response.ok) throw new Error(response.message || 'Git robot request failed.');
    return response.payload;
}

export async function robotContext({ workspaceRoot, authInfo, robotId, createAgentClient } = {}) {
    const targets = await listRobotCredentialTargets({ authInfo, createAgentClient });
    if (!targets.ok) throw new Error(targets.message);
    const file = stateFile(workspaceRoot, authInfo, 'selection');
    const preference = await readJsonFile(workspaceRoot, file, {});
    const fallback = targets.robots.find(robot => robot.isDefault);
    const active = targets.robots.find(robot => robot.id === preference.robotId) || fallback;
    const robot = robotId ? targets.robots.find(robot => robot.id === robotId) : active;
    if (!robot) throw new Error('Git robot was not found.');
    return { ...targets, robot, activeRobotId: active?.id || '', selectionReset: Boolean(preference.robotId && preference.robotId !== active?.id) };
}

export async function selectGitRobot(options) {
    const context = await robotContext(options);
    await writeJsonFile(options.workspaceRoot, stateFile(options.workspaceRoot, options.authInfo, 'selection'), { robotId: context.robot.id });
    return { ok: true, robotId: context.robot.id };
}

export async function readRobotCredentials(options) {
    const context = await robotContext(options);
    if (context.robot.credentials?.configured && context.robot.credentials.readable === false) throw new Error('Git robot credentials are unavailable. Configure this robot again.');
    const value = checked(await callRoboTeam('robot_git_credentials_read', { robotId: context.robot.id }, options));
    return { ...value, robot: context.robot };
}

export async function updateRobotCredentials(options) {
    const context = await robotContext(options);
    const input = Object.fromEntries(['token', 'name', 'email', 'method', 'activeMethod', 'removeMethod', 'githubLogin', 'githubUser'].filter(key => options[key] !== undefined).map(key => [key, options[key]]));
    return checked(await callRoboTeam('robot_git_credentials_update', { ...input, robotId: context.robot.id }, { ...options, secret: options.token || '' }));
}

export const saveRobotCredentials = updateRobotCredentials;
export async function deleteRobotCredentials(options) {
    const context = await robotContext(options);
    return checked(await callRoboTeam('robot_git_credentials_delete', { robotId: context.robot.id }, options));
}
