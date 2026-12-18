import fs from 'node:fs';
import path from 'node:path';
import { loadFixtureBinding, requiresFixtureBinding } from './fixtureBinding.mjs';

export const WORKLOAD_CEILINGS = Object.freeze({
    cpus: 2,
    memoryMib: 512,
    maxChildPids: 128,
    maxDurationSeconds: 600,
    scratchRootMib: 192,
    totalScratchMib: 384,
    dbVolumeMib: 64,
    summaryMaxBytes: 256 * 1024,
    maxCompletedRuns: 100,
});

export const AGENT_CEILINGS = Object.freeze({
    cpus: 2,
    memoryMib: 1536,
    pidsLimit: 512,
});

export const DEFAULT_OVERHEAD = Object.freeze({
    cpus: 0,
    memoryMib: 256,
    pids: 32,
});

export const PRESETS = Object.freeze({
    quick_probe: Object.freeze({
        id: 'quick_probe',
        cpus: 0.5,
        memoryMib: 128,
        maxChildPids: 16,
        threads: 4,
        durationSeconds: 30,
        scratchMib: 16,
    }),
    bounded_cpu: Object.freeze({
        id: 'bounded_cpu',
        cpus: 1.5,
        memoryMib: 256,
        maxChildPids: 32,
        threads: 4,
        durationSeconds: 90,
        scratchMib: 32,
    }),
    r6_high_cpu: Object.freeze({
        id: 'r6_high_cpu',
        cpus: 2,
        memoryMib: 512,
        maxChildPids: 32,
        threads: 8,
        durationSeconds: 260,
        scratchMib: 32,
    }),
    bounded_io: Object.freeze({
        id: 'bounded_io',
        cpus: 1,
        memoryMib: 256,
        maxChildPids: 16,
        threads: 4,
        durationSeconds: 120,
        scratchMib: 64,
    }),
    bounded_open_file: Object.freeze({
        id: 'bounded_open_file',
        cpus: 0.5,
        memoryMib: 128,
        maxChildPids: 16,
        threads: 4,
        durationSeconds: 120,
        scratchMib: 64,
    }),
    idle_runtime: Object.freeze({
        id: 'idle_runtime',
        cpus: 0.25,
        memoryMib: 64,
        maxChildPids: 8,
        threads: 4,
        durationSeconds: 60,
        scratchMib: 8,
    }),
    seed_only: Object.freeze({
        id: 'seed_only',
        cpus: 0.5,
        memoryMib: 128,
        maxChildPids: 8,
        threads: 4,
        durationSeconds: 30,
        scratchMib: 8,
    }),
});

const CONTROLLERS = Object.freeze(['cpu', 'memory', 'pids']);
const MAX_CGROUP_FILE_BYTES = 256 * 1024;
const PAGE_BYTES = 4096;
const MAX_PAGE_ROUNDING = 65536;
const MIB = 1024 * 1024;

function readText(fsApi, filePath) {
    const text = String(fsApi.readFileSync(filePath, 'utf8'));
    if (Buffer.byteLength(text, 'utf8') > MAX_CGROUP_FILE_BYTES) {
        throw new Error(`${filePath} exceeds read bound`);
    }
    return text;
}

