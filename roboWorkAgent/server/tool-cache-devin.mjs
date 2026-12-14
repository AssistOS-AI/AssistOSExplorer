import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const BASE = 'https://static.devin.ai/cli';
export function requireDevinVersion(value) {
    if (!/^\d+\.\d+\.\d+$/u.test(value || '')) throw new Error('Invalid Devin release version');
    const [major, minor, patch] = value.split('.').map(Number);
    if ((major - 3000 || minor - 17 || patch - 16) < 0) throw new Error('RoboWork requires Devin CLI >=3000.17.16');
    return value;
}
export async function devinRelease(cache) {
    const arch = { x64: 'x86_64', arm64: 'aarch64' }[cache.arch];
    if (!arch) throw new Error(`Devin CLI does not support architecture ${cache.arch}`);
    const pin = cache.versionPins.devin;
    if (pin) requireDevinVersion(pin);
    const response = await cache.fetchImpl(`${BASE}/${pin || 'current'}/manifest.json`, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`Devin release lookup failed with HTTP ${response.status}`);
    const manifest = await response.json(), version = requireDevinVersion(manifest.version);
    if (pin && pin !== version) throw new Error('Devin manifest differs from the pinned version');
    const asset = manifest.platforms?.[`${arch}-unknown-linux`];
    const url = `${BASE}/${version}/devin-${version}-${arch}-unknown-linux.tar.gz`;
    if (asset?.url !== url || !/^[a-f0-9]{64}$/u.test(asset.sha256 || '')) throw new Error('Devin release has no verified Linux archive');
    return { version, url, sha256: asset.sha256 };
}
export function prepareDevinAgent(cache) {
    return cache._prepare('devin', async () => {
        const release = await devinRelease(cache), versions = { devin: release.version };
        return {
            identity: { package: 'devin-cli', version: release.version, sha256: release.sha256, arch: cache.arch }, versions,
            install: async directory => {
                const response = await cache.fetchImpl(release.url, { signal: AbortSignal.timeout(180000) });
                if (!response.ok) throw new Error(`Devin download failed with HTTP ${response.status}`);
                const content = Buffer.from(await response.arrayBuffer());
                if (crypto.createHash('sha256').update(content).digest('hex') !== release.sha256) throw new Error('Devin release digest did not match the downloaded archive');
                const archive = path.join(directory, 'release.tar.gz');
                await fs.writeFile(archive, content, { mode: 0o600 });
                try {
                    // Extract only the official executable and its companion; never run interactive setup.
                    await cache.execFileImpl(cache.tarCommand,
                        ['--no-same-owner', '-xzf', archive, '-C', directory, 'bin/devin', 'libexec/devin-telemetry'],
                        { timeout: 120000, maxBuffer: 1024 * 1024, env: cache.processEnv });
                    await fs.chmod(path.join(directory, 'bin/devin'), 0o755);
                } finally { await fs.rm(archive, { force: true }); }
            },
            validate: async directory => {
                const { stdout } = await cache.execFileImpl(path.join(directory, 'bin/devin'), ['--version'],
                    { timeout: 30000, maxBuffer: 65536, env: cache.processEnv });
                const version = /\bdevin (\d+\.\d+\.\d+)\b/u.exec(stdout)?.[1];
                requireDevinVersion(version);
                if (version !== release.version) throw new Error('Devin binary version differs from its manifest');
            },
            result: directory => ({ path: directory, binPath: path.join(directory, 'bin'), versions }),
        };
    });
}
