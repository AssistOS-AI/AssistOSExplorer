import fs from 'node:fs';
import path from 'node:path';

// Use the same protected targets and reserved ports as the Monitor acceptance harness.
import {
    GATE_BOX_PATTERN, GATE_PORTS, GATE_WORKSPACE, PROTECTED_BOXES, PROTECTED_BOX_PREFIXES,
    PROTECTED_PORTS, PROTECTED_WORKSPACES,
} from '../../../../securityMonitorAgent/tests/acceptance/lib/guard.mjs';

export {
    GATE_BOX_PATTERN, GATE_PORTS, GATE_WORKSPACE, PROTECTED_BOXES, PROTECTED_BOX_PREFIXES,
    PROTECTED_PORTS, PROTECTED_WORKSPACES,
};

export const SHARED_ENVIRONMENTS = Object.freeze([
    'default',
    'dev',
    'development',
    'qa',
    'prod',
    'production',
    'staging',
    'shared',
]);
const SHARED_TARGET_ENVIRONMENTS = new Set(['qa', 'prod', 'production', 'staging', 'shared']);
export const REQUIRED_CONTROLLERS = Object.freeze(['cpu', 'memory', 'pids']);
export const DISPOSABLE_LIMITED_PROFILE = Object.freeze({
    memory: '1536m',
    cpus: '2',
    pidsLimit: 512,
});

export const DEFAULT_SCRATCH_ROOT_CAP_BYTES = 192 * 1024 * 1024;
export const DEFAULT_SCRATCH_TOTAL_CAP_BYTES = 384 * 1024 * 1024;
export const DEFAULT_DB_VOLUME_CAP_BYTES = 64 * 1024 * 1024;

function refuse(code, reason, extra = {}) {
    return { ok: false, code, reason, ...extra };
}

function parseMemoryBytes(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
    const text = String(raw || '').trim().toLowerCase();
    const match = /^(\d+(?:\.\d+)?)\s*([kmgt]i?b?)?$/.exec(text);
    if (!match) return null;
    const num = Number(match[1]);
    const unit = match[2] || '';
    const scale = unit.startsWith('k') ? 1024
        : unit.startsWith('m') ? 1024 ** 2
            : unit.startsWith('g') ? 1024 ** 3
                : unit.startsWith('t') ? 1024 ** 4
                    : 1;
    return Math.floor(num * scale);
}

/**
 * Enforce protected Box, workspace string, and port rules matching the Monitor acceptance guard.
 */
