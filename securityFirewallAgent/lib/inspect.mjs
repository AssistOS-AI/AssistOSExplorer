import fs from 'node:fs/promises';
import { editorialSignals } from './editorial-signals.mjs';
import { inspectAntivirus, inspectFile } from './check-files.mjs';
import { classifyIntake } from './classify-intake.mjs';
import { verifyIntake } from './verify-intake.mjs';

const signatures = [
    ['pdf', 0, Buffer.from('%PDF-')],
    ['docx', 0, Buffer.from('504b0304', 'hex')],
    ['png', 0, Buffer.from('89504e470d0a1a0a', 'hex')],
    ['jpg', 0, Buffer.from('ffd8ff', 'hex')],
];

async function format(file) {
    const handle = await fs.open(file, 'r');
    try {
        const bytes = Buffer.alloc(12);
        await handle.read(bytes);
        if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8).toString() === 'WEBP') return 'webp';
        return signatures.find(([, offset, signature]) => bytes.subarray(offset, offset + signature.length).equals(signature))?.[0];
    } finally { await handle.close(); }
}

function inspectText(text) {
    if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/u.test(text)) return { state: 'rejected', reason: 'control-characters' };
    return null;
}

async function technicalInspection(input) {
    const findings = Object.entries(input.fields).flatMap(([field, value]) => {
        const technical = inspectText(value);
        return (technical ? [technical] : editorialSignals(value, { includeLocation: true })).map(finding => ({ field, ...finding }));
    });
    const files = input.files.map((_, index) => '/intake/' + index);
    const antivirus = await inspectAntivirus(files);
    for (const [index, file] of files.entries()) {
        const finding = antivirus.get(file);
        const results = finding ? [finding] : await format(file) === input.files[index].format
            ? await inspectFile(file, input.files[index].format)
            : [{ state: 'rejected', reason: 'format-mismatch' }];
        findings.push(...results.map(finding => ({ index, ...finding })));
    }
    const state = findings.some(finding => finding.state === 'rejected') ? 'rejected'
        : findings.some(finding => finding.state === 'review') ? 'review' : 'passed';
    return { state, findings, pendingChecks: [] };
}

try {
    const classify = process.argv[2] === 'classify';
    const digest = process.argv[3];
    const input = digest ? await verifyIntake(digest, !classify) : JSON.parse(await fs.readFile('/intake/input.json', 'utf8'));
    const scan = classify ? classifyIntake : technicalInspection;
    process.stdout.write(JSON.stringify(await scan(input)));
} catch {
    process.stdout.write(JSON.stringify({ state: 'unavailable', findings: [] }));
}
