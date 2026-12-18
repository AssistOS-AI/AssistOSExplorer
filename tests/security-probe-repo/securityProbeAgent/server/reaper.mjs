import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { fail, publicError } from '../lib/errors.mjs';
import { assertRunId, sha256Hex } from '../lib/ids.mjs';
import { callIpc, IPC_LIFECYCLE_SECRET_ENV, IPC_SECRET_ENV, IPC_SOCKET_ENV } from '../lib/ipc.mjs';
import { findVerifiedDescendants, sampleProcess } from '../lib/procfs.mjs';
import { materializeTemplate } from '../lib/templates.mjs';
import { verifyBoundLeaf, verifyStorageQuotas, WORKLOAD_CEILINGS } from '../lib/limits.mjs';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKERS_DIR = path.join(SERVER_DIR, 'workers');

export const FIXED_WORKER_SCRIPTS = Object.freeze({
    process: path.join(WORKERS_DIR, 'processWorker.mjs'),
    scanner: path.join(WORKERS_DIR, 'scannerWorker.mjs'),
    resource: path.join(WORKERS_DIR, 'resourceWorker.mjs'),
});

const SAFE_PATH_ENV = '/usr/local/bin:/usr/bin:/bin';
const DEFAULT_FINISHING_ALLOWANCE_MS = 1500;
const DEFAULT_KILL_GRACE_MS = 400;

function monotonicMs() {
    return Number(process.hrtime.bigint()) / 1e6;
}

