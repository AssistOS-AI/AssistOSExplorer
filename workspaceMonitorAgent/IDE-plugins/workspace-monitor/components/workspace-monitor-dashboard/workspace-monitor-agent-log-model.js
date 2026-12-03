// Pure helpers for the Agent Logs tab. Nothing here touches the DOM, the clock or the network.

export const MASKING_NOTICE = 'Output is shown with basic masking only. Treat it as sensitive: some secrets may still be visible.';

export const NO_AGENTS_MESSAGE = 'No agents are registered in this workspace.';
export const UNSUPPORTED_MESSAGE = 'This Ploinky version does not provide agent logs. Update Ploinky to use this tab.';
export const LOADING_MESSAGE = 'Loading agent log…';
export const EMPTY_MESSAGE = 'No output recorded yet for this agent.';
export const STARTING_MESSAGE = 'The agent is starting. Showing startup output.';
export const FAILED_MESSAGE = 'The agent did not start. Showing startup output.';
export const LIST_FAILED_MESSAGE = 'The agent list could not be loaded. Retrying automatically.';
export const LOG_FAILED_MESSAGE = 'The agent log could not be loaded. Retrying automatically.';
export const GENERIC_UNAVAILABLE_MESSAGE = 'Output is not available for this agent right now. Retrying automatically.';

export const REASON_COPY = Object.freeze({
    agent_not_found: 'This agent is no longer registered. The agent list was refreshed.',
    no_runtime_instance: 'This agent has no running instance yet.',
    container_missing: 'The agent\'s container no longer exists, so its output cannot be retrieved.',
    ownership_unproven: 'Ploinky could not confirm that the recorded container belongs to this agent, so its output is not shown.',
    log_not_recorded: 'No output file is recorded for this agent instance. Output is captured from the agent\'s next start.',
    unsupported_runtime: 'Logs are not available for this agent\'s runtime.',
    registry_unreadable: 'Ploinky could not read its agent registry. Retrying automatically.',
    busy: 'Ploinky is busy reading other agent logs. Retrying automatically.',
    timeout: 'Reading the agent log timed out. Retrying automatically.',
    engine_error: 'The container engine could not return the agent log. Retrying automatically.',
    changed: 'The agent instance changed while its log was being read. Retrying automatically.',
    output_too_large: 'The selected tail is too large to load. Choose fewer lines.',
});

export function reasonCopy(reason) {
    return Object.hasOwn(REASON_COPY, reason) ? REASON_COPY[reason] : GENERIC_UNAVAILABLE_MESSAGE;
}

export function staleMessage(checkedAt) {
    return checkedAt
        ? `Agent log refresh failed. Records may be stale; last successful check ${checkedAt}. Retrying automatically.`
        : 'Agent log refresh failed. Records may be stale. Retrying automatically.';
}

export function instanceMessage(time) {
    return `The agent started a new instance at ${time}. Earlier output belongs to the previous instance.`;
}

export function followingMessage(label) {
    return `Following ${label}; refreshing every 2 seconds.`;
}

export const PAUSED_MESSAGE = 'Paused.';
export const PAUSED_NOTICE = 'Paused. Select Pause again to load this agent\'s output.';

export function pausedMessage(label) {
    return label ? `Paused on ${label}. Select Pause again to resume.` : PAUSED_MESSAGE;
}

// Row identity is the engine time (or empty), the stream (or empty) and the text.
export function rowKey(line) {
    return JSON.stringify([line?.time || '', line?.stream || '', String(line?.text ?? '')]);
}

function sameKeys(left, right) {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
        if (left[index] !== right[index]) return false;
    }
    return true;
}

// Finds the longest suffix of `previous` that equals a prefix of `next`.
// Applying the result, `previous.slice(drop)` followed by `append`, always reproduces `next`.
// `reset` is true only when two non-empty windows share nothing, and then `drop` is
// `previous.length` and `append` is the whole new window.
export function reconcileTail(previous, next) {
    const before = Array.isArray(previous) ? previous : [];
    const after = Array.isArray(next) ? next : [];
    const previousKeys = before.map(rowKey);
    const nextKeys = after.map(rowKey);
    if (sameKeys(previousKeys, nextKeys)) return { drop: 0, append: [], reset: false };
    if (before.length === 0) return { drop: 0, append: after.slice(), reset: false };
    for (let k = Math.min(before.length, after.length); k >= 1; k -= 1) {
        const start = before.length - k;
        if (previousKeys[start] !== nextKeys[0]) continue;
        let equal = true;
        for (let offset = 1; offset < k; offset += 1) {
            if (previousKeys[start + offset] !== nextKeys[offset]) { equal = false; break; }
        }
        if (equal) return { drop: start, append: after.slice(k), reset: false };
    }
    return { drop: before.length, append: after.slice(), reset: true };
}

