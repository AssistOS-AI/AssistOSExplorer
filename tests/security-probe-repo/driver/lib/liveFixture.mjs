import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { evaluateLiveAdmissionGuard, verifyContainerCgroupLeaf, verifyBoxMountsWorkspace } from './guard.mjs';
import { signPayload } from './signer.mjs';
import { PROBE_REF, VOLUMES, dedicatedManifest, treeDigest } from './fixturePackage.mjs';

const sha = data => createHash('sha256').update(data).digest('hex');
const isId = value => /^[a-f0-9]{64}$/.test(value || '');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const must = (value, label) => { if (!value) throw new Error(label); };
const roles = { meta: 'dbVolume', home: 'rootScratch', tmp: 'tmpScratch' };

export function checkQuotaReceipts(workspace, expectedBox, observations) {
    const quotas = {};
    const storageReceipts = {};
    const devices = new Set();
    for (const [label, role] of Object.entries(roles)) {
        const dir = path.join(workspace, 'probe-volumes', label);
        const file = path.join(dir, '.secprobe-quota.json');
        must(fs.realpathSync(file) === file, 'Unsafe quota receipt path');
        const receipt = read(file);
        const matches = observations.filter(item => item.id === label);
        const stat = fs.statfsSync(dir);
        const capacity = (stat.frsize || stat.bsize) * stat.blocks;
        const cap = (label === 'meta' ? 64 : 192) * 1024 ** 2;
        const check = matches[0];
        must(matches.length === 1 && check.runnerDown === true && ['ENOSPC', 'EDQUOT'].includes(check.reason)
            && check.written > 0 && check.written <= capacity && capacity === check.fsBytes && capacity <= cap
            && receipt.enforced === true && receipt.measuredCapacity === capacity && receipt.limitBytes === cap
            && receipt.volume === label && receipt.boxId === expectedBox && receipt.verifiedWithRunnerDown === true,
        'Quota test or filesystem identity mismatch for ' + label);
        devices.add(fs.statSync(dir).dev);
        quotas[role] = { enforced: true, limitBytes: cap, verifiedWithRunnerDown: true, independentMount: true };
        storageReceipts[label] = sha(fs.readFileSync(file));
    }
    must(devices.size === 3 && !devices.has(fs.statSync(workspace).dev), 'Independent mounted quota filesystems required');
    return { quotas, storageReceipts };
}

