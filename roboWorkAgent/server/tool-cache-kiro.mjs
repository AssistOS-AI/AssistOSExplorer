import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const BASE = 'https://prod.download.cli.kiro.dev/stable';
const MINIMUM = [3, 10, 2];
export function requireKiroVersion(value) {
    if (!/^\d+\.\d+\.\d+$/u.test(value || '')) throw new Error('Invalid Kiro release version');
    const parts = value.split('.').map(Number);
    if ((parts[0] - MINIMUM[0] || parts[1] - MINIMUM[1] || parts[2] - MINIMUM[2]) < 0) {
        throw new Error('RoboWork requires Kiro CLI >=3.10.2 with ACP V3');
    }
    return value;
}
export async function kiroRelease(cache) {
    const arch = { x64: 'x86_64', arm64: 'aarch64' }[cache.arch];
    if (!arch) throw new Error(`Kiro CLI does not support architecture ${cache.arch}`);
    const pin = cache.versionPins.kiro;
    if (pin) requireKiroVersion(pin);
    const response = await cache.fetchImpl(`${BASE}/${pin ? 'index.json' : 'latest/manifest.json'}`,
        { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`Kiro release lookup failed with HTTP ${response.status}`);
    const data = await response.json();
    const release = pin ? data.versions?.find(item => item.version === pin) : data;
    const version = requireKiroVersion(release?.version);
    const filename = `${version}/kirocli-${arch}-linux.tar.gz`;
    const asset = release.packages?.find(item => item.download === filename
        && item.targetTriple === `${arch}-unknown-linux-gnu` && item.fileType === 'tarGz');
    if (!asset || !/^[a-f0-9]{64}$/u.test(asset.sha256 || '')) throw new Error('Kiro release has no verified Linux archive');
    return { version, url: `${BASE}/${filename}`, sha256: asset.sha256 };
}
export function prepareKiroAgent(cache) {
    return cache._prepare('kiro', async () => {
        const release = await kiroRelease(cache), versions = { kiro: release.version };
        return {
            identity: { package: 'kiro-cli', version: release.version, sha256: release.sha256, arch: cache.arch },
            versions,
            install: async directory => {
                const response = await cache.fetchImpl(release.url, { signal: AbortSignal.timeout(180000) });
                if (!response.ok) throw new Error(`Kiro download failed with HTTP ${response.status}`);
                const content = Buffer.from(await response.arrayBuffer());
                if (crypto.createHash('sha256').update(content).digest('hex') !== release.sha256) {
                    throw new Error('Kiro release digest did not match the downloaded archive');
                }
                const bin = path.join(directory, 'bin'), archive = path.join(directory, 'release.tar.gz');
                await fs.mkdir(bin, { recursive: true, mode: 0o755 });
                await fs.writeFile(archive, content, { mode: 0o600 });
                try {
                    // Extract only the standalone CLI, never run upstream's shell installer.
                    await cache.execFileImpl(cache.tarCommand,
                        ['--no-same-owner', '--strip-components=2', '-xzf', archive, '-C', bin, 'kirocli/bin/kiro-cli'],
                        { timeout: 120000, maxBuffer: 1024 * 1024, env: cache.processEnv });
                    await fs.chmod(path.join(bin, 'kiro-cli'), 0o755);
                    await fs.symlink('kiro-cli', path.join(bin, 'kiro'));
                } finally { await fs.rm(archive, { force: true }); }
            },
            validate: async directory => {
                const { stdout } = await cache.execFileImpl(path.join(directory, 'bin/kiro-cli'), ['--version'],
                    { timeout: 30000, maxBuffer: 65536, env: cache.processEnv });
                const version = /\bkiro-cli (\d+\.\d+\.\d+)\b/u.exec(stdout)?.[1];
                requireKiroVersion(version);
                if (version !== release.version) throw new Error('Kiro binary version differs from its manifest');
            },
            result: directory => ({ path: directory, binPath: path.join(directory, 'bin'), versions }),
        };
    });
}
