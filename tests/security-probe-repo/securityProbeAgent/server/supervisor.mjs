import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { assertAdministrator, identityOf } from '../lib/admin.mjs';
import { fail } from '../lib/errors.mjs';
import { createNonceHex } from '../lib/ids.mjs';
import {
    callIpc,
    IPC_ADMIN_SECRET_ENV,
    IPC_LIFECYCLE_SECRET_ENV,
    IPC_SECRET_ENV,
    IPC_SOCKET_ENV,
    startIpcServer,
    SUPERVISOR_SECRET_ENV,
    SUPERVISOR_SOCKET_ENV,
} from '../lib/ipc.mjs';
import { assertToolAllowedInMode } from '../lib/mode.mjs';
import { checkRuntime } from '../lib/runtimeCheck.mjs';
import { getTemplateSpec } from '../lib/templates.mjs';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const AGENT_SERVER = Object.freeze({ command: '/bin/sh', args: ['/Agent/server/AgentServer.sh'] });

function appendEmergencyStopDurable(filePath, record) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(filePath, 'a', 0o600);
    try {
        fs.writeFileSync(fd, `${JSON.stringify(record)}\n`, 'utf8');
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
}

function writePendingShutdownDurable(filePath, record) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.tmp.${process.pid}`;
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    try {
        fs.writeFileSync(fd, JSON.stringify(record, null, 2), 'utf8');
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, filePath);
}

/**
 * Create owner-only runtime socket directory and distinct per-generation secrets.
 */
export function makeRuntime({ platform = process.platform, base = null } = {}) {
    const root = base || (platform === 'linux' && fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir());
    const directory = fs.mkdtempSync(path.join(root, 'sp-'));
    fs.chmodSync(directory, 0o700);
    const adminSecret = crypto.randomBytes(32).toString('hex');
    let lifecycleSecret = crypto.randomBytes(32).toString('hex');
    while (lifecycleSecret === adminSecret) lifecycleSecret = crypto.randomBytes(32).toString('hex');
    let supervisorSecret = crypto.randomBytes(32).toString('hex');
    while (supervisorSecret === adminSecret || supervisorSecret === lifecycleSecret) {
        supervisorSecret = crypto.randomBytes(32).toString('hex');
    }
    const bootId = `boot_${crypto.randomBytes(12).toString('hex')}`;
    return {
        directory,
        runnerSocket: path.join(directory, 'runner.sock'),
        supervisorSocket: path.join(directory, 'supervisor.sock'),
        adminSecret,
        lifecycleSecret,
        supervisorSecret,
        bootId,
    };
}

/**
 * Build isolated per-process environment maps with strict least-privilege secret separation.
 */
export function ipcEnvironment(env, runtime, side, { generation = 1, dataRoot = null } = {}) {
    const out = { ...env };
    for (const name of [
        IPC_SOCKET_ENV,
        IPC_SECRET_ENV,
        IPC_ADMIN_SECRET_ENV,
        IPC_LIFECYCLE_SECRET_ENV,
        SUPERVISOR_SOCKET_ENV,
        SUPERVISOR_SECRET_ENV,
    ]) {
        delete out[name];
    }
    out[IPC_SOCKET_ENV] = runtime.runnerSocket;
    out[SUPERVISOR_SOCKET_ENV] = runtime.supervisorSocket;
    out.SECURITY_PROBE_BOOT_ID = runtime.bootId;
    out.SECURITY_PROBE_GENERATION = String(generation);
    if (dataRoot) out.SECURITY_PROBE_DATA_ROOT = dataRoot;

    if (side === 'runner') {
        out[IPC_ADMIN_SECRET_ENV] = runtime.adminSecret;
        out[IPC_LIFECYCLE_SECRET_ENV] = runtime.lifecycleSecret;
    } else if (side === 'reaper') {
        out[IPC_LIFECYCLE_SECRET_ENV] = runtime.lifecycleSecret;
        delete out[SUPERVISOR_SOCKET_ENV];
    } else if (side === 'admin') {
        out[IPC_SECRET_ENV] = runtime.adminSecret;
        out[SUPERVISOR_SECRET_ENV] = runtime.supervisorSecret;
    }
    return out;
}

function createReaperPipeClient(child) {
    const pending = new Map();
    let seq = 0;
    let exited = false;
    let exitInfo = null;

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
        if (!line.trim()) return;
        let msg;
        try {
            msg = JSON.parse(line);
        } catch {
            return;
        }
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        if (msg.ok) entry.resolve(msg.result);
        else entry.reject(fail(msg.error?.code || 'reaper_error', msg.error?.message || 'Reaper command failed.'));
    });

    child.once('close', (code, signal) => {
        exited = true;
        exitInfo = { code, signal };
        for (const [id, entry] of pending.entries()) {
            pending.delete(id);
            entry.reject(fail('reaper_exited', `Reaper exited (${code ?? signal}) before replying.`));
        }
    });

    function call(op, args = {}, timeoutMs = 3500) {
        if (exited || !child.stdin?.writable) {
            return Promise.reject(fail('reaper_unavailable', 'Reaper control pipe is closed.'));
        }
        const id = `sup-${++seq}`;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                pending.delete(id);
                reject(fail('reaper_timeout', `Reaper timed out handling "${op}".`));
            }, timeoutMs);
            timer.unref?.();
            pending.set(id, {
                resolve: (val) => { clearTimeout(timer); resolve(val); },
                reject: (err) => { clearTimeout(timer); reject(err); },
            });
            child.stdin.write(`${JSON.stringify({ id, op, args })}\n`);
        });
    }

    return {
        call,
        isExited: () => exited,
        getExitInfo: () => exitInfo,
    };
}

function waitForChildExit(child, timeoutMs) {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
        return Promise.resolve({ exited: true, code: child?.exitCode ?? 0, signal: child?.signalCode ?? null });
    }
    return new Promise((resolve) => {
        let done = false;
        const finish = (info) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(info);
        };
        const timer = setTimeout(() => {
            finish({ exited: false, code: child.exitCode, signal: child.signalCode });
        }, timeoutMs);
        timer.unref?.();
        child.once('close', (code, signal) => finish({ exited: true, code, signal }));
    });
}

export async function createSupervisor({
    env = process.env,
    serverDir = SERVER_DIR,
    dataRoot = env.SECURITY_PROBE_DATA_ROOT || '/root',
    runtime = null,
    generation = 1,
    agentServer = AGENT_SERVER,
    spawnImpl = spawn,
    startRunnerProcess = true,
    startReaperProcess = true,
    startAgentServer = true,
    drainTimeoutMs = 3500,
    watchdogIntervalMs = 1000,
    watchdogTimeoutMs = 1000,
    skipRuntimeCheck = false,
    appendStop = appendEmergencyStopDurable,
    log = (msg) => process.stderr.write(`[securityProbeSupervisor] ${msg}\n`),
} = {}) {
    if (!skipRuntimeCheck) {
        await checkRuntime({ component: 'securityProbeSupervisor', exitOnFailure: false }).then((res) => {
            if (!res.ok) throw new Error(res.message);
        });
    }

    const shared = runtime || makeRuntime();
    const emergencyStopsFile = path.join(dataRoot, 'secprobe', 'emergency-stops.ndjson');
    const pendingShutdownFile = path.join(dataRoot, 'secprobe', 'pending-shutdown.json');

    let currentGeneration = Number(generation);
    let admissionOpen = true;
    let draining = false;
    let drainPromise = null;
    const cancelledRuns = new Set();
    const failedStopRecords = [];
    const exitOrder = [];
    let launchLock = Promise.resolve();

    let runnerChild = null;
    let reaperChild = null;
    let reaperPipe = null;
    let agentServerChild = null;
    let supervisorIpc = null;
    let watchdogTimer = null;

    function startChild(name, command, args, side, stdio = 'inherit') {
        const child = spawnImpl(command, args, {
            stdio,
            env: ipcEnvironment(env, shared, side, { generation: currentGeneration, dataRoot }),
        });
        child.once('close', (code, signal) => {
            exitOrder.push({ name, code, signal, at: Date.now() });
        });
        return child;
    }

    function serializeLaunch(fn) {
        const run = launchLock.then(fn, fn);
        launchLock = run.catch(() => {});
        return run;
    }

    async function launchAndRelease({ run, grant, scenario, preset }) {
        return serializeLaunch(async () => {
            const genAtEntry = currentGeneration;
            if (!admissionOpen || draining || cancelledRuns.has(run.runId)) {
                return { released: false, reason: 'admission_closed_before_spawn' };
            }
            if (!reaperPipe) {
                throw fail('reaper_unavailable', 'Reaper is not running.');
            }
            const templateWorkerKind = scenario?.templateId ? getTemplateSpec(scenario.templateId).workerKind : null;
            const workerKind = scenario?.workerKind
                || templateWorkerKind
                || (preset?.id === 'live-r6-255s'
                    || preset?.id === 'live-resource-bounded'
                    || preset?.id === 'r6_high_cpu'
                    || preset?.id === 'bounded_cpu'
                    || preset?.id === 'bounded_io'
                    || preset?.id === 'bounded_open_file'
                    || preset?.id === 'idle_runtime'
                    ? 'resource'
                    : 'process');
            const durationMs = Math.min(Number(preset?.maxDurationSeconds ?? preset?.durationSeconds ?? 30) * 1000, 600_000);
            const defaultAction = workerKind === 'resource'
                ? 'cpu'
                : (scenario?.templateId ? 'exec_materialized_script' : 'benign_sleep');

            const reg = await reaperPipe.call('spawn', {
                runId: run.runId,
                generation: genAtEntry,
                workerKind,
                templateId: run.templateId || null,
                nonce: run.nonce || null,
                expectedArtifactDigest: run.artifactDigest || null,
                durationMs,
                grantExpiresAt: grant?.expiresAt,
                controls: grant?.limits,
                workerConfig: {
                    action: defaultAction,
                    ...(scenario?.workerConfig || {}),
                },
            });

            // Recheck cancellation, drain, generation, and deadline immediately before writing release byte!
            if (!admissionOpen || draining || currentGeneration !== genAtEntry || cancelledRuns.has(run.runId)
                || !Number.isFinite(grant?.expiresAt) || Date.now() >= grant.expiresAt) {
                await reaperPipe.call('abort_gate', { runId: run.runId, reason: 'stop_won_release_race' });
                return { released: false, registered: true, reason: 'stop_won_release_race', pid: reg.pid };
            }

            const rel = await reaperPipe.call('release', { runId: run.runId, generation: genAtEntry });
            return { released: Boolean(rel.released), registered: true, pid: reg.pid };
        });
    }

    async function handleEmergencyStop({ reason, requestId, actor, source = 'supervisor_emergency', stopId = null, actorId = null }) {
        admissionOpen = false;
        currentGeneration += 1;
        const stopRecord = {
            stopId: stopId || `stop_${createNonceHex(8)}`,
            requestId: requestId ?? null,
            actorId: actorId || (actor ? identityOf(actor).id : 'system:supervisor'),
            reason: reason || 'emergency_stop_all',
            generation: currentGeneration,
            source,
            createdAt: Date.now(),
        };
        let auditRecorded = true;
        try { appendStop(emergencyStopsFile, stopRecord); } catch (error) {
            auditRecorded = false;
            failedStopRecords.push({ ...stopRecord, error: error?.code || 'write_failed' });
        }

        // Drain reaper autonomously without waiting for runner socket.
        let reaperDrain = null;
        if (reaperPipe && !reaperPipe.isExited()) {
            try {
                reaperDrain = await reaperPipe.call('stop_all', { reason: stopRecord.reason }, Math.min(drainTimeoutMs, 2500));
            } catch (error) {
                reaperDrain = { ok: false, error: error?.message || 'reaper_drain_failed' };
            }
        }
        return { accepted: true, stopId: stopRecord.stopId, auditRecorded, outcome: auditRecorded ? 'accepted' : 'unknown', reaperDrain };
    }

    supervisorIpc = await startIpcServer({
        path: shared.supervisorSocket,
        secrets: {
            supervisor: shared.supervisorSecret,
            runner: shared.lifecycleSecret,
        },
        dispatch: async ({ op, args, actor, access }) => {
            if (access === 'supervisor') {
                if (op !== 'security_probe_stop_all') {
                    throw fail('access_denied', 'The supervisor emergency channel permits only security_probe_stop_all.');
                }
                assertToolAllowedInMode(op, env);
                assertAdministrator(actor, op);
                return handleEmergencyStop({
                    reason: args?.reason || 'emergency_stop_all',
                    requestId: args?.requestId ?? null,
                    actor,
                    source: 'supervisor_emergency',
                });
            }
            if (access === 'runner') {
                if (op === 'emergency_stop_after_audit_failure') {
                    if (!/^stop_[a-f0-9]{16}$/.test(args?.stopId || '') || typeof args?.actorId !== 'string' || !args.actorId) throw fail('bad_request', 'Missing stop identity.');
                    return handleEmergencyStop({ reason: args.reason, requestId: args.requestId, stopId: args.stopId, actorId: args.actorId, source: 'runner_audit_failure' });
                }
                if (op === 'launch_request') {
                    return launchAndRelease(args || {});
                }
                if (op === 'drain_reaper') {
                    if (!reaperPipe || reaperPipe.isExited()) return { ok: false, drainedCount: 0, unresolvedCount: 1, reason: 'reaper_owner_lost' };
                    if (args?.runId) {
                        cancelledRuns.add(args.runId);
                        return reaperPipe.call('stop', { runId: args.runId, reason: args?.reason || 'runner_stop_run' }, Math.min(drainTimeoutMs, 2500));
                    }
                    return reaperPipe.call('stop_active', { reason: args?.reason || 'runner_stop_all' }, Math.min(drainTimeoutMs, 2500));
                }
                throw fail('bad_request', `Unsupported internal supervisor op "${op}".`);
            }
            throw fail('access_denied', 'Unauthorized supervisor IPC caller.');
        },
    });

    if (startReaperProcess) {
        reaperChild = startChild('reaper', process.execPath, [path.join(serverDir, 'reaper.mjs')], 'reaper', ['pipe', 'pipe', 'inherit']);
        reaperPipe = createReaperPipeClient(reaperChild);
    }
    if (startRunnerProcess) {
        runnerChild = startChild('runner', process.execPath, [path.join(serverDir, 'runner.mjs')], 'runner', 'inherit');
        // Wait for runner socket to accept connections before starting AgentServer.
        const waitDeadline = Date.now() + 8000;
        while (Date.now() < waitDeadline) {
            if (fs.existsSync(shared.runnerSocket)) break;
            if (runnerChild.exitCode !== null) break;
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
    }
    if (startAgentServer && agentServer?.command) {
        agentServerChild = startChild('agentServer', agentServer.command, agentServer.args || [], 'admin', 'inherit');
    }

    async function drain({ reason = 'supervisor_shutdown', timeoutMs = drainTimeoutMs, forceFailOwner = false } = {}) {
        if (drainPromise) return drainPromise;
        draining = true;
        admissionOpen = false;
        if (watchdogTimer) clearInterval(watchdogTimer);
        currentGeneration += 1;

        drainPromise = (async () => {
            const perStepTimeout = Math.max(150, Math.floor(timeoutMs / 3));
            let cleanOutcome = !['runner_exited', 'runner_unresponsive'].includes(reason);
            let failureReason = cleanOutcome ? null : reason;

            // 1. Close AgentServer first so no new external MCP tool calls enter.
            if (agentServerChild && agentServerChild.exitCode === null) {
                try { agentServerChild.kill('SIGTERM'); } catch { /* ignore */ }
                const res = await waitForChildExit(agentServerChild, Math.min(perStepTimeout, 1000));
                if (!res.exited) {
                    try { agentServerChild.kill('SIGKILL'); } catch { /* ignore */ }
                    await waitForChildExit(agentServerChild, 300);
                }
            }

            // 2. Drain reaper while keeping it alive until cleanup is recorded.
            if (reaperChild) {
                if (forceFailOwner || reaperPipe?.isExited()) {
                    cleanOutcome = false;
                    failureReason = 'reaper_owner_lost';
                } else if (reaperPipe) {
                    try {
                        const drainRes = await reaperPipe.call('drain', { reason }, perStepTimeout);
                        if (!drainRes?.ok) {
                            cleanOutcome = false;
                            failureReason = `reaper_unresolved:${drainRes?.unresolvedCount ?? 'unknown'}`;
                        }
                    } catch (error) {
                        cleanOutcome = false;
                        failureReason = error?.code || error?.message || 'reaper_drain_failed';
                    }
                }
                const reaperWait = await waitForChildExit(reaperChild, Math.min(perStepTimeout, 1000));
                if (!reaperWait.exited) {
                    try { reaperChild.kill('SIGTERM'); } catch { /* ignore */ }
                    const afterTerm = await waitForChildExit(reaperChild, 400);
                    if (!afterTerm.exited) {
                        cleanOutcome = false;
                        failureReason = failureReason || 'reaper_forced_kill';
                        try { reaperChild.kill('SIGKILL'); } catch { /* ignore */ }
                        await waitForChildExit(reaperChild, 250);
                    }
                }
            }

            // 3. Checkpoint and close runner.
            if (runnerChild && runnerChild.exitCode === null) {
                try { runnerChild.kill('SIGTERM'); } catch { /* ignore */ }
                const runnerWait = await waitForChildExit(runnerChild, Math.min(perStepTimeout, 1500));
                if (!runnerWait.exited) {
                    cleanOutcome = false;
                    failureReason = failureReason || 'runner_forced_kill';
                    try { runnerChild.kill('SIGKILL'); } catch { /* ignore */ }
                    await waitForChildExit(runnerChild, 250);
                }
            }

            // 4. Close supervisor IPC socket and remove runtime dir last.
            if (supervisorIpc) {
                await supervisorIpc.close();
            }
            if (!cleanOutcome) {
                try {
                    writePendingShutdownDurable(pendingShutdownFile, {
                        reason,
                        failureReason,
                        bootId: shared.bootId,
                        generation: currentGeneration,
                        at: Date.now(),
                    });
                } catch (err) {
                    log(`failed to persist pending shutdown record: ${err?.message || err}`);
                }
            }
            try {
                fs.rmSync(shared.directory, { recursive: true, force: true });
            } catch {
                // Best effort cleanup of runtime socket directory.
            }

            return {
                ok: cleanOutcome,
                outcome: cleanOutcome ? 'cleaned' : 'unknown',
                failureReason,
                exitOrder: [...exitOrder],
            };
        })();

        return drainPromise;
    }

    if (runnerChild && reaperChild) {
        const ownerLost = (name) => {
            if (!draining) void drain({ reason: `${name}_exited`, forceFailOwner: name === 'reaper' });
        };
        runnerChild.once('close', () => ownerLost('runner'));
        reaperChild.once('close', () => ownerLost('reaper'));
        if (runnerChild.exitCode !== null || runnerChild.signalCode !== null) ownerLost('runner');
        if (reaperChild.exitCode !== null || reaperChild.signalCode !== null) ownerLost('reaper');
        let checking = false;
        watchdogTimer = setInterval(async () => {
            if (checking || draining) return;
            checking = true;
            try {
                const pong = await callIpc(shared.runnerSocket, { id: `watchdog-${Date.now()}`, op: 'runner_ping', args: {} },
                    { secret: shared.lifecycleSecret, timeoutMs: watchdogTimeoutMs });
                if (!pong?.ok || !pong.result?.ok || pong.result.generation !== generation || pong.result.bootId !== shared.bootId) throw new Error('invalid runner heartbeat');
            } catch {
                if (!draining) void drain({ reason: 'runner_unresponsive' });
            } finally { checking = false; }
        }, watchdogIntervalMs);
        watchdogTimer.unref?.();
    }

    async function waitUntilExit() {
        if (!agentServerChild) return 0;
        const closed = agentServerChild.exitCode !== null || agentServerChild.signalCode !== null
            ? { code: agentServerChild.exitCode, signal: agentServerChild.signalCode }
            : await new Promise((resolve) => {
                agentServerChild.once('close', (code, signal) => resolve({ code, signal }));
            });
        const drainResult = await drain({ reason: 'agent_server_exited' });
        if (!drainResult.ok) return 1;
        return Number.isInteger(closed.code) ? closed.code : closed.signal ? 1 : 0;
    }

    return {
        runtime: shared,
        launchAndRelease,
        handleEmergencyStop,
        get failedStopRecords() { return failedStopRecords.map((record) => ({ ...record })); },
        drain,
        waitUntilExit,
        get exitOrder() {
            return [...exitOrder];
        },
        get children() {
            return { runnerChild, reaperChild, agentServerChild };
        },
        get admissionOpen() {
            return admissionOpen;
        },
        get generation() {
            return currentGeneration;
        },
    };
}

async function main() {
    const supervisor = await createSupervisor();
    const handleSignal = (signal) => {
        void supervisor.drain({ reason: `signal_${signal}` }).then((res) => {
            process.exit(res.ok ? 0 : 1);
        });
    };
    process.on('SIGINT', () => handleSignal('SIGINT'));
    process.on('SIGTERM', () => handleSignal('SIGTERM'));
    process.exitCode = await supervisor.waitUntilExit();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
        process.stderr.write(`[securityProbeSupervisor] fatal: ${error?.message || error}\n`);
        process.exitCode = 1;
    });
}
