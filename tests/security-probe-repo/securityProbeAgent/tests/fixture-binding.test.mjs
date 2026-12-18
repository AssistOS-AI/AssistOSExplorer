import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { loadFixtureBinding } from '../lib/fixtureBinding.mjs';
import { canonicalJson } from '../lib/signing.mjs';

const digest = (data) => crypto.createHash('sha256').update(data).digest('hex');

test('signed binding requires current identity, immutable mount, pin, namespace and receipts', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const marker = Buffer.from('{"enforced":true}');
    const now = 100000;
    const env = { SECURITY_PROBE_VERIFY_KEY_SHA256: digest(pem), PLOINKY_WORKSPACE_ROOT: '/fixture',
        PLOINKY_AGENT_INSTANCE_ID: '12345678-1234-1234-1234-123456789abc',
        PLOINKY_AGENT_ENABLE_GENERATION: '87654321-4321-4321-4321-cba987654321', SECURITY_PROBE_BOOT_ID: 'boot_a' };
    const binding = { schemaVersion: 1, issuedAt: now - 1, expiresAt: now + 1000, bindingId: 'binding', workspace: '/fixture', box: 'box', boxId: 'a'.repeat(64), containerId: 'b'.repeat(64), instanceId: env.PLOINKY_AGENT_INSTANCE_ID, enableGeneration: env.PLOINKY_AGENT_ENABLE_GENERATION, bootId: 'boot_a', outerCgroupLeaf: `/ploinky/agents/libpod-${'b'.repeat(64)}`, cgroupInode: '42', cgroupNamespace: 'cgroup:[123]', limits: { cpus: 2, memoryMib: 1536, pidsLimit: 512 }, storageReceipts: { meta: digest(marker), home: digest(marker), tmp: digest(marker) } };
    let mounts = '1 0 0:1 / /etc/security-probe ro - virtiofs source ro\n2 0 0:2 / /sys/fs/cgroup ro - cgroup2 cgroup ro\n';
    let inode = '42';
    let visible = '4';
    let closed = 0;
    let contents = marker;
    let signature = () => crypto.sign(null, Buffer.from(canonicalJson(binding)), privateKey).toString('base64');
    const fsApi = {
        openSync(file) { assert.equal(file, '/sys/fs/cgroup'); return 19; },
        closeSync(fd) { assert.equal(fd, 19); closed++; },
        readFileSync(file) {
            if (file === '/proc/self/fdinfo/19') return 'mnt_id:\t' + visible + '\n';
            if (file === '/proc/self/mountinfo') return mounts;
            if (file === '/proc/self/cgroup') return '0::/\n';
            if (file.endsWith('driver-public.pem')) return pem;
            if (file.endsWith('binding.json')) return JSON.stringify({ binding, signature: signature() });
            if (file.endsWith('.secprobe-quota.json')) return contents;
            throw new Error('unexpected path');
        },
        lstatSync: () => ({ isSymbolicLink: () => false, isFile: () => true, mode: 0o444, size: 1024 }),
        statSync: () => ({ ino: BigInt(inode) }),
        readlinkSync: () => 'cgroup:[123]',
    };
    const check = () => loadFixtureBinding({ env, fsApi, now });
    assert.equal(check().ok, true);
    const single = mounts;
    mounts += '3 2 0:3 / /sys/fs/cgroup rw - tmpfs mask rw\n4 3 0:2 / /sys/fs/cgroup ro - cgroup2 cgroup rw\n';
    assert.equal(check().ok, true);
    for (const id of ['3', '999', '']) {
        visible = id;
        assert.equal(check().ok, false);
    }
    assert.equal(closed, 4);
    visible = '4';
    mounts = mounts.replace('4 3 0:2 / /sys/fs/cgroup ro', '4 3 0:2 / /sys/fs/cgroup rw');
    assert.equal(check().ok, false);
    mounts = single;
    inode = '43'; assert.equal(check().ok, false); inode = '42';
    contents = Buffer.from('changed'); assert.equal(check().ok, false); contents = marker;
    mounts = mounts.replace('/etc/security-probe ro', '/etc/security-probe rw'); assert.equal(check().ok, false);
    mounts = mounts.replace('/etc/security-probe rw', '/etc/security-probe ro');
    mounts += '3 0 0:3 / /etc/security-probe/binding.json rw - tmpfs tmpfs rw\n'; assert.equal(check().ok, false);
    mounts = mounts.split('\n').slice(0, 2).join('\n');
    binding.expiresAt = now; assert.equal(check().ok, false); binding.expiresAt = now + 1000;
    binding.expiresAt = now + 3600001; assert.equal(check().ok, false); binding.expiresAt = now + 1000;
    binding.outerCgroupLeaf += '/child'; assert.equal(check().ok, false); binding.outerCgroupLeaf = `/ploinky/agents/libpod-${binding.containerId}`;
    binding.cgroupNamespace = 'cgroup:[124]'; assert.equal(check().ok, false); binding.cgroupNamespace = 'cgroup:[123]';
    env.PLOINKY_AGENT_ENABLE_GENERATION = 'changed'; assert.equal(check().ok, false); env.PLOINKY_AGENT_ENABLE_GENERATION = binding.enableGeneration;
    env.SECURITY_PROBE_VERIFY_KEY_SHA256 = '0'.repeat(64); assert.equal(check().ok, false); env.SECURITY_PROBE_VERIFY_KEY_SHA256 = digest(pem);
    signature = () => Buffer.alloc(64).toString('base64'); assert.equal(check().ok, false);
});
