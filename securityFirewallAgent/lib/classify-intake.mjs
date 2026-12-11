import fs from 'node:fs/promises';
import { classifyImage, classifyText } from './local-classifier.mjs';
import { inspectPdfPages } from './pdf-text.mjs';
import { inspectOfficeImages, readOfficeText } from './office-document.mjs';

const review = reason => ({ reason, state: 'review' });

async function raster(bytes) {
    const png = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    const jpg = bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
    const webp = bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP';
    if (!png && !jpg && !webp) return review('visual-review-required');
    return classifyImage(new Blob([bytes]));
}

async function classifyPdf(file) {
    const { createCanvas } = await import('file:///opt/security-firewall/node_modules/@napi-rs/canvas/index.js');
    let finding;
    await inspectPdfPages(file, async (page, number) => {
        const { items } = await page.getTextContent();
        const text = items.map(item => (item.str ?? '') + (item.hasEOL ? '\n' : '')).join('');
        const flags = text.trim() ? await classifyText(text) : null;
        if (flags) { finding = { reason: flags.reason, page: number }; return false; }
        const original = page.getViewport({ scale: 1 });
        const scale = 512 / Math.max(original.width, original.height);
        const viewport = page.getViewport({ scale });
        const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
        await page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport }).promise;
        const visual = await raster(await canvas.encode('png'));
        if (visual || !text.trim()) {
            finding = { reason: visual?.reason ?? 'visual-review-required', page: number };
            return false;
        }
    });
    return finding;
}

async function classifyDocument(file, format) {
    if (format === 'pdf') return classifyPdf(file);
    if (format !== 'docx') return raster(await fs.readFile(file));
    const text = await readOfficeText(file, 8 * 1024 * 1024);
    if (text === null) return review('classification-uncertain');
    const finding = await classifyText(text);
    if (finding) return finding;
    return inspectOfficeImages(file, 50_000_000, raster);
}

export async function classifyIntake(input) {
    const findings = [];
    for (const [field, text] of Object.entries(input.fields)) {
        if (!text.trim()) continue;
        const flags = await classifyText(text).catch(() => review('classification-uncertain'));
        if (flags) findings.push({ ...flags, state: 'review', field });
    }
    for (const [index, { format }] of input.files.entries()) {
        const flags = await classifyDocument('/intake/' + index, format)
            .catch(() => review('visual-review-required'));
        if (flags) findings.push({ reason: flags.reason, state: 'review', index, ...(flags.page && { page: flags.page }) });
    }
    return { state: findings.length ? 'review' : 'passed', findings, pendingChecks: [] };
}
