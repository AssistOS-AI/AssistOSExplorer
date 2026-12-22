import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { warnOnImageMismatch } from '../tools/image-source.mjs';

const agent = fileURLToPath(new URL('..', import.meta.url));

// A checkout and the image folder built from it.
async function fixture(t) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'image-source-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const source = path.join(root, 'code'), image = path.join(root, 'image');
    for (const [folder, lib] of [[source, 'lib'], [image, 'inspector']]) {
        await mkdir(path.join(folder, lib, 'nested'), { recursive: true });
        await writeFile(path.join(folder, lib, 'inspect.mjs'), 'inspect one\n');
        await writeFile(path.join(folder, lib, 'nested', 'part.mjs'), 'part\n');
        await writeFile(path.join(folder, 'package.json'), '{}\n');
        await writeFile(path.join(folder, 'package-lock.json'), '{"lock":1}\n');
    }
    const warnings = async () => {
        const lines = [];
        await warnOnImageMismatch({ source, image, warn: line => lines.push(line) });
        return lines;
    };
    return { root, source, image, warnings };
}
function mismatch(lines, ...names) {
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^The Input Guard image is older or newer than its source: /);
    assert.doesNotMatch(lines[0], /\n/);
    for (const name of names) assert.ok(lines[0].includes(name), lines[0]);
}

test('a matching image is silent, also when only files outside the image differ', async t => {
    const { source, image, warnings } = await fixture(t);
    await mkdir(path.join(source, 'tools'));
    await writeFile(path.join(source, 'tools', 'inputGuard.mjs'), 'tool\n');
    await writeFile(path.join(source, 'README.md'), 'readme\n');
    await writeFile(path.join(source, 'lib', '.DS_Store'), 'x');
    await mkdir(path.join(image, 'models'));
    assert.deepEqual(await warnings(), []);
});

test('changed, added and removed scanner files and package files are named in one line without their content', async t => {
    const { source, image, warnings } = await fixture(t);
    // Equal length, so only the content tells them apart.
    await writeFile(path.join(source, 'lib', 'inspect.mjs'), 'inspect two\n');
    mismatch(await warnings(), 'lib/inspect.mjs');
    await writeFile(path.join(source, 'package-lock.json'), '{"lock":22}\n');
    await writeFile(path.join(source, 'lib', 'added.mjs'), 'secret content\n');
    await rm(path.join(source, 'lib', 'nested'), { recursive: true });
    const lines = await warnings();
    mismatch(lines, 'lib/inspect.mjs', 'lib/added.mjs', 'lib/nested/part.mjs', 'package-lock.json');
    assert.doesNotMatch(lines[0], /secret|inspect two|package\.json/);
    assert.ok(!lines[0].includes(source) && !lines[0].includes(image));
});

test('the warning is bounded and cannot carry control characters', async t => {
    const { source, warnings } = await fixture(t);
    for (let index = 0; index < 60; index++) await writeFile(path.join(source, 'lib', `${'n'.repeat(180)}-${index}.mjs`), 'x');
    await writeFile(path.join(source, 'lib', 'a\n\u001b[31mforged'), 'x');
    const lines = await warnings();
    mismatch(lines, '61 files differ', 'and 51 more');
    assert.ok(lines[0].length <= 1200, String(lines[0].length));
    assert.doesNotMatch(lines[0], /[^\x20-\x7e]/);
});

test('links are reported and never followed', async t => {
    const { root, source, warnings } = await fixture(t);
    const outside = path.join(root, 'outside');
    await mkdir(outside);
    await writeFile(path.join(outside, 'private.mjs'), 'private\n');
    // The linked file has the right content, so following it would look like a match.
    await writeFile(path.join(outside, 'inspect.mjs'), 'inspect one\n');
    await rm(path.join(source, 'lib', 'inspect.mjs'));
    await symlink(path.join(outside, 'inspect.mjs'), path.join(source, 'lib', 'inspect.mjs'));
    await symlink(outside, path.join(source, 'lib', 'folder'));
    const lines = await warnings();
    mismatch(lines, 'lib/inspect.mjs', 'lib/folder');
    assert.doesNotMatch(lines[0], /private/);
    await rm(path.join(source, 'lib'), { recursive: true });
    await symlink(outside, path.join(source, 'lib'));
    assert.match((await warnings())[0], /could not be compared/);
});

test('a missing folder, an unreadable or special file and a failing log never throw', async t => {
    const { source, image, warnings } = await fixture(t);
    await warnOnImageMismatch({ source, image: path.join(image, 'absent'), warn: () => { throw Error('closed'); } });
    assert.equal(spawnSync('mkfifo', [path.join(source, 'lib', 'pipe')]).status, 0);
    mismatch(await warnings(), 'lib/pipe');
    await rm(path.join(source, 'lib', 'pipe'));
    if (process.getuid() !== 0) {
        await chmod(path.join(source, 'lib', 'inspect.mjs'), 0);
        assert.deepEqual(await warnings(), ['The Input Guard image could not be compared with its source.']);
    }
    await rm(image, { recursive: true });
    assert.deepEqual(await warnings(), ['The Input Guard image could not be compared with its source.']);
});

test('the worker starts the comparison without waiting for it and keeps running', async t => {
    const worker = await readFile(path.join(agent, 'tools/intake-worker.mjs'), 'utf8');
    assert.match(worker, /^void warnOnImageMismatch\(\);$/m);
    assert.ok(worker.indexOf('void warnOnImageMismatch();') < worker.indexOf('for (;;)'));
    if (existsSync('/opt/input-guard')) return;
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'image-worker-'));
    const child = spawn(process.execPath, [path.join(agent, 'tools/intake-worker.mjs')], { env: { PATH: process.env.PATH, TMPDIR: scratch }, stdio: ['ignore', 'ignore', 'pipe'] });
    const closed = new Promise(resolve => child.once('close', resolve));
    t.after(async () => { child.kill('SIGKILL'); await closed; await rm(scratch, { recursive: true, force: true }); });
    const line = await new Promise((resolve, reject) => {
        let text = '';
        child.stderr.on('data', chunk => { text += chunk; if (/could not be compared.*\n/.test(text)) resolve(text); });
        child.once('close', () => reject(Error(`worker stopped: ${text}`)));
    });
    assert.equal(line.split('could not be compared').length, 2);
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(child.exitCode, null);
});
