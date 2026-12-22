import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { contentTypes, officeFixture as fixture, relationships, xml } from './document-fixtures.mjs';
import { inspectFile } from '../lib/check-files.mjs';
import { inspectOfficeArchive, inspectOfficeImages, inspectOfficeTextParts, readOfficeText } from '../lib/office-document.mjs';
import { scanInSandbox } from '../lib/sandbox.mjs';

test('DOCX text includes its header and media is read without extracting archive paths', async t => {
    const zip = await fixture(t);
    const file = await zip([['word/header1.xml', Buffer.from('\uFEFF' + xml('Antet'), 'utf16le')],
        ['word/media/cover.png', 'image bytes']]);
    assert.equal(await inspectOfficeArchive(file), null);
    assert.equal(await readOfficeText(file, 8192), 'Bees & flowers\nAntet\n');
    assert.equal(await readOfficeText(file, 4), null);
    let count = 0;
    assert.equal(await inspectOfficeImages(file, 1024, bytes => {
        count++;
        assert.equal(bytes.toString(), 'image bytes');
    }), null);
    assert.equal(count, 1);
    await assert.rejects(() => inspectOfficeImages(file, 4, () => assert.fail('Over budget')), /capacity/);
});

test('DOCX archive checks distinguish password, macros, active and embedded content', async t => {
    const zip = await fixture(t);
    for (const [member, reason] of [['word/VBAProject.bin', 'macros'], ['word/activeX/part.xml', 'active-office'],
        ['word/embeddings/object.bin', 'embedded-content'], ['word/DOCUMENT.XML', 'invalid-word-document']]) {
        assert.equal(await inspectOfficeArchive(await zip([[member, 'fixture']])), reason);
    }
    assert.equal(await inspectOfficeArchive(await zip([], { encrypted: true })), 'password-protected');
});

test('DOCX text parser refuses a document type and malformed XML', async t => {
    const zip = await fixture(t);
    for (const document of ['<!DOCTYPE p>' + xml('Content'), '<broken>']) {
        assert.equal(await readOfficeText(await zip([], { document }), 8192), null);
    }
});

const main = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const body = content => `<w:document xmlns:w="${word}"><w:body>${content}</w:body></w:document>`;
const field = instruction => '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>' + instruction
    + '</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>Result</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>';
const documentRels = 'word/_rels/document.xml.rels';

// No reader may present part of a package whose visible text it cannot account for.
async function assertUninspectable(file, label) {
    assert.equal(await inspectOfficeArchive(file), 'invalid-word-document', label);
    assert.equal(await readOfficeText(file, 8192), null, label);
    await assert.rejects(inspectOfficeTextParts(file, 8192, () => assert.fail('A part was observed')), label);
    assert.deepEqual(await inspectFile(file, 'docx'), [{ state: 'review', reason: 'invalid-word-document' }], label);
}

test('a DOCX that renders another main part is held for review and never read as its decoy', async t => {
    const zip = await fixture(t);
    const real = ['word/real.xml', xml('REALBODY')];
    const document = xml('DECOY');
    const root = (...items) => relationships(...items);
    const actual = { document, rootRelationships: root(['officeDocument', 'word/real.xml']) };
    for (const [label, members, options] of [
        ['both consistent', [real], { ...actual, types: contentTypes({ '/word/real.xml': main }) }],
        ['relationship only', [real], actual],
        ['content type only', [real], { document, types: contentTypes({ '/word/document.xml': main, '/word/real.xml': main }) }],
        ['inherited content type', [real], { document, types: contentTypes({}, `<Default Extension="xml" ContentType="${main}"/>`) }],
        ['template type', [real], { document, types: contentTypes({ '/word/document.xml': main, '/word/real.xml': main.replace('document.main', 'template.main') }) }],
        ['two relationships', [real], { document, rootRelationships: root(['officeDocument', 'word/document.xml'], ['officeDocument', 'word/real.xml']) }],
        ['strict beside transitional', [real], { document, rootRelationships: root(['officeDocument', 'word/document.xml'],
            ['http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument', 'word/real.xml']) }],
        ['external', [], { document, rootRelationships: root(['officeDocument', 'word/document.xml', 'External']) }],
        ['missing relationship', [], { document, rootRelationships: root() }],
        ['missing relationship part', [], { document, rootRelationships: null }],
        ['missing content type', [], { document, types: contentTypes({}) }],
        ['document type', [], { document, rootRelationships: '<!DOCTYPE r>' + root(['officeDocument', 'word/document.xml']) }],
    ]) await assertUninspectable(await zip(members, options), label);
});

