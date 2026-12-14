// The error every handler of the agent throws for a failure it wants the caller to see: a stable code and a message
// that is safe to show to an administrator. Anything else that is thrown is reported as `internal_error`.
export class MonitorError extends Error {
    constructor(code, message, details = undefined) {
        super(message || code);
        this.name = 'MonitorError';
        this.code = code;
        if (details !== undefined) this.details = details;
    }
}

export function fail(code, message, details) {
    return new MonitorError(code, message, details);
}

// The part of an error that crosses a process boundary.
export function publicError(error) {
    if (error instanceof MonitorError || (error && typeof error.code === 'string' && /^[a-z0-9_]{1,64}$/.test(error.code) && error.expose === true)) {
        return { code: error.code, message: String(error.message || error.code).slice(0, 500) };
    }
    return { code: 'internal_error', message: 'The Security Monitor could not complete the request.' };
}