export function checkGuard({ authorized, box, workspace, baseUrl } = {}) {
    if (authorized !== '1') {
        return refuse(
            'unauthorized_acceptance',
            'SECMON_ACCEPTANCE_AUTHORIZED=1 is required; running this material is reserved for the owner',
        );
    }

    const boxName = typeof box === 'string' ? box : '';
    if (!boxName) return refuse('missing_box', 'SECMON_BOX_NAME is required');
    if (/[^A-Za-z0-9._-]/.test(boxName)) {
        return refuse('invalid_box', 'SECMON_BOX_NAME has characters outside A-Za-z0-9._-');
    }
    if (!boxName.startsWith('ploinky-box-')) {
        return refuse('invalid_box', 'SECMON_BOX_NAME must start with ploinky-box-');
    }
    const lowerBox = boxName.toLowerCase();
    if (PROTECTED_BOXES.includes(lowerBox)) {
        return refuse('protected_box', `${boxName} is a protected Box`);
    }
    for (const prefix of PROTECTED_BOX_PREFIXES) {
        if (lowerBox.startsWith(prefix)) {
            return refuse('protected_box', `${boxName} belongs to a protected workspace family (${prefix})`);
        }
    }
    if (lowerBox.includes('file-parser') || lowerBox.includes('dp-e2e')) {
        return refuse('protected_box', `${boxName} names a protected workspace`);
    }

    const ws = typeof workspace === 'string' ? workspace : '';
    if (!ws) return refuse('missing_workspace', 'SECMON_WORKSPACE is required');
    if (!ws.startsWith('/')) return refuse('invalid_workspace', 'SECMON_WORKSPACE must be an absolute path');
    if (/[^A-Za-z0-9._/-]/.test(ws)) {
        return refuse('invalid_workspace', 'SECMON_WORKSPACE has characters outside A-Za-z0-9._/-');
    }
    const withSlash = `${ws}/`;
    if (withSlash.includes('/../') || withSlash.includes('/./') || withSlash.includes('//')) {
        return refuse('invalid_workspace', 'SECMON_WORKSPACE must be a normalized path (no ., .. or empty segments)');
    }
    let trimmed = ws;
    while (trimmed.length > 1 && trimmed.endsWith('/')) trimmed = trimmed.slice(0, -1);
    if (trimmed === '/') return refuse('invalid_workspace', 'SECMON_WORKSPACE must not be the root');

    let gate = false;
    if (trimmed === GATE_WORKSPACE) {
        if (!GATE_BOX_PATTERN.test(boxName)) {
            return refuse(
                'gate_box_mismatch',
                `the gate workspace ${GATE_WORKSPACE} needs a Box named ploinky-box-testexplorerfresh-<12 hex characters>`,
            );
        }
        gate = true;
    } else if (GATE_BOX_PATTERN.test(boxName)) {
        return refuse(
            'gate_box_mismatch',
            `the Box name of the gate workspace is only accepted with ${GATE_WORKSPACE}`,
        );
    }

    for (const protectedPath of PROTECTED_WORKSPACES) {
        if (gate && protectedPath === GATE_WORKSPACE) continue;
        if (`${trimmed}/`.startsWith(`${protectedPath}/`)) {
            return refuse('protected_workspace', `SECMON_WORKSPACE is, or lies inside, the protected workspace ${protectedPath}`);
        }
        if (`${protectedPath}/`.startsWith(`${trimmed}/`)) {
            return refuse('protected_workspace', `SECMON_WORKSPACE contains the protected workspace ${protectedPath}`);
        }
    }

    const base = trimmed.slice(trimmed.lastIndexOf('/') + 1);
    if (!gate) {
        if (!/^secmon-acceptance-.+$/.test(base)) {
            return refuse('invalid_workspace_label', `the workspace folder must be named secmon-acceptance-<label> (got ${base})`);
        }
        if (!boxName.includes(base)) {
            return refuse('box_workspace_mismatch', `the Box name must contain the workspace folder name ${base}`);
        }
    }

    const url = typeof baseUrl === 'string' ? baseUrl : '';
    const match = /^http:\/\/(?:localhost|127\.0\.0\.1):([0-9]+)$/.exec(url);
    if (!match) {
        return refuse('invalid_base_url', 'SECMON_BASE_URL must be http://localhost:<port> or http://127.0.0.1:<port>');
    }
    const port = match[1];
    if (port.length < 4 || port.length > 5) {
        return refuse('invalid_port', 'SECMON_BASE_URL port must have 4 or 5 digits');
    }
    if (PROTECTED_PORTS.includes(port) && !(gate && GATE_PORTS.includes(port))) {
        return refuse('protected_port', `port ${port} is a default or protected port; use a dedicated port`);
    }
    return { ok: true, code: null, reason: '', workspace: trimmed, port: Number(port), gate };
}

/**
 * Verify that the workspace exists as a directory and is its own canonical real path (no symlinks).
 */
export function verifyWorkspaceRealPath(workspace, { gate = false, fsApi = fs } = {}) {
    if (typeof workspace !== 'string' || !workspace.startsWith('/')) {
        return refuse('invalid_workspace', 'Workspace must be an absolute path.');
    }
    let lstat;
    try {
        lstat = fsApi.lstatSync(workspace);
    } catch (error) {
        return refuse('workspace_missing', `Workspace ${workspace} does not exist (${error?.code || 'error'}).`);
    }
    if (lstat.isSymbolicLink()) {
        return refuse('workspace_symlink', `Workspace ${workspace} must not be a symlink.`);
    }
    if (!lstat.isDirectory()) {
        return refuse('workspace_not_directory', `Workspace ${workspace} is not a directory.`);
    }
    let real;
    try {
        real = fsApi.realpathSync(workspace);
    } catch (error) {
        return refuse('workspace_realpath_failed', `Failed to resolve realpath for ${workspace} (${error?.code || 'error'}).`);
    }
    if (real !== workspace) {
        return refuse('workspace_non_canonical', `Workspace ${workspace} resolves to ${real}; canonical path required.`);
    }
    for (const protectedPath of PROTECTED_WORKSPACES) {
        if (gate && protectedPath === GATE_WORKSPACE) continue;
        if (`${real}/`.startsWith(`${protectedPath}/`) || `${protectedPath}/`.startsWith(`${real}/`)) {
            return refuse('protected_workspace', `Resolved workspace ${real} intersects protected workspace ${protectedPath}.`);
        }
    }
    return { ok: true, code: null, reason: '', realPath: real };
}

