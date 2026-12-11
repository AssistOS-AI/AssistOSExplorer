import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const distribution = new URL('file:///opt/security-firewall/node_modules/pdfjs-dist/');

export async function inspectPdfPages(file, visit) {
    const { getDocument, VerbosityLevel } = await import(new URL('legacy/build/pdf.mjs', distribution));
    const bytes = await readFile(file);
    const task = getDocument({
        data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        cMapUrl: fileURLToPath(new URL('cmaps/', distribution)),
        cMapPacked: true,
        standardFontDataUrl: fileURLToPath(new URL('standard_fonts/', distribution)),
        disableFontFace: true,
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
                if (await visit(page, number) === false) return false;
            } finally { page.cleanup(); }
        }
        return true;
    } finally { await task.destroy(); }
}

export async function readPdfText(file, maxBytes) {
    try {
        const chunks = [];
        let length = 0;
        const complete = await inspectPdfPages(file, async page => {
            const reader = page.streamTextContent().getReader();
            try {
                for (let part = await reader.read(); !part.done; part = await reader.read()) {
                    const text = part.value.items.map(item => item.str + (item.hasEOL ? '\n' : '')).join('');
                    length += Buffer.byteLength(text);
                    if (length > maxBytes) {
                        await reader.cancel(new Error('PDF text exceeds inspection capacity'));
                        return false;
                    }
                    chunks.push(text);
                }
                length += 1;
                if (length > maxBytes) return false;
                chunks.push('\n');
            } finally {
                reader.releaseLock();
            }
        });
        return complete ? chunks.join('') : null;
    } catch (error) {
        if (['InvalidPDFException', 'UnknownErrorException'].includes(error.name)) return null;
        throw error;
    }
}
