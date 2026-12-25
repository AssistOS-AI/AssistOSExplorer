import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// Both the installed inspector and the source tree have node_modules beside the library directory.
const distribution = new URL('../node_modules/pdfjs-dist/', import.meta.url);

export async function inspectPdfPages(file, visit, { textOnly = false } = {}) {
    const { getDocument, VerbosityLevel } = await import(new URL('legacy/build/pdf.mjs', distribution));
    const bytes = await readFile(file);
    const task = getDocument({
        data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        cMapUrl: fileURLToPath(new URL('cmaps/', distribution)),
        cMapPacked: true,
        standardFontDataUrl: fileURLToPath(new URL('standard_fonts/', distribution)),
        disableFontFace: true,
        ...(textOnly && { maxImageSize: 0 }),
        useSystemFonts: false,
        useWasm: false,
        isEvalSupported: false,
        stopAtErrors: true,
        verbosity: VerbosityLevel.ERRORS,
    });
    try {
        const document = await task.promise;
        for (let number = 1; number <= document.numPages; number++) {
            const page = await document.getPage(number);
            try {
                if (await visit(page, number, document.numPages) === false) return false;
            } finally { page.cleanup(); }
        }
        return true;
    } finally { await task.destroy(); }
}

// Observation only. A non-painting text mode is a hint, including on legitimate OCR layers.
// Keep page-text offsets authoritative. Repeated or transformed glyphs cannot be located reliably.
export async function pdfNonPaintingRanges(page, text) {
    const { OPS, AnnotationMode } = await import(new URL('legacy/build/pdf.mjs', distribution));
    const { fnArray, argsArray } = await page.getOperatorList({ annotationMode: AnnotationMode.DISABLE });
    const stack = [];
    const ranges = [];
    let mode = 0, unmapped = 0, glyphs = 0;
    if (fnArray.length > 50000) return null;
    for (const [index, op] of fnArray.entries()) {
        if (op === OPS.save || op === OPS.paintFormXObjectBegin) {
            if (stack.length >= 128) return null;
            stack.push(mode);
        } else if (op === OPS.restore || op === OPS.paintFormXObjectEnd) {
            if (!stack.length) return null;
            mode = stack.pop();
        } else if (op === OPS.setTextRenderingMode) {
            mode = argsArray[index][0];
        } else if (op === OPS.showText && (mode === 3 || mode === 7)) {
            const run = argsArray[index][0];
            glyphs += run.length;
            if (glyphs > 65536 || ranges.length + unmapped >= 64) return null;
            const value = run.map(glyph => glyph.unicode ?? '').join('');
            const start = value.trim() ? text.indexOf(value) : -1;
            if (start < 0 || text.indexOf(value, start + 1) !== -1) unmapped++;
            else ranges.push({ start, end: start + value.length });
        }
    }
    return { ranges, unmapped };
}

export async function readPdfPageText(page, maxBytes) {
    const reader = page.streamTextContent().getReader();
    const chunks = [];
    let length = 0;
    try {
        for (let part = await reader.read(); !part.done; part = await reader.read()) {
            const text = part.value.items.map(item => item.str + (item.hasEOL ? '\n' : '')).join('');
            length += Buffer.byteLength(text);
            if (length > maxBytes) {
                await reader.cancel(new Error('PDF text exceeds inspection capacity'));
                return null;
            }
            chunks.push(text);
        }
        return chunks.join('');
    } finally {
        reader.releaseLock();
    }
}

export async function readPdfText(file, maxBytes, visit) {
    try {
        const chunks = [];
        let remaining = maxBytes;
        const complete = await inspectPdfPages(file, async (page, number) => {
            if (remaining < 1) return false;
            const text = await readPdfPageText(page, remaining - 1);
            if (text === null) return false;
            remaining -= Buffer.byteLength(text) + 1;
            chunks.push(text, '\n');
            if (visit) await visit(page, number, text);
        });
        return complete ? chunks.join('') : null;
    } catch (error) {
        if (['InvalidPDFException', 'UnknownErrorException'].includes(error.name)) return null;
        throw error;
    }
}

// Skip CLIP only when PDF.js proves the page paints ordinary text alone.
// A clipping path ending with endPath paints nothing. Type 3 glyphs can draw images.
export async function isTextOnlyPage(page) {
    const { OPS } = await import(new URL('legacy/build/pdf.mjs', distribution));
    const textOps = new Set([
        OPS.dependency, OPS.save, OPS.restore, OPS.transform, OPS.setLineWidth,
        OPS.beginMarkedContent, OPS.beginMarkedContentProps, OPS.endMarkedContent,
        OPS.clip, OPS.eoClip, OPS.endPath, OPS.setFillRGBColor, OPS.setStrokeRGBColor,
        OPS.setFillGray, OPS.setStrokeGray, OPS.beginText, OPS.endText,
        OPS.setCharSpacing, OPS.setWordSpacing, OPS.setHScale, OPS.setLeading,
        OPS.setTextRise, OPS.moveText, OPS.setLeadingMoveText, OPS.setTextMatrix, OPS.nextLine,
    ]);
    const { fnArray, argsArray } = await page.getOperatorList();
    let font = false, painted = false;
    for (const [i, op] of fnArray.entries()) {
        if (op === OPS.constructPath && argsArray[i]?.[0] === OPS.endPath) continue;
        if (op === OPS.setFont) {
            const id = argsArray[i][0];
            if (!page.commonObjs.has(id) || page.commonObjs.get(id)?.isType3Font !== false) return false;
            font = true;
        } else if (op === OPS.showText && font) painted = true;
        else if (!textOps.has(op)) return false;
    }
    return painted;
}
