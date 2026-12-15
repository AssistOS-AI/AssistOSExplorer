import { stat } from 'node:fs/promises';
import { documentSignals } from './document-signals.mjs';
import { inspectPdfPages, pdfNonPaintingRanges, readPdfPageText } from './pdf-text.mjs';
import { inspectOfficeTextParts } from './office-document.mjs';

const locationLimit = 24;
const perReasonLimit = 3;
const fileLimit = 50_000_000;

// Offline fixtures only. A complete text pass says nothing about pixels, metadata or visibility.
export async function observeDocument({ file, format, fields = {}, maxBytes = 2 * 1024 * 1024, maxPages = 1000 }) {
    if (![maxBytes, maxPages].every(limit => Number.isSafeInteger(limit) && limit >= 0)) {
        throw Error('Invalid observation limits');
    }
    const coverage = {
        fields: { status: 'complete', expected: Object.keys(fields).length, visited: 0 },
        document: { status: 'unsupported', expected: null, visited: 0 },
        structure: { status: 'unsupported' },
    };
    const locations = [];
    let count = 0;
    let remaining = maxBytes;

    function add(text, source, hiddenRanges = []) {
        const result = documentSignals(text, { limit: locationLimit, perReasonLimit, hiddenRanges });
        count += result.count;
        for (const location of result.locations) {
            if (locations.length >= locationLimit) break;
            const sameReason = locations.filter(item => item.reason === location.reason && item.source.kind === source.kind
                && item.source.fieldIndex === source.fieldIndex);
            if (sameReason.length >= perReasonLimit) continue;
            const hidden = hiddenRanges.some(range => range.start < location.range.end && range.end > location.range.start);
            locations.push({ ...location, source, hidden });
        }
    }

    for (const [fieldIndex, [name, value]] of Object.entries(fields).entries()) {
        if (typeof value !== 'string' || Buffer.byteLength(value) > remaining) {
            coverage.fields.status = 'partial';
            continue;
        }
        remaining -= Buffer.byteLength(value);
        // Keep arbitrary field names and values out of the report.
        add(value, { kind: 'field', fieldIndex, ...(name === 'objective' && { name }) });
        coverage.fields.visited++;
    }

    const document = coverage.document;
    try {
        if (file && (await stat(file)).size > fileLimit) {
            document.status = 'partial';
        } else if (format === 'pdf') {
            const structure = coverage.structure = { status: 'partial', pagesInspected: 0, unmapped: 0 };
            const complete = await inspectPdfPages(file, async (page, number, total) => {
                document.expected = total;
                if (number > maxPages) return false;
                const text = await readPdfPageText(page, remaining);
                if (text === null) return false;
                remaining -= Buffer.byteLength(text);
                if (!text.trim()) document.textless = (document.textless ?? 0) + 1;
                const modes = text.trim() ? await pdfNonPaintingRanges(page, text).catch(() => null) : null;
                if (modes) {
                    structure.pagesInspected++;
                    structure.unmapped += modes.unmapped;
                }
                add(text, { kind: 'pdf', page: number }, modes?.ranges);
                document.visited++;
            }, { textOnly: true });
            document.status = complete && !document.textless ? 'complete' : 'partial';
        } else if (format === 'docx') {
            const result = await inspectOfficeTextParts(file, remaining, part => {
                add(part.text, { kind: 'docx', name: part.name }, part.hiddenRanges);
                document.visited++;
            });
            document.expected = result.expected;
            document.status = result.complete ? 'complete' : 'partial';
        }
    } catch {
        document.status = 'unavailable';
    }
    return { count, locations, truncated: count > locations.length, coverage };
}
