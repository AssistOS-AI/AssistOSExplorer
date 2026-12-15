import { spawn } from 'node:child_process';
import { readManifest, readAttachment } from './sealed-intake.mjs';

// This memory belongs to the existing scan slot and survives removal of the shared input.
// Every attachment must match the same verified manifest as the core inspection.
export async function readTextObservationInput(directory, digest) {
    try {
        const { fields, files, size } = await readManifest(directory, digest);
        if (size > 8 * 1024 * 1024 || files.some(file => !['pdf', 'docx'].includes(file.format))) return null;
        const data = [];
        for (const [index, file] of files.entries()) {
            data.push((await readAttachment(directory, index, file)).toString('base64'));
        }
        return Buffer.from(JSON.stringify({ fields, files, ...(data.length && { data }) }));
    } catch { return null; }
}

export function observeText(bytes, { spawnProcess = spawn, timeout = 10000, signal } = {}) {
    let fieldCount, fileCount;
    try {
        const input = JSON.parse(bytes.toString('utf8'));
        fieldCount = Object.keys(input.fields).length;
        fileCount = input.files.length;
    } catch { return Promise.resolve(null); }
    return new Promise(resolve => {
        let child;
        try {
            child = spawnProcess('/usr/bin/bwrap', [
                '--die-with-parent', '--new-session', '--unshare-all', '--cap-drop', 'ALL', '--clearenv',
                '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin',
                '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
                '--ro-bind', '/opt/security-firewall/inspector', '/opt/security-firewall/inspector',
                '--ro-bind', '/opt/security-firewall/node_modules', '/opt/security-firewall/node_modules',
                '--size', '16777216', '--tmpfs', '/tmp', '--remount-ro', '/', '--chdir', '/tmp',
                '--', '/usr/local/bin/node', '--max-old-space-size=256', '/opt/security-firewall/inspector/observe-text.mjs',
            ], { stdio: ['pipe', 'pipe', 'ignore'], detached: true, env: {} });
        } catch { resolve(null); return; }
        let output = Buffer.alloc(0), failed = false;
        const kill = () => { failed = true; try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } };
        const timer = setTimeout(kill, timeout);
        signal?.addEventListener('abort', kill, { once: true });
        if (signal?.aborted) kill();
        child.stdout.on('data', chunk => {
            if (output.length + chunk.length > 128 * 1024) return kill();
            output = Buffer.concat([output, chunk]);
        });
        child.stdin.on('error', () => {});
        child.on('error', () => { failed = true; });
        child.on('close', code => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', kill);
            try {
                const result = JSON.parse(output.toString());
                if (failed || code !== 0 || result.revision !== 1 || !Number.isSafeInteger(result.count)
                    || result.count < 0 || result.count > 1000000 || !Number.isSafeInteger(result.fields)
                    || result.fields !== fieldCount || result.attachments !== fileCount
                    || result.attachmentCoverage !== (fileCount ? 'text' : 'none')
                    || Object.keys(result).length !== 5) throw Error();
                resolve(result);
            } catch { resolve(null); }
        });
        child.stdin.end(bytes);
    });
}
