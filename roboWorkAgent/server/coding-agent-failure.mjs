import { StringDecoder } from 'node:string_decoder';
import { CODING_AGENT_NAMES } from './coding-agents.mjs';

const PREFIX = '@@ALA_EVENT@@';
const MAX_LINE = 64 * 1024;
const normalize = value => String(value || '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]/g, ' ').toLowerCase();
const AUTH = /\b(?:provider auth error|authentication (?:error|failed|required)|unauthenticated|unauthorized|invalid (?:api key|auth(?:entication)? token|credentials)|(?:api key|access token|refresh token|oauth token|credentials?) (?:is |has |have )?(?:invalid|expired|revoked|missing)|(?:no|missing) api key|not (?:logged|signed) in|please (?:log|sign) in|login required|invalid grant|token expired)\b/;
const CREDITS = /\b(?:insuff(?:icient|iecent|icent) (?:funds|credits?|balance|quota)|(?:credit|prepaid|account) balance (?:is )?(?:too low|exhausted|insufficient)|(?:out of|not enough|no remaining) credits?|billing (?:error|hard limit|limit|quota)|payment required|(?:spend|spending|usage|credit|budget|plan|monthly|weekly|daily) (?:cap|limit|budget|quota)(?: (?:has been|is|was|reached|exceeded|exhausted|hit))+|(?:api key|project|organization) spend limit exceeded|(?:usage|quota|credits?|budget) (?:limit )?(?:exceeded|exhausted|depleted)|free usage limit error|vibe budget exhausted)\b/;
const RATE = /\b(?:rate limit(?:ed| exceeded| reached| error)?|too many requests|resource exhausted|quota exhausted|usage limit reached|you[’']ve hit your usage limit)\b/;
const NOT_ACCOUNT = /\b(?:context (?:window|length|overflow)|maximum (?:context|output)|output length|content filter|safety policy|disk quota|storage quota|permission denied.*(?:file|directory)|model not found)\b/;

// Only ALA's native failure record is evidence. Never inspect tool output, assistant text or generic stderr.
export function codingAgentFailure(event) {
    if (event?.type !== 'coding-agent-failed' || !CODING_AGENT_NAMES.includes(event.agent)) return null;
    const code = typeof event.failure?.code === 'string' ? normalize(event.failure.code) : '';
    const message = typeof event.message === 'string' ? normalize(event.message.slice(0, 8192)) : '';
    const status = event.failure?.httpStatus;
    const text = `${code}\n${message}`;
    if (NOT_ACCOUNT.test(code || message) || ['session budget exceeded', 'cost cap', 'error max budget usd'].includes(code)) return null;
    let category;
    if (CREDITS.test(text) || /\bexceeded (?:your |the )?(?:current )?quota\b/.test(text)
        || (event.agent === 'vibe' && /\b(?:code\s*[:=]?\s*)?2304\b/.test(text)) || status === 402) category = 'credits';
    else if (AUTH.test(text) || /\b(?:missing [a-z]+ api key|api key (?:is )?not valid|(?:failed|unable) to refresh (?:access |oauth )?token|invalid bearer token)\b/.test(text)
        || status === 401) category = 'authentication';
    else if (RATE.test(text) || status === 429) category = 'rate-limit';
    // Text-only native CLIs expose HTTP statuses inside their own failed-request diagnostic.
    else if (/\b(?:http(?: status)?|status(?: code)?|api error|error code)\s*[:=]?\s*401\b/.test(message)) category = 'authentication';
    else if (/\b(?:http(?: status)?|status(?: code)?|api error|error code)\s*[:=]?\s*402\b/.test(message)) category = 'credits';
    else if (/\b(?:http(?: status)?|status(?: code)?|api error|error code)\s*[:=]?\s*429\b/.test(message)) category = 'rate-limit';
    else {
        const nativeStatus = message.match(/^(?:[^\n]*? (?:execution|turn|session) failed:\s*)?(401|402|429)(?:\s|:|$)/)?.[1];
        category = { 401: 'authentication', 402: 'credits', 429: 'rate-limit' }[nativeStatus];
    }
    if (!category) return null;
    return { source: 'ala', agent: event.agent, category };
}

export function createCodingAgentFailureReader() {
    const decoder = new StringDecoder('utf8');
    let buffered = '', discarding = false, failure = null;
    const line = text => {
        if (!text.startsWith(PREFIX)) return;
        try { failure = codingAgentFailure(JSON.parse(text.slice(PREFIX.length))) || failure; } catch { /* Not an ALA record. */ }
    };
    return {
        push(chunk) {
            for (const part of decoder.write(chunk).split(/(?<=\n)/u)) {
                const ended = part.endsWith('\n');
                if (!discarding && buffered.length + part.length <= MAX_LINE) buffered += part;
                else { buffered = ''; discarding = true; }
                if (ended) { if (!discarding) line(buffered.trimEnd()); buffered = ''; discarding = false; }
            }
        },
        finish() { buffered += decoder.end(); if (!discarding) line(buffered); return failure; },
    };
}
