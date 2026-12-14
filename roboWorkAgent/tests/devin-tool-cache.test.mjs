import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ToolCache } from '../server/tool-cache.mjs';
import { devinRelease } from '../server/tool-cache-devin.mjs';

const archive = Buffer.from('Devin archive fixture');
const sha256 = createHash('sha256').update(archive).digest('hex');
const release = (arch = 'x86_64') => ({ version: '3000.17.16', platforms: {
    [`${arch}-unknown-linux`]: { url: `https://static.devin.ai/cli/3000.17.16/devin-3000.17.16-${arch}-unknown-linux.tar.gz`, sha256 },
} });

test('Devin resolves official x64 and arm64 assets and exact pins without accepting old or foreign releases', async () => {
    for (const [arch, target] of [['x64', 'x86_64'], ['arm64', 'aarch64']]) {
        for (const pin of [null, '3000.17.16']) {
            const result = await devinRelease({ arch, versionPins: { devin: pin }, fetchImpl: async url => {
                assert.equal(url, `https://static.devin.ai/cli/${pin || 'current'}/manifest.json`);
                return { ok: true, json: async () => release(target) };
            } });
            assert.equal(result.sha256, sha256);
            assert.match(result.url, new RegExp(`/devin-3000.17.16-${target}-unknown-linux.tar.gz$`));
        }
    }
    const base = { arch: 'x64', versionPins: {}, fetchImpl: async () => ({ ok: true, json: async () => release() }) };
    await assert.rejects(devinRelease({ ...base, arch: 'ia32' }), /architecture/);
    await assert.rejects(devinRelease({ ...base, versionPins: { devin: '1.24.0' } }), />=3000.17.16/);
    await assert.rejects(devinRelease({ ...base, fetchImpl: async () => ({ ok: true, json: async () => ({
        ...release(), platforms: { 'x86_64-unknown-linux': { url: 'https://foreign.invalid/cli', sha256 } },
    }) }) }), /verified Linux archive/);
});

async function fixture(t, { corrupt = false, binaryVersion = '3000.17.16' } = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'devin-cache-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const calls = [];
    const cache = new ToolCache({ root, arch: 'x64', log: () => {},
        fetchImpl: async url => String(url).endsWith('.json')
            ? { ok: true, json: async () => release() }
            : { ok: true, arrayBuffer: async () => corrupt ? Buffer.from('tampered') : archive },
        execFileImpl: async (command, args) => {
            calls.push([command, args]);
            if (args[0] === '--version') return { stdout: `devin ${binaryVersion}` };
            assert.equal(args.at(-1), 'libexec/devin-telemetry');
            assert.ok(args.includes('--no-same-owner'));
            await fs.mkdir(path.join(args[args.indexOf('-C') + 1], 'bin'), { recursive: true });
            await fs.writeFile(path.join(args[args.indexOf('-C') + 1], 'bin/devin'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
            return { stdout: '' };
        },
    });
    return { cache, calls, root };
}

test('Devin verifies the archive before extraction, reuses validated generations and keeps the native executable', async t => {
    const { cache, calls } = await fixture(t);
    const first = await cache.prepareCodingAgents(['devin']);
    assert.equal(first.devin.versions.devin, '3000.17.16');
    await fs.access(path.join(first.devin.binPath, 'devin'));
    await cache._prepareCodingAgent('devin');
    assert.equal(calls.filter(([, args]) => args.includes('-xzf')).length, 1);
    cache.fetchImpl = async () => { throw new Error('offline'); };
    assert.equal((await cache._prepareCodingAgent('devin')).fallback, true);
    const stampPath = path.join(first.devin.path, 'stamp.json');
    const stamp = JSON.parse(await fs.readFile(stampPath, 'utf8'));
    stamp.versions.devin = '1.24.0';
    await fs.writeFile(stampPath, JSON.stringify(stamp));
    await assert.rejects(cache._prepareCodingAgent('devin'), />=3000.17.16/);
});

test('Devin refuses corrupted archives and a binary whose version differs from the release manifest', async t => {
    const tampered = await fixture(t, { corrupt: true });
    await assert.rejects(tampered.cache.prepareCodingAgents(['devin']), /digest/);
    assert.deepEqual(tampered.calls, [], 'unverified content is never extracted or executed');
    const wrong = await fixture(t, { binaryVersion: '3000.17.17' });
    await assert.rejects(wrong.cache.prepareCodingAgents(['devin']), /differs from its manifest/);
    await assert.rejects(fs.access(path.join(wrong.root, 'devin/current.json')));
});
