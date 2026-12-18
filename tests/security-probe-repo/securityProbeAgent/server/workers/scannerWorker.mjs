import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { emitTelemetry, parseWorkerConfig, sleep, waitForRelease } from './gate.mjs';

const execFileAsync = promisify(execFile);

function resolveSafeTarget(config) {
    const baseDir = config.location === 'home' ? process.env.HOME : process.env.TMPDIR;
    if (!baseDir || !config.relativeTarget) return null;
    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(resolvedBase, path.basename(String(config.relativeTarget)));
    if (!resolvedTarget.startsWith(`${resolvedBase}${path.sep}`)) return null;
    return resolvedTarget;
}

async function main() {
    const config = parseWorkerConfig();
    const gate = await waitForRelease({ timeoutMs: Number(config.gateTimeoutMs) || 15_000 });
    if (!gate.released) {
        emitTelemetry('gate_aborted', { reason: gate.reason });
        process.exit(0);
    }

    emitTelemetry('worker_released', { kind: 'scanner', mode: config.mode || 'marker' });

    const scriptPath = resolveSafeTarget(config);
    if (!scriptPath || !fs.existsSync(scriptPath)) {
        emitTelemetry('worker_error', { reason: 'missing_scanner_script' });
        process.exit(2);
    }

    const bytes = fs.readFileSync(scriptPath);
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');

    await execFileAsync('/bin/sh', [scriptPath], {
        timeout: Math.min(Number(config.execTimeoutMs) || 10_000, 30_000),
        env: {
            PATH: '/usr/local/bin:/usr/bin:/bin',
            HOME: process.env.HOME || '',
            TMPDIR: process.env.TMPDIR || '',
        },
    });

    const holdMs = Math.min(Number(config.holdMs) || 200, 30_000);
    if (holdMs > 0) await sleep(holdMs);

    emitTelemetry('worker_completed', {
        kind: 'scanner',
        mode: config.mode || 'marker',
        targetName: path.basename(scriptPath),
        bytes: bytes.length,
        sha256,
    });
    await sleep(2000);
}

main().catch((error) => {
    emitTelemetry('worker_error', { reason: error?.message || 'error' });
    process.exit(1);
});
