import path from 'node:path';
import { openPromise } from 'yauzl';
import { SaxesParser } from 'saxes';

const mainPart = 'word/document.xml';
const mainType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
const mainRelationships = new Set([
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument',
    'http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument',
]);
const textRelationships = new Set(['header', 'footer', 'footnotes', 'endnotes', 'comments', 'glossarydocument', 'diagramdata', 'diagramdrawing']);
// These bring in content that is not package XML and is not read here.
const importRelationships = new Set(['afchunk', 'subdocument', 'frame']);
// Bound controls and fields can show any element or attribute of these parts.
const valueRelationships = new Set(['customxml', 'core-properties', 'extended-properties', 'custom-properties']);
const activeRelationships = new Map([
    ['vbaproject', 'macros'], ['control', 'active-office'], ['activexcontrolbinary', 'active-office'],
    ['oleobject', 'embedded-content'], ['package', 'embedded-content'],
]);
// Decompressed XML read from one package. Ordinary books need a few MiB.
const maxPackageXml = 64 * 1024 * 1024;
// Parsing time grows with depth. Tracked sample files reach 11 levels, and a nested table adds about four.
const maxXmlDepth = 256;

async function withArchive(file, read) {
    const zip = await openPromise(file, { autoClose: false, strictFileNames: true });
    try {
        const members = new Map();
        for await (const entry of zip.eachEntry()) {
            const name = entry.fileName.toLowerCase();
            if (members.has(name)) throw Error('Duplicate Word package member');
            members.set(name, entry);
        }
        if (!members.has('[content_types].xml') || !members.has(mainPart)) throw Error('Invalid Word package');
        return await read(zip, members);
    } finally { zip.close(); }
}

export async function inspectOfficeArchive(file) {
    try {
        return await withArchive(file, async (zip, members) => {
            if ([...members.values()].some(entry => entry.generalPurposeBitFlag & 1)) return 'password-protected';
            const names = [...members.keys()];
            if (names.some(name => name.split('/').at(-1) === 'vbaproject.bin')) return 'macros';
            if (names.some(name => name.startsWith('word/activex/'))) return 'active-office';
            if (names.some(name => name.startsWith('word/embeddings/'))) return 'embedded-content';
            const { active } = await inspectPackage(zip, members, { bytes: maxPackageXml });
            return ['macros', 'active-office', 'embedded-content'].find(reason => active.has(reason)) ?? null;
        });
    } catch { return 'invalid-word-document'; }
}

function decoder(bytes) {
    const bigEndian = bytes[0] === 0xfe && bytes[1] === 0xff || bytes[0] === 0 && bytes[1] === 0x3c;
    const littleEndian = bytes[0] === 0xff && bytes[1] === 0xfe || bytes[0] === 0x3c && bytes[1] === 0;
    return new TextDecoder(bigEndian ? 'utf-16be' : littleEndian ? 'utf-16le' : 'utf-8', { fatal: true });
}

async function readXml(zip, entry, { open, close = () => {}, text = () => {} }, budget) {
    if (entry.uncompressedSize > budget.bytes) throw Error('Word XML exceeds inspection capacity');
    const parser = new SaxesParser({ xmlns: true });
    let depth = 0;
    parser.on('doctype', () => { throw Error('Word XML cannot contain a document type'); });
    parser.on('xmldecl', ({ encoding }) => {
        if (encoding && !/^(utf-?8|utf-?16(le|be)?|us-ascii)$/i.test(encoding)) throw Error('Unsupported Word XML encoding');
    });
    parser.on('opentag', tag => {
        if (++depth > maxXmlDepth) throw Error('Word XML is nested too deeply');
        open(tag);
    });
    parser.on('closetag', tag => { depth--; close(tag); });
    parser.on('text', text);
    parser.on('cdata', text);
    let decode;
    let prefix = Buffer.alloc(0);
    for await (const chunk of await zip.openReadStreamPromise(entry)) {
        budget.bytes -= chunk.length;
        if (budget.bytes < 0) throw Error('Word XML exceeds inspection capacity');
        if (!decode) {
            const bytes = prefix.length ? Buffer.concat([prefix, chunk]) : chunk;
            if (bytes.length < 2) { prefix = bytes; continue; }
            decode = decoder(bytes);
            parser.write(decode.decode(bytes, { stream: true }));
        } else parser.write(decode.decode(chunk, { stream: true }));
    }
    parser.write(decode ? decode.decode() : decoder(prefix).decode(prefix)).close();
}

async function readStart(zip, entry) {
    let start = Buffer.alloc(0);
    if (!entry.uncompressedSize) return start;
    for await (const chunk of await zip.openReadStreamPromise(entry)) {
        start = Buffer.concat([start, chunk]);
        if (start.length >= 4096) break;
    }
    return start.subarray(0, 4096);
}

