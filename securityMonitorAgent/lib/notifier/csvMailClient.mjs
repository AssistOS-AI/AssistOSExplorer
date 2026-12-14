import { CSV_MAIL_AGENT, DEFAULTS, DELIVERY_ID_PATTERN, LIMITS, RECIPIENT_RESULTS, REFUSAL_CODES, SEND_STATES, TOOL_SEND, TOOL_STATUS } from './constants.mjs';
import { oneLine } from './util.mjs';

// Thin adapter between the notifier and Ploinky's agent-to-agent client. Binding (observed):
//   ploinky Agent/client/AgentMcpClient.mjs: `export async function createAgentClient(agentName, options = {})` returns
//   `{ callTool(name, args, callOptions), close(), ... }`; callTool resolves with the tool's JSON text already parsed
//   (unwrapToolResult) and rejects with an Error carrying `statusCode` and, for the Router's inactive-target answer,
//   `code: 'TARGET_INACTIVE'`. Explorer agents load it from `/Agent/client/AgentMcpClient.mjs`
//   (userPersistoAgent/lib/email-agent-client.mjs) or `${PLOINKY_AGENT_LIB_DIR}/client/AgentMcpClient.mjs`
//   (gitAgent/lib/agent-client.mjs).
// Where CSV Mail is absent the Router has no route: the call fails with statusCode 404 (ROUTE_NOT_FOUND) or 503
// TARGET_INACTIVE. That is "not connected", a page warning, never a retry loop.
//
// Both methods resolve; they never throw. Shapes:
//   send   -> { ok: true, deliveryId, replayed, state, recipients: [{ address, result }], deferredUntil? }
//          |  { ok: false, code: 'not_connected' | 'busy' | 'stopping' | 'denied' | 'rejected' | 'error', reason }
//   'denied' and 'rejected' are CSV Mail's own thrown tool errors, matched by their exact fixed texts (forbidden caller,
//   invalid input): configuration problems. 'rejected' is final; 'denied' keeps the entry and warns. Any other tool error
//   (`isError` with another text) is a temporary 'error'.
//   status -> { ok: true, connected, reason, allowance, delivery } | { ok: false, code, reason }

const ROUTER_ACCESS_DENIED = -32003;

export async function loadCreateAgentClient({ env = process.env, importer = (specifier) => import(specifier) } = {}) {
    const libDir = String(env.PLOINKY_AGENT_LIB_DIR || '/Agent').replace(/\/+$/, '');
    const module = await importer(`${libDir}/client/AgentMcpClient.mjs`);
    if (typeof module.createAgentClient !== 'function') throw new Error('unable to load Ploinky agent-to-agent client.');
    return module.createAgentClient;
}

function parseResponse(response) {
    if (response && typeof response === 'object' && !Array.isArray(response) && !Array.isArray(response.content)) return response;
    const parts = Array.isArray(response?.content) ? response.content.filter((entry) => entry?.type === 'text').map((entry) => entry.text || '') : [];
    const joined = typeof response === 'string' ? response : parts.join('\n');
    try { return JSON.parse(joined); } catch { return { text: joined }; }
}

const refusal = (code, reason) => ({ ok: false, code, reason: oneLine(reason, 160) });

// What the MCP SDK throws when the tool is not there (mcp-sdk index.mjs, CallTool handler):
//   throw new McpError(ErrorCode.InvalidParams, `Tool ${request.params.name} not found`);
//   throw new McpError(ErrorCode.InvalidParams, `Tool ${request.params.name} disabled`);
// McpError prefixes its message with `MCP error -32602: `, and AgentMcpClient rethrows the JSON-RPC error with `code: -32602`
// (AgentMcpClient.mjs:731-738). It means CSV Mail has no alert tools (an older version, or one that has not finished starting).
const TOOL_MISSING = /^(?:MCP error -32602: )?Tool csvmail_alert_(?:send|status) (?:not found|disabled)$/;

export function classifyError(error) {
    const status = Number(error?.statusCode);
    const code = error?.code;
    const message = String(error?.message || '');
    if (status === 404 || code === 'TARGET_INACTIVE' || /ROUTE_NOT_FOUND|AGENT_OWNER_INACTIVE|is not registered/.test(message)) {
        return refusal('not_connected', 'CSV Mail has no route or is not running');
    }
    // No alert tools in CSV Mail: no e-mail path, which is "not connected" (the entry is kept and the slow probe re-checks).
    if (code === -32602 && TOOL_MISSING.test(message.trim())) return refusal('not_connected', 'CSV Mail has no alert tools');
    // The Router's policy refused the call before it reached CSV Mail (ploinky cli/server/mcp-proxy/index.js:873):
    //   { error: { code: -32003, message: 'Access denied', data: { code: 'AGENT_POLICY_DENIED' } } }, which AgentMcpClient throws as
    //   Error('Access denied') with code -32003 and data.code. There is no e-mail path for this caller: "not connected".
    if (code === ROUTER_ACCESS_DENIED) return refusal('not_connected', `The Router refused the call to CSV Mail${error?.data?.code ? ` (${error.data.code})` : ''}`);
    if (status === 401 || status === 403 || /access denied/i.test(message)) {
        return refusal('denied', 'CSV Mail refused the Security Monitor');
    }
    // A JSON-RPC error with another text (-32602 schema mismatch, -32600, -32601) is none of CSV Mail's fixed texts, so none
    // is final. The entry is retried with a growing delay and the banner says CSV Mail could not be reached.
    return refusal('error', message || 'CSV Mail call failed');
}

