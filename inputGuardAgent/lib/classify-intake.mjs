import fs from 'node:fs/promises';
import { classifyImage, classifyText } from './local-classifier.mjs';
import { documentMetrics } from './document-metrics.mjs';
import { editorialSignals } from './editorial-signals.mjs';
import { readPdfText, isTextOnlyPage } from './pdf-text.mjs';
import { inspectOfficeImages, readOfficeText } from './office-document.mjs';

const review = (reason, detail) => ({ reason, state: 'review', ...(detail && { detail }) });

async function raster(bytes) {
    const png = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    const jpg = bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
    const webp = bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP';
    if (!png && !jpg && !webp) return review('visual-review-required', 'image-format');
    return classifyImage(new Blob([bytes])).catch(() => review('visual-review-required', 'image-unavailable'));
}

function inspectText(text, options) {
    return classifyText(text, undefined, options).catch(() => review('classification-uncertain', 'text-classification-unavailable'));
}

async function inspectDocumentText(text, onVector) {
    const flags = await inspectText(text, { kind: 'document', onVector });
    if (!flags?.range) return flags;
    const { start, end } = flags.range;
    return { ...flags, excerpt: text.slice(start, end).toWellFormed() };
}

// Keep only aggregate numeric evidence and one previous non-overlapping window.
function semanticEvidence() {
    const sum = new Float64Array(384);
    let count = 0, pairs = 0, similarity = 0, previous;
    return {
        add(vector) {
            for (let i = 0; i < sum.length; i++) sum[i] += vector[i];
            if (count++ % 2 === 0) {
                if (previous) {
                    similarity += vector.reduce((value, x, i) => value + x * previous[i], 0);
                    pairs++;
                }
                previous = vector;
            }
        },
        result(finding) {
            if (!count || finding?.detail === 'text-classification-unavailable') return {};
            const length = Math.hypot(...sum);
            return { semantic: { windows: count, continuity: pairs ? Math.max(-1, Math.min(1, similarity / pairs)) : null,
                centroid: Array.from(sum, value => value / length) } };
        },
    };
}

const maxText = 8 * 1024 * 1024;

async function classifyPdf(file, record) {
    let finding, offset = 0;
    const pageStarts = [];
    const full = await readPdfText(file, maxText, async (page, number, text) => {
        pageStarts.push(offset);
        offset += text.length + 1; // readPdfText appends one newline per page.
        if (finding) return;
        try {
            if (text.trim() && await isTextOnlyPage(page).catch(() => false)) return;
            const { createCanvas } = await import('@napi-rs/canvas');
            const original = page.getViewport({ scale: 1 });
            const scale = 512 / Math.max(original.width, original.height);
            const viewport = page.getViewport({ scale });
            const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
            await page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport }).promise;
            const visual = await raster(await canvas.encode('png'));
            if (visual || !text.trim()) {
                finding = { ...(visual ?? review('visual-review-required', 'no-page-text')), page: number };
            }
        } catch {
            finding = { ...review('visual-review-required', 'page-render'), page: number };
        }
    });
    if (full === null) return [review('inspection-incomplete', 'pdf-text-unavailable')];
    const evidence = semanticEvidence();
    const textFinding = await inspectDocumentText(full, evidence.add);
    if (textFinding?.range) {
        const page = pageStarts.findLastIndex(start => start <= textFinding.range.start);
        textFinding.page = page + 1;
        textFinding.range.start -= pageStarts[page];
        textFinding.range.end -= pageStarts[page];
    }
    record({ ...documentMetrics(full, pageStarts.length), ...evidence.result(textFinding) });
    return [...editorialSignals(full), ...[textFinding, finding].filter(Boolean)];
}

export async function classifyDocument(file, format, record) {
    if (format === 'pdf') return classifyPdf(file, record);
    if (format !== 'docx') return [await raster(await fs.readFile(file))].filter(Boolean);
    let metrics, bodyStart, bodyEnd;
    const text = await readOfficeText(file, maxText, (body, images, offset) => {
        metrics = documentMetrics(body, 0, images);
        bodyStart = offset;
        bodyEnd = offset + body.length;
    });
    if (text === null) return [review('inspection-incomplete', 'word-text-unavailable')];
    const evidence = semanticEvidence();
    const textFinding = await inspectDocumentText(text, (vector, { start, end }) => {
        if (bodyStart < bodyEnd && start < bodyEnd && end > bodyStart) evidence.add(vector);
    });
    record({ ...metrics, ...evidence.result(textFinding) });
    const finding = await inspectOfficeImages(file, 50_000_000, raster)
        .catch(() => review('visual-review-required', 'document-unavailable'));
    return [...editorialSignals(text), ...[textFinding, finding].filter(Boolean)];
}

export async function classifyIntake(input) {
    const findings = [], metrics = [];
    for (const [field, text] of Object.entries(input.fields)) {
        if (!text.trim()) continue;
        const flags = await inspectText(text);
        if (flags) findings.push({ ...flags, state: 'review', field });
    }
    for (const [index, { format }] of input.files.entries()) {
        const flags = await classifyDocument('/intake/' + index, format, data => metrics.push({ index, ...data }));
        for (const flag of flags) findings.push({ ...flag, state: 'review', index });
    }
    return { state: findings.length ? 'review' : 'passed', findings, pendingChecks: [], ...(metrics.length && { documentMetrics: metrics }) };
}