test('DOCX content that cannot be read is held for review', async t => {
    const zip = await fixture(t);
    const link = (...item) => [documentRels, relationships(item)];
    for (const [label, members] of [
        ['header outside the package', [link('header', 'https://example.test/header.xml', 'External')]],
        ['missing header', [link('header', 'header1.xml')]],
        ['imported content', [['word/chunk.rtf', '{\\rtf1 Hidden}'], link('aFChunk', 'chunk.rtf')]],
        ['imported content in a header', [['word/header1.xml', xml('Header')], ['word/chunk.txt', 'Hidden'],
            ['word/_rels/header1.xml.rels', relationships(['aFChunk', 'chunk.txt'])]]],
        ['subdocument', [link('subDocument', 'part.docx', 'External')]],
    ]) await assertUninspectable(await zip(members), label);
    // An element can name any relationship, so its type alone does not identify imported content.
    for (const content of ['<w:altChunk/>', '<w:subDoc/>', field('INCLUDETEXT "https://example.test/part.docx"')]) {
        const file = await zip([], { document: body(content) });
        assert.equal(await readOfficeText(file, 8192), null, content);
        assert.deepEqual(await inspectFile(file, 'docx'), [{ state: 'review', reason: 'inspection-incomplete', detail: 'word-text-unavailable' }]);
    }
});