// Case folding that never changes the string length, so match offsets stay valid for the original text.
function fold(value) {
    const lowered = value.toLowerCase();
    if (lowered.length === value.length) return lowered;
    let result = '';
    for (const character of value) {
        const single = character.toLowerCase();
        result += single.length === character.length ? single : character;
    }
    return result;
}

// Case-insensitive literal substring search over the text of each row.
// Returns one entry per matching row, with the [start, end) range of every occurrence.
export function findMatches(rows, query) {
    const needle = typeof query === 'string' ? fold(query) : '';
    if (!needle) return [];
    const matches = [];
    for (let index = 0; index < rows.length; index += 1) {
        const text = String(rows[index]?.text ?? '');
        const haystack = fold(text);
        const ranges = [];
        let from = 0;
        for (;;) {
            const found = haystack.indexOf(needle, from);
            if (found === -1) break;
            ranges.push([found, found + needle.length]);
            from = found + needle.length;
        }
        if (ranges.length) matches.push({ index, ranges });
    }
    return matches;
}

// Splits text into plain and highlighted segments for the given ranges.
export function segmentText(text, ranges) {
    const value = String(text ?? '');
    const segments = [];
    let cursor = 0;
    for (const [start, end] of ranges || []) {
        if (start > cursor) segments.push({ text: value.slice(cursor, start), match: false });
        segments.push({ text: value.slice(start, end), match: true });
        cursor = end;
    }
    if (cursor < value.length || segments.length === 0) segments.push({ text: value.slice(cursor), match: false });
    return segments;
}

export function agentLabel(agent) {
    return String(agent?.alias || agent?.agentName || agent?.id || '');
}

// Name used in messages and file names: no state badge.
export function plainLabel(agent) {
    return `${agentLabel(agent)}${agent?.canaryOf ? ' (canary)' : ''}`;
}

// Picker label: alias or agent name, a canary suffix, and a state badge only when the status is known.
export function optionLabel(agent) {
    let label = plainLabel(agent);
    const status = agent?.status;
    if (status && typeof status === 'object') label += status.running ? ' (running)' : ' (stopped)';
    return label;
}

function pad(value, width = 2) {
    return String(value).padStart(width, '0');
}

// `<label>-<YYYYMMDD-HHMMSS>.log` in local time, with the label reduced to file-name safe characters.
export function downloadName(label, now = new Date()) {
    const safe = String(label || '')
        .replace(/[^A-Za-z0-9._-]+/g, '-')
        .replace(/^[-.]+|-+$/g, '') || 'agent';
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
        + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    return `${safe}-${stamp}.log`;
}

const RFC3339 = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/i;

// Parses the engine's RFC 3339 time with up to nine fraction digits. The fraction is cut to milliseconds
// because Date.parse does not accept more; the offset is kept. Returns null when the string is not parseable.
export function parseEngineTime(time) {
    const match = RFC3339.exec(String(time || ''));
    if (!match) return null;
    const millis = (match[2] || '').slice(0, 3).padEnd(3, '0');
    const parsed = Date.parse(`${match[1]}.${millis}${match[3].toUpperCase()}`);
    return Number.isFinite(parsed) ? new Date(parsed) : null;
}

// Local time of day, `HH:MM:SS` in 24-hour form built from the date components so it never depends on the locale.
// An unparseable time falls back to the time-of-day characters of the engine string.
export function displayTime(time) {
    const date = parseEngineTime(time);
    if (date) return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
    const match = /^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2}:\d{2})/.exec(String(time || ''));
    return match ? match[1] : String(time || '');
}

// Copy and Download emit the full original engine timestamp, not the local label.
export function lineText(line, withTime) {
    const time = withTime && line.time ? `${line.time}  ` : '';
    return `${time}${line.text}`;
}

// A different non-null source id starts a new instance, except a startup file followed by runtime output.
export function isNewInstance(previousSourceId, sourceId) {
    if (!previousSourceId || !sourceId || previousSourceId === sourceId) return false;
    return !(previousSourceId.startsWith('startup:') && !sourceId.startsWith('startup:'));
}

// The footer line shown under the toolbar.
export function metaText(agent, item, lines) {
    if (!agent) return '';
    const parts = [agentLabel(agent), agent.repoName, agent.runtime].filter(Boolean);
    if (typeof item?.running === 'boolean') parts.push(item.running ? 'running' : 'stopped');
    else if (agent.status) parts.push(agent.status.running ? 'running' : 'stopped');
    if (item?.kind === 'runtime') parts.push(String(item.sourceId || '').startsWith('sandbox:') ? 'sandbox output' : 'container output');
    else if (item?.kind === 'startup') parts.push('startup output');
    if (item?.kind) parts.push(`${Array.isArray(item.lines) ? item.lines.length : 0} of ${lines} lines loaded`);
    if (item?.truncated) parts.push('older lines trimmed');
    parts.push('basic masking applied');
    return parts.join(' · ');
}