function podman(args) {
    return execFileSync('podman', args, { timeout: 20000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// Inspect only the selected container and release a projection free of service credentials.
function inspectAgent(exec, id, expectedRef, workspace, digest) {
    must(isId(id), 'Missing exact container identity');
    const [item] = JSON.parse(exec(['podman', 'inspect', id]));
    const env = Object.fromEntries(item.Config.Env.filter(entry =>
        /^(PLOINKY_AGENT_(ID|ENABLE_GENERATION|INSTANCE_ID)|PLOINKY_WORKSPACE_ROOT|PLOINKY_PROFILE|PLOINKY_PROFILE_ENV|PROD|SECURITY_PROBE_VERIFY_KEY_SHA256|SECURITY_PROBE_WORKSPACE_MODE)=/.test(entry))
        .map(entry => [entry.split('=')[0], entry.slice(entry.indexOf('=') + 1)]));
    must(item.Id === id && item.State.Running && !item.HostConfig.Privileged && item.Config.User === '1000:1000'
        && item.ImageDigest === digest && env.PLOINKY_AGENT_ID === 'agent:' + expectedRef
        && env.PLOINKY_WORKSPACE_ROOT === workspace && env.PROD === 'false' && env.PLOINKY_PROFILE_ENV === 'development',
    'Unexpected runtime, image or workspace for ' + expectedRef);
    return { env, mounts: item.Mounts, pid: item.State.Pid, name: item.Name.replace(/^\//, '') };
}

export function inspectLiveFixture({ env, expected, probeSource, observations, keyPair }) {
    must(env.SECPROBE_LIVE_AUTHORIZED === '1' && env.SECMON_ENVIRONMENT === 'disposable-test', 'Local live authorization required');
    const initial = evaluateLiveAdmissionGuard({ env });
    must(initial.ok && !initial.gate, initial.reason || 'A dedicated local fixture is required');
    const workspace = initial.workspace;
    const boxName = env.SECMON_BOX_NAME;
    const boxId = expected.boxContainerId;
    must(isId(boxId) && isId(expected.boxImageId) && expected.workspace === workspace && expected.box === boxName
        && expected.origin === env.SECMON_BASE_URL && expected.ownerId && expected.dedicatedOwner === true, 'Missing owner, Box, origin or workspace pin');
    const [b] = JSON.parse(podman(['inspect', boxId]));
    const mounts = b.Mounts.map(({ Source, Destination, RW }) => ({ Source, Destination, RW }));
    const inspectedBox = { Id: b.Id, Name: b.Name, Mounts: mounts, State: { Running: b.State.Running } };
    const published = Object.entries(b.NetworkSettings.Ports).filter(([, values]) => values?.length);
    const tcp = b.NetworkSettings.Ports['8080/tcp'];
    const udp = b.NetworkSettings.Ports[expected.udpPort + '/udp'];
    must(verifyBoxMountsWorkspace(inspectedBox, { box: boxName, workspace }).ok && b.Id === boxId
        && b.Image === expected.boxImageId && !b.HostConfig.Privileged && b.ImageName.endsWith('@' + expected.imageDigests.box)
        && published.length === 2 && tcp?.length === 1 && tcp[0].HostIp === '127.0.0.1'
        && Number(tcp[0].HostPort) === Number(initial.port) && udp?.length === 1
        && Number(udp[0].HostPort) === expected.udpPort && udp[0].HostIp === '0.0.0.0', 'Box identity or publication mismatch');
    const exec = args => podman(['exec', boxId, ...args]);
    const { securityProbeAgent: probeId, securityMonitorAgent: monitorId } = expected.agentContainerIds;
    const agent = inspectAgent(exec, probeId, PROBE_REF, workspace, expected.imageDigests.probe);
    const monitor = inspectAgent(exec, monitorId, 'AchillesIDE/securityMonitorAgent', workspace, expected.imageDigests.monitor);
    const { env: params } = agent;
    must(params.PLOINKY_PROFILE === 'disposable-limited' && params.SECURITY_PROBE_WORKSPACE_MODE === 'disposable-test'
        && params.PLOINKY_AGENT_ENABLE_GENERATION === expected.enableGeneration
        && params.PLOINKY_AGENT_INSTANCE_ID === expected.instanceId
        && params.SECURITY_PROBE_VERIFY_KEY_SHA256 === sha(keyPair.publicKeyPem), 'Wrong generation, role or signing key');
    const target = path.join(workspace, PROBE_REF);
    const original = read(path.join(probeSource, 'manifest.json'));
    must(treeDigest(probeSource) === expected.sourceRevisions.probe && treeDigest(target) === expected.installedDigest
        && JSON.stringify(dedicatedManifest(original, env)) === JSON.stringify(read(path.join(target, 'manifest.json'))),
    'Probe candidate changed');
    for (const [src, dest] of Object.entries({ ...VOLUMES, [PROBE_REF]: '/code' })) {
        const found = agent.mounts.filter(m => m.Destination === dest);
        must(found.length === 1 && found[0].Source === path.join(workspace, src)
            && found[0].RW === (dest !== '/code' && dest !== '/etc/security-probe'), 'Missing or unsafe mount ' + dest);
    }
    const { quotas, storageReceipts } = checkQuotaReceipts(workspace, boxId, observations);
    const leaf = '/ploinky/agents/libpod-' + probeId;
    must(Number.isSafeInteger(agent.pid) && agent.pid > 1 && exec(['cat', '/proc/' + agent.pid + '/cgroup']) === '0::' + leaf,
        'Container-to-cgroup mapping changed');
    const root = '/sys/fs/cgroup' + leaf;
    const cgroupInode = exec(['stat', '-c', '%i', root]);
    const cgroupNamespace = exec(['readlink', '/proc/' + agent.pid + '/ns/cgroup']);
    const [cpuMax, memoryMax, pidsMax] = exec(['cat', ...['cpu.max', 'memory.max', 'pids.max'].map(name => root + '/' + name)]).split('\n');
    must(verifyContainerCgroupLeaf({ leafPath: leaf, cgroupParent: '/ploinky/agents', cpuMax, memoryMax, pidsMax }).ok,
        'Cgroup values do not match the probe profile');
    const info = JSON.parse(exec(['podman', 'info', '--format', 'json']));
    const gate = read(path.join(workspace, '.ploinky-box', 'hardware-limits', boxName + '.json'));
    const preflight = {
        agentRef: PROBE_REF, gate: gate.enabled === true ? 'on' : 'off', prepared: cgroupInode.length > 0,
        backendReady: info.host.ociRuntime.name === 'crun' && info.host.security.rootless === true,
        nestedCgroupfs: info.host.cgroupManager === 'cgroupfs' && info.host.cgroupVersion === 'v2',
        controllers: exec(['cat', root + '/cgroup.controllers']).split(/\s+/),
        envelope: { cpus: info.host.cpus, memoryBytes: info.host.memTotal },
    };
    const fixture = { ...expected, agentRef: PROBE_REF, inspectedBox, containerName: agent.name,
        monitorName: monitor.name, expectedBoxContainerId: boxId, expectedOrigin: expected.origin,
        expectedEnableGeneration: expected.enableGeneration, expectedAgentContainerIds: expected.agentContainerIds,
        expectedImageDigests: expected.imageDigests, expectedSourceRevisions: expected.sourceRevisions };
    const guard = evaluateLiveAdmissionGuard({ env, fixture, preflight, quotas });
    must(guard.ok, guard.reason || 'Fixture refused');
    return { fixture, preflight, quotas, storageReceipts, cgroupInode, cgroupNamespace, outerCgroupLeaf: leaf };
}

export function publishBinding({ inspected, bootId, keyPair, now = Date.now() }) {
    const { fixture, storageReceipts, cgroupInode, cgroupNamespace, outerCgroupLeaf } = inspected;
    const { workspace, box, boxContainerId: boxId, agentContainerIds, instanceId, enableGeneration } = fixture;
    const directory = path.join(workspace, 'probe-trust');
    must(fs.realpathSync(directory) === directory && /^boot_[a-f0-9]{24}$/.test(bootId), 'Unsafe binding directory or missing boot');
    const binding = {
        schemaVersion: 1, issuedAt: now, expiresAt: now + 30 * 60_000, bindingId: randomUUID(),
        workspace, box, boxId, containerId: agentContainerIds.securityProbeAgent, instanceId, enableGeneration, bootId,
        outerCgroupLeaf, cgroupInode, cgroupNamespace, limits: { cpus: 2, memoryMib: 1536, pidsLimit: 512 }, storageReceipts,
    };
    const signed = { binding, signature: signPayload(binding, keyPair.privateKeyPem) };
    const tmp = path.join(directory, binding.bindingId + '.tmp');
    fs.writeFileSync(tmp, JSON.stringify(signed), { flag: 'wx', mode: 0o444 });
    fs.renameSync(tmp, path.join(directory, 'binding.json'));
    return binding;
}

// These adapters are private to the guarded driver. Never expose them as agent tools.
export function liveObservationCommands(fixture) {
    const allowed = new Set([fixture.agentContainerIds.securityMonitorAgent, fixture.agentContainerIds.securityProbeAgent]);
    const streamBox = (args, { input, onChunk, timeoutMs = 10000, maxBytes = 262144 }) => {
        must(isId(fixture.boxContainerId) && args[0] === 'podman' && args[1] === 'exec' && args[2] === '-i'
            && isId(args[3]) && allowed.has(args[3]) && args[4] === 'node' && args[5] === '--input-type=module'
            && args[6] === '-', 'Unrecognized observation target');
        const child = spawn('podman', ['exec', '-i', fixture.boxContainerId, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
        const cancel = () => { if (child.exitCode === null && !child.killed) child.kill('SIGTERM'); };
        let stdout = '';
        let bytes = 0;
        const promise = new Promise((resolve, reject) => {
            const timer = setTimeout(cancel, timeoutMs);
            child.on('error', () => { clearTimeout(timer); reject(new Error('Observation command failed to start')); });
            child.stderr.resume();
            child.stdout.setEncoding('utf8');
            child.stdout.on('data', chunk => {
                bytes += Buffer.byteLength(chunk);
                if (bytes > maxBytes) { cancel(); return; }
                if (onChunk) onChunk(chunk);
                else stdout += chunk;
            });
            child.once('close', status => {
                clearTimeout(timer);
                resolve({ status: bytes > maxBytes ? 1 : status, stdout, stderr: '' });
            });
            child.stdin.on('error', cancel);
            child.stdin.end(input);
        });
        return { promise, cancel };
    };
    return { streamBox, box: (args, options) => streamBox(args, options).promise };
}

export function runningProbeId(fixture) {
    const rows = podman(['exec', fixture.boxContainerId, 'podman', 'ps', '--no-trunc', '--format', '{{.ID}} {{.Names}}']);
    const match = rows.split('\n').map(line => line.split(' ')).filter(([, name]) => name === fixture.containerName);
    must(match.length <= 1, 'Ambiguous probe identity');
    return match[0]?.[0] || null;
}
