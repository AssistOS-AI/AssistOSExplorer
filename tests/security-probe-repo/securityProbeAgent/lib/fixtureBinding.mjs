import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadVerificationKey, verifySignedEnvelope } from './signing.mjs';

const CONFIG = '/etc/security-probe';
const MARKERS = { meta: '/root/secprobe/.secprobe-quota.json', home: '/root/secprobe/runs/.secprobe-quota.json', tmp: '/tmp/secprobe/runs/.secprobe-quota.json' };
const hex = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

function readOnlyMount(fsApi, mountinfo, target, type = null) {
    const entries = String(mountinfo).split('\n').map((line) => {
        const [left, right] = line.split(' - ');
        if (!right) return null;
        const fields = left.split(' ');
        return { id: fields[0], mount: fields[4], options: fields[5]?.split(','), type: right.split(' ')[0] };
    }).filter(Boolean);
    let matching = entries.filter((entry) => entry.mount === target);
    if (type === 'cgroup2' && matching.length > 1) {
        // crun can stack a namespace-local cgroup2 mount over a masked parent.
        // Match the kernel's open directory, never just the last mountinfo line.
        const fd = fsApi.openSync(target, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_RDONLY);
        try {
            const info = String(fsApi.readFileSync('/proc/self/fdinfo/' + fd, 'utf8'));
            const active = /^mnt_id:\s*(\d+)$/m.exec(info)?.[1];
            if (!active) return false;
            matching = matching.filter(entry => entry.id === active);
        } finally {
            fsApi.closeSync(fd);
        }
    }
    return matching.length === 1 && matching[0].options.includes('ro') && (!type || matching[0].type === type)
        && !entries.some((entry) => entry.mount.startsWith(`${target}/`));
}

export const requiresFixtureBinding = (env) => Boolean(env.PLOINKY_AGENT_INSTANCE_ID || env.PLOINKY_AGENT_ENABLE_GENERATION || env.PLOINKY_PROFILE === 'disposable-limited');

// Reload for every control check: operator updates the file via atomic rename on the directory mount.
export function loadFixtureBinding({ env = process.env, fsApi = fs, now = Date.now() } = {}) {
    const reject = (reason) => ({ ok: false, reasonCode: 'fixture_binding_invalid', reason });
    try {
        const mounts = fsApi.readFileSync('/proc/self/mountinfo', 'utf8');
        if (!readOnlyMount(fsApi, mounts, CONFIG) || !readOnlyMount(fsApi, mounts, '/sys/fs/cgroup', 'cgroup2')) return reject('Required read-only mounts are absent.');
        const key = loadVerificationKey({ env: { ...env, SECURITY_PROBE_VERIFY_KEY_PATH: `${CONFIG}/driver-public.pem` }, fsApi });
        if (!key.ok || !hex.test(String(env.SECURITY_PROBE_VERIFY_KEY_SHA256 || '')) || sha256(key.publicKeyPem) !== env.SECURITY_PROBE_VERIFY_KEY_SHA256) return reject('Verification key pin mismatch.');
        const bindingPath = `${CONFIG}/binding.json`;
        const file = fsApi.lstatSync(bindingPath);
        if (!file.isFile() || file.isSymbolicLink() || file.size > 65536) return reject('Binding file is invalid.');
        const { binding, signature } = JSON.parse(fsApi.readFileSync(bindingPath, 'utf8'));
        if (!verifySignedEnvelope({ payload: binding, signature, publicKeyPem: key.publicKeyPem }).ok) return reject('Binding signature is invalid.');
        if (binding.schemaVersion !== 1 || !Number.isSafeInteger(binding.issuedAt) || !Number.isSafeInteger(binding.expiresAt)
            || binding.issuedAt > now || binding.expiresAt <= now || binding.expiresAt - binding.issuedAt > 3600000
            || typeof binding.bindingId !== 'string' || !binding.bindingId
            || typeof binding.workspace !== 'string' || !path.posix.isAbsolute(binding.workspace) || path.posix.normalize(binding.workspace) !== binding.workspace
            || typeof binding.box !== 'string' || !binding.box || !hex.test(binding.boxId || '') || !hex.test(binding.containerId || '')
            || !uuid.test(binding.instanceId || '') || !uuid.test(binding.enableGeneration || '')
            || binding.instanceId !== env.PLOINKY_AGENT_INSTANCE_ID || binding.enableGeneration !== env.PLOINKY_AGENT_ENABLE_GENERATION
            || binding.workspace !== env.PLOINKY_WORKSPACE_ROOT || binding.bootId !== env.SECURITY_PROBE_BOOT_ID
            || binding.outerCgroupLeaf !== `/ploinky/agents/libpod-${binding.containerId}`
            || !/^[1-9][0-9]*$/.test(binding.cgroupInode || '') || !/^cgroup:\[[0-9]+\]$/.test(binding.cgroupNamespace || '')
            || binding.limits?.cpus !== 2 || binding.limits?.memoryMib !== 1536 || binding.limits?.pidsLimit !== 512) return reject('Binding identity or lifetime mismatch.');
        if (String(fsApi.readFileSync('/proc/self/cgroup', 'utf8')).trim() !== '0::/'
            || String(fsApi.statSync('/sys/fs/cgroup', { bigint: true }).ino) !== binding.cgroupInode
            || fsApi.readlinkSync('/proc/self/ns/cgroup') !== binding.cgroupNamespace) return reject('Cgroup namespace identity mismatch.');
        for (const [name, marker] of Object.entries(MARKERS)) {
            if (!hex.test(binding.storageReceipts?.[name] || '') || sha256(fsApi.readFileSync(marker)) !== binding.storageReceipts[name]) return reject('Storage receipt mismatch.');
        }
        return { ok: true, binding, keyState: key };
    } catch {
        return reject('Binding unavailable or unreadable.');
    }
}