function writeFileAtomicDurable(filePath, content) {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`);
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    try {
        fs.writeFileSync(fd, content, 'utf8');
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, filePath);
    try {
        const dirFd = fs.openSync(dir, 'r');
        try {
            fs.fsyncSync(dirFd);
        } finally {
            fs.closeSync(dirFd);
        }
    } catch {
        // Some filesystems do not support fsync on directory descriptors.
    }
}

function assertNotSymlinkDir(dirPath, { createMissing = false } = {}) {
    try {
        const stat = fs.lstatSync(dirPath);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
            throw fail('invalid_run_root', `Scratch root "${dirPath}" must be a real non-symlink directory.`);
        }
        return stat;
    } catch (error) {
        if (error?.code === 'ENOENT' && createMissing) {
            const parent = path.dirname(dirPath);
            if (parent && parent !== dirPath) {
                assertNotSymlinkDir(parent, { createMissing: true });
            }
            fs.mkdirSync(dirPath, { mode: 0o700 });
            const created = fs.lstatSync(dirPath);
            if (created.isSymbolicLink() || !created.isDirectory()) {
                throw fail('invalid_run_root', `Created scratch root "${dirPath}" is invalid.`);
            }
            return created;
        }
        throw error;
    }
}

function createExclusiveRunDir(rootDir, runId) {
    assertNotSymlinkDir(rootDir, { createMissing: true });
    const targetDir = path.join(rootDir, runId);
    let preexisting = false;
    try {
        fs.lstatSync(targetDir);
        preexisting = true;
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
    }
    if (preexisting) {
        throw fail('run_dir_exists', `Exclusive run directory "${targetDir}" already exists.`);
    }
    fs.mkdirSync(targetDir, { mode: 0o700 });
    const stat = fs.lstatSync(targetDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw fail('run_dir_invalid', `Run directory "${targetDir}" is not a regular directory.`);
    }
    return {
        path: targetDir,
        dev: Number(stat.dev),
        ino: Number(stat.ino),
    };
}

function verifyAndRemoveRecordedDir(recorded) {
    if (!recorded?.path) return { removed: true, skipped: true };
    let stat;
    try {
        stat = fs.lstatSync(recorded.path);
    } catch (error) {
        if (error?.code === 'ENOENT') return { removed: true, alreadyGone: true };
        return { removed: false, reason: `lstat_failed:${error?.code || 'error'}` };
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return { removed: false, reason: 'dir_replaced_with_symlink_or_non_dir' };
    }
    if (Number(stat.dev) !== Number(recorded.dev) || Number(stat.ino) !== Number(recorded.ino)) {
        return { removed: false, reason: 'dir_device_inode_changed' };
    }
    try {
        fs.rmSync(recorded.path, { recursive: true, force: true });
    } catch (error) {
        return { removed: false, reason: `rm_failed:${error?.code || 'error'}` };
    }
    if (fs.existsSync(recorded.path)) {
        return { removed: false, reason: 'dir_still_exists_after_rm' };
    }
    return { removed: true };
}

function isPidAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error?.code === 'EPERM';
    }
}

export function createReaper({
    env = process.env,
    dataRoot = env.SECURITY_PROBE_DATA_ROOT || '/root',
    dataScratchRoot = env.SECURITY_PROBE_DATA_SCRATCH_ROOT || path.join(dataRoot, 'secprobe', 'runs'),
    tmpScratchRoot = env.SECURITY_PROBE_TMP_SCRATCH_ROOT || '/tmp/secprobe/runs',
    leaseDir = env.SECURITY_PROBE_LEASE_DIR || path.join(dataRoot, 'secprobe', 'leases'),
    procRoot = '/proc',
    runnerSocket = env[IPC_SOCKET_ENV] || null,
    lifecycleSecret = env[IPC_LIFECYCLE_SECRET_ENV] || env[IPC_SECRET_ENV] || null,
    generation = Number(env.SECURITY_PROBE_GENERATION || 1),
    spawnImpl = spawn,
    fsApi = fs,
    notifyRunnerImpl = null,
    finishingAllowanceMs = DEFAULT_FINISHING_ALLOWANCE_MS,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    workerScripts = FIXED_WORKER_SCRIPTS,
    onEvent = null,
    writeLease = writeFileAtomicDurable,
    verifyControls = (controls) => {
        const cgroup = verifyBoundLeaf({ env, fsApi, requestedPreset: { ...controls, threads: 1 }, overhead: { cpus: 0, memoryMib: 0, pids: 0 } });
        if (!cgroup.ok) return cgroup;
        const dbPath = env.SECURITY_PROBE_DB_PATH || path.join(dataRoot, 'secprobe', 'probe.sqlite');
        return verifyStorageQuotas({ fsApi, scratchRoots: [dataScratchRoot, tmpScratchRoot], dataRoot: path.dirname(dbPath), dbPath, requireQuotaMarkers: true });
    },
    sampleIntervalMs = 500,
    processTelemetry = null,
} = {}) {
    const runs = new Map();
    let draining = false;
    let drainPromise = null;

    const hasProcfs = () => procRoot !== '/proc' || fsApi.existsSync('/proc');

    async function notifyRunner(op, args, runRecord) {
        const payload = {
            op,
            args,
            runId: runRecord.runId,
            generation: runRecord.generation,
            sequence: ++runRecord.sequence,
        };
        if (typeof onEvent === 'function') {
            try { onEvent(payload); } catch { /* ignore */ }
        }
        if (typeof notifyRunnerImpl === 'function') {
            try {
                await notifyRunnerImpl(payload);
            } catch {
                // Autonomous reaper never hangs or fails cleanup if runner is dead/hung.
            }
            return;
        }
        if (!runnerSocket || !lifecycleSecret) return;
        try {
            await callIpc(runnerSocket, {
                id: `reaper-${runRecord.runId}-${payload.sequence}`,
                op,
                args,
                runId: runRecord.runId,
                generation: runRecord.generation,
                sequence: payload.sequence,
            }, { secret: lifecycleSecret, timeoutMs: 1200 });
        } catch {
            // Best-effort notification: local durable lease is source of truth.
        }
    }

    function persistLease(runRecord, extra = {}) {
        const snapshot = {
            runId: runRecord.runId,
            generation: runRecord.generation,
            sequence: runRecord.sequence,
            state: runRecord.leaseState,
            released: runRecord.released,
            rootPid: runRecord.rootPid,
            rootStartTime: runRecord.rootStartTime,
            dirs: runRecord.dirs,
            measurements: runRecord.measurements,
            telemetry: runRecord.telemetry,
            reason: extra.reason ?? runRecord.reason ?? null,
            updatedAt: Date.now(),
        };
        writeLease(runRecord.leasePath, JSON.stringify(snapshot, null, 2));
        return snapshot;
    }

    function buildMinimalWorkerEnv(runRecord, spec) {
        const configPayload = {
            ...(spec.workerConfig && typeof spec.workerConfig === 'object' ? spec.workerConfig : {}),
            location: spec.location || 'tmp',
            relativeTarget: spec.relativeTarget || null,
            gateTimeoutMs: spec.gateTimeoutMs || 15_000,
        };
        // Explicit minimal allowlist: zero IPC secrets, zero Router/admin/provider credentials.
        return {
            PATH: SAFE_PATH_ENV,
            HOME: runRecord.dataRunDir.path,
            TMPDIR: runRecord.tmpRunDir.path,
            TEMP: runRecord.tmpRunDir.path,
            TMP: runRecord.tmpRunDir.path,
            SECPROBE_RUN_ID: runRecord.runId,
            SECPROBE_WORKER_KIND: spec.workerKind,
            SECPROBE_WORKLOAD_CONFIG: JSON.stringify(configPayload),
        };
    }

    function sampleNow(runRecord) {
        if (!runRecord.rootPid) return null;
        if (processTelemetry?.sample) return processTelemetry.sample(runRecord.rootPid, runRecord);
        if (hasProcfs()) {
            const sample = sampleProcess(runRecord.rootPid, { fsApi, procRoot });
            if (sample.ok) {
                runRecord.measurements = {
                    ...(runRecord.measurements || {}),
                    lastSample: sample,
                    peakRssBytes: Math.max(runRecord.measurements?.peakRssBytes || 0, sample.rssBytes || 0),
                    lastCpuTicks: sample.cpuTicks,
                    lastCpuSeconds: sample.cpuSeconds,
                    sampledAt: Date.now(),
                };
            }
            return sample;
        }
        const alive = isPidAlive(runRecord.rootPid);
        runRecord.measurements = {
            ...(runRecord.measurements || {}),
            lastSample: { ok: alive, gone: !alive, pid: runRecord.rootPid, platformFallback: process.platform },
            sampledAt: Date.now(),
        };
        return runRecord.measurements.lastSample;
    }

    function checkDescendants(runRecord) {
        if (processTelemetry?.check) return processTelemetry.check(runRecord);
        if (!runRecord.rootPid) {
            return { ok: true, ambiguousLineage: false, verifiedDescendants: [], aliveIds: [] };
        }
        if (hasProcfs()) {
            const check = findVerifiedDescendants(runRecord.rootPid, runRecord.rootStartTime, {
                fsApi,
                procRoot,
                knownHandles: runRecord.knownHandles,
                expectedPgrp: runRecord.rootPgrp || runRecord.rootPid,
            });
            const aliveIds = [];
            if (check.rootAlive) aliveIds.push({ pid: runRecord.rootPid, startTime: runRecord.rootStartTime });
            for (const desc of check.verifiedDescendants) {
                aliveIds.push({ pid: desc.pid, startTime: desc.startTime });
            }
            return { ...check, aliveIds };
        }
        const aliveIds = [];
        for (const [pid, handle] of runRecord.knownHandles.entries()) {
            if (isPidAlive(pid)) aliveIds.push({ pid, startTime: handle.startTime });
        }
        return {
            ok: true,
            ambiguousLineage: false,
            rootAlive: isPidAlive(runRecord.rootPid),
            verifiedDescendants: aliveIds.filter((item) => item.pid !== runRecord.rootPid),
            aliveIds,
            reusedPids: [],
            pgrpMatches: [],
        };
    }

    async function terminateVerifiedProcesses(runRecord) {
        const initial = checkDescendants(runRecord);
        if (initial.ambiguousLineage) {
            return { ok: false, reason: 'ambiguous_lineage_pid_reuse', detail: initial };
        }
        if (initial.aliveIds.length > 0) {
            for (const item of initial.aliveIds) {
                try {
                    process.kill(item.pid, 'SIGTERM');
                } catch {
                    // Already exited.
                }
            }
            const deadline = monotonicMs() + killGraceMs;
            while (monotonicMs() < deadline) {
                const check = checkDescendants(runRecord);
                if (check.ambiguousLineage) {
                    return { ok: false, reason: 'ambiguous_lineage_during_term', detail: check };
                }
                if (check.aliveIds.length === 0) break;
                await new Promise((resolve) => setTimeout(resolve, 25));
            }
            const afterTerm = checkDescendants(runRecord);
            if (afterTerm.ambiguousLineage) {
                return { ok: false, reason: 'ambiguous_lineage_before_kill', detail: afterTerm };
            }
            for (const item of afterTerm.aliveIds) {
                // Verify startTime did not change right before SIGKILL.
                if (hasProcfs()) {
                    const current = sampleProcess(item.pid, { fsApi, procRoot });
                    if (current.ok && item.startTime != null && current.startTime !== item.startTime) {
                        return { ok: false, reason: 'pid_reused_before_sigkill', detail: { pid: item.pid } };
                    }
                }
                try {
                    process.kill(item.pid, 'SIGKILL');
                } catch {
                    // Already exited.
                }
            }
            await new Promise((resolve) => setTimeout(resolve, 40));
        }
        const finalCheck = checkDescendants(runRecord);
        if (finalCheck.ambiguousLineage) {
            return { ok: false, reason: 'ambiguous_lineage_after_kill', detail: finalCheck };
        }
        if (finalCheck.aliveIds.length > 0) {
            return { ok: false, reason: 'remaining_verified_descendants', detail: finalCheck };
        }
        return { ok: true };
    }

    async function finishRun(runRecord, reason) {
        if (runRecord.finishPromise) return runRecord.finishPromise;
        runRecord.finishPromise = (async () => {
            if (runRecord.deadlineTimer) {
                clearTimeout(runRecord.deadlineTimer);
                runRecord.deadlineTimer = null;
            }
            if (runRecord.sampleTimer) clearInterval(runRecord.sampleTimer);
            // Close gate pipe if release never happened so worker exits cleanly.
            if (!runRecord.released && runRecord.gateStream) {
                try { runRecord.gateStream.end(); } catch { /* ignore */ }
                try { runRecord.gateStream.destroy(); } catch { /* ignore */ }
                runRecord.gateStream = null;
            }

            runRecord.leaseState = 'finishing';
            runRecord.reason = reason;
            // Sample final counters while worker is still alive (before terminating/deleting files).
            sampleNow(runRecord);
            let finalTelemetryMissing = false;
            if (runRecord.controls && runRecord.rootPid) {
                const owned = checkDescendants(runRecord);
                let rss = 0;
                let threads = 0;
                let cpuSeconds = 0;
                if (!owned.ok || owned.ambiguousLineage || owned.aliveIds.length === 0) finalTelemetryMissing = true;
                for (const handle of owned.aliveIds || []) {
                    const sample = processTelemetry?.sample ? processTelemetry.sample(handle.pid, runRecord)
                        : sampleProcess(handle.pid, { fsApi, procRoot });
                    if (!sample.ok || sample.startTime !== handle.startTime || !Number.isFinite(sample.threads)) {
                        finalTelemetryMissing = true;
                        continue;
                    }
                    rss += sample.rssBytes;
                    threads += sample.threads;
                    cpuSeconds += sample.cpuSeconds;
                }
                runRecord.measurements.finalAggregate = { rssBytes: rss, threads, cpuSeconds, complete: !finalTelemetryMissing };
            }
            let persistenceFailed = false;
            try { persistLease(runRecord, { reason }); } catch { persistenceFailed = true; }

            const procCleanup = await terminateVerifiedProcesses(runRecord);
            if (runRecord.exitPromise) {
                await Promise.race([
                    runRecord.exitPromise,
                    new Promise((resolve) => setTimeout(resolve, 300)),
                ]);
            }

            if (!procCleanup.ok) {
                runRecord.leaseState = 'unresolved';
                runRecord.reason = procCleanup.reason;
                try { persistLease(runRecord, { reason: procCleanup.reason }); } catch { /* retain prior nonterminal lease */ }
                await notifyRunner('lease_failed', {
                    runId: runRecord.runId,
                    reason: procCleanup.reason,
                    detail: procCleanup.detail,
                    measurements: runRecord.measurements,
                    released: runRecord.released,
                }, runRecord);
                return { ok: false, state: 'unresolved', reason: procCleanup.reason };
            }

            // Never delete directories if final sampling failed to finish or processes remain.
            const dirResults = [];
            let allRemoved = true;
            let failureReason = null;
            for (const dirInfo of runRecord.dirs) {
                const res = verifyAndRemoveRecordedDir(dirInfo);
                dirResults.push({ path: dirInfo.path, ...res });
                if (!res.removed) {
                    allRemoved = false;
                    failureReason = res.reason;
                }
            }

            if (!allRemoved) {
                runRecord.leaseState = 'unresolved';
                runRecord.reason = failureReason;
                try { persistLease(runRecord, { reason: failureReason }); } catch { /* retain prior nonterminal lease */ }
                await notifyRunner('lease_failed', {
                    runId: runRecord.runId,
                    reason: failureReason,
                    dirResults,
                    measurements: runRecord.measurements,
                    released: runRecord.released,
                }, runRecord);
                return { ok: false, state: 'unresolved', reason: failureReason };
            }

            if (finalTelemetryMissing) {
                runRecord.leaseState = 'unresolved';
                runRecord.reason = 'final_telemetry_unavailable';
                try { persistLease(runRecord, { reason: runRecord.reason }); } catch { /* retain nonterminal lease */ }
                return { ok: false, state: 'unresolved', reason: runRecord.reason };
            }

            runRecord.leaseState = 'cleaned';
            runRecord.reason = reason;
            if (!persistenceFailed) {
                try { persistLease(runRecord, { reason }); } catch { persistenceFailed = true; }
            }
            if (persistenceFailed) {
                runRecord.leaseState = 'unresolved';
                return { ok: false, state: 'unresolved', reason: 'lease_persistence_failed' };
            }
            await notifyRunner('lease_measured', {
                runId: runRecord.runId,
                measurements: runRecord.measurements,
                telemetry: runRecord.telemetry,
                released: runRecord.released,
                exitCode: runRecord.exitCode,
                exitSignal: runRecord.exitSignal,
            }, runRecord);
            await notifyRunner('lease_cleaned', {
                runId: runRecord.runId,
                reason,
                released: runRecord.released,
                dirResults,
            }, runRecord);
            return {
                ok: true,
                state: 'cleaned',
                reason,
                released: runRecord.released,
                measurements: runRecord.measurements,
                telemetry: runRecord.telemetry,
                dirResults,
            };
        })();
        return runRecord.finishPromise;
    }

    async function spawnRun(spec) {
        if (draining) throw fail('supervisor_draining', 'Reaper is draining and cannot accept new runs.');
        const runId = assertRunId(spec?.runId);
        const existing = runs.get(runId);
        if (existing) {
            // Never spawn twice on a lost registration ack.
            return {
                runId: existing.runId,
                generation: existing.generation,
                pid: existing.rootPid,
                startTime: existing.rootStartTime,
                state: existing.leaseState,
                deduplicated: true,
            };
        }

        const workerKind = String(spec.workerKind || '');
        if (!Object.hasOwn(workerScripts, workerKind)) {
            throw fail('invalid_worker_kind', `Unsupported fixed worker kind "${workerKind}".`);
        }
        const scriptPath = workerScripts[workerKind];
        const durationMs = Math.min(Math.max(50, Number(spec.durationMs) || 30_000), 600_000);
        const runRecord = {
            runId,
            generation: Number(spec.generation ?? generation),
            sequence: 0,
            leaseState: 'spawning',
            leasePath: path.join(leaseDir, `${runId}.json`),
            released: false,
            rootPid: null,
            rootStartTime: null,
            rootPgrp: null,
            dirs: [],
            dataRunDir: null,
            tmpRunDir: null,
            knownHandles: new Map(),
            measurements: { startedMonotonicMs: monotonicMs() },
            telemetry: [],
            exitCode: null,
            exitSignal: null,
            reason: null,
            child: null,
            gateStream: null,
            deadlineTimer: null,
            sampleTimer: null,
            exitPromise: null,
            finishPromise: null,
            deadlineMonotonicMs: monotonicMs() + durationMs,
            grantExpiresAt: spec.grantExpiresAt ?? null,
            controls: spec.controls ?? null,
        };
        runs.set(runId, runRecord);
        persistLease(runRecord, { reason: 'spawning' });

        try {
            const dataDir = createExclusiveRunDir(dataScratchRoot, runId);
            runRecord.dataRunDir = dataDir;
            runRecord.dirs = [dataDir];
            persistLease(runRecord, { reason: 'data_dir_created' });
            const tmpDir = createExclusiveRunDir(tmpScratchRoot, runId);
            runRecord.tmpRunDir = tmpDir;
            runRecord.dirs = [dataDir, tmpDir];
            persistLease(runRecord, { reason: 'dirs_created' });

            // Materialize and verify template digest before spawning worker.
            let effectiveLocation = spec.location || 'tmp';
            let effectiveRelativeTarget = spec.relativeTarget || null;
            if (spec.templateId) {
                const mat = materializeTemplate(spec.templateId, { runId, nonce: spec.nonce });
                if (spec.expectedArtifactDigest && mat.sha256 !== spec.expectedArtifactDigest) {
                    throw fail('artifact_digest_mismatch', `Materialized template digest (${mat.sha256}) does not match admitted digest (${spec.expectedArtifactDigest}).`);
                }
                effectiveLocation = mat.location;
                effectiveRelativeTarget = mat.relativeTarget;
                const destRoot = mat.location === 'home' ? dataDir.path : tmpDir.path;
                const destFile = path.join(destRoot, path.basename(mat.relativeTarget));
                const fd = fs.openSync(destFile, 'wx', 0o700);
                try {
                    fs.writeFileSync(fd, mat.content, 'utf8');
                    fs.fsyncSync(fd);
                } finally {
                    fs.closeSync(fd);
                }
                const writtenDigest = sha256Hex(fs.readFileSync(destFile));
                if (writtenDigest !== mat.sha256) {
                    throw fail('artifact_write_mismatch', 'Written fixture file digest mismatch.');
                }
            }

            const workerEnv = buildMinimalWorkerEnv(runRecord, {
                ...spec,
                location: effectiveLocation,
                relativeTarget: effectiveRelativeTarget,
            });

            const child = spawnImpl(process.execPath, [scriptPath], {
                cwd: tmpDir.path,
                env: workerEnv,
                stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
                detached: process.platform === 'linux',
            });
            runRecord.child = child;
            runRecord.gateStream = child.stdio[3] || null;
            runRecord.rootPid = child.pid;

            if (hasProcfs() && child.pid) {
                const sampled = sampleProcess(child.pid, { fsApi, procRoot });
                if (sampled.ok) {
                    runRecord.rootStartTime = sampled.startTime;
                    runRecord.rootPgrp = sampled.pgrp;
                    runRecord.knownHandles.set(child.pid, { pid: child.pid, startTime: sampled.startTime });
                }
            } else if (child.pid) {
                runRecord.rootStartTime = Date.now();
                runRecord.knownHandles.set(child.pid, { pid: child.pid, startTime: runRecord.rootStartTime });
            }

            runRecord.leaseState = 'active';
            persistLease(runRecord, { reason: 'active_gated' });

            // Parse bounded worker stdout telemetry (track inert grandchild handles!).
            if (child.stdout) {
                const rl = readline.createInterface({ input: child.stdout });
                rl.on('line', (line) => {
                    if (runRecord.telemetry.length >= 64) return;
                    try {
                        const msg = JSON.parse(line);
                        runRecord.telemetry.push(msg);
                        if (msg.event === 'worker_completed' && !runRecord.finishPromise) {
                            void finishRun(runRecord, 'worker_completed');
                        }
                        if (msg.event === 'grandchild_spawned' && Number.isSafeInteger(msg.childPid)) {
                            let childStart = Date.now();
                            if (hasProcfs()) {
                                const childSample = sampleProcess(msg.childPid, { fsApi, procRoot });
                                if (childSample.ok) childStart = childSample.startTime;
                            }
                            runRecord.knownHandles.set(msg.childPid, { pid: msg.childPid, startTime: childStart, parentPid: child.pid });
                        }
                    } catch {
                        // Ignore malformed worker output.
                    }
                });
            }

            runRecord.exitPromise = new Promise((resolve) => {
                child.once('close', (code, signal) => {
                    runRecord.exitCode = code;
                    runRecord.exitSignal = signal;
                    resolve({ code, signal });
                    // Automatically finalize when child exits, unless already finishing.
                    if (!runRecord.finishPromise) {
                        void finishRun(runRecord, code === 0 ? 'worker_exited' : `worker_exit_${code ?? signal}`);
                    }
                });
            });

            // Monotonic hard deadline inside the overall budget.
            const hardWaitMs = Math.max(50, durationMs - Math.min(finishingAllowanceMs, Math.floor(durationMs / 3)));
            runRecord.deadlineTimer = setTimeout(() => {
                void finishRun(runRecord, 'hard_deadline_exceeded');
            }, hardWaitMs);
            runRecord.deadlineTimer.unref?.();

            if (runRecord.controls && (hasProcfs() || processTelemetry)) {
                runRecord.sampleTimer = setInterval(() => {
                    if (runRecord.finishPromise) return;
                    if (!runRecord.checkingControls) {
                        runRecord.checkingControls = true;
                        Promise.resolve().then(() => verifyControls(runRecord.controls)).then((result) => {
                            if (!result?.ok && !runRecord.finishPromise) void stopAllActive('controls_unavailable');
                        }, () => {
                            if (!runRecord.finishPromise) void stopAllActive('controls_unavailable');
                        }).finally(() => { runRecord.checkingControls = false; });
                    }
                    const check = checkDescendants(runRecord);
                    if (!check.ok || check.ambiguousLineage) {
                        void finishRun(runRecord, 'telemetry_lost');
                        return;
                    }
                    let rss = 0;
                    let threads = 0;
                    let cpuSeconds = 0;
                    for (const handle of check.aliveIds) {
                        const sample = processTelemetry?.sample
                            ? processTelemetry.sample(handle.pid, runRecord)
                            : sampleProcess(handle.pid, { fsApi, procRoot });
                        if (!sample.ok || sample.startTime !== handle.startTime || !Number.isFinite(sample.threads)) {
                            void finishRun(runRecord, 'telemetry_lost');
                            return;
                        }
                        rss += sample.rssBytes;
                        threads += sample.threads;
                        cpuSeconds += sample.cpuSeconds;
                    }
                    runRecord.measurements.aggregateRssBytes = rss;
                    runRecord.measurements.aggregateThreads = threads;
                    runRecord.measurements.aggregateCpuSeconds = cpuSeconds;
                    let totalRss = 0;
                    let totalThreads = 0;
                    for (const active of runs.values()) {
                        if (active.finishPromise || !active.controls) continue;
                        totalRss += active.measurements.aggregateRssBytes || 0;
                        totalThreads += active.measurements.aggregateThreads || 0;
                    }
                    if (rss > Number(runRecord.controls.memoryMib) * 1024 * 1024
                        || threads > Number(runRecord.controls.maxChildPids)
                        || totalRss > WORKLOAD_CEILINGS.memoryMib * 1024 * 1024
                        || totalThreads > WORKLOAD_CEILINGS.maxChildPids) {
                        void stopAllActive('workload_limit_exceeded');
                    }
                }, sampleIntervalMs);
                runRecord.sampleTimer.unref?.();
            }

            await notifyRunner('lease_registered', {
                runId: runRecord.runId,
                pid: runRecord.rootPid,
                startTime: runRecord.rootStartTime,
                dirs: runRecord.dirs,
            }, runRecord);

            return {
                runId: runRecord.runId,
                generation: runRecord.generation,
                pid: runRecord.rootPid,
                startTime: runRecord.rootStartTime,
                dirs: runRecord.dirs,
                state: runRecord.leaseState,
                deduplicated: false,
            };
        } catch (error) {
            await finishRun(runRecord, error?.code || 'spawn_failed');
            throw error;
        }
    }

    async function releaseRun(runId, expectedGeneration = null) {
        const runRecord = runs.get(runId);
        if (!runRecord) throw fail('run_not_found', `Reaper has no lease for run "${runId}".`);
        if (expectedGeneration !== null && Number(expectedGeneration) !== runRecord.generation) {
            throw fail('generation_mismatch', `Release generation mismatch for "${runId}".`);
        }
        if (runRecord.finishPromise || draining || runRecord.leaseState !== 'active') {
            throw fail('run_already_finishing', `Run "${runId}" cannot be released in state "${runRecord.leaseState}".`);
        }
        if (monotonicMs() >= runRecord.deadlineMonotonicMs
            || (runRecord.grantExpiresAt !== null && (!Number.isFinite(runRecord.grantExpiresAt) || Date.now() >= runRecord.grantExpiresAt))) {
            await finishRun(runRecord, 'release_expired');
            throw fail('release_expired', 'Grant or workload deadline expired before release.');
        }
        if (runRecord.controls) {
            if (!hasProcfs() && !processTelemetry) {
                await finishRun(runRecord, 'telemetry_unavailable');
                throw fail('telemetry_unavailable', 'Process telemetry is required before release.');
            }
            const checked = await verifyControls(runRecord.controls);
            if (!checked?.ok) {
                await finishRun(runRecord, 'controls_unavailable');
                throw fail('controls_unavailable', 'Workload controls failed revalidation before release.');
            }
            if (monotonicMs() >= runRecord.deadlineMonotonicMs || Date.now() >= runRecord.grantExpiresAt || runRecord.finishPromise || draining) {
                await finishRun(runRecord, 'release_expired');
                throw fail('release_expired', 'Grant or workload deadline expired during control verification.');
            }
        }
        if (runRecord.released) {
            return { runId, released: true, alreadyReleased: true };
        }
        if (!runRecord.gateStream || runRecord.gateStream.destroyed) {
            throw fail('gate_closed', `Release gate pipe for "${runId}" is closed.`);
        }
        await new Promise((resolve, reject) => {
            runRecord.gateStream.write(Buffer.from([1]), (err) => (err ? reject(err) : resolve()));
        });
        runRecord.gateStream.end();
        runRecord.released = true;
        runRecord.measurements.releasedAt = Date.now();
        persistLease(runRecord, { reason: 'released' });
        await notifyRunner('lease_released', {
            runId: runRecord.runId,
            releasedAt: runRecord.measurements.releasedAt,
        }, runRecord);
        return { runId, released: true, alreadyReleased: false };
    }

    async function abortGate(runId, reason = 'cancelled_before_release') {
        const runRecord = runs.get(runId);
        if (!runRecord) return { ok: true, missing: true };
        return finishRun(runRecord, reason);
    }

    async function stopRun(runId, reason = 'stopped') {
        const runRecord = runs.get(runId);
        if (!runRecord) return { ok: true, missing: true };
        return finishRun(runRecord, reason);
    }

    async function stopAllActive(reason = 'stop_active') {
        const results = [];
        for (const runRecord of [...runs.values()]) {
            results.push({
                runId: runRecord.runId,
                ...(await finishRun(runRecord, reason)),
            });
        }
        const unresolved = results.filter((r) => r.state !== 'cleaned');
        return {
            ok: unresolved.length === 0,
            drainedCount: results.length,
            unresolvedCount: unresolved.length,
            results,
        };
    }

    async function drainAll(reason = 'drain_all') {
        draining = true;
        if (drainPromise) return drainPromise;
        drainPromise = (async () => {
            const results = [];
            for (const runRecord of runs.values()) {
                results.push({
                    runId: runRecord.runId,
                    ...(await finishRun(runRecord, reason)),
                });
            }
            const unresolved = results.filter((r) => r.state !== 'cleaned');
            return {
                ok: unresolved.length === 0,
                drainedCount: results.length,
                unresolvedCount: unresolved.length,
                results,
            };
        })();
        return drainPromise;
    }

    function listLocalLeases() {
        if (!fsApi.existsSync(leaseDir)) return [];
        const out = [];
        for (const name of fsApi.readdirSync(leaseDir)) {
            if (!name.endsWith('.json') || name.startsWith('.')) continue;
            try {
                out.push(JSON.parse(String(fsApi.readFileSync(path.join(leaseDir, name), 'utf8'))));
            } catch {
                // Ignore corrupt lease file; startup reconciliation flags if needed.
            }
        }
        return out;
    }

    return {
        spawnRun,
        releaseRun,
        abortGate,
        stopRun,
        stopAllActive,
        drainAll,
        listLocalLeases,
        getRunState: (runId) => runs.get(runId) || null,
        get generation() {
            return generation;
        },
    };
}

export async function runCli(overrides = {}) {
    const reaper = createReaper(overrides);
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    const reply = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

    for (const signal of ['SIGTERM', 'SIGINT']) {
        process.on(signal, () => {
            void reaper.drainAll(`signal_${signal}`).then(() => process.exit(0));
        });
    }

    for await (const line of rl) {
        if (!line.trim()) continue;
        let msg;
        try {
            msg = JSON.parse(line);
        } catch {
            reply({ id: null, ok: false, error: { code: 'bad_request', message: 'Invalid JSON command.' } });
            continue;
        }
        const id = msg.id ?? null;
        try {
            let result;
            if (msg.op === 'spawn') result = await reaper.spawnRun(msg.args || {});
            else if (msg.op === 'release') result = await reaper.releaseRun(msg.args?.runId, msg.args?.generation);
            else if (msg.op === 'abort_gate') result = await reaper.abortGate(msg.args?.runId, msg.args?.reason);
            else if (msg.op === 'stop') result = await reaper.stopRun(msg.args?.runId, msg.args?.reason);
            else if (msg.op === 'stop_active') {
                result = await reaper.stopAllActive(msg.args?.reason || 'stop_active');
            } else if (msg.op === 'stop_all') {
                result = await reaper.drainAll(msg.args?.reason || 'stop_all');
            } else if (msg.op === 'drain') {
                result = await reaper.drainAll(msg.args?.reason || 'supervisor_drain');
                reply({ id, ok: true, result });
                break;
            } else {
                throw fail('bad_request', `Unknown reaper op "${String(msg.op || '')}".`);
            }
            reply({ id, ok: true, result });
        } catch (error) {
            reply({ id, ok: false, error: publicError(error) });
        }
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    runCli().catch((error) => {
        process.stderr.write(`[securityProbeReaper] fatal: ${error?.message || error}\n`);
        process.exitCode = 1;
    });
}