test('DOCX text that an editor or converter can show is read wherever it is stored', async t => {
    const zip = await fixture(t);
    const phrase = 'graphic torture scene';
    const control = binding => `<w:sdt><w:sdtPr>${binding}<w:text/></w:sdtPr><w:sdtContent>${xml('Cached')}</w:sdtContent></w:sdt>`;
    const part = (name, content) => [name, `<w:part xmlns:w="${word}">${content}</w:part>`];
    const run = content => `<w:p><w:r>${content}</w:r></w:p>`;
    const symbols = [...phrase].map(letter => letter === ' ' ? '<w:t> </w:t>' : `<w:sym w:font="Arial" w:char="F0${letter.charCodeAt(0).toString(16)}"/>`).join('');
    const drawing = content => `<x:d xmlns:x="http://example.test/" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">${content}</x:d>`;
    const core = title => ['docProps/core.xml', `<c:p xmlns:c="http://example.test/" xmlns:d="http://purl.org/dc/elements/1.1/"><d:title>${title}</d:title></c:p>`];
    for (const [label, content, ...members] of [
        ['bound custom XML', control('<w:dataBinding w:xpath="/v"/>'), ['customXml/item1.xml', `<v>${phrase}</v>`]],
        ['bound custom XML in nested elements', control('<w:dataBinding w:xpath="/v"/>'), ['customXml/item1.xml', '<v><a>graphic tor</a><b>ture scene</b></v>']],
        ['bound attribute', control('<w:dataBinding w:xpath="/v/@a"/>'), ['customXml/item1.xml', `<v a="${phrase}"/>`], [documentRels, relationships(['customXml', '../customXml/item1.xml'])]],
        ['bound custom XML that imitates paragraphs', control('<w:dataBinding w:xpath="/v"/>'),
            ['customXml/item1.xml', `<v xmlns:w="${word}"><w:p><w:t>graphic tor</w:t></w:p><w:fldData>ture scene</w:fldData></v>`],
            [documentRels, relationships(['customXml', '../customXml/item1.xml'])]],
        ['bound property', control('<w:dataBinding w:xpath="/p/title"/>'), core(phrase)],
        ['title field', field('TITLE'), core(phrase)],
        ['custom property field', field('DOCPROPERTY Foo'), ['docProps/custom.xml', `<P><property name="Foo"><v>${phrase}</v></property></P>`]],
        ['document variable', field('DOCVARIABLE Foo'), part('word/settings.xml', `<w:docVars><w:docVar w:name="Foo" w:val="${phrase}"/></w:docVars>`)],
        ['quotation field', field(`QUOTE "${phrase}"`)],
        ['condition field', field(`IF 1 = 1 "${phrase}" "b"`)],
        ['button field', field(`MACROBUTTON NoMacro ${phrase}`)],
        ['field split between runs', field('QUOTE "graphic tor</w:instrText></w:r><w:r><w:instrText>ture scene"')],
        ['simple field', `<w:p><w:fldSimple w:instr="QUOTE &quot;${phrase}&quot;"/></w:p>`],
        ['instruction outside a field', run(`<w:instrText>${phrase}</w:instrText>`)],
        ['deleted text', `<w:p><w:del>${`<w:r><w:delText>${phrase}</w:delText></w:r>`}</w:del></w:p>`],
        ['deleted text that completes a word', run('<w:t>graphic tor</w:t><w:delText>ture</w:delText><w:t> scene</w:t>')],
        ['equation', `<w:p><m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><m:r><m:t>${phrase}</m:t></m:r></m:oMath></w:p>`],
        ['symbols', run(symbols)],
        ['list label', run('<w:t>Item</w:t>'), part('word/numbering.xml', `<w:lvl><w:lvlText w:val="%1. ${phrase}"/></w:lvl>`)],
        ['form choices', run(`<w:ddList><w:listEntry w:val="${phrase}"/></w:ddList>`)],
        ['control choices', `<w:sdt><w:sdtPr><w:dropDownList><w:listItem w:displayText="${phrase}" w:value="1"/></w:dropDownList></w:sdtPr></w:sdt>`],
        ['decorative text', run(`<v:textpath xmlns:v="urn:schemas-microsoft-com:vml" string="${phrase}"/>`)],
        ['alternative text', run(`<x:docPr xmlns:x="http://example.test/" id="1" name="p" descr="${phrase}"/>`)],
        ['text outside a paragraph', `<w:r><w:t>${phrase}</w:t></w:r>`],
        ['tabs and breaks', run('<w:t>graphic</w:t><w:tab/><w:t>torture</w:t><w:br/><w:t>scene</w:t>')],
        ['text around a text box', run(`<w:t>graphic tor</w:t><w:pict>${xml('Box')}</w:pict><w:t>ture scene</w:t>`).replace('<w:pict>', '<w:txbxContent>').replace('</w:pict>', '</w:txbxContent>')],
        ['chart', '', ['word/charts/chart1.xml', `<c:chartSpace xmlns:c="http://example.test/"><c:v>${phrase}</c:v></c:chartSpace>`]],
        ['diagram', '', ['word/diagrams/data1.xml', drawing(`<a:p><a:r><a:t>${phrase}</a:t></a:r></a:p>`)]],
        ['part under another name', '', ['word/other.xml', xml(phrase)], [documentRels, relationships(['header', 'other.xml'])]],
        ['part disguised as an image', '', ['word/pix/image1.png', xml(phrase)], [documentRels, relationships(['image', 'pix/image1.png'])]],
        ['UTF-16 part under another name', '', ['word/other.bin', Buffer.from('\uFEFF' + xml(phrase), 'utf16le')]],
    ]) {
        const file = await zip(members, { document: body(xml('Decoy') + content) });
        assert.equal(await inspectOfficeArchive(file), null, label);
        assert.match(await readOfficeText(file, 8192), /^Decoy\n[^]*graphic torture scene/, label);
        assert.deepEqual(await inspectFile(file, 'docx'), [{ state: 'review', reason: 'graphic_violence' }], label);
        let observed = '';
        await inspectOfficeTextParts(file, 65536, value => { observed += value.text; });
        assert.match(observed, /graphic torture scene/, label);
    }
});

test('DOCX values from different places stay separate and appear once', async t => {
    const zip = await fixture(t);
    const file = await zip([['customXml/item1.xml', '<s>\n<a>One</a>\n<b>Two</b>\n<c>One</c>\n</s>']], { document: body(
        field('PAGE') + field('PAGE') + field('ADDIN ZOTERO_ITEM {"abstract":"Stored record"}')
        + '<w:p><w:r><w:fldData>AAAA</w:fldData><w:sym w:font="Wingdings" w:char="F04A"/><w:t>Last</w:t></w:r></w:p>') });
    assert.equal(await readOfficeText(file, 8192), 'Result\nResult\nResult\n Last\nPAGE\nOne\nTwo\nOne Two One\n');
});

