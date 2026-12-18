export class ProbeError extends Error {
    constructor(code, message = code, details = null) {
        super(message || code);
        this.name = 'ProbeError';
        this.code = String(code || 'internal_error');
        if (details !== null && details !== undefined) this.details = details;
    }
}

export function fail(code, message, details = null) {
    return new ProbeError(code, message, details);
}

export function publicError(error) {
    if (error instanceof ProbeError || error?.name === 'ProbeError') {
        const out = { code: error.code, message: error.message };
        if (error.details !== undefined) out.details = error.details;
        return out;
    }
    return { code: 'internal_error', message: 'The Security Probe request could not be completed.' };
}
