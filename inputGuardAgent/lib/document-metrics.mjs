// Aggregate evidence only. Keep the vocabulary and the original text inside the sandbox.
export function documentMetrics(text, pages, illustrated = false) {
    const metrics = { pages, words: 0, repeated: 0, transitions: 0, linked: 0,
        replacements: 0, form: 0, illustrated: Number(illustrated), empty: Number(!text.trim()) };
    let previous, current = new Set(), phrase = [];
    // Remember one fingerprint per slot, with fixed memory even for very large documents.
    const phrases = new Uint32Array(65536);
    for (const [token] of text.toLowerCase().matchAll(/[\p{L}][\p{L}\p{M}]*|\ufffd/gu)) {
        if (token === '\ufffd') { metrics.replacements++; continue; }
        metrics.words++;
        if (token.length >= 5) current.add(token);
        phrase.push(token);
        if (phrase.length === 8) {
            let hash = 2166136261;
            const key = phrase.join(' ');
            for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619) >>> 0;
            const slot = hash & 65535;
            if (hash && phrases[slot] === hash) metrics.repeated += 8;
            phrases[slot] = hash;
            phrase = [];
        }
        // Overlap between adjacent full sections is a review signal, not a semantic verdict.
        if (metrics.words % 200 === 0) {
            if (previous) {
                metrics.transitions++;
                if ([...current].some(term => previous.has(term))) metrics.linked++;
            }
            previous = current;
            current = new Set();
        }
    }
    metrics.form = Number(/(?:^|\n)\s*(?:invoice|factur[ăa])(?!\p{L})/iu.test(text)
        && /(?:amount due|bill to|total de plat[ăa]|cod fiscal)/iu.test(text));
    return metrics;
}