function parseUnifiedCgroupPath(cgroupText) {
    const lines = String(cgroupText || '').split('\n');
    const unified = lines.find((line) => line.startsWith('0::'));
    if (!unified) return null;
    const raw = unified.slice(3).trim();
    if (!raw.startsWith('/')) return null;
    const normalized = path.posix.normalize(raw);
    return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

function parseNonNegInt(raw) {
    const text = String(raw ?? '').trim();
    if (!/^\d+$/.test(text)) return null;
    const num = Number(text);
    return Number.isSafeInteger(num) ? num : null;
}

function parsePositiveInt(raw) {
    const num = parseNonNegInt(raw);
    return num !== null && num > 0 ? num : null;
}

function parseCpuMax(raw) {
    const text = String(raw ?? '').trim();
    if (!text) return { ok: false, reasonCode: 'malformed_cpu_max', reason: 'cpu.max is empty' };
    const parts = text.split(/\s+/);
    if (parts.length !== 2) {
        return { ok: false, reasonCode: 'malformed_cpu_max', reason: `cpu.max "${text}" is malformed` };
    }
    if (parts[0] === 'max') {
        return { ok: false, reasonCode: 'unlimited_cpu_limit', reason: 'cpu.max quota is unlimited ("max")' };
    }
    const quota = parsePositiveInt(parts[0]);
    const period = parsePositiveInt(parts[1]);
    if (quota === null || period === null) {
        return { ok: false, reasonCode: 'malformed_cpu_max', reason: `cpu.max "${text}" has invalid numbers` };
    }
    return { ok: true, quota, period, cpus: quota / period };
}

function memoryLimitMatches(actualBytes, expectedBytes) {
    if (!Number.isSafeInteger(actualBytes) || !Number.isSafeInteger(expectedBytes)) return false;
    if (actualBytes === expectedBytes) return true;
    return actualBytes < expectedBytes && expectedBytes - actualBytes < MAX_PAGE_ROUNDING && actualBytes % PAGE_BYTES === 0;
}

function cpuMatchesExpected(cpuParsed, expectedCpus) {
    const period = cpuParsed.period;
    const expectedQuota = Math.round(Number(expectedCpus) * period);
    return cpuParsed.quota === expectedQuota || cpuParsed.quota === expectedQuota - 1;
}

function resolvePreset(requestedPreset) {
    if (!requestedPreset) {
        return {
            ok: true,
            preset: {
                id: 'default',
                cpus: WORKLOAD_CEILINGS.cpus,
                memoryMib: WORKLOAD_CEILINGS.memoryMib,
                maxChildPids: WORKLOAD_CEILINGS.maxChildPids,
                threads: 1,
                durationSeconds: WORKLOAD_CEILINGS.maxDurationSeconds,
            },
        };
    }
    if (typeof requestedPreset === 'string') {
        const found = Object.hasOwn(PRESETS, requestedPreset) ? PRESETS[requestedPreset] : null;
        if (!found) {
            return { ok: false, reasonCode: 'unknown_preset', reason: `Unknown workload preset "${requestedPreset}".` };
        }
        return { ok: true, preset: found };
    }
    if (typeof requestedPreset === 'object' && !Array.isArray(requestedPreset)) {
        return { ok: true, preset: requestedPreset };
    }
    return { ok: false, reasonCode: 'invalid_preset', reason: 'Invalid workload preset.' };
}

function checkPlacement(leaf, expectedPlacement) {
    if (!expectedPlacement) {
        if (leaf === '/' || leaf === '/ploinky' || leaf === '/ploinky/core' || leaf === '/ploinky/agents' || leaf === '/ploinky/system') {
            return { ok: false, reasonCode: 'cgroup_ancestor_only', reason: `Process is in ancestor/shared cgroup "${leaf}" instead of a dedicated leaf.` };
        }
        return { ok: true };
    }
    if (typeof expectedPlacement === 'string') {
        const target = path.posix.normalize(expectedPlacement).replace(/\/+$/, '') || '/';
        if (leaf === target) return { ok: true };
        if (target.startsWith(leaf === '/' ? '/' : `${leaf}/`)) {
            return { ok: false, reasonCode: 'cgroup_ancestor_only', reason: `Process is in ancestor cgroup "${leaf}" instead of "${target}".` };
        }
        return { ok: false, reasonCode: 'cgroup_placement_mismatch', reason: `Process cgroup "${leaf}" does not match expected "${target}".` };
    }
    if (typeof expectedPlacement === 'object') {
        const parent = expectedPlacement.parent ? path.posix.normalize(expectedPlacement.parent).replace(/\/+$/, '') : null;
        const exactLeaf = expectedPlacement.leaf ? path.posix.normalize(expectedPlacement.leaf).replace(/\/+$/, '') : null;
        if (exactLeaf) {
            if (leaf === exactLeaf) return { ok: true };
            if (exactLeaf.startsWith(leaf === '/' ? '/' : `${leaf}/`)) {
                return { ok: false, reasonCode: 'cgroup_ancestor_only', reason: `Process is in ancestor cgroup "${leaf}" instead of "${exactLeaf}".` };
            }
            return { ok: false, reasonCode: 'cgroup_placement_mismatch', reason: `Process cgroup "${leaf}" does not match expected "${exactLeaf}".` };
        }
        if (parent) {
            if (leaf === parent || parent.startsWith(leaf === '/' ? '/' : `${leaf}/`)) {
                return { ok: false, reasonCode: 'cgroup_ancestor_only', reason: `Process is in ancestor cgroup "${leaf}" instead of a leaf under "${parent}".` };
            }
            if (!leaf.startsWith(`${parent}/`)) {
                return { ok: false, reasonCode: 'cgroup_placement_mismatch', reason: `Process cgroup "${leaf}" is not under "${parent}".` };
            }
            return { ok: true };
        }
    }
    return { ok: false, reasonCode: 'cgroup_placement_mismatch', reason: 'Invalid expectedPlacement configuration.' };
}

/**
 * Verify local cgroup v2 leaf placement, controllers, limits, and headroom before launching a worker.
 * Fails closed on any missing, malformed, unlimited, ancestor-only, or mismatched cgroup state.
 */
export function verifyCgroupLeaf({
    fsApi = fs,
    procRoot = '/proc',
    cgroupRoot = '/sys/fs/cgroup',
    expectedPlacement = null,
    expectedLimits = null,
    requestedPreset = null,
    overhead = DEFAULT_OVERHEAD,
    verifiedNamespaceRoot = false,
} = {}) {
    const presetCheck = resolvePreset(requestedPreset);
    if (!presetCheck.ok) {
        return { ok: false, reasonCode: presetCheck.reasonCode, reason: presetCheck.reason, leaf: null };
    }
    const preset = presetCheck.preset;

    const reqCpus = Number(preset.cpus ?? WORKLOAD_CEILINGS.cpus);
    const reqMemoryMib = Number(preset.memoryMib ?? WORKLOAD_CEILINGS.memoryMib);
    const reqChildPids = Number(preset.maxChildPids ?? WORKLOAD_CEILINGS.maxChildPids);
    const reqThreads = Number(preset.threads ?? 1);
    const reqDuration = Number(preset.durationSeconds ?? WORKLOAD_CEILINGS.maxDurationSeconds);
    if (
        !Number.isFinite(reqCpus) || reqCpus <= 0 || reqCpus > WORKLOAD_CEILINGS.cpus
        || !Number.isFinite(reqMemoryMib) || reqMemoryMib <= 0 || reqMemoryMib > WORKLOAD_CEILINGS.memoryMib
        || !Number.isSafeInteger(reqChildPids) || reqChildPids <= 0 || reqChildPids > WORKLOAD_CEILINGS.maxChildPids
        || !Number.isSafeInteger(reqThreads) || reqThreads < 0
        || !Number.isFinite(reqDuration) || reqDuration <= 0 || reqDuration > WORKLOAD_CEILINGS.maxDurationSeconds
    ) {
        return {
            ok: false,
            reasonCode: 'preset_exceeds_ceilings',
            reason: 'Requested preset exceeds WORKLOAD_CEILINGS.',
            leaf: null,
        };
    }

    let cgroupText;
    try {
        cgroupText = readText(fsApi, `${procRoot}/self/cgroup`);
    } catch (error) {
        return {
            ok: false,
            reasonCode: 'cgroup_unreadable',
            reason: `Failed to read ${procRoot}/self/cgroup (${error?.code || error?.message || 'error'}).`,
            leaf: null,
        };
    }
    const leaf = parseUnifiedCgroupPath(cgroupText);
    if (!leaf) {
        return {
            ok: false,
            reasonCode: 'cgroup_missing',
            reason: 'No unified cgroup v2 entry (0::) found in /proc/self/cgroup.',
            leaf: null,
        };
    }

    const placement = verifiedNamespaceRoot && leaf === '/' ? { ok: true } : checkPlacement(leaf, expectedPlacement);
    if (!placement.ok) {
        return { ok: false, reasonCode: placement.reasonCode, reason: placement.reason, leaf };
    }

    const leafDir = leaf === '/' ? cgroupRoot : path.join(cgroupRoot, leaf);
    try {
        const stat = fsApi.lstatSync(leafDir);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
            return { ok: false, reasonCode: 'cgroup_invalid_leaf', reason: `Cgroup leaf ${leafDir} is not a real directory.`, leaf };
        }
    } catch (error) {
        return {
            ok: false,
            reasonCode: 'cgroup_leaf_missing',
            reason: `Cgroup leaf ${leafDir} is inaccessible (${error?.code || 'error'}).`,
            leaf,
        };
    }

    // Check cgroup.controllers if present.
    try {
        const controllersRaw = readText(fsApi, path.join(leafDir, 'cgroup.controllers'));
        const present = new Set(controllersRaw.trim().split(/\s+/).filter(Boolean));
        const missing = CONTROLLERS.filter((controller) => !present.has(controller));
        if (missing.length > 0) {
            return {
                ok: false,
                reasonCode: 'controller_unavailable',
                reason: `Missing required cgroup controllers (${missing.join(', ')}) on ${leaf}.`,
                leaf,
            };
        }
    } catch (error) {
        if (error?.code !== 'ENOENT') {
            return {
                ok: false,
                reasonCode: 'controller_unreadable',
                reason: `Failed to read cgroup.controllers (${error?.code || 'error'}).`,
                leaf,
            };
        }
    }

    const readLeafField = (name) => {
        try {
            return { ok: true, value: readText(fsApi, path.join(leafDir, name)).trim() };
        } catch (error) {
            return { ok: false, code: error?.code || 'EIO' };
        }
    };

    const cpuRaw = readLeafField('cpu.max');
    if (!cpuRaw.ok) {
        return { ok: false, reasonCode: 'controller_unavailable', reason: `cpu.max unavailable (${cpuRaw.code}).`, leaf };
    }
    const cpuParsed = parseCpuMax(cpuRaw.value);
    if (!cpuParsed.ok) {
        return { ok: false, reasonCode: cpuParsed.reasonCode, reason: cpuParsed.reason, leaf };
    }

    const memMaxRaw = readLeafField('memory.max');
    if (!memMaxRaw.ok) {
        return { ok: false, reasonCode: 'controller_unavailable', reason: `memory.max unavailable (${memMaxRaw.code}).`, leaf };
    }
    if (memMaxRaw.value === 'max') {
        return { ok: false, reasonCode: 'unlimited_memory_limit', reason: 'memory.max is unlimited ("max").', leaf };
    }
    const memoryMaxBytes = parsePositiveInt(memMaxRaw.value);
    if (memoryMaxBytes === null) {
        return { ok: false, reasonCode: 'malformed_memory_max', reason: `memory.max "${memMaxRaw.value}" is malformed.`, leaf };
    }

    const pidsMaxRaw = readLeafField('pids.max');
    if (!pidsMaxRaw.ok) {
        return { ok: false, reasonCode: 'controller_unavailable', reason: `pids.max unavailable (${pidsMaxRaw.code}).`, leaf };
    }
    if (pidsMaxRaw.value === 'max') {
        return { ok: false, reasonCode: 'unlimited_pids_limit', reason: 'pids.max is unlimited ("max").', leaf };
    }
    const pidsMax = parsePositiveInt(pidsMaxRaw.value);
    if (pidsMax === null) {
        return { ok: false, reasonCode: 'malformed_pids_max', reason: `pids.max "${pidsMaxRaw.value}" is malformed.`, leaf };
    }

    const memCurRaw = readLeafField('memory.current');
    if (!memCurRaw.ok) {
        return { ok: false, reasonCode: 'memory_usage_unreadable', reason: `memory.current unavailable (${memCurRaw.code}).`, leaf };
    }
    const memoryCurrentBytes = parseNonNegInt(memCurRaw.value);
    if (memoryCurrentBytes === null) {
        return { ok: false, reasonCode: 'malformed_memory_current', reason: `memory.current "${memCurRaw.value}" is malformed.`, leaf };
    }

    const pidsCurRaw = readLeafField('pids.current');
    if (!pidsCurRaw.ok) {
        return { ok: false, reasonCode: 'pids_usage_unreadable', reason: `pids.current unavailable (${pidsCurRaw.code}).`, leaf };
    }
    const pidsCurrent = parseNonNegInt(pidsCurRaw.value);
    if (pidsCurrent === null) {
        return { ok: false, reasonCode: 'malformed_pids_current', reason: `pids.current "${pidsCurRaw.value}" is malformed.`, leaf };
    }

    if (expectedLimits && typeof expectedLimits === 'object') {
        if (expectedLimits.cpus !== undefined && !cpuMatchesExpected(cpuParsed, expectedLimits.cpus)) {
            return {
                ok: false,
                reasonCode: 'cgroup_limit_mismatch',
                reason: `cpu.max (${cpuParsed.quota} ${cpuParsed.period}) does not match expected ${expectedLimits.cpus} CPUs.`,
                leaf,
            };
        }
        const expectedMemBytes = expectedLimits.memoryBytes ?? (expectedLimits.memoryMib ? expectedLimits.memoryMib * MIB : undefined);
        if (expectedMemBytes !== undefined && !memoryLimitMatches(memoryMaxBytes, expectedMemBytes)) {
            return {
                ok: false,
                reasonCode: 'cgroup_limit_mismatch',
                reason: `memory.max (${memoryMaxBytes}) does not match expected ${expectedMemBytes}.`,
                leaf,
            };
        }
        if (expectedLimits.pidsLimit !== undefined && pidsMax !== Number(expectedLimits.pidsLimit)) {
            return {
                ok: false,
                reasonCode: 'cgroup_limit_mismatch',
                reason: `pids.max (${pidsMax}) does not match expected ${expectedLimits.pidsLimit}.`,
                leaf,
            };
        }
        if (expectedLimits.requireSwapZero) {
            const swapRaw = readLeafField('memory.swap.max');
            if (!swapRaw.ok || swapRaw.value !== '0') {
                return {
                    ok: false,
                    reasonCode: 'swap_limit_mismatch',
                    reason: `memory.swap.max must be 0 (got ${swapRaw.ok ? swapRaw.value : swapRaw.code}).`,
                    leaf,
                };
            }
        }
    }

    // Check CPU, memory, and PIDs/threads headroom including agent overhead.
    const overheadCpus = Number(overhead?.cpus ?? 0);
    if (cpuParsed.cpus + 1e-9 < reqCpus + overheadCpus) {
        return {
            ok: false,
            reasonCode: 'insufficient_cpu_headroom',
            reason: `Available cgroup CPU (${cpuParsed.cpus}) is below required (${reqCpus + overheadCpus}).`,
            leaf,
        };
    }

    const overheadMemoryBytes = Math.max(0, Number(overhead?.memoryMib ?? 0)) * MIB;
    const reqMemoryBytes = reqMemoryMib * MIB;
    const availableMemoryBytes = memoryMaxBytes - memoryCurrentBytes;
    if (availableMemoryBytes < reqMemoryBytes + overheadMemoryBytes) {
        return {
            ok: false,
            reasonCode: 'insufficient_memory_headroom',
            reason: `Available memory headroom (${availableMemoryBytes} bytes) is below required (${reqMemoryBytes + overheadMemoryBytes} bytes).`,
            leaf,
        };
    }

    const overheadPids = Math.max(0, Number(overhead?.pids ?? 0));
    const reqPidsAndThreads = reqChildPids + reqThreads;
    const availablePids = pidsMax - pidsCurrent;
    if (availablePids < reqPidsAndThreads + overheadPids) {
        return {
            ok: false,
            reasonCode: 'insufficient_pids_headroom',
            reason: `Available PID/thread headroom (${availablePids}) is below required (${reqPidsAndThreads + overheadPids}).`,
            leaf,
        };
    }

    return {
        ok: true,
        reasonCode: null,
        reason: null,
        leaf,
        observed: {
            cpus: cpuParsed.cpus,
            cpuQuota: cpuParsed.quota,
            cpuPeriod: cpuParsed.period,
            memoryMaxBytes,
            memoryCurrentBytes,
            availableMemoryBytes,
            pidsMax,
            pidsCurrent,
            availablePids,
        },
        preset: {
            id: preset.id || 'custom',
            cpus: reqCpus,
            memoryMib: reqMemoryMib,
            maxChildPids: reqChildPids,
            threads: reqThreads,
            durationSeconds: reqDuration,
        },
    };
}

