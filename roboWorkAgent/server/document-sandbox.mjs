import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { manuscriptLimits } from './document-wire.mjs';

const exec = promisify(execFile);
const LIMIT = 65536;
const WIRE_LIMIT = 262144;
const MANUSCRIPT_WIRE_LIMIT = 524288;
const worker = fileURLToPath(new URL('../scripts/document-worker.mjs', import.meta.url));
const unavailable = () => new Error('Document sandbox unavailable');

async function dependencies(binary) {
    const { stdout } = await exec('/usr/bin/ldd', [binary], { timeout: 5000, maxBuffer: LIMIT, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } });
    const files = [];
    for (const line of stdout.split('\n')) {
        if (!line.trim() || line.includes('linux-vdso')) continue;
        const match = line.match(/(?:=>\s*)?(\/[^\s]+)\s+\(0x[0-9a-f]+\)/u);
        if (!match || line.includes('not found')) throw unavailable();
        files.push(match[1]);
    }
    if (!files.length) throw unavailable();
    return files;
}

export async function runDocumentSandbox({ fields, mode = 'proposal', text, notes, infer, signal }) {
    if (process.platform !== 'linux' || !fields || Object.getPrototypeOf(fields) !== Object.prototype || typeof infer !== 'function'
        || Object.values(fields).some(value => typeof value !== 'string')
        || Buffer.byteLength(JSON.stringify(fields)) > (mode === 'proposal' ? LIMIT : manuscriptLimits.fields)
        || !['proposal', 'part', 'final'].includes(mode)
        || (mode === 'part' && (typeof text !== 'string' || !text.length || !text.isWellFormed() || Buffer.byteLength(text) > manuscriptLimits.part))
        || (mode === 'final' && (!Array.isArray(notes) || !notes.length || notes.length > manuscriptLimits.parts
            || notes.some(note => typeof note !== 'string' || !note.isWellFormed() || !note.trim() || Buffer.byteLength(note) > manuscriptLimits.note)))
        || signal?.aborted) throw unavailable();
    const wireLimit = mode === 'proposal' ? WIRE_LIMIT : MANUSCRIPT_WIRE_LIMIT;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) controller.abort();
    const timer = setTimeout(cancel, 80000);
    let child, reaped;
    try {
        const binary = await realpath(process.execPath);
        const libs = await dependencies(binary);
        if (controller.signal.aborted) throw unavailable();
        const mounts = [['/node', binary], ['/worker.mjs', await realpath(worker)]];
        for (const lib of libs) mounts.push([lib, await realpath(lib)]);
        const dirs = new Set();
        for (const [target] of mounts) {
            for (let dir = path.dirname(target); dir !== '/'; dir = path.dirname(dir)) dirs.add(dir);
        }
        const args = ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv', '--tmpfs', '/', '--dev', '/dev'];
        for (const dir of [...dirs].sort((a, b) => a.length - b.length)) args.push('--dir', dir);
        for (const [target, source] of mounts) args.push('--ro-bind', source, target);
        args.push('--chdir', '/', '/node', '/worker.mjs');
        child = spawn('/usr/bin/bwrap', args, { stdio: ['pipe', 'pipe', 'ignore'], env: {} });
        reaped = new Promise(resolve => child.once('close', resolve));
        controller.signal.addEventListener('abort', () => child.kill('SIGKILL'), { once: true });
        if (controller.signal.aborted) child.kill('SIGKILL');
        child.stdout.setEncoding('utf8');
        const result = await new Promise((resolve, reject) => {
            let buffer = '', stage = 0, settled = false, expectedDraft;
            const fail = () => { if (!settled) { settled = true; reject(unavailable()); } };
            child.on('error', fail);
            child.stdout.on('error', fail);
            child.on('close', () => { if (!settled) fail(); });
            child.stdout.on('data', chunk => {
                buffer += chunk;
                if (Buffer.byteLength(buffer) > wireLimit) return fail();
                let newline;
                while ((newline = buffer.indexOf('\n')) !== -1) {
                    const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
                    let msg;
                    try { msg = JSON.parse(line); } catch { return fail(); }
                    if (stage === 0 && msg && Object.keys(msg).length === 1 && typeof msg.prompt === 'string' && Buffer.byteLength(msg.prompt) <= wireLimit) {
                        stage = 1;
                        Promise.resolve().then(() => infer(msg.prompt, controller.signal)).then(draft => {
                            if (typeof draft !== 'string' || !draft.trim() || Buffer.byteLength(draft) > LIMIT || controller.signal.aborted) return fail();
                            expectedDraft = draft; stage = 2;
                            child.stdin.write(JSON.stringify({ draft }) + '\n');
                            child.stdin.end();
                        }, fail);
                    } else if (stage === 2 && msg && Object.keys(msg).length === 1 && msg.draft === expectedDraft && !controller.signal.aborted) {
                        settled = true; resolve(msg.draft);
                    } else return fail();
                }
            });
            child.stdin.on('error', fail);
            child.stdin.write(JSON.stringify(mode === 'proposal' ? { fields } : { mode, fields, ...(mode === 'part' ? { text } : { notes }) }) + '\n');
        });
        return result;
    } catch { throw unavailable(); }
    finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        child?.kill('SIGKILL');
        if (reaped) await reaped;
    }
}