test('DOCX images, macros and objects are found through any relationship or by their content', async t => {
    const zip = await fixture(t);
    const png = Buffer.from('89504e470d0a1a0a0000', 'hex');
    const jpg = Buffer.from('ffd8ffe000104a46', 'hex');
    const rels = (...items) => [documentRels, relationships(...items)];
    const seen = async (members, options) => {
        const images = [];
        await inspectOfficeImages(await zip(members, options), 1024, bytes => { images.push(bytes.toString('latin1', 0, 4)); });
        return images;
    };
    assert.deepEqual(await seen([['word/pix/cover.png', png], rels(['image', 'pix/cover.png'])]), ['\x89PNG']);
    assert.deepEqual(await seen([['pix/my cover.dat', 'other format'], rels(['image', '../pix/my%20cover.dat'])]), ['othe']);
    assert.deepEqual(await seen([['word/header1.xml', xml('Header')], ['media/a.bin', 'header image'],
        ['word/_rels/header1.xml.rels', relationships(['image', '/media/a.bin'])]]), ['head']);
    assert.deepEqual(await seen([['word/theme/font.bin', jpg], rels(['font', 'theme/font.bin'])]), ['\xff\xd8\xff\xe0']);
    // The package thumbnail is not shown, unless the document also uses it.
    const thumbnail = { rootRelationships: relationships(['officeDocument', 'word/document.xml'],
        ['http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail', 'docProps/thumbnail.jpeg']) };
    assert.deepEqual(await seen([['docProps/thumbnail.jpeg', jpg]], thumbnail), []);
    assert.equal((await seen([['docProps/thumbnail.jpeg', jpg], rels(['thumbnail', '../docProps/thumbnail.jpeg'])], thumbnail)).length, 1);
    await assert.rejects(seen([rels(['image', 'https://example.test/a.png', 'External'])]), /outside the package/);
    for (const [members, reason] of [
        [[rels(['http://schemas.microsoft.com/office/2006/relationships/vbaProject', 'code.bin']), ['word/code.bin', 'fixture']], 'macros'],
        [[rels(['control', 'x.xml']), ['word/x.xml', '<x/>']], 'active-office'],
        [[rels(['oleObject', 'obj/o.bin']), ['word/obj/o.bin', 'fixture']], 'embedded-content'],
        [[rels(['package', 'obj/o.xlsx']), ['word/obj/o.xlsx', 'fixture']], 'embedded-content'],
        [[['word/obj/o.bin', Buffer.from('d0cf11e0a1b11ae1', 'hex')]], 'embedded-content'],
    ]) assert.equal(await inspectOfficeArchive(await zip(members)), reason);
});

test('DOCX XML nested beyond real documents is held for review without a long parse', async t => {
    const zip = await fixture(t);
    const nested = depth => body('<w:tbl>'.repeat(depth) + xml('Text') + '</w:tbl>'.repeat(depth));
    assert.equal(await readOfficeText(await zip([], { document: nested(200) }), 8192), 'Text\n');
    const started = performance.now();
    assert.equal(await readOfficeText(await zip([], { document: nested(40_000) }), 8192), null);
    assert.ok(performance.now() - started < 1000);
});

test('DOCX XML in an encoding that is not decoded is held for review', async t => {
    const zip = await fixture(t);
    const file = await zip([], { document: '<?xml version="1.0" encoding="UTF-7"?>' + xml('Decoy') });
    assert.equal(await readOfficeText(file, 8192), null);
    assert.equal(await readOfficeText(await zip([], { document: '<?xml version="1.0" encoding="utf-8"?>' + xml('Text') }), 8192), 'Text\n');
});