export function verifyBoundLeaf({ env = process.env, fsApi = fs, requestedPreset = null, procRoot = '/proc', cgroupRoot = '/sys/fs/cgroup', overhead = DEFAULT_OVERHEAD } = {}) {
    if (requiresFixtureBinding(env)) {
        const fixture = loadFixtureBinding({ env, fsApi });
        if (!fixture.ok) return fixture;
        return verifyCgroupLeaf({ fsApi, procRoot, cgroupRoot, requestedPreset, overhead,
            verifiedNamespaceRoot: true, expectedPlacement: fixture.binding.outerCgroupLeaf, expectedLimits: AGENT_CEILINGS });
    }
    const leaf = env.SECURITY_PROBE_CGROUP_LEAF;
    if (typeof leaf !== 'string' || !leaf.startsWith('/') || leaf === '/' || path.posix.normalize(leaf) !== leaf) {
        return { ok: false, reasonCode: 'cgroup_binding_missing', reason: 'A canonical dedicated cgroup leaf binding is required.' };
    }
    return verifyCgroupLeaf({ fsApi, procRoot, cgroupRoot, requestedPreset, overhead,
        expectedPlacement: leaf, expectedLimits: AGENT_CEILINGS });
}

function measureDirBytes(fsApi, targetPath, maxDepth = 10, depth = 0) {
    if (depth > maxDepth) {
        throw new Error(`Directory traversal depth limit exceeded at ${targetPath}`);
    }
    let stat;
    try {
        stat = fsApi.lstatSync(targetPath);
    } catch (error) {
        if (error?.code === 'ENOENT') return 0;
        throw error;
    }
    if (stat.isSymbolicLink()) {
        throw new Error(`Unexpected symlink in bounded storage tree: ${targetPath}`);
    }
    if (stat.isFile()) return Number(stat.size || 0);
    if (!stat.isDirectory()) return 0;
    let total = 0;
    const entries = fsApi.readdirSync(targetPath);
    for (const entry of entries) {
        total += measureDirBytes(fsApi, path.join(targetPath, entry), maxDepth, depth + 1);
    }
    return total;
}

