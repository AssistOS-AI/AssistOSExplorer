import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';

// Two simple pages exercise line and page boundaries without a PDF generator.
export function fixturePdf({ blank = false, closing = 'the closing remarks.' } = {}) {
    const stream = (first, second) => {
        const contents = blank ? '0 0 0 rg 10 10 40 40 re f\n'
            : `BT /F1 12 Tf 25 75 Td (${first}) Tj 0 -18 Td (${second}) Tj ET\n`;
        return `<< /Length ${contents.length} >>\nstream\n${contents}endstream`;
    };
    const page = contents => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contents} 0 R >>`;
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [4 0 R 6 0 R] /Count 2 >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        page(5),
        stream('Historical essay discussing', 'gratuitous gore critically.'),
        page(7),
        stream('Second page contains', closing),
    ];
    let pdf = '%PDF-1.4\n';
    const offsets = [];
    for (const [index, object] of objects.entries()) {
        offsets.push(pdf.length);
        pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    }
    return pdf + `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
        + offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
        + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

const mainType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
const relationshipBase = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';

// Types maps a part name to its content type. Each relationship is [type, target, mode].
export const contentTypes = (types = { '/word/document.xml': mainType }, defaults = '') =>
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + (defaults || '<Default Extension="xml" ContentType="application/xml"/>')
    + Object.entries(types).map(([name, type]) => `<Override PartName="${name}" ContentType="${type}"/>`).join('') + '</Types>';
export const relationships = (...items) => '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + items.map(([type, target, mode], index) => `<Relationship Id="r${index}" Type="${type.includes(':') ? type : relationshipBase + type}" `
        + `Target="${target}"${mode ? ` TargetMode="${mode}"` : ''}/>`).join('') + '</Relationships>';

export async function officeFixture(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'input-guard-docx-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    let counter = 0;
    return async (members, { encrypted = false, document = xml('Bees &amp; flowers'), types = contentTypes(),
        rootRelationships = relationships(['officeDocument', 'word/document.xml']) } = {}) => {
        const entries = [['[Content_Types].xml', types], ['_rels/.rels', rootRelationships], ['word/document.xml', document], ...members]
            .filter(([, contents]) => contents !== null);
        const local = [];
        const central = [];
        let offset = 0;
        for (const [member, contents] of entries) {
            const name = Buffer.from(member);
            const bytes = Buffer.from(contents);
            const stored = encrypted ? Buffer.concat([Buffer.alloc(12), bytes]) : bytes;
            const header = Buffer.alloc(30);
            header.writeUInt32LE(0x04034b50);
            header.writeUInt16LE(20, 4);
            header.writeUInt16LE(encrypted ? 1 : 0, 6);
            header.writeUInt32LE(crc32(bytes), 14);
            header.writeUInt32LE(stored.length, 18);
            header.writeUInt32LE(bytes.length, 22);
            header.writeUInt16LE(name.length, 26);
            const entry = Buffer.alloc(46);
            entry.writeUInt32LE(0x02014b50);
            entry.writeUInt16LE(20, 4);
            header.copy(entry, 6, 4);
            entry.writeUInt32LE(offset, 42);
            local.push(header, name, stored);
            central.push(entry, name);
            offset += header.length + name.length + stored.length;
        }
        const trailer = Buffer.alloc(22);
        trailer.writeUInt32LE(0x06054b50);
        trailer.writeUInt16LE(entries.length, 8);
        trailer.writeUInt16LE(entries.length, 10);
        trailer.writeUInt32LE(Buffer.concat(central).length, 12);
        trailer.writeUInt32LE(offset, 16);
        const filename = path.join(directory, String(counter++) + '.docx');
        await fs.writeFile(filename, Buffer.concat([...local, ...central, trailer]));
        return filename;
    };
}

export const xml = text => '<w:p xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + '<w:r><w:t>' + text + '</w:t></w:r></w:p>';