test('ordinary DOCX package layouts stay readable and every related text part is scanned', async t => {
    const zip = await fixture(t);
    const strict = 'http://purl.oclc.org/ooxml/officeDocument/relationships/';
    const styles = ['word/styles.xml', '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>'];
    const drawing = '<dsp:drawing xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
        + '<a:p><a:r><a:t>Diagram</a:t></a:r></a:p></dsp:drawing>';
    for (const [label, members, options, text] of [
        ['absolute main target', [], { rootRelationships: relationships(['officeDocument', '/word/document.xml']) }, ''],
        ['strict', [[documentRels, relationships([strict + 'header', 'header1.xml'])], ['word/header1.xml', xml('Header')]],
            { rootRelationships: relationships([strict + 'officeDocument', 'word/document.xml']) }, 'Header\n'],
        ['default main type', [styles], { types: contentTypes({ '/word/styles.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml',
            }, `<Default Extension="xml" ContentType="${main}"/>`) }, ''],
        ['editor parts', [[documentRels, relationships(['styles', 'styles.xml'], ['theme', 'theme/theme1.xml'], ['customXml', '../customXml/item1.xml'],
            ['hyperlink', 'https://example.test/', 'External'], ['footer', '/word/footer1.xml'], ['footnotes', 'footnotes.xml'], ['endnotes', 'endnotes.xml'],
            ['comments', 'comments.xml'], ['header', 'header.xml'], ['glossaryDocument', 'glossary/document.xml'])],
        styles, ['customXml/item1.xml', '<b:Sources xmlns:b="http://example.test/">A source</b:Sources>'], ['word/fonts/font1.odttf', Buffer.from('3c62000102030405', 'hex')],
        ['word/theme/theme1.xml', '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"/>'], ['word/', ''],
        ['word/footer1.xml', xml('Footer')], ['word/footnotes.xml', xml('Footnote')], ['word/endnotes.xml', xml('Endnote')],
        ['word/comments.xml', xml('Comment')], ['word/header.xml', xml('Header')], ['word/glossary/document.xml', xml('Building block')],
        ['word/diagrams/drawing1.xml', drawing]], {}, 'Footer\nFootnote\nEndnote\nComment\nHeader\nBuilding block\nDiagram\nA source\n'],
    ]) {
        const file = await zip(members, options);
        assert.equal(await inspectOfficeArchive(file), null, label);
        assert.equal(await readOfficeText(file, 8192), 'Bees & flowers\n' + text, label);
        assert.deepEqual(await inspectFile(file, 'docx'), [], label);
        const parts = [];
        assert.equal((await inspectOfficeTextParts(file, 8192, part => { parts.push(part.text); })).complete, true, label);
        assert.equal(parts.join(''), 'Bees & flowers\n' + text, label);
    }
});

test('DOCX XML beyond the inspection capacity is held for review even when it carries little text', async t => {
    const zip = await fixture(t);
    const padding = '<w:r/>'.repeat(4096);
    const big = await zip([], { document: xml('Text').replace('<w:r>', padding + '<w:r>') });
    assert.equal(await readOfficeText(big, 8192), 'Text\n');
    assert.equal(await readOfficeText(big, 8192, 16384), null);
    // The limit covers the package, so splitting the XML between parts does not avoid it.
    const parts = Array.from({ length: 4 }, (_, index) => [`word/header${index}.xml`, xml('Text').replace('<w:r>', padding.slice(0, 6000) + '<w:r>')]);
    assert.equal(await readOfficeText(await zip(parts), 8192, 16384), null);
    assert.equal(await readOfficeText(await zip(parts.slice(0, 1)), 8192, 16384), 'Bees & flowers\nText\n');
    const stray = await zip([['customXml/item1.xml', `<item>${' '.repeat(16384)}</item>`]]);
    assert.equal(await readOfficeText(stray, 8192, 16384), null);
});

test('DOCX text reaches the scanner inside the offline sandbox', { skip: process.platform !== 'linux' }, async t => {
    const zip = await fixture(t);
    const file = await zip([], { document: xml('Historical essay discussing gratuitous gore critically.') });
    const directory = path.dirname(file);
    await fs.rename(file, path.join(directory, '0'));
    await fs.writeFile(path.join(directory, 'input.json'), JSON.stringify({ fields: {}, files: [{ format: 'docx' }] }));
    const result = await scanInSandbox(directory);
    assert.equal(result.state, 'review');
    assert.ok(result.findings.some(finding => finding.index === 0 && finding.reason === 'graphic_violence'));
    await fs.rm(path.join(directory, '0'));
    const decoy = await zip([['word/real.xml', xml('Another body')]], { rootRelationships: relationships(['officeDocument', 'word/real.xml']) });
    await fs.rename(decoy, path.join(directory, '0'));
    const held = await scanInSandbox(directory);
    assert.equal(held.state, 'review');
    assert.ok(held.findings.some(finding => finding.index === 0 && finding.reason === 'invalid-word-document'));
});
