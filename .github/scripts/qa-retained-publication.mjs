import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

function readDocument(file) {
    if (fs.realpathSync(file) !== file) throw new Error('Retained QA publication path traverses a symlink');
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
        const stat = fs.fstatSync(fd);
        const current = fs.lstatSync(file);
        if (fs.realpathSync(file) !== file || !stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o022) !== 0
            || stat.dev !== current.dev || stat.ino !== current.ino || stat.size > 1024 * 1024) {
            throw new Error('Unsafe retained QA publication file');
        }
        const bytes = Buffer.alloc(stat.size);
        const length = fs.readSync(fd, bytes, 0, bytes.length, 0);
        const after = fs.lstatSync(file);
        if (length !== stat.size || stat.dev !== after.dev || stat.ino !== after.ino || stat.size !== after.size
            || stat.ctimeMs !== after.ctimeMs || fs.realpathSync(file) !== file) {
            throw new Error('Retained QA publication changed during the check');
        }
        return JSON.parse(bytes.toString('utf8'));
    } finally {
        fs.closeSync(fd);
    }
}

export function requireRetainedPublication(workspace, expected, dnsId) {
    const anchor = path.join(workspace, '.ploinky');
    const desired = readDocument(path.join(anchor, 'edge-desired.json'));
    if (!isDeepStrictEqual(desired, expected)) throw new Error('Retained QA edge document differs from the selected publication');
    const journal = readDocument(path.join(anchor, 'data', 'edge-publication', 'reconciliation.json'));
    const { accountId, zoneId, tunnelId } = expected.cloudflare;
    const [hostname] = Object.keys(expected.hosts);
    const record = { hostname, zoneId, content: `${tunnelId}.cfargotunnel.com`, recordId: dnsId };
    if (journal?.mode !== 'cloudflare' || !isDeepStrictEqual(journal.scope, { accountId, zoneId, tunnelId })
        || !isDeepStrictEqual(journal.managedIngressHostnames, [hostname]) || !isDeepStrictEqual(journal.managedDnsRecords, [record])) {
        throw new Error('Retained QA journal ownership differs from the selected publication');
    }
}

// The runner streams this module to the pinned host Node. Both arguments contain public identifiers only.
if (process.argv[1] === '-') {
    try {
        const expected = JSON.parse(Buffer.from(process.argv[2], 'base64').toString('utf8'));
        requireRetainedPublication('/home/admin/explorerQaWorkspace', expected, process.argv[3]);
    } catch {
        console.error('Existing Explorer QA publication refused. Check the retained edge document and reconciliation journal against the selected tunnel and DNS record.');
        process.exitCode = 1;
    }
}
