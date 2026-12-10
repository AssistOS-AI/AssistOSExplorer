import path from 'node:path';
import { pathToFileURL } from 'node:url';

const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
export function safeChatEvent(event) {
    if (!event || !['prompt', 'answer', 'error', 'cancelled', 'text-delta', 'text-snapshot'].includes(event.type)
        || !validId(event.sessionId) || !validId(event.turnId)) return null;
    if (!['error', 'cancelled'].includes(event.type) && (typeof event.text !== 'string' || Buffer.byteLength(event.text) > 65536)) return null;
    if (event.messageId !== undefined && !validId(event.messageId)) return null;
    const streaming = ['text-delta', 'text-snapshot'].includes(event.type);
    if (streaming && (!event.messageId || !Number.isSafeInteger(event.sequence) || event.sequence < 1)) return null;
    return { type: event.type, sessionId: event.sessionId, turnId: event.turnId,
        ...(Number.isSafeInteger(event.timestamp) && event.timestamp > 0 && event.timestamp <= 8640000000000000
            ? { timestamp: event.timestamp } : {}),
        ...(event.messageId ? { messageId: event.messageId } : {}),
        ...(streaming ? { sequence: event.sequence } : {}),
        ...(['error', 'cancelled'].includes(event.type) ? {} : { text: event.text }) };
}

// Called only inside the existing helper confined to this robot's home.
export async function readCodingChat(home, input, { alaRoot, read, readHistory, adapter, capabilities: suppliedCapabilities } = {}) {
    if (!read) ({ readNativeObservations: read } = await import(pathToFileURL(
        path.join(alaRoot, 'src/coding-agents/native-observation.mjs')).href));
    if (!adapter) {
        const { getAgent } = await import(pathToFileURL(path.join(alaRoot, 'src/coding-agents/registry.mjs')).href);
        adapter = await getAgent(input.codingAgent)?.observation?.();
    }
    if (!adapter) throw new Error('Native chat observation is unavailable.');
    const capabilities = suppliedCapabilities || await (await import(pathToFileURL(
        path.join(alaRoot, 'src/coding-agents/native-observation.mjs')).href)).nativeChatCapabilities(input.codingAgent);
    const result = await read({ home, id: input.observationId, cursor: input.cursor });
    const events = result.events.map(safeChatEvent).filter(Boolean);
    const pending = input.pending ? safeChatEvent(input.pending) : null;
    if (adapter.complete && !adapter.streaming) {
        const completed = await adapter.complete([...(pending ? [pending] : []), ...events], { home });
        events.push(...completed.map(safeChatEvent).filter(Boolean));
    }
    let history;
    if (input.history) {
        try {
            if (!input.launchHistory) throw new Error('Missing launch history identity');
            if (!readHistory) ({ readNativeHistory: readHistory } = await import(pathToFileURL(
                path.join(alaRoot, 'src/coding-agents/native-history.mjs')).href));
            history = { ...await readHistory({ home, agent: input.codingAgent, ...input.launchHistory }), status: 'loaded' };
        } catch { history = { messages: [], truncated: false, status: 'unavailable' }; }
    }
    return { cursor: result.cursor, events, capabilities, ...(history ? { history } : {}) };
}
