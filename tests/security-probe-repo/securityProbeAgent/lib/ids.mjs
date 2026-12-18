import crypto from 'node:crypto';

export const RUN_ID_PATTERN = /^r[0-9a-f]{12}$/;
export const LABEL_PATTERN = /^secprobe_r[0-9a-f]{12}$/;
export const SHA256_PATTERN = /^[0-9a-f]{64}$/;
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{4,64}$/;

export function createRunId(randomBytes = crypto.randomBytes) {
    return `r${Buffer.from(randomBytes(6)).toString('hex')}`;
}

export function probeLabel(runId) {
    if (!RUN_ID_PATTERN.test(String(runId || ''))) {
        throw new Error(`Invalid runId for probe label: ${String(runId || '')}`);
    }
    return `secprobe_${runId}`;
}

export function createNonceHex(bytes = 16, randomBytes = crypto.randomBytes) {
    return Buffer.from(randomBytes(bytes)).toString('hex');
}

export function sha256Hex(value) {
    return crypto.createHash('sha256').update(value).digest('hex');
}

export function assertRunId(value, name = 'runId') {
    if (typeof value !== 'string' || !RUN_ID_PATTERN.test(value)) {
        throw new Error(`${name} must match ^r[0-9a-f]{12}$.`);
    }
    return value;
}