function readQuotaMarker(fsApi, rootDir, markerName) {
    const candidates = [
        path.join(rootDir, markerName),
        path.join(path.dirname(rootDir), markerName),
    ];
    for (const candidate of candidates) {
        try {
            const stat = fsApi.lstatSync(candidate);
            if (stat.isSymbolicLink() || !stat.isFile()) {
                return { error: `Quota marker ${candidate} is not a regular file.` };
            }
            const parsed = JSON.parse(String(fsApi.readFileSync(candidate, 'utf8')));
            if (!parsed || typeof parsed !== 'object') {
                return { error: `Quota marker ${candidate} is malformed.` };
            }
            return { marker: parsed, path: candidate };
        } catch (error) {
            if (error?.code === 'ENOENT') continue;
            return { error: `Failed to read quota marker ${candidate}: ${error?.code || error?.message}` };
        }
    }
    return { marker: null };
}

function safeFileSize(fsApi, filePath) {
    if (!filePath) return 0;
    try {
        const stat = fsApi.lstatSync(filePath);
        if (stat.isSymbolicLink()) {
            throw new Error(`Database/WAL path must not be a symlink: ${filePath}`);
        }
        return stat.isFile() ? Number(stat.size || 0) : 0;
    } catch (error) {
        if (error?.code === 'ENOENT') return 0;
        throw error;
    }
}

