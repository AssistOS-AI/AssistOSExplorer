import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { editorialSignals } from './editorial-signals.mjs';
import { readPdfText } from './pdf-text.mjs';
import { inspectOfficeArchive, readOfficeText } from './office-document.mjs';

const exec = promisify(execFile);
const checkOptions = { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 };
const result = (state, reason) => ({ state, reason });
const rejected = reason => result('rejected', reason);
const review = (reason, detail) => ({ state: 'review', reason, ...(detail && { detail }) });

// Reports contain only codes. Parser diagnostics can contain user-controlled data.
async function command(program, args) {
    try { return { code: 0, ...await exec(program, args, checkOptions) }; }
    catch (error) {
        if (!Number.isInteger(error.code)) throw error;
        return { code: error.code, stdout: error.stdout, stderr: error.stderr };
    }
}

function antivirusFinding(signature) {
    if (/^Heuristics\.Encrypted\./i.test(signature)) return rejected('password-protected');
    if (/^Heuristics\.OLE2\.ContainsMacros/i.test(signature)) return rejected('macros');
    if (/^Heuristics\.Limits\.Exceeded/i.test(signature)) return review('inspection-incomplete', 'antivirus-limit');
    return rejected('malware');
}

export async function inspectAntivirus(files, scan = command) {
    const findings = new Map();
    if (!files.length) return findings;
    const targets = new Set(files);
    const { code, stdout } = await scan('/usr/bin/clamscan', [
        '--stdout', '--no-summary', '--alert-macros=yes', '--alert-encrypted=yes',
        '--alert-exceeds-max=yes', '--', ...files,
    ]);
    if (code !== 0 && code !== 1) throw Error('Antivirus did not complete');
    for (const line of stdout.split(/\r?\n/)) {
        const match = /^(\/intake\/\d+): (OK|(.+) FOUND)$/.exec(line);
        if (!match) continue;
        const [, file, , signature] = match;
        if (!targets.delete(file)) throw Error('Unexpected antivirus result');
        if (signature) findings.set(file, antivirusFinding(signature));
    }
    if (targets.size || (code === 1) !== (findings.size > 0)) throw Error('Antivirus results are incomplete');
    return findings;
}

function unsafePdfLink(value) {
    if (typeof value !== 'string') return false;
    const uri = value.startsWith('u:') ? value.slice(2)
        : value.startsWith('b:') ? Buffer.from(value.slice(2), 'hex').toString('utf8') : value;
    return /^(?:javascript|vbscript|data|file):/i.test(uri.replace(/[\x00-\x20]/g, ''));
}

function activePdf(objects) {
    const queue = [objects];
    while (queue.length) {
        const value = queue.pop();
        if (!value || typeof value !== 'object') continue;
        if (['/JavaScript', '/Launch', '/RichMediaExecute', '/SubmitForm', '/ImportData'].includes(value['/S'])
            || (value['/S'] === '/URI' && unsafePdfLink(value['/URI']))
            || Object.hasOwn(value, '/JS') || Object.hasOwn(value, '/XFA')
            || ['/RichMedia', '/Movie', '/Sound', '/3D'].includes(value['/Subtype'])) return 'active-pdf';
        if (Object.hasOwn(value, '/EmbeddedFiles') || value['/Type'] === '/EmbeddedFile') return 'embedded-content';
        for (const child of Object.values(value)) if (child && typeof child === 'object') queue.push(child);
    }
}

async function inspectPdf(file, qpdf) {
    const password = await command(qpdf, ['--requires-password', file]);
    if (password.code === 0) return rejected('password-protected');
    if (![2, 3].includes(password.code)) return review('invalid-pdf');
    const pdf = await command(qpdf, ['--json=2', '--json-key=qpdf', '--json-stream-data=none', file]).catch(error => {
        // A listing over the output limit fails on every attempt, so report it instead of retrying.
        if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && error.message.startsWith('stdout ')) return null;
        throw error;
    });
    if (!pdf) return review('inspection-incomplete', 'pdf-structure-limit');
    if (![0, 3].includes(pdf.code)) return review('invalid-pdf');
    const finding = activePdf(JSON.parse(pdf.stdout).qpdf);
    if (finding === 'embedded-content') return review(finding);
    if (finding) return rejected(finding);
    if (pdf.code === 3) return review('invalid-pdf');
}

async function inspectWordArchive(file) {
    const reason = await inspectOfficeArchive(file);
    if (['password-protected', 'macros', 'active-office'].includes(reason)) return rejected(reason);
    if (reason) return review(reason === 'embedded-content' ? reason : 'invalid-word-document');
}

export async function inspectFile(file, format, qpdf = '/usr/bin/qpdf') {
    const security = format === 'pdf' ? await inspectPdf(file, qpdf) : format === 'docx' ? await inspectWordArchive(file) : undefined;
    if (security) return [security];
    if (format === 'pdf') {
        const text = await readPdfText(file, checkOptions.maxBuffer);
        return text === null ? [review('inspection-incomplete', 'pdf-text-unavailable')] : editorialSignals(text);
    }
    if (format !== 'docx') return [];
    const text = await readOfficeText(file, checkOptions.maxBuffer);
    return text === null ? [review('inspection-incomplete', 'word-text-unavailable')] : editorialSignals(text);
}