// A relationship can give a part any name or type, so recognize what it holds by its content.
function isXml(start) {
    if (start.subarray(0, 4).equals(Buffer.from('4c6fa794', 'hex'))) return true; // EBCDIC
    const text = start.toString('latin1').replace(/^(\xef\xbb\xbf|\xff\xfe|\xfe\xff)/, '').replace(/^[\0\s]+/, '');
    if (!text) return start.length === 4096;
    if (text[0] !== '<') return false;
    const position = start.indexOf('<');
    const wide = start[position + 1] === 0 || start[position - 1] === 0; // UTF-16
    // Obfuscated fonts are random bytes, so a leading "<" is not enough.
    return wide || !/[\x01-\x08\x0b\x0c\x0e-\x1f]/.test(text.slice(0, 64));
}

const isImage = start => /^(\x89PNG|\xff\xd8\xff|GIF8|BM.{12}[\x0c\x28\x6c\x7c]\0\0\0|II\*\0|MM\0\*|RIFF.{4}WEBP|\x01\0\0\0.{36} EMF|\xd7\xcd\xc6\x9a)/s
    .test(start.toString('latin1', 0, 64));
const isEmbedded = start => /^(\xd0\xcf\x11\xe0|PK\x03\x04)/.test(start.toString('latin1', 0, 4));

function targetPart(folder, target) {
    const resolve = value => path.posix.normalize(value.startsWith('/') ? value.slice(1) : folder + value).toLowerCase();
    let decoded = target;
    try { decoded = decodeURIComponent(target); } catch { /* Compare it as written. */ }
    return [resolve(target), resolve(decoded)];
}

