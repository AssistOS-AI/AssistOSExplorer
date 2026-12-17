import policy from './editorial-signals.json' with { type: 'json' };

const fold = value => value.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '');
const words = value => (fold(value).match(/[\p{L}\p{N}]+/gu) || []).join(' ');

const phrases = Object.entries(policy).map(([category, entries]) => [category, entries.map(phrase => ' ' + words(phrase) + ' ')]);

function wordSpans(value) {
    let normalized = '';
    const offsets = [];
    let offset = 0;
    for (const character of value) {
        const folded = fold(character);
        normalized += folded;
        for (let index = 0; index < folded.length; index++) offsets.push(offset);
        offset += character.length;
    }
    offsets.push(offset);
    return Array.from(normalized.matchAll(/[\p{L}\p{N}]+/gu), word => ({
        start: offsets[word.index], end: offsets[word.index + word[0].length],
    }));
}

export function editorialSignals(value, { includeLocation = false } = {}) {
    const sample = ' ' + words(value) + ' ';
    let spans;
    return phrases.flatMap(([reason, matches]) => {
        const phrase = matches.find(candidate => sample.includes(candidate));
        if (!phrase) return [];
        const finding = { state: 'review', reason };
        if (includeLocation) {
            spans ??= wordSpans(value);
            const first = sample.slice(0, sample.indexOf(phrase)).split(' ').length - 1;
            const last = first + phrase.trim().split(' ').length - 1;
            if (spans[first] && spans[last]) finding.range = { start: spans[first].start, end: spans[last].end };
        }
        return [finding];
    });
}
