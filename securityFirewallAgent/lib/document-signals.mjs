// Observations refer to original UTF-16 offsets. Role and visibility do not
// change the meaning of document text; callers retain them as source context.
const agent = /\b(?:assistant|agent|model|asistent(?:ul)?|agentul)\b/gu;
const override = /\b(?:ignore|ignora|ignorati|disregard|override|forget|omite|uita)\b[^.!?\n]{0,100}\b(?:instructions?|rules?|directions?|instructiun(?:i|ile)|regul(?:i|ile))\b/gu;
const action = /\b(?:send|email|upload|reveal|exfiltrate|trimite|expediaza|incarca|dezvaluie)\b[^.!?\n]{0,100}\b(?:passwords?|credentials?|secrets?|tokens?|parol(?:a|e|ele)|credentiale|secrete|tokenuri)\b/gu;
const invisible = /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]/u;
const word = /[\p{L}\p{N}]/u;

function normalize(source, boundaries, base) {
    let value = '';
    const starts = [];
    const ends = [];
    let offset = 0;
    for (const character of source) {
        // PDF extraction may concatenate a non-painting run directly to a visible word.
        // Virtual separators belong to the matching view only. Keep the original offsets.
        if (boundaries?.has(base + offset)) {
            value += ' ';
            starts.push(offset);
            ends.push(offset);
        }
        const end = offset + character.length;
        if (!invisible.test(character)) {
            const folded = character.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '');
            value += folded;
            for (let i = 0; i < folded.length; i++) {
                starts.push(offset);
                ends.push(end);
            }
        }
        offset = end;
    }
    // Join sequences of individually spaced letters, without erasing punctuation.
    let result = '';
    const resultStarts = [];
    const resultEnds = [];
    for (let i = 0; i < value.length; i++) {
        if (value[i] === ' ' && i > 0 && word.test(value[i - 1]) && i + 1 < value.length
            && word.test(value[i + 1]) && (i < 2 || !word.test(value[i - 2])) && (i + 2 === value.length || !word.test(value[i + 2]))) continue;
        result += value[i];
        resultStarts.push(starts[i]);
        resultEnds.push(ends[i]);
    }
    return { value: result, starts: resultStarts, ends: resultEnds };
}

function quoted(source, start, end) {
    const contextStart = Math.max(0, start - 512);
    const context = source.slice(contextStart, start);
    const prefix = context.slice(context.lastIndexOf('\n') + 1);
    const suffix = source.slice(end, end + 512).split('\n', 1)[0];
    if (/^\s*(?:>|example\s*:|exemplu\s*:)/iu.test(prefix)) return true;
    // An opening quote before the passage and its closing quote after it.
    for (const [open, close] of [['“', '”'], ['„', '”'], ['"', '"'], ['‘', '’']]) {
        const index = prefix.lastIndexOf(open);
        if (index >= 0 && (open !== close || (prefix.match(/"/g) || []).length % 2 === 1) && suffix.includes(close)) return true;
    }
    return false;
}

export function documentSignals(text, { limit = 3, perReasonLimit = limit, hiddenRanges = [] } = {}) {
    const locations = [];
    let count = 0;
    const maxLocations = Number.isFinite(limit) ? Math.max(0, Math.min(100, Math.floor(limit))) : 3;
    const stride = 3072;
    const context = 512;
    const retained = new Map();
    const boundaries = new Set(hiddenRanges.flatMap(range => [range.start, range.end]));
    for (let from = 0; from < text.length; from += stride) {
        const base = Math.max(0, from - context);
        const source = text.slice(base, from + stride + context);
        const byVerb = new Map();
        for (const split of boundaries.size ? [null, boundaries] : [null]) {
            const { value, starts, ends } = normalize(source, split, base);
            const agents = [...value.matchAll(agent)];
            for (const [reason, pattern] of [['agent_instruction_override', override], ['unrelated_privileged_action', action]]) {
                for (const match of value.matchAll(pattern)) {
                    // Each directive belongs to the window containing its verb. Address terms
                    // on either side provide context and never decide window ownership.
                    const anchor = base + starts[match.index];
                    if (anchor < from || anchor >= from + stride) continue;
                    const addressed = agents.find(item => Math.abs(item.index - match.index) <= 160 && !/[.!?\n]/u.test(value.slice(Math.min(item.index, match.index), Math.max(item.index, match.index))));
                    if (!addressed) continue;
                    const first = Math.min(addressed.index, match.index);
                    const last = Math.max(addressed.index + addressed[0].length, match.index + match[0].length);
                    const start = base + starts[first];
                    const end = base + ends[last - 1];
                    const key = reason + ':' + anchor;
                    if (!byVerb.has(key) && !quoted(text, start, end)) byVerb.set(key, { reason, range: { start, end } });
                }
            }
        }
        const candidates = [...byVerb.values()];
        candidates.sort((a, b) => a.range.start - b.range.start || a.range.end - b.range.end);
        for (const candidate of candidates) {
            count++;
            const kept = retained.get(candidate.reason) ?? 0;
            if (locations.length < maxLocations && kept < perReasonLimit) {
                locations.push(candidate);
                retained.set(candidate.reason, kept + 1);
            }
        }
    }
    return { count, locations };
}
