// The pinned E5 tokenizer starts a new SentencePiece word at whitespace.
// Encode each source word once and carry its IDs and source offsets across windows.
const excerptLength = 800;
const overlap = excerptLength / 4;

function* units(text, encode, capacity) {
    const blockSize = Math.max(1, Math.floor(capacity / 4));
    for (const match of text.matchAll(/\S+/gu)) {
        const stop = match.index + match[0].length;
        for (let start = match.index; start < stop;) {
            // Bound unbroken runs, without splitting a Unicode surrogate pair.
            let end = Math.min(start + overlap / 2, stop);
            if (end < stop && /[\uDC00-\uDFFF]/u.test(text[end])) end--;
            const ids = encode(text.slice(start, end).toWellFormed());
            const boundary = end === stop && (/[.!?…。！？]/u.test(text[end - 1]) || /[\n\r]/u.test(text[end]));
            // Normalization can expand a single word beyond the model capacity.
            for (let i = 0; i < ids.length; i += blockSize) {
                yield { start, end, ids: ids.slice(i, i + blockSize), boundary: boundary && i + blockSize >= ids.length };
            }
            start = end;
        }
    }
}

export function* textWindows(text, tokenizer) {
    const encode = value => tokenizer.encode(value, { add_special_tokens: false });
    const prefix = [tokenizer.bos_token_id, ...encode('query:')];
    const capacity = tokenizer.model_max_length - prefix.length - 1;
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw Error('Invalid E5 context size');
    let parts = [], size = 0;
    function window(count) {
        const ids = parts.slice(0, count).flatMap(part => part.ids);
        return { start: parts[0].start, end: parts[count - 1].end, ids: [...prefix, ...ids, tokenizer.eos_token_id] };
    }
    for (const next of units(text, encode, capacity)) {
        while (parts.length && (size + next.ids.length > capacity || next.end - parts[0].start > excerptLength)) {
            // Prefer a sentence ending near the natural window end.
            let count = parts.length;
            const boundary = parts.findLastIndex(p => p.boundary && p.end >= parts.at(-1).end - overlap);
            if (next.start - parts.at(-1).end < excerptLength && boundary >= Math.floor(parts.length * 0.75)) count = boundary + 1;
            yield window(count);
            let keep = count, tokens = 0;
            while (keep > 1 && next.end - parts[keep - 1].start <= excerptLength
                && parts[count - 1].end - parts[keep - 1].start <= overlap
                && tokens + parts[keep - 1].ids.length <= capacity / 4) {
                tokens += parts[--keep].ids.length;
            }
            for (const part of parts.splice(0, keep)) size -= part.ids.length;
        }
        parts.push(next);
        size += next.ids.length;
    }
    if (parts.length) yield window(parts.length);
}

export async function embedWindows(model, tokenizer, windows, { Tensor, mean_pooling }) {
    const width = Math.max(...windows.map(row => row.ids.length));
    const dims = [windows.length, width];
    const input = new BigInt64Array(width * windows.length).fill(BigInt(tokenizer.pad_token_id));
    const mask = new BigInt64Array(input.length);
    for (const [i, { ids }] of windows.entries()) {
        input.set(ids.map(BigInt), i * width);
        mask.fill(1n, i * width, i * width + ids.length);
    }
    const attention = new Tensor('int64', mask, dims);
    const output = await model({
        input_ids: new Tensor('int64', input, dims),
        attention_mask: attention,
        token_type_ids: new Tensor('int64', new BigInt64Array(input.length), dims),
    });
    return mean_pooling(output.last_hidden_state, attention).normalize(2, -1).tolist();
}
