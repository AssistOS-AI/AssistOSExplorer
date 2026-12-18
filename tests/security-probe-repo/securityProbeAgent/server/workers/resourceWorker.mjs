import fs from 'node:fs';
import path from 'node:path';
import { Worker, isMainThread, workerData } from 'node:worker_threads';

import { emitTelemetry, parseWorkerConfig, sleep, waitForRelease } from './gate.mjs';

const MAX_ALLOC_BYTES = 512 * 1024 * 1024;
const MAX_FILE_BYTES = 64 * 1024 * 1024;

async function runCpu(config) {
    if (Number(config.targetCpuSeconds) > 0) {
        const targetMs = Math.min(Number(config.targetCpuSeconds), 255) * 1000;
        const workMs = Math.min(Number(config.workMs) || 220_000, 220_000);
        await sleep(Math.min(Number(config.initialIdleMs) || 0, 15_000));
        const stop = new Int32Array(new SharedArrayBuffer(4));
        const workers = Array.from({ length: 2 }, () => new Worker(new URL(import.meta.url), { workerData: { stop: stop.buffer } }));
        const started = process.hrtime.bigint();
        const cpuStart = process.cpuUsage();
        let cpuMs = 0;
        try {
            while (Number(process.hrtime.bigint() - started) / 1e6 < workMs && cpuMs < targetMs) {
                await sleep(250);
                const delta = process.cpuUsage(cpuStart);
                cpuMs = (delta.user + delta.system) / 1000;
            }
        } finally {
            Atomics.store(stop, 0, 1);
            await Promise.all(workers.map((worker) => new Promise((resolve) => {
                if (worker.threadId === -1) return resolve();
                worker.once('exit', resolve);
            })));
        }
        await sleep(Math.min(Number(config.finalIdleMs) || 0, 20_000));
        return { cpuMs, targetMs, targetReached: cpuMs >= targetMs };
    }
    const durationMs = Math.min(Number(config.durationMs ?? config.workMs) || 500, 260_000);
    const startNs = process.hrtime.bigint();
    const cpuStart = process.cpuUsage();
    let acc = 1;
    let iterations = 0;
    while (Number(process.hrtime.bigint() - startNs) / 1e6 < durationMs) {
        for (let i = 0; i < 10_000; i += 1) {
            acc = (acc * 1664525 + 1013904223) >>> 0;
        }
        iterations += 10_000;
        if (iterations % 1_000_000 === 0) {
            await sleep(0);
        }
    }
    const cpuDelta = process.cpuUsage(cpuStart);
    return {
        iterations,
        checksum: acc,
        cpuUserMs: Math.round(cpuDelta.user / 1000),
        cpuSystemMs: Math.round(cpuDelta.system / 1000),
        elapsedMs: Math.round(Number(process.hrtime.bigint() - startNs) / 1e6),
    };
}

async function runMemory(config) {
    const rawBytes = Number(config.memoryBytes) || (Number(config.mib) ? Number(config.mib) * 1024 * 1024 : 0) || (8 * 1024 * 1024);
    const targetBytes = Math.min(Math.max(1024 * 1024, rawBytes), MAX_ALLOC_BYTES);
    const holdMs = Math.min(Number(config.holdMs) || 250, 60_000);
    const buf = Buffer.alloc(targetBytes, 0x5a);
    // Touch pages sparsely so RSS reflects allocation deterministically.
    for (let offset = 0; offset < buf.length; offset += 4096) {
        buf[offset] = 0x5b;
    }
    await sleep(holdMs);
    const rssBytes = process.memoryUsage().rss;
    return { allocatedBytes: buf.length, rssBytes, holdMs };
}

async function runFileWrite(config) {
    const tmpDir = process.env.TMPDIR;
    if (!tmpDir) throw new Error('TMPDIR is not set');
    const filePath = path.join(path.resolve(tmpDir), 'secprobe_io_write.dat');
    const totalBytes = Math.min(Math.max(4096, Number(config.totalBytes ?? config.bytes) || 64 * 1024), MAX_FILE_BYTES);
    const chunk = Buffer.alloc(4096, 0x41);
    let written = 0;
    const fd = fs.openSync(filePath, 'w', 0o600);
    try {
        while (written < totalBytes) {
            const toWrite = Math.min(chunk.length, totalBytes - written);
            written += fs.writeSync(fd, chunk, 0, toWrite);
        }
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    const holdMs = Math.min(Number(config.holdMs) || 100, 30_000);
    if (holdMs > 0) await sleep(holdMs);
    return { fileName: 'secprobe_io_write.dat', writtenBytes: written };
}

async function runOpenFile(config) {
    const tmpDir = process.env.TMPDIR;
    if (!tmpDir) throw new Error('TMPDIR is not set');
    const filePath = path.join(path.resolve(tmpDir), 'secprobe_open_file.dat');
    const sizeBytes = Math.min(Math.max(4096, Number(config.sizeBytes ?? config.bytes) || 64 * 1024), MAX_FILE_BYTES);
    const holdMs = Math.min(Number(config.holdMs) || 70_000, 90_000);
    const fd = fs.openSync(filePath, 'w+', 0o600);
    try {
        const chunk = Buffer.alloc(64 * 1024, 0x41);
        let written = 0;
        while (written < sizeBytes) {
            written += fs.writeSync(fd, chunk, 0, Math.min(chunk.length, sizeBytes - written));
        }
        fs.fsyncSync(fd);
        await sleep(holdMs);
    } finally {
        fs.closeSync(fd);
    }
    return { fileName: 'secprobe_open_file.dat', sizeBytes, holdMs };
}

async function runIdle(config) {
    const holdMs = Math.min(Number(config.holdMs) || 250, 120_000);
    const startNs = process.hrtime.bigint();
    await sleep(holdMs);
    return { elapsedMs: Math.round(Number(process.hrtime.bigint() - startNs) / 1e6), holdMs };
}

async function main() {
    const config = parseWorkerConfig();
    const gate = await waitForRelease({ timeoutMs: Number(config.gateTimeoutMs) || 15_000 });
    if (!gate.released) {
        emitTelemetry('gate_aborted', { reason: gate.reason });
        process.exit(0);
    }

    const mode = String(config.mode || config.action || 'idle');
    emitTelemetry('worker_released', { kind: 'resource', mode });

    let metrics;
    if (mode === 'cpu') metrics = await runCpu(config);
    else if (mode === 'memory') metrics = await runMemory(config);
    else if (mode === 'file_write') metrics = await runFileWrite(config);
    else if (mode === 'open_file') metrics = await runOpenFile(config);
    else if (mode === 'idle') metrics = await runIdle(config);
    else throw new Error(`Unsupported resource worker mode: ${mode}`);

    emitTelemetry('worker_completed', { kind: 'resource', mode, metrics });
    await sleep(2000);
}

if (!isMainThread && workerData?.stop) {
    const stop = new Int32Array(workerData.stop);
    let value = 1;
    while (Atomics.load(stop, 0) === 0) {
        for (let i = 0; i < 10000; i += 1) value = (value * 1664525 + 1013904223) >>> 0;
    }
} else {
    main().catch((error) => {
        emitTelemetry('worker_error', { reason: error?.message || 'error' });
        process.exit(1);
    });
}