function relationshipReader(name, members, found) {
    const folder = name.replace(/_rels\/[^/]*$/, '');
    let mainParts = 0;
    return {
        visit({ Type, Target, TargetMode }) {
            const kind = (Type?.value ?? '').toLowerCase().split('/').at(-1);
            if (importRelationships.has(kind)) throw Error('Word package imports other content');
            if (activeRelationships.has(kind)) found.active.add(activeRelationships.get(kind));
            const target = Target?.value ?? '';
            const internal = !TargetMode || TargetMode.value === 'Internal';
            const part = internal ? targetPart(folder, target).find(candidate => members.has(candidate)) : undefined;
            if (kind === 'officedocument') {
                if (!internal || target.toLowerCase().replace(/^\//, '') !== mainPart || !mainRelationships.has(Type.value)) throw Error('Unexpected Word main part');
                mainParts++;
            } else if (textRelationships.has(kind) && !part) throw Error('Word text is outside the package');
            else if (kind === 'image' && !internal) found.externalImage = true;
            else if (kind === 'thumbnail' && name === '_rels/.rels') found.thumbnails.add(part);
            else if (part) {
                found.targets.add(part);
                if (kind === 'image') found.images.add(part);
                if (valueRelationships.has(kind)) found.values.add(part);
            }
        },
        finish() { if (name === '_rels/.rels' && mainParts !== 1) throw Error('Word package needs one main part'); },
    };
}

function typeReader(members) {
    const defaults = new Map();
    const overrides = new Map();
    const add = (types, key, type) => {
        if (!key || !type || types.has(key.value.toLowerCase())) throw Error('Invalid Word content types');
        types.set(key.value.toLowerCase(), type.value.trim().toLowerCase());
    };
    return {
        visit(tag) {
            const { Extension, PartName, ContentType } = tag.attributes;
            if (tag.local === 'Default') add(defaults, Extension, ContentType);
            if (tag.local === 'Override') add(overrides, PartName, ContentType);
        },
        finish() {
            const typeOf = name => overrides.get('/' + name) ?? defaults.get(name.split('.').at(-1)) ?? '';
            if (typeOf(mainPart) !== mainType) throw Error('Unexpected Word main part');
            const names = new Set([...members.keys(), ...[...overrides.keys()].map(name => name.replace(/^\//, ''))]);
            names.delete(mainPart);
            names.delete('[content_types].xml'); // Not a part, so its own default type does not count.
            for (const name of names) if (/(^|\.)main\+xml$/.test(typeOf(name))) throw Error('Word package has another main part');
        },
    };
}

// The package relationships choose what an editor or converter shows, not the part names. Accept only a package whose
// main part is the one read first here, then sort every other member by its content.
async function inspectPackage(zip, members, budget) {
    if (!members.has('_rels/.rels')) throw Error('Invalid Word package');
    const found = { active: new Set(), images: new Set(), targets: new Set(), thumbnails: new Set(), values: new Set(), externalImage: false };
    const parts = [];
    for (const [name, entry] of members) {
        const types = name === '[content_types].xml' ? typeReader(members) : null;
        const relationships = name.endsWith('.rels') ? relationshipReader(name, members, found) : null;
        if (types || relationships) {
            await readXml(zip, entry, { open: tag => {
                types?.visit(tag);
                if (relationships && tag.local === 'Relationship') relationships.visit(tag.attributes);
            } }, budget);
            (types ?? relationships).finish();
            continue;
        }
        const start = await readStart(zip, entry);
        if (isXml(start)) parts.push([name, entry]);
        else if (isEmbedded(start)) found.active.add('embedded-content');
        if (isImage(start) || name.startsWith('word/media/') && !name.endsWith('/')) found.images.add(name);
    }
    // The package thumbnail is not part of the document unless something else also points to it.
    for (const name of found.thumbnails) if (!found.targets.has(name)) found.images.delete(name);
    return { ...found, parts };
}

// Attribute values that an editor or converter can show, by element. "*" applies to every element.
const shownAttributes = {
    '*': ['descr', 'title', 'alt', 'author', 'tooltip', 'formatcode', 'string'],
    lvltext: ['val'], listentry: ['val'], default: ['val'], listitem: ['displaytext', 'value'], docvar: ['val'],
    alias: ['val'], tblcaption: ['val'], tbldescription: ['val'], dateformat: ['val'], numfmt: ['format'],
    helptext: ['val'], statustext: ['val'], buchar: ['char'], chr: ['val'], begchr: ['val'], endchr: ['val'], sepchr: ['val'],
    prset: ['phldrt'],
};
const breaks = new Set(['tab', 'br', 'cr', 'ptab', 'drawing', 'pict', 'object']);
const symbolFonts = /^(symbol|wingdings( [23])?|webdings|mt extra)$/i;

function symbolText(attribute) {
    let code = Number.parseInt(attribute('char') ?? '', 16);
    if (code >= 0xf000 && code <= 0xf0ff) code -= 0xf000;
    if (!(code > 0x20 && code <= 0xffff) || symbolFonts.test(attribute('font') ?? '')) return ' ';
    return String.fromCharCode(code);
}

// Reads one part. "text" holds its paragraphs in reading order. "extra" receives everything else that can be shown
// from another place, for example a bound value, a field instruction, deleted text or a list label.
async function readPart(zip, entry, budget, extra, bound = false) {
    const paragraph = () => ({ text: '', complete: '', hidden: [], runs: 0, runStart: 0, runHidden: false });
    const hiddenRanges = [];
    const output = [];
    let length = 0;
    const base = paragraph();
    const stack = [base];
    const fields = [];
    const elements = [];
    let instructions = '';
    let loose = '';
    let whole = '';
    let hasParagraph = false;
    const add = value => {
        const piece = value.replace(/\s+/g, ' ').trim();
        if (/[\p{L}\p{N}]/u.test(piece)) extra(piece);
    };
    const flush = () => { if (loose) { add(loose); loose = ''; } };
    const emit = ({ text, complete, hidden }, ending) => {
        hiddenRanges.push(...hidden.map(range => ({ start: range.start + length, end: range.end + length })));
        output.push(text + ending);
        length += text.length + ending.length;
        // Deleted text can be shown in place, so also keep the paragraph as it then reads.
        if (complete !== text) add(complete);
    };
    const field = instruction => {
        // Add-in data is never shown, and reference managers store large records in it.
        if (/^\s*ADDIN\b/i.test(instruction)) return;
        if (/^\s*INCLUDETEXT\b/i.test(instruction)) throw Error('Word document imports other content');
        add(instruction);
    };
    const text = value => {
        whole += value;
        const current = stack.at(-1);
        const { local, skip } = elements.at(-1) ?? {};
        if (skip) return;
        if (local === 't') { current.text += value; current.complete += value; }
        else if (local === 'deltext') current.complete += value;
        else if (local === 'instrtext' || local === 'delinstrtext') {
            if (fields.length) fields.push(fields.pop() + value);
            else instructions += value;
        } else loose += value;
    };
    const open = tag => {
        flush();
        const local = tag.local.toLowerCase();
        const attributes = Object.values(tag.attributes);
        const attribute = name => attributes.find(item => item.local.toLowerCase() === name)?.value;
        if (local === 'altchunk' || local === 'subdoc') throw Error('Word document imports other content');
        // Binary field data and drawing positions are never shown.
        elements.push({ local, skip: local === 'flddata' || local === 'bindata' || /wordprocessingdrawing$/i.test(tag.uri) });
        const current = stack.at(-1);
        if (local === 'p') { stack.push(paragraph()); hasParagraph = true; }
        else if (local === 'r') {
            current.runs++;
            current.runStart = current.text.length;
            current.runHidden = false;
        } else if (local === 'vanish' || local === 'webhidden') {
            if (!['0', 'false', 'off'].includes(attribute('val'))) current.runHidden = true;
        } else if (local === 'sym' || breaks.has(local) && (current.runs || local === 'br')) {
            const value = local === 'sym' ? symbolText(attribute) : ' ';
            current.text += value;
            current.complete += value;
        } else if (local === 'nobreakhyphen') { current.text += '-'; current.complete += '-'; }
        else if (local === 'fldchar') {
            const type = attribute('fldchartype');
            if (type === 'begin') fields.push('');
            else if (type === 'end' && fields.length) field(fields.pop());
        } else if (local === 'fldsimple') field(attribute('instr') ?? '');
        for (const { local: name, prefix, value } of attributes) {
            const key = name.toLowerCase();
            if (bound ? prefix === 'xmlns' || name === 'xmlns' : !shownAttributes['*'].includes(key) && !shownAttributes[local]?.includes(key)) continue;
            // List labels hold number placeholders.
            add(local === 'lvltext' ? value.replace(/%\d/g, '') : value);
        }
    };
    const close = () => {
        flush();
        const { local } = elements.pop();
        const current = stack.at(-1);
        if (local === 'p') emit(stack.pop(), '\n');
        else if (local === 'r') {
            current.runs--;
            if (current.runHidden) current.hidden.push({ start: current.runStart, end: current.text.length });
            current.runHidden = false;
        }
    };
    await readXml(zip, entry, { open, close, text }, budget);
    if (base.complete) emit(base, '\n');
    for (const instruction of [...fields, instructions]) field(instruction);
    // A bound control shows the joined text of an element and its children.
    if (bound || !hasParagraph) add(whole);
    return { text: output.join(''), hiddenRanges };
}

// The main part comes first, then the other parts that hold paragraphs or values, in package order.
const mainFirst = parts => [...parts].sort(([a], [b]) => (b === mainPart) - (a === mainPart));

export async function readOfficeText(file, maxBytes, maxXmlBytes = maxPackageXml) {
    try {
        return await withArchive(file, async (zip, members) => {
            const budget = { bytes: maxXmlBytes };
            const { parts, values } = await inspectPackage(zip, members, budget);
            const chunks = [];
            const extras = new Set();
            let size = 0;
            const count = text => {
                size += Buffer.byteLength(text);
                if (size > maxBytes) throw Error('Word text exceeds inspection capacity');
            };
            const extra = piece => {
                if (extras.has(piece)) return;
                count(piece + '\n');
                extras.add(piece);
            };
            for (const [name, entry] of mainFirst(parts)) {
                const { text } = await readPart(zip, entry, budget, extra, values.has(name));
                count(text);
                chunks.push(text);
            }
            return chunks.join('') + [...extras].map(piece => piece + '\n').join('');
        });
    } catch { return null; }
}

// Offline observation only. Locations are offsets in each extracted part, not XML offsets. Text that is not in a
// paragraph follows as one more part, named "other".
export async function inspectOfficeTextParts(file, maxBytes, visit) {
    return withArchive(file, async (zip, members) => {
        const { parts, values } = await inspectPackage(zip, members, { bytes: maxPackageXml });
        const extras = new Set();
        let bytes = 0;
        let visited = 0;
        let expected = 0;
        for (const [name, entry] of mainFirst(parts)) {
            const incomplete = () => ({ expected: expected + 1, visited, complete: false });
            if (entry.uncompressedSize > maxBytes - bytes) return incomplete();
            bytes += entry.uncompressedSize;
            const { text, hiddenRanges } = await readPart(zip, entry, { bytes: entry.uncompressedSize }, piece => { extras.add(piece); }, values.has(name));
            if (!text) continue;
            expected++;
            // The name comes from the document, so report only an ordinary one.
            await visit({ name: /^word\/[a-z]+\d*\.xml$/.test(name) && name.length <= 96 ? name : 'other', text, hiddenRanges });
            visited++;
        }
        if (extras.size) {
            expected++;
            await visit({ name: 'other', text: [...extras].join('\n') + '\n', hiddenRanges: [] });
            visited++;
        }
        return { expected, visited, complete: true };
    });
}

export async function inspectOfficeImages(file, maxBytes, inspect) {
    return withArchive(file, async (zip, members) => {
        const { images: names, externalImage } = await inspectPackage(zip, members, { bytes: maxPackageXml });
        if (externalImage) throw Error('Word illustration is outside the package');
        const images = [...names].map(name => members.get(name));
        if (images.reduce((sum, entry) => sum + entry.uncompressedSize, 0) > maxBytes) {
            throw Error('Word illustrations exceed inspection capacity');
        }
        for (const entry of images) {
            const chunks = [];
            for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk);
            const finding = await inspect(Buffer.concat(chunks));
            if (finding) return finding;
        }
        return null;
    });
}
