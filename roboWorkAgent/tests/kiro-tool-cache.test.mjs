import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ToolCache } from '../server/tool-cache.mjs';
import { kiroRelease } from '../server/tool-cache-kiro.mjs';

const archive = Buffer.from('Kiro archive fixture');
const sha256 = createHash('sha256').update(archive).digest('hex');
const release = (arch = 'x86_64') => ({ version: '3.10.2', packages: [{
    download: `3.10.2/kirocli-${arch}-linux.tar.gz`, targetTriple: `${arch}-unknown-linux-gnu`,
    fileType: 'tarGz', sha256,
}] });

test('Kiro resolves official x64 and arm64 assets and exact pins without accepting old or foreign releases', async () => {
    for (const [arch, target] of [['x64', 'x86_64'], ['arm64', 'aarch64']]) {
        for (const pin of [null, '3.10.2']) {
            const result = await kiroRelease({ arch, versionPins: { kiro: pin }, fetchImpl: async url => {
                assert.equal(url, `https://prod.download.cli.kiro.dev/stable/${pin ? 'index.json' : 'latest/manifest.json'}`);
                return { ok: true, json: async () => pin ? { versions: [release(target)] } : release(target) };
            } });
            assert.equal(result.sha256, sha256);
            assert.match(result.url, new RegExp(`/kirocli-${target}-linux.tar.gz$`));
        }
    }
    const base = { arch: 'x64', versionPins: {}, fetchImpl: async () => ({ ok: true, json: async () => release() }) };
    await assert.rejects(kiroRelease({ ...base, arch: 'ia32' }), /architecture/);
    await assert.rejects(kiroRelease({ ...base, versionPins: { kiro: '1.24.0' } }), />=3.10.2/);
    await assert.rejects(kiroRelease({ ...base, fetchImpl: async () => ({ ok: true, json: async () => ({
        ...release(), packages: [{ ...release().packages[0], download: 'https://foreign.invalid/cli' }],
    }) }) }), /verified Linux archive/);
});

async function fixture(t, { corrupt = false, binaryVersion = '3.10.2' } = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kiro-cache-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const calls = [];
    const cache = new ToolCache({ root, arch: 'x64', log: () => {},
        fetchImpl: async url => String(url).endsWith('.json')
            ? { ok: true, json: async () => release() }
            : { ok: true, arrayBuffer: async () => corrupt ? Buffer.from('tampered') : archive },
        execFileImpl: async (command, args) => {
            calls.push([command, args]);
            if (args[0] === '--version') return { stdout: `kiro-cli ${binaryVersion}` };
            assert.equal(args.at(-1), 'kirocli/bin/kiro-cli');
            assert.ok(args.includes('--no-same-owner'));
            await fs.writeFile(path.join(args[args.indexOf('-C') + 1], 'kiro-cli'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
            return { stdout: '' };
        },
    });
    return { cache, calls, root };
}

test('Kiro verifies the archive before extraction, reuses validated generations and keeps both executable names', async t => {
    const { cache, calls } = await fixture(t);
    const first = await cache.prepareCodingAgents(['kiro']);
    assert.equal(first.kiro.versions.kiro, '3.10.2');
    assert.equal(await fs.readlink(path.join(first.kiro.binPath, 'kiro')), 'kiro-cli');
    await cache._prepareCodingAgent('kiro');
    assert.equal(calls.filter(([, args]) => args.includes('-xzf')).length, 1);
    cache.fetchImpl = async () => { throw new Error('offline'); };
    assert.equal((await cache._prepareCodingAgent('kiro')).fallback, true);
    const stampPath = path.join(first.kiro.path, 'stamp.json');
    const stamp = JSON.parse(await fs.readFile(stampPath, 'utf8'));
    stamp.versions.kiro = '1.24.0';
    await fs.writeFile(stampPath, JSON.stringify(stamp));
    await assert.rejects(cache._prepareCodingAgent('kiro'), />=3.10.2/);
});

test('Kiro refuses corrupted archives and a binary whose version differs from the release manifest', async t => {
    const tampered = await fixture(t, { corrupt: true });
    await assert.rejects(tampered.cache.prepareCodingAgents(['kiro']), /digest/);
    assert.deepEqual(tampered.calls, [], 'unverified content is never extracted or executed');
    const wrong = await fixture(t, { binaryVersion: '3.10.3' });
    await assert.rejects(wrong.cache.prepareCodingAgents(['kiro']), /differs from its manifest/);
    await assert.rejects(fs.access(path.join(wrong.root, 'kiro/current.json')));
});
