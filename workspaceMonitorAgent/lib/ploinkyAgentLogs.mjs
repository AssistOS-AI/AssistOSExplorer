import { callPloinkyLogs } from './ploinkyLogs.mjs';

const UNSUPPORTED_SOURCE_PREFIX = 'Unsupported workspace log source';
const INVALID_REQUEST = 'Invalid agent log request.';
const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_AGENT_ID_LENGTH = 255;
const MIN_LINES = 1;
const MAX_LINES = 5000;
const MIN_MAX_BYTES = 65536;
const MAX_MAX_BYTES = 2097152;
const MAX_AGENTS = 1000;
const MAX_LINE_TEXT = 16384;
const MAX_SUMMARY = 2000;
const MAX_STRING = 255;
const MAX_STATE_TEXT = 64;

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function capped(value, limit) {
    return typeof value === 'string' ? value.slice(0, limit) : '';
}

function cappedOrNull(value, limit) {
    return typeof value === 'string' ? value.slice(0, limit) : null;
}

function booleanOrNull(value) {
    return typeof value === 'boolean' ? value : null;
}

function validIntegerInRange(value, min, max) {
    return Number.isSafeInteger(value) && value >= min && value <= max;
}

function buildGetBody(input) {
    if (!isRecord(input)) throw new Error(INVALID_REQUEST);
    const { agent, lines, maxBytes } = input;
    if (typeof agent !== 'string' || agent.length < 1 || agent.length > MAX_AGENT_ID_LENGTH || !AGENT_ID_PATTERN.test(agent)) {
        throw new Error(INVALID_REQUEST);
    }
    const body = { action: 'get', source: 'agent', agent };
    if (lines !== undefined) {
        if (!validIntegerInRange(lines, MIN_LINES, MAX_LINES)) throw new Error(INVALID_REQUEST);
        body.lines = lines;
    }
    if (maxBytes !== undefined) {
        if (!validIntegerInRange(maxBytes, MIN_MAX_BYTES, MAX_MAX_BYTES)) throw new Error(INVALID_REQUEST);
        body.maxBytes = maxBytes;
    }
    return body;
}

function projectStatus(status) {
    if (!isRecord(status)) return null;
    return {
        status: capped(status.status, MAX_STRING),
        running: status.running === true,
        ready: status.ready === true,
    };
}

function projectAgent(agent) {
    if (!isRecord(agent)) return null;
    return {
        id: capped(agent.id, MAX_STRING),
        agentName: capped(agent.agentName, MAX_STRING),
        repoName: capped(agent.repoName, MAX_STRING),
        alias: cappedOrNull(agent.alias, MAX_STRING),
        runtime: capped(agent.runtime, MAX_STRING),
        canaryOf: cappedOrNull(agent.canaryOf, MAX_STRING),
        status: projectStatus(agent.status),
    };
}

function projectLine(line) {
    const projected = { text: capped(isRecord(line) ? line.text : '', MAX_LINE_TEXT) };
    if (isRecord(line) && typeof line.stream === 'string') projected.stream = line.stream.slice(0, MAX_STRING);
    if (isRecord(line) && typeof line.time === 'string') projected.time = line.time.slice(0, MAX_STRING);
    return projected;
}

function projectItem(item) {
    const source = isRecord(item) ? item : {};
    const capabilities = isRecord(source.capabilities) ? source.capabilities : {};
    const projected = {
        state: capped(source.state, MAX_STATE_TEXT),
        reason: cappedOrNull(source.reason, MAX_STATE_TEXT),
        retryable: source.retryable === true,
        kind: cappedOrNull(source.kind, MAX_STRING),
        sourceId: cappedOrNull(source.sourceId, MAX_STRING),
        lines: Array.isArray(source.lines) ? source.lines.slice(0, MAX_LINES).map(projectLine) : [],
        truncated: source.truncated === true,
        running: booleanOrNull(source.running),
        capabilities: {
            streams: capabilities.streams === true,
            timestamps: capabilities.timestamps === true,
        },
        masking: 'basic',
    };
    if (typeof source.summary === 'string') projected.summary = source.summary.slice(0, MAX_SUMMARY);
    return projected;
}

function isUnsupportedSource(error) {
    return String(error?.message || '').startsWith(UNSUPPORTED_SOURCE_PREFIX);
}

export async function listPloinkyAgentLogs(options) {
    let payload;
    try {
        payload = await callPloinkyLogs({ action: 'list', source: 'agent' }, options);
    } catch (error) {
        if (isUnsupportedSource(error)) return { ok: true, supported: false, agents: [] };
        throw error;
    }
    const agents = Array.isArray(payload?.agents) ? payload.agents.slice(0, MAX_AGENTS).map(projectAgent).filter(Boolean) : [];
    return { ok: true, supported: true, agents };
}

export async function getPloinkyAgentLog(input, options) {
    const body = buildGetBody(input);
    let payload;
    try {
        payload = await callPloinkyLogs(body, options);
    } catch (error) {
        if (isUnsupportedSource(error)) return { ok: true, supported: false };
        throw error;
    }
    return {
        ok: true,
        supported: true,
        agent: projectAgent(payload?.agent),
        item: projectItem(payload?.item),
    };
}
