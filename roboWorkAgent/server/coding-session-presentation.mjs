import fs from 'node:fs/promises';

// Presentation is immutable launch metadata owned by the service, never a browser claim.
export async function readCodingPresentation(file, { profile, directory }, capabilities) {
    const handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || stat.size > 65536) {
            throw new Error('Invalid coding launch descriptor');
        }
        const record = JSON.parse(await handle.readFile('utf8'));
        if (record.profile !== profile || record.directory !== undefined && record.directory !== directory) {
            throw new Error('Coding launch identity mismatch');
        }
        const surface = record.surface || 'webchat';
        if (!['terminal', 'webchat'].includes(surface) || typeof capabilities.simultaneousViews !== 'boolean') {
            throw new Error('Coding session presentation is unavailable');
        }
        return { ok: true, surface, simultaneousViews: capabilities.simultaneousViews };
    } finally { await handle.close(); }
}
