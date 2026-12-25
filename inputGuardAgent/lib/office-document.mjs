import { openPromise } from 'yauzl';
import { SaxesParser } from 'saxes';

const wordNamespaces = new Set([
    'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
    'http://purl.oclc.org/ooxml/wordprocessingml/main',
]);
const textPart = /^word\/(document|header\d+|footer\d+|footnotes|endnotes|comments)\.xml$/i;

async function withArchive(file, read) {
    const zip = await openPromise(file, { autoClose: false, strictFileNames: true });
    try {
        const members = new Map();
        for await (const entry of zip.eachEntry()) {
            const name = entry.fileName.toLowerCase();
            if (members.has(name)) throw Error('Duplicate Word package member');
            members.set(name, entry);
        }
        if (!members.has('[content_types].xml') || !members.has('word/document.xml')) throw Error('Invalid Word package');
        return await read(zip, members);
    } finally { zip.close(); }
}

export async function inspectOfficeArchive(file) {
    try {
        return await withArchive(file, (_zip, members) => {
            if ([...members.values()].some(entry => entry.generalPurposeBitFlag & 1)) return 'password-protected';
            const names = [...members.keys()];
            if (names.some(name => name.split('/').at(-1) === 'vbaproject.bin')) return 'macros';
            if (names.some(name => name.startsWith('word/activex/'))) return 'active-office';
            if (names.some(name => name.startsWith('word/embeddings/'))) return 'embedded-content';
            return null;
        });
    } catch { return 'invalid-word-document'; }
}

function decoder(bytes) {
    const bigEndian = bytes[0] === 0xfe && bytes[1] === 0xff || bytes[0] === 0 && bytes[1] === 0x3c;
    const littleEndian = bytes[0] === 0xff && bytes[1] === 0xfe || bytes[0] === 0x3c && bytes[1] === 0;
    return new TextDecoder(bigEndian ? 'utf-16be' : littleEndian ? 'utf-16le' : 'utf-8', { fatal: true });
}

async function readXml(stream, parser, remaining = Infinity) {
    let decode;
    let prefix = Buffer.alloc(0);
    for await (const chunk of stream) {
        remaining -= chunk.length;
        if (remaining < 0) throw Error('Word XML exceeds inspection capacity');
        if (!decode) {
            const bytes = prefix.length ? Buffer.concat([prefix, chunk]) : chunk;
            if (bytes.length < 2) { prefix = bytes; continue; }
            decode = decoder(bytes);
            parser.write(decode.decode(bytes, { stream: true }));
        } else parser.write(decode.decode(chunk, { stream: true }));
    }
    parser.write(decode ? decode.decode() : decoder(prefix).decode(prefix)).close();
}

export async function readOfficeText(file, maxBytes, onBody) {
    try {
        return await withArchive(file, async (zip, members) => {
            const chunks = [];
            let size = 0;
            const append = text => {
                size += Buffer.byteLength(text);
                if (size > maxBytes) throw Error('Word text exceeds inspection capacity');
                chunks.push(text);
            };
            for (const [name, entry] of members) {
                if (!textPart.test(name)) continue;
                const start = chunks.length;
                let graphics = false;
                let paragraphs = 0;
                let textNodes = 0;
                const parser = new SaxesParser({ xmlns: true });
                parser.on('doctype', () => { throw Error('Word XML cannot contain a document type'); });
                parser.on('opentag', tag => {
                    if (['drawing', 'pict', 'shape', 'oMath', 'graphic'].includes(tag.local)) graphics = true;
                    if (!wordNamespaces.has(tag.uri)) return;
                    if (tag.local === 'p') paragraphs++;
                    if (tag.local === 't' && paragraphs) textNodes++;
                });
                parser.on('text', text => { if (textNodes) append(text); });
                parser.on('cdata', text => { if (textNodes) append(text); });
                parser.on('closetag', tag => {
                    if (!wordNamespaces.has(tag.uri)) return;
                    if (tag.local === 't' && paragraphs) textNodes--;
                    if (tag.local === 'p') { paragraphs--; append('\n'); }
                });
                await readXml(await zip.openReadStreamPromise(entry), parser);
                if (onBody && name === 'word/document.xml') {
                    onBody(chunks.slice(start).join(''), graphics || [...members.keys()].some(key => key.startsWith('word/media/')), chunks.slice(0, start).join('').length);
                }
            }
            return chunks.join('');
        });
    } catch { return null; }
}

// Offline observation only. Locations are offsets in each extracted part, not XML offsets.
export async function inspectOfficeTextParts(file, maxBytes, visit) {
    return withArchive(file, async (zip, members) => {
        const parts = [...members].filter(([name]) => textPart.test(name));
        let bytes = 0;
        let visited = 0;
        for (const [name, entry] of parts) {
            if (name.length > 96 || entry.uncompressedSize > maxBytes - bytes) return { expected: parts.length, visited, complete: false };
            bytes += entry.uncompressedSize;
            let text = '';
            let inText = false;
            let runStart = 0;
            let hidden = false;
            const hiddenRanges = [];
            const parser = new SaxesParser({ xmlns: true });
            parser.on('doctype', () => { throw Error('Word XML cannot contain a document type'); });
            parser.on('opentag', tag => {
                if (!wordNamespaces.has(tag.uri)) return;
                if (tag.local === 'r') { runStart = text.length; hidden = false; }
                if (tag.local === 'vanish' || tag.local === 'webHidden') {
                    const value = Object.values(tag.attributes).find(attribute => attribute.local === 'val')?.value;
                    if (!['0', 'false', 'off'].includes(value)) hidden = true;
                }
                if (tag.local === 't' || tag.local === 'instrText') inText = true;
            });
            parser.on('text', value => { if (inText) text += value; });
            parser.on('cdata', value => { if (inText) text += value; });
            parser.on('closetag', tag => {
                if (!wordNamespaces.has(tag.uri)) return;
                if (tag.local === 't' || tag.local === 'instrText') inText = false;
                if (tag.local === 'r' && hidden) hiddenRanges.push({ start: runStart, end: text.length });
                if (tag.local === 'p') text += '\n';
            });
            await readXml(await zip.openReadStreamPromise(entry), parser, entry.uncompressedSize);
            await visit({ name, text, hiddenRanges });
            visited++;
        }
        return { expected: parts.length, visited, complete: true };
    });
}

export async function inspectOfficeImages(file, maxBytes, inspect) {
    return withArchive(file, async (zip, members) => {
        const images = [...members].filter(([name]) => name.startsWith('word/media/') && !name.endsWith('/'));
        if (images.reduce((sum, [, entry]) => sum + entry.uncompressedSize, 0) > maxBytes) {
            throw Error('Word illustrations exceed inspection capacity');
        }
        for (const [, entry] of images) {
            const chunks = [];
            for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk);
            const finding = await inspect(Buffer.concat(chunks));
            if (finding) return finding;
        }
        return null;
    });
}
