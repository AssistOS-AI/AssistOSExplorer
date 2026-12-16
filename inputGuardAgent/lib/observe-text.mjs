import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { documentSignals } from './document-signals.mjs';

// The worker supplies only a previously digest-checked, bounded text manifest.
const chunks = [];
let size = 0;
for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 12 * 1024 * 1024) process.exit(1);
    chunks.push(chunk);
}
try {
    const { fields, files, data = [] } = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    if (!fields || Array.isArray(fields) || typeof fields !== 'object' || !Array.isArray(files)
        || Object.values(fields).some(value => typeof value !== 'string')) throw Error();
    if (!Array.isArray(data) || data.length !== files.length || files.length > 9) throw Error();
    let count = 0;
    for (const value of Object.values(fields)) count += documentSignals(value, { limit: 0 }).count;
    if (files.length) {
        const { observeDocument } = await import('./intake-coverage.mjs');
        for (const [index, entry] of files.entries()) {
            const bytes = Buffer.from(data[index], 'base64');
            if (!['pdf', 'docx'].includes(entry.format) || bytes.length !== entry.size
                || createHash('sha256').update(bytes).digest('hex') !== entry.sha256) throw Error();
            const file = '/tmp/' + index;
            await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o400 });
            const outcome = await observeDocument({ file, format: entry.format });
            if (outcome.coverage.document.status !== 'complete') throw Error();
            count += outcome.count;
        }
    }
    process.stdout.write(JSON.stringify({ revision: 1, count: Math.min(count, 1000000), fields: Object.keys(fields).length,
        attachments: files.length, attachmentCoverage: files.length ? 'text' : 'none' }));
} catch { process.exitCode = 1; }