/**
 * Independently verify scratch root quotas and DB/WAL volume quotas without opening SQLite.
 */
export function verifyStorageQuotas({
    fsApi = fs,
    scratchRoots = ['/root/secprobe/runs', '/tmp/secprobe/runs'],
    dbPath = null,
    walPath = null,
    shmPath = null,
    dataRoot = null,
    maxScratchRootBytes = WORKLOAD_CEILINGS.scratchRootMib * MIB,
    maxTotalScratchBytes = WORKLOAD_CEILINGS.totalScratchMib * MIB,
    maxDbBytes = WORKLOAD_CEILINGS.dbVolumeMib * MIB,
    reserveBytes = 2 * MIB,
    statfsSyncImpl = typeof fs.statfsSync === 'function' ? fs.statfsSync.bind(fs) : null,
    quotaMarkerName = '.secprobe-quota.json',
    requireQuotaMarkers = false,
} = {}) {
    const roots = Array.isArray(scratchRoots) ? scratchRoots : [scratchRoots];
    const rootReports = [];
    let totalScratchBytes = 0;

    for (const root of roots) {
        let usedBytes;
        try {
            usedBytes = measureDirBytes(fsApi, root);
        } catch (error) {
            return {
                ok: false,
                reasonCode: 'scratch_unreadable',
                reason: error?.message || `Failed to inspect scratch root ${root}.`,
                roots: rootReports,
            };
        }

        const markerResult = readQuotaMarker(fsApi, root, quotaMarkerName);
        if (markerResult.error) {
            return {
                ok: false,
                reasonCode: 'scratch_quota_marker_invalid',
                reason: markerResult.error,
                roots: rootReports,
            };
        }

        if (requireQuotaMarkers && !markerResult.marker) {
            return {
                ok: false,
                reasonCode: 'scratch_quota_marker_missing',
                reason: `Independent storage quota marker ${quotaMarkerName} is missing on ${root}.`,
                roots: rootReports,
            };
        }

        let effectiveUsed = usedBytes;
        let effectiveCap = maxScratchRootBytes;
        if (markerResult.marker) {
            const m = markerResult.marker;
            if (requireQuotaMarkers && (m.enforced !== true || !Number.isSafeInteger(m.limitBytes) || m.limitBytes <= 0 || m.limitBytes > maxScratchRootBytes)) {
                return { ok: false, reasonCode: 'scratch_quota_marker_invalid', reason: 'Scratch quota marker must declare enforcement and a bounded positive limit.', roots: rootReports };
            }
            if (m.enforced === false) {
                return {
                    ok: false,
                    reasonCode: 'scratch_quota_unenforced',
                    reason: `Independent storage quota is disabled on ${root}.`,
                    roots: rootReports,
                };
            }
            if (Number.isFinite(Number(m.limitBytes)) && Number(m.limitBytes) > 0) {
                effectiveCap = Math.min(effectiveCap, Number(m.limitBytes));
            }
            if (Number.isFinite(Number(m.usedBytes)) && Number(m.usedBytes) >= 0) {
                effectiveUsed = Math.max(effectiveUsed, Number(m.usedBytes));
            }
        }

        if (statfsSyncImpl) {
            try {
                const probeTarget = fsApi.existsSync?.(root) ? root : path.dirname(root);
                const vfs = statfsSyncImpl(probeTarget);
                const blockSize = Number(vfs?.frsize || vfs?.bsize || 0);
                const freeBytes = Number(vfs?.bavail ?? 0) * blockSize;
                if (Number.isFinite(freeBytes) && blockSize > 0 && freeBytes < reserveBytes) {
                    return {
                        ok: false,
                        reasonCode: 'scratch_filesystem_full',
                        reason: `Scratch filesystem for ${root} has only ${freeBytes} bytes free (reserve ${reserveBytes}).`,
                        roots: rootReports,
                    };
                }
            } catch {
                // Directory might not exist yet in offline/unit setups; ignore ENOENT.
            }
        }

        if (effectiveUsed + reserveBytes > effectiveCap) {
            return {
                ok: false,
                reasonCode: 'scratch_quota_exhausted',
                reason: `Scratch root ${root} usage (${effectiveUsed} + reserve ${reserveBytes}) exceeds cap (${effectiveCap}).`,
                roots: rootReports,
            };
        }

        totalScratchBytes += effectiveUsed;
        rootReports.push({ root, usedBytes: effectiveUsed, capBytes: effectiveCap });
    }

    if (totalScratchBytes + reserveBytes > maxTotalScratchBytes) {
        return {
            ok: false,
            reasonCode: 'total_scratch_quota_exhausted',
            reason: `Total scratch usage (${totalScratchBytes} + reserve ${reserveBytes}) exceeds total cap (${maxTotalScratchBytes}).`,
            roots: rootReports,
            totalScratchBytes,
        };
    }

    let dbBytes = 0;
    let walBytes = 0;
    let shmBytes = 0;
    try {
        dbBytes = safeFileSize(fsApi, dbPath);
        walBytes = safeFileSize(fsApi, walPath || (dbPath ? `${dbPath}-wal` : null));
        shmBytes = safeFileSize(fsApi, shmPath || (dbPath ? `${dbPath}-shm` : null));
    } catch (error) {
        return {
            ok: false,
            reasonCode: 'db_storage_invalid',
            reason: error?.message || 'Failed to inspect DB/WAL storage.',
            roots: rootReports,
            totalScratchBytes,
        };
    }

    let extraVolumeBytes = 0;
    if (dataRoot) {
        const markerResult = readQuotaMarker(fsApi, dataRoot, quotaMarkerName);
        if (markerResult.error) {
            return {
                ok: false,
                reasonCode: 'db_quota_marker_invalid',
                reason: markerResult.error,
                roots: rootReports,
                totalScratchBytes,
            };
        }
        if (requireQuotaMarkers && !markerResult.marker) {
            return { ok: false, reasonCode: 'db_quota_marker_missing', reason: 'Independent database quota marker is missing.', roots: rootReports, totalScratchBytes };
        }
        if (markerResult.marker) {
            const m = markerResult.marker;
            if (requireQuotaMarkers && (m.enforced !== true || !Number.isSafeInteger(m.limitBytes) || m.limitBytes <= 0 || m.limitBytes > maxDbBytes)) {
                return { ok: false, reasonCode: 'db_quota_marker_invalid', reason: 'Database quota marker must declare enforcement and a bounded positive limit.', roots: rootReports, totalScratchBytes };
            }
            if (m.enforced === false) {
                return { ok: false, reasonCode: 'db_quota_unenforced', reason: 'Independent database quota is disabled.', roots: rootReports, totalScratchBytes };
            }
            if (Number.isFinite(Number(m.limitBytes)) && Number(m.limitBytes) > 0) {
                maxDbBytes = Math.min(maxDbBytes, Number(m.limitBytes));
            }
            if (Number.isFinite(Number(m.usedBytes)) && Number(m.usedBytes) >= 0) {
                extraVolumeBytes = Number(m.usedBytes);
            }
        }
    }

    const totalDbBytes = Math.max(dbBytes + walBytes + shmBytes, extraVolumeBytes);
    if (totalDbBytes + reserveBytes > maxDbBytes) {
        return {
            ok: false,
            reasonCode: 'db_quota_exhausted',
            reason: `Probe DB+WAL volume usage (${totalDbBytes} + reserve ${reserveBytes}) exceeds cap (${maxDbBytes}).`,
            roots: rootReports,
            totalScratchBytes,
            db: { dbBytes, walBytes, shmBytes, totalDbBytes, maxDbBytes },
        };
    }

    return {
        ok: true,
        reasonCode: null,
        reason: null,
        roots: rootReports,
        totalScratchBytes,
        maxTotalScratchBytes,
        db: { dbBytes, walBytes, shmBytes, totalDbBytes, maxDbBytes },
    };
}
