import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { withSealedInput } from './sealed-intake.mjs';

const exec = promisify(execFile);

async function run(directory, action, expectedDigest) {
    const { stdout } = await exec('/usr/bin/bwrap', [
        '--die-with-parent', '--new-session', '--unshare-all', '--cap-drop', 'ALL', '--clearenv',
        '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin',
        '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
        '--dir', '/dev', '--dev-bind', '/dev/null', '/dev/null',
        '--dev-bind', '/dev/zero', '/dev/zero', '--dev-bind', '/dev/urandom', '/dev/urandom',
        '--size', '134217728', '--tmpfs', '/tmp',
        '--ro-bind', '/opt/input-guard/inspector', '/opt/input-guard/inspector',
        '--ro-bind', '/opt/input-guard/node_modules', '/opt/input-guard/node_modules',
        '--ro-bind-try', '/opt/input-guard/models', '/opt/input-guard/models',
        '--ro-bind', directory, '/intake',
        '--ro-bind-try', '/var/lib/clamav', '/var/lib/clamav',
        '--remount-ro', '/', '--chdir', '/intake',
        '--setenv', 'PATH', '/usr/local/bin:/usr/bin', '--setenv', 'HOME', '/tmp',
        '--', '/usr/local/bin/node', '/opt/input-guard/inspector/inspect.mjs', action, expectedDigest ?? '',
    ], { maxBuffer: 128 * 1024, timeout: 30 * 60_000, killSignal: 'SIGKILL' });
    return JSON.parse(stdout);
}

export async function scanInSandbox(directory, { expectedDigest } = {}) {
    try {
        if (expectedDigest) return await withSealedInput(directory, expectedDigest, sealed => inspectSealed(sealed, expectedDigest));
        return await inspectSealed(directory);
    } catch { return { state: 'unavailable', findings: [] }; }
}

async function inspectSealed(directory, expectedDigest) {
    const technical = await run(directory, 'inspect', expectedDigest);
    if (!['passed', 'review'].includes(technical.state)) return technical;
    let editorial;
    try {
        editorial = await run(directory, 'classify', expectedDigest);
        if (!['passed', 'review'].includes(editorial.state)) throw Error('Classification unavailable');
    } catch (error) {
        if (error.killed || error.signal || error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            return { state: 'unavailable', findings: [] };
        }
        const { fields, files } = JSON.parse(await fs.readFile(path.join(directory, 'input.json'), 'utf8'));
        // A failed process cannot establish that the full document text was inspected.
        if (files.some(file => ['pdf', 'docx'].includes(file.format))) return { state: 'unavailable', findings: [] };
        const findings = [
            ...Object.keys(fields).filter(field => fields[field].trim())
                .map(field => ({ field, state: 'review', reason: 'classification-uncertain', detail: 'classifier-unavailable' })),
            ...files.map((_, index) => ({ index, state: 'review', reason: 'visual-review-required', detail: 'classifier-unavailable' })),
        ];
        editorial = { findings, state: findings.length ? 'review' : 'passed' };
    }
    const findings = [...new Map([...technical.findings, ...editorial.findings]
        .map(finding => [JSON.stringify([finding.field, finding.index, finding.reason]), finding])).values()];
    return { state: findings.length ? 'review' : 'passed', findings, pendingChecks: [],
        ...(editorial.documentMetrics && { documentMetrics: editorial.documentMetrics }) };
}