/**
 * Reject shared/default/dev/qa/prod environments even when disposable-limited role is pinned.
 */
export function checkEnvironmentSafety(env = process.env, { allowGate = false } = {}) {
    const strictCandidates = [
        ['PLOINKY_PROFILE', env?.PLOINKY_PROFILE],
        ['PLOINKY_WORKSPACE_PROFILE', env?.PLOINKY_WORKSPACE_PROFILE],
        ['SECMON_ENVIRONMENT', env?.SECMON_ENVIRONMENT],
    ];
    for (const [name, raw] of strictCandidates) {
        const val = String(raw || '').trim().toLowerCase();
        if (!val) continue;
        if (SHARED_ENVIRONMENTS.includes(val)) {
            return refuse(
                'shared_environment_rejected',
                `Shared or protected environment ${name}=${val} is refused even if disposable-limited role is pinned.`,
                { envName: name, envValue: val, pinnedRole: env?.PLOINKY_ROLE || null },
            );
        }
    }
    const targetCandidates = [
        ['PLOINKY_PROFILE_ENV', env?.PLOINKY_PROFILE_ENV],
        ['PLOINKY_ENV', env?.PLOINKY_ENV],
        ['NODE_ENV', env?.NODE_ENV],
    ];
    for (const [name, raw] of targetCandidates) {
        const val = String(raw || '').trim().toLowerCase();
        if (!val) continue;
        if (SHARED_TARGET_ENVIRONMENTS.has(val)) {
            return refuse(
                'shared_environment_rejected',
                `Shared or protected environment ${name}=${val} is refused even if disposable-limited role is pinned.`,
                { envName: name, envValue: val, pinnedRole: env?.PLOINKY_ROLE || null },
            );
        }
    }
    const ploinkyProd = String(env?.PLOINKY_PROD || '').trim().toLowerCase();
    const boxProd = String(env?.PROD || '').trim().toLowerCase();
    if (ploinkyProd === '1' || ploinkyProd === 'true' || boxProd === '1' || boxProd === 'true') {
        return refuse('shared_environment_rejected', 'PROD/PLOINKY_PROD is active and refused regardless of role pinning.');
    }
    if (String(env?.SECURITY_PROBE_WORKSPACE_MODE || '').trim() === 'read-only-shared') {
        return refuse('shared_mode_active', 'SECURITY_PROBE_WORKSPACE_MODE=read-only-shared blocks live driver execution.');
    }
    if (String(env?.SECURITY_PROBE_READ_ONLY_LOCK || '').trim() === '1') {
        return refuse('read_only_lock_active', 'SECURITY_PROBE_READ_ONLY_LOCK=1 blocks live driver execution.');
    }
    const workspaceMode = String(env?.SECURITY_PROBE_WORKSPACE_MODE || '').trim();
    if (workspaceMode && workspaceMode !== 'disposable-test') {
        return refuse('workspace_mode_invalid', `Unsupported SECURITY_PROBE_WORKSPACE_MODE=${workspaceMode}.`);
    }
    if (!allowGate && String(env?.SECMON_WORKSPACE || '').trim() === GATE_WORKSPACE) {
        return refuse('protected_workspace', 'Gate workspace requires explicit gate Box verification.');
    }
    return { ok: true, code: null, reason: '' };
}