function validSend(value, deliveryId) {
    if (!value || typeof value !== 'object' || value.ok !== true) return false;
    if (value.deliveryId !== deliveryId || !SEND_STATES.includes(value.state) || !Array.isArray(value.recipients) || !value.recipients.length) return false;
    return value.recipients.every((entry) => entry && typeof entry.address === 'string' && RECIPIENT_RESULTS.includes(entry.result));
}

// The only tool errors CSV Mail throws on purpose (csvMailAgent/src/mcp-service.mjs: `throw Error('Access denied.')`,
// `throw Error('Invalid tool arguments.')`; src/alerts.mjs: `` throw Error(`Invalid alert input: ${field}.`) ``). Ploinky's
// AgentServer turns the tool script's `{"error":"<text>"}` exit into `new McpError(ErrorCode.InternalError, "<text>")`
// (AgentServer.mjs:1383, lib/toolError.mjs describeShellFailure) and the MCP SDK answers it as an `isError` result whose text
// is the error's message, `MCP error -32603: <text>` (mcp-sdk McpError constructor, CallTool handler). So the fixed texts
// arrive with that prefix; the bare form is accepted too. The runtime answers every other failure the same way, as an
// `isError` result: a CSV Mail restart or drain ("CSV Mail is stopping. Try again after it restarts."), a worker pool that is
// shutting down, a closed control socket, an exception. Those say nothing about the alert, so they are temporary. Only an
// exact match of the fixed texts is final.
const TOOL_PREFIX = '(?:MCP error -32603: )?';
const TOOL_DENIED = new RegExp(`^${TOOL_PREFIX}Access denied\\.$`);
const TOOL_INVALID = new RegExp(`^${TOOL_PREFIX}(?:Invalid tool arguments|Invalid alert input: [A-Za-z]{1,32})\\.$`);

function interpretSend(response, deliveryId) {
    if (response?.isError === true) {
        const parsed = parseResponse(response);
        const text = String(parsed?.text ?? parsed?.error ?? '').trim();
        if (TOOL_DENIED.test(text)) return refusal('denied', 'CSV Mail refused the Security Monitor');
        if (TOOL_INVALID.test(text)) return refusal('rejected', text.replace(/^MCP error -32603: /, ''));
        return refusal('error', text || 'CSV Mail tool error');
    }
    const value = parseResponse(response);
    if (value && value.ok === false) {
        return REFUSAL_CODES.includes(value.code) ? refusal(value.code, value.reason || value.code) : refusal('error', 'unknown refusal');
    }
    if (!validSend(value, deliveryId)) return refusal('error', 'CSV Mail answered with an unexpected shape');
    const out = {
        ok: true,
        deliveryId: value.deliveryId,
        replayed: value.replayed === true,
        state: value.state,
        recipients: value.recipients.map((entry) => ({ address: entry.address, result: entry.result })),
    };
    if (typeof value.deferredUntil === 'string') out.deferredUntil = value.deferredUntil;
    return out;
}

function interpretStatus(response) {
    if (response?.isError === true) return refusal('error', 'CSV Mail tool error');
    const value = parseResponse(response);
    if (value && value.ok === false) return REFUSAL_CODES.includes(value.code) ? refusal(value.code, value.reason || value.code) : refusal('error', 'unknown refusal');
    if (!value || value.ok !== true || typeof value.connected !== 'boolean') return refusal('error', 'CSV Mail answered with an unexpected shape');
    return { ok: true, connected: value.connected, reason: value.reason ?? null, allowance: value.allowance ?? null, delivery: value.delivery ?? null };
}

export function validateSendInput({ deliveryId, kind, recipients, subject, body }) {
    if (!DELIVERY_ID_PATTERN.test(String(deliveryId))) return 'delivery id invalid';
    if (kind !== 'alert' && kind !== 'summary') return 'kind invalid';
    if (!Array.isArray(recipients) || recipients.length < 1 || recipients.length > LIMITS.recipients) return 'recipient count invalid';
    if (typeof subject !== 'string' || subject.length < 1 || subject.length > LIMITS.subject || /[\r\n]/.test(subject)) return 'subject invalid';
    if (typeof body !== 'string' || body.length < 1 || body.length > LIMITS.body) return 'body invalid';
    return null;
}

export function createCsvMailClient({ createAgentClient = null, loadCreate = loadCreateAgentClient, agentName = CSV_MAIL_AGENT,
    sendTimeoutMs = DEFAULTS.sendTimeoutMs, statusTimeoutMs = DEFAULTS.statusTimeoutMs } = {}) {
    let creator = createAgentClient;

    async function invoke(tool, args, timeoutMs, interpret) {
        let client = null;
        try {
            if (!creator) creator = await loadCreate();
            client = await creator(agentName);
            return interpret(await client.callTool(tool, args, { timeoutMs }));
        } catch (error) {
            return classifyError(error);
        } finally {
            if (client) await Promise.resolve().then(() => client.close?.()).catch(() => {});
        }
    }

    return {
        async send(input) {
            const problem = validateSendInput(input);
            if (problem) return refusal('error', `refused before sending: ${problem}`);
            const { deliveryId, kind, recipients, subject, body } = input;
            return invoke(TOOL_SEND, { input: { deliveryId, kind, recipients, subject, body } }, sendTimeoutMs,
                (response) => interpretSend(response, deliveryId));
        },
        async status({ deliveryId } = {}) {
            return invoke(TOOL_STATUS, { input: deliveryId ? { deliveryId } : {} }, statusTimeoutMs, interpretStatus);
        },
    };
}
