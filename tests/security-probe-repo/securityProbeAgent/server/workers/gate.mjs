import fs from 'node:fs';

export const RELEASE_FD = 3;
export const DEFAULT_GATE_TIMEOUT_MS = 15_000;

/**
 * Wait on private inherited release descriptor (fd 3) for a single release byte.
 * Exits cleanly without running any workload on EOF, error, or timeout.
 */
export function waitForRelease({ fd = RELEASE_FD, timeoutMs = DEFAULT_GATE_TIMEOUT_MS } = {}) {
    return new Promise((resolve) => {
        let settled = false;
        let timer = null;
        let stream = null;

        const finish = (result) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            try {
                stream?.destroy();
            } catch {
                // Ignore stream teardown errors.
            }
            resolve(result);
        };

        try {
            stream = fs.createReadStream(null, { fd, highWaterMark: 16, autoClose: true });
        } catch (error) {
            finish({ released: false, reason: `gate_fd_unavailable:${error?.code || 'error'}` });
            return;
        }

        timer = setTimeout(() => {
            finish({ released: false, reason: 'gate_timeout' });
        }, timeoutMs);
        timer.unref?.();

        stream.on('data', (chunk) => {
            if (chunk && chunk.length > 0) {
                finish({ released: true, reason: 'released', byte: chunk[0] });
            }
        });
        stream.on('end', () => {
            finish({ released: false, reason: 'eof_before_release' });
        });
        stream.on('close', () => {
            finish({ released: false, reason: 'closed_before_release' });
        });
        stream.on('error', (error) => {
            finish({ released: false, reason: `gate_read_error:${error?.code || 'error'}` });
        });
    });
}

export function parseWorkerConfig(raw = process.env.SECPROBE_WORKLOAD_CONFIG) {
    if (!raw) return {};
    try {
        const parsed = JSON.parse(String(raw));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

export function emitTelemetry(event, data = {}) {
    try {
        process.stdout.write(`${JSON.stringify({ event, pid: process.pid, at: Date.now(), ...data })}\n`);
    } catch {
        // Ignore broken stdout pipe during shutdown.
    }
}

export function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}