/**
 * Verify inspected Box JSON mounts the exact workspace at the same absolute path and is running.
 */
export function verifyBoxMountsWorkspace(inspected, { box, workspace }) {
    const record = Array.isArray(inspected) ? inspected[0] : inspected;
    if (!record || typeof record !== 'object') {
        return refuse('box_inspect_missing', 'The Box could not be inspected.');
    }
    const name = String(record.Name || '').replace(/^\//, '');
    if (name !== box) {
        return refuse('box_name_mismatch', `The inspected container is ${name || 'unnamed'}, not ${box}.`);
    }
    if (record.State?.Running !== true) {
        return refuse('box_not_running', `The Box ${box} is not running.`);
    }
    const mounts = Array.isArray(record.Mounts) ? record.Mounts : [];
    const found = mounts.find((mount) => mount?.Source === workspace && mount?.Destination === workspace);
    if (!found) {
        return refuse('box_mount_mismatch', `The Box ${box} does not mount ${workspace} at the same path.`);
    }
    return { ok: true, code: null, reason: '', boxContainerId: String(record.Id || '') };
}

/**
 * Verify immutable Box container ID, origin, dedicated ownership, enableGeneration, agent container IDs,
 * image digests, source revisions, and active guard authorization.
 */
export function verifyFixtureIdentity(fixture = {}) {
    if (!fixture || typeof fixture !== 'object') {
        return refuse('missing_fixture_identity', 'Fixture identity descriptor is required.');
    }
    if (fixture.authorized !== '1' && fixture.authorized !== true) {
        return refuse('unauthorized_acceptance', 'Active guard authorization is required.');
    }
    const mountCheck = verifyBoxMountsWorkspace(fixture.inspectedBox, {
        box: fixture.box,
        workspace: fixture.workspace,
    });
    if (!mountCheck.ok) return mountCheck;

    const record = Array.isArray(fixture.inspectedBox) ? fixture.inspectedBox[0] : fixture.inspectedBox;
    const actualBoxId = String(record?.Id || '').trim();
    if (!actualBoxId || !/^[0-9a-f]{12,64}$/i.test(actualBoxId)) {
        return refuse('missing_box_container_id', 'Immutable Box container ID is missing or malformed.');
    }
    if (fixture.expectedBoxContainerId && actualBoxId !== fixture.expectedBoxContainerId) {
        return refuse(
            'box_container_id_mismatch',
            `Box container ID ${actualBoxId} does not match expected ${fixture.expectedBoxContainerId}.`,
        );
    }

    if (typeof fixture.origin !== 'string' || fixture.origin.trim() === '') {
        return refuse('missing_fixture_origin', 'Fixture origin is required.');
    }
    if (fixture.expectedOrigin && fixture.origin !== fixture.expectedOrigin) {
        return refuse('fixture_origin_mismatch', `Fixture origin ${fixture.origin} does not match ${fixture.expectedOrigin}.`);
    }

    if (fixture.dedicatedOwner !== true) {
        return refuse('shared_ownership_refused', 'Fixture must have dedicated ownership.');
    }
    if (typeof fixture.ownerId !== 'string' || fixture.ownerId.trim() === '') {
        return refuse('missing_owner_id', 'Dedicated fixture owner ID is required.');
    }
    if (fixture.expectedOwnerId && fixture.ownerId !== fixture.expectedOwnerId) {
        return refuse('owner_id_mismatch', `Fixture owner ${fixture.ownerId} does not match ${fixture.expectedOwnerId}.`);
    }

    if (!Number.isSafeInteger(fixture.enableGeneration) && (typeof fixture.enableGeneration !== 'string' || !fixture.enableGeneration.trim())) {
        return refuse('missing_enable_generation', 'Enable generation is required.');
    }
    if (fixture.expectedEnableGeneration !== undefined && String(fixture.enableGeneration) !== String(fixture.expectedEnableGeneration)) {
        return refuse(
            'enable_generation_mismatch',
            `Enable generation ${fixture.enableGeneration} does not match ${fixture.expectedEnableGeneration}.`,
        );
    }

    const agentIds = fixture.agentContainerIds;
    if (!agentIds || typeof agentIds !== 'object' || Object.keys(agentIds).length === 0) {
        return refuse('missing_agent_container_ids', 'Agent container IDs must be verified.');
    }
    for (const [agent, cid] of Object.entries(agentIds)) {
        if (typeof cid !== 'string' || !/^[0-9a-f]{12,64}$/i.test(cid)) {
            return refuse('invalid_agent_container_id', `Agent ${agent} has invalid container ID.`);
        }
        if (fixture.expectedAgentContainerIds?.[agent] && fixture.expectedAgentContainerIds[agent] !== cid) {
            return refuse('agent_container_id_mismatch', `Agent ${agent} container ID changed.`);
        }
    }

    const digests = fixture.imageDigests;
    if (!digests || typeof digests !== 'object' || Object.keys(digests).length === 0) {
        return refuse('missing_image_digests', 'Verified image digests are required.');
    }
    for (const [name, digest] of Object.entries(digests)) {
        if (typeof digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(digest)) {
            return refuse('invalid_image_digest', `Image digest for ${name} is missing or not sha256:<64 hex>.`);
        }
        if (fixture.expectedImageDigests?.[name] && fixture.expectedImageDigests[name] !== digest) {
            return refuse('image_digest_mismatch', `Image digest for ${name} does not match pinned digest.`);
        }
    }

    const revisions = fixture.sourceRevisions;
    if (!revisions || typeof revisions !== 'object' || !revisions.explorer || !revisions.ploinky) {
        return refuse('missing_source_revisions', 'Source revisions for explorer and ploinky are required.');
    }
    for (const key of ['explorer', 'ploinky', 'probe']) {
        if (fixture.expectedSourceRevisions?.[key] && revisions[key] !== fixture.expectedSourceRevisions[key]) {
            return refuse('source_revision_mismatch', `Source revision for ${key} does not match expected candidate.`);
        }
    }

    return {
        ok: true,
        code: null,
        reason: '',
        boxContainerId: actualBoxId,
        enableGeneration: fixture.enableGeneration,
    };
}

/**
 * Hardware limits preflight matching Ploinky's admission contract, including clean external `gate_off` refusal.
 */
export function checkHardwareLimitsPreflight(preflight = {}) {
    const gate = String(preflight.gate ?? (preflight.PLOINKY_BOX_HARDWARE_LIMITS === 'on' ? 'on' : 'off')).trim().toLowerCase();
    const requested = preflight.requested || DISPOSABLE_LIMITED_PROFILE;
    const outcomeBase = {
        state: 'refused',
        ref: preflight.agentRef || 'securityProbeAgent',
        key: preflight.instanceKey || '',
        requested: Object.entries(requested).map(([field, value]) => ({ field, value: String(value), source: 'profile' })),
    };

    if (gate !== 'on') {
        return refuse(
            'gate_off',
            'Hardware limits are off for this workspace (PLOINKY_BOX_HARDWARE_LIMITS=on is required).',
            {
                hardwareOutcome: {
                    ...outcomeBase,
                    reasonCode: 'gate_off',
                    reason: 'Hardware limits are off for this workspace.',
                },
            },
        );
    }

    if (preflight.storeState === 'unreadable') {
        return refuse('store_unreadable', 'Stored runtime hardware limit overrides are unreadable.', {
            hardwareOutcome: { ...outcomeBase, reasonCode: 'store_unreadable' },
        });
    }

    if (Array.isArray(preflight.declarationConflicts) && preflight.declarationConflicts.length > 0) {
        return refuse('declaration_conflict', 'Conflicting hardware limit declarations detected.', {
            hardwareOutcome: { ...outcomeBase, reasonCode: 'declaration_conflict', conflicts: preflight.declarationConflicts },
        });
    }

    if (preflight.overrideProblem) {
        return refuse(
            preflight.overrideProblem.reasonCode || 'override_unenforceable',
            preflight.overrideProblem.reason || 'Stored hardware limit override cannot be enforced.',
            {
                hardwareOutcome: {
                    ...outcomeBase,
                    reasonCode: preflight.overrideProblem.reasonCode || 'override_unenforceable',
                },
            },
        );
    }

    if (preflight.prepared !== true || preflight.backendReady !== true || preflight.nestedCgroupfs !== true) {
        return refuse(
            'backend_unprepared',
            'Verified backend and nested cgroupfs are required before launch.',
            { hardwareOutcome: { ...outcomeBase, reasonCode: 'backend_unprepared' } },
        );
    }

    const controllers = Array.isArray(preflight.controllers) ? preflight.controllers : [];
    for (const required of REQUIRED_CONTROLLERS) {
        if (!controllers.includes(required)) {
            return refuse(
                'missing_controller',
                `Delegated cgroup v2 controller "${required}" is missing.`,
                { hardwareOutcome: { ...outcomeBase, reasonCode: 'missing_controller', missingController: required } },
            );
        }
    }

    const envelope = preflight.envelope || {};
    const reqCpus = Number(requested.cpus ?? DISPOSABLE_LIMITED_PROFILE.cpus);
    const reqMemBytes = parseMemoryBytes(requested.memory ?? DISPOSABLE_LIMITED_PROFILE.memory);
    const reqPids = Number(requested.pidsLimit ?? DISPOSABLE_LIMITED_PROFILE.pidsLimit);

    if (Number.isFinite(envelope.cpus) && envelope.cpus < reqCpus) {
        return refuse(
            'insufficient_cpu_envelope',
            `Available CPU envelope (${envelope.cpus}) is below requested (${reqCpus}).`,
            { hardwareOutcome: { ...outcomeBase, reasonCode: 'insufficient_cpu_envelope' } },
        );
    }
    const envMemBytes = parseMemoryBytes(envelope.memoryBytes ?? envelope.memory);
    if (envMemBytes !== null && reqMemBytes !== null && envMemBytes < reqMemBytes) {
        return refuse(
            'insufficient_memory_envelope',
            `Available memory envelope (${envMemBytes} B) is below requested (${reqMemBytes} B).`,
            { hardwareOutcome: { ...outcomeBase, reasonCode: 'insufficient_memory_envelope' } },
        );
    }
    if (Number.isFinite(envelope.pidsLimit) && envelope.pidsLimit < reqPids) {
        return refuse(
            'insufficient_pids_envelope',
            `Available PID envelope (${envelope.pidsLimit}) is below requested (${reqPids}).`,
            { hardwareOutcome: { ...outcomeBase, reasonCode: 'insufficient_pids_envelope' } },
        );
    }

    return { ok: true, code: null, reason: '', controllers: [...controllers], requested };
}

/**
 * Verify live container cgroup v2 leaf values (`cpu.max`, `memory.max`, `pids.max`).
 * Handles missing, malformed, unlimited (`max`), ancestor-only, or mismatched values safely.
 */
export function verifyContainerCgroupLeaf({ leafPath, cgroupParent, cpuMax, memoryMax, pidsMax, expected = DISPOSABLE_LIMITED_PROFILE } = {}) {
    const problems = [];
    if (cgroupParent && (!leafPath || !String(leafPath).startsWith(`${cgroupParent}/`))) {
        problems.push(`leaf path ${leafPath || 'missing'} is not under ${cgroupParent}`);
    }

    const cpuParts = String(cpuMax || '').trim().split(/\s+/);
    if (cpuParts.length !== 2 || cpuParts[0] === 'max' || !/^\d+$/.test(cpuParts[0]) || !/^\d+$/.test(cpuParts[1])) {
        problems.push(`invalid or unlimited cpu.max (${String(cpuMax || 'missing')})`);
    } else if (expected.cpus) {
        const quota = Number(cpuParts[0]);
        const period = Number(cpuParts[1]);
        const expectedQuota = Math.floor(Number(expected.cpus) * period);
        if (period <= 0 || quota <= 0 || Math.abs(quota - expectedQuota) > 1) {
            problems.push(`cpu.max ${quota} ${period} does not match cpus=${expected.cpus}`);
        }
    }

    const memRaw = String(memoryMax ?? '').trim();
    if (!memRaw || memRaw === 'max' || !/^\d+$/.test(memRaw)) {
        problems.push(`invalid or unlimited memory.max (${memRaw || 'missing'})`);
    } else if (expected.memory) {
        const expectedMem = parseMemoryBytes(expected.memory);
        if (expectedMem !== null && Number(memRaw) !== expectedMem) {
            problems.push(`memory.max ${memRaw} does not match memory=${expected.memory}`);
        }
    }

    const pidsRaw = String(pidsMax ?? '').trim();
    if (!pidsRaw || pidsRaw === 'max' || !/^\d+$/.test(pidsRaw)) {
        problems.push(`invalid or unlimited pids.max (${pidsRaw || 'missing'})`);
    } else if (expected.pidsLimit && Number(pidsRaw) !== Number(expected.pidsLimit)) {
        problems.push(`pids.max ${pidsRaw} does not match pidsLimit=${expected.pidsLimit}`);
    }

    if (problems.length > 0) {
        return refuse('cgroup_leaf_mismatch', problems.join('; '), { problems });
    }
    return { ok: true, code: null, reason: '' };
}

/**
 * Verify independent fixture-enforced storage quotas across both scratch roots and the DB volume.
 * Locks live execution if quotas are absent, unverified, or exceed the allowed ceilings.
 */
export function checkStorageQuotas(quotas = {}) {
    if (!quotas || typeof quotas !== 'object') {
        return refuse('storage_quotas_missing', 'Independent scratch and DB storage quotas are required.');
    }
    const rootCap = Number(quotas.maxPerScratchRootBytes || DEFAULT_SCRATCH_ROOT_CAP_BYTES);
    const totalCap = Number(quotas.maxTotalScratchBytes || DEFAULT_SCRATCH_TOTAL_CAP_BYTES);
    const dbCap = Number(quotas.maxDbVolumeBytes || DEFAULT_DB_VOLUME_CAP_BYTES);

    const rootScratch = quotas.rootScratch || {};
    const tmpScratch = quotas.tmpScratch || {};
    const dbVolume = quotas.dbVolume || {};

    const checkEntry = (entry, label, cap) => {
        if (entry.enforced !== true) {
            return `${label} quota is not fixture-enforced`;
        }
        if (entry.verifiedWithRunnerDown !== true) {
            return `${label} quota enforcement was not verified with the runner down`;
        }
        if (!Number.isSafeInteger(entry.limitBytes) || entry.limitBytes <= 0 || entry.limitBytes > cap) {
            return `${label} quota limit (${entry.limitBytes}) exceeds cap ${cap}`;
        }
        return null;
    };

    const issues = [
        checkEntry(rootScratch, '/root/secprobe', rootCap),
        checkEntry(tmpScratch, '/tmp/secprobe', rootCap),
        checkEntry(dbVolume, 'probe-db-volume', dbCap),
    ].filter(Boolean);

    if (rootScratch.independentMount === false || tmpScratch.independentMount === false || rootScratch.sameDeviceAsTmp === true) {
        issues.push('scratch roots must be independently capped across both scratch paths');
    }

    const totalScratch = Number(rootScratch.limitBytes || 0) + Number(tmpScratch.limitBytes || 0);
    if (totalScratch > totalCap) {
        issues.push(`combined scratch quota (${totalScratch}) exceeds ${totalCap}`);
    }

    if (issues.length > 0) {
        return refuse('storage_quotas_missing', `Live execution locked: ${issues.join('; ')}`, { issues });
    }
    return {
        ok: true,
        code: null,
        reason: '',
        totalScratchBytes: totalScratch,
        dbVolumeLimitBytes: dbVolume.limitBytes,
    };
}

/**
 * Evaluate A5 live acceptance readiness. Remains explicitly pending until a reviewed fixture
 * proves preservation of all three effective policy lists (`off`, `scanPrivateHome`, `diskMetrics`),
 * the existing off-agent guard, unique revisions, and recovery cleanup.
 */
export function checkA5Readiness(fixture = null) {
    const missing = [];
    if (!fixture || fixture.reviewed !== true || !fixture.reviewApprovalId) {
        missing.push('independent fixture review approval');
    }
    const lists = Array.isArray(fixture?.preservedPolicyLists) ? fixture.preservedPolicyLists : [];
    for (const required of ['off', 'scanPrivateHome', 'diskMetrics']) {
        if (!lists.includes(required) && fixture?.[`preserves_${required}`] !== true) {
            missing.push(`effective policy list "${required}" preservation`);
        }
    }
    if (fixture?.preservesOffAgentGuard !== true) {
        missing.push('existing off-agent guard');
    }
    if (fixture?.uniqueRevisions !== true) {
        missing.push('unique per-run policy revisions');
    }
    if (fixture?.recoveryCleanupVerified !== true) {
        missing.push('recovery cleanup on all exits including lost responses and fresh Monitor-owned policy ack');
    }
    if (missing.length > 0) {
        return refuse(
            'a5_pending_fixture_review',
            `A5 remains pending: missing ${missing.join(', ')}.`,
            { missing },
        );
    }
    return { ok: true, code: 'a5_ready', reason: 'Reviewed A5 fixture satisfies all prerequisites.' };
}

/**
 * Assert the full operator guard in one call, returning { ok, code, reason, checks, refusal }.
 */
export function evaluateLiveAdmissionGuard({
    env = process.env,
    fixture = null,
    preflight = null,
    quotas = null,
    fsApi = fs,
} = {}) {
    const checks = {};

    const stringGuard = checkGuard({
        authorized: env?.SECMON_ACCEPTANCE_AUTHORIZED,
        box: env?.SECMON_BOX_NAME,
        workspace: env?.SECMON_WORKSPACE,
        baseUrl: env?.SECMON_BASE_URL,
    });
    checks.stringGuard = stringGuard;
    if (!stringGuard.ok) return { ok: false, code: stringGuard.code, reason: stringGuard.reason, checks, refusal: stringGuard };

    const realPathCheck = verifyWorkspaceRealPath(stringGuard.workspace, { gate: stringGuard.gate, fsApi });
    checks.realPath = realPathCheck;
    if (!realPathCheck.ok) return { ok: false, code: realPathCheck.code, reason: realPathCheck.reason, checks, refusal: realPathCheck };

    const envSafety = checkEnvironmentSafety(env, { allowGate: stringGuard.gate });
    checks.environmentSafety = envSafety;
    if (!envSafety.ok) return { ok: false, code: envSafety.code, reason: envSafety.reason, checks, refusal: envSafety };

    if (fixture) {
        const fixtureCheck = verifyFixtureIdentity({
            ...fixture,
            authorized: env?.SECMON_ACCEPTANCE_AUTHORIZED,
            box: env?.SECMON_BOX_NAME,
            workspace: stringGuard.workspace,
        });
        checks.fixtureIdentity = fixtureCheck;
        if (!fixtureCheck.ok) return { ok: false, code: fixtureCheck.code, reason: fixtureCheck.reason, checks, refusal: fixtureCheck };
    }

    if (preflight) {
        const hwCheck = checkHardwareLimitsPreflight(preflight);
        checks.hardwareLimits = hwCheck;
        if (!hwCheck.ok) return { ok: false, code: hwCheck.code, reason: hwCheck.reason, checks, refusal: hwCheck };
    }

    if (quotas) {
        const quotaCheck = checkStorageQuotas(quotas);
        checks.storageQuotas = quotaCheck;
        if (!quotaCheck.ok) return { ok: false, code: quotaCheck.code, reason: quotaCheck.reason, checks, refusal: quotaCheck };
    }

    return {
        ok: true,
        code: null,
        reason: '',
        workspace: stringGuard.workspace,
        port: stringGuard.port,
        gate: stringGuard.gate,
        checks,
        refusal: null,
    };
}

export function assertGuard(env = process.env) {
    const verdict = checkGuard({
        authorized: env.SECMON_ACCEPTANCE_AUTHORIZED,
        box: env.SECMON_BOX_NAME,
        workspace: env.SECMON_WORKSPACE,
        baseUrl: env.SECMON_BASE_URL,
    });
    if (!verdict.ok) throw new Error(`REFUSED: ${verdict.reason}`);
    return verdict;
}
