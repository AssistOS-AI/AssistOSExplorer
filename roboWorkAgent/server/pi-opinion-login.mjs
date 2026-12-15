import fs from 'node:fs/promises';

// Pi's ordinary auth store can run a command or expand environment values. A security opinion may use only
// literal credentials for the chosen provider. Catalog and inference receive the same immutable snapshot.
const LIMIT = 1024 * 1024;
const literal = value => typeof value === 'string' && /^[A-Za-z0-9_.+/=~:-]{1,16384}$/u.test(value);
const invalid = () => new Error('Unsupported Pi login');

export function projectPiLogin(bytes, provider) {
    if (bytes.length > LIMIT || Object.hasOwn(Object.prototype, provider)) throw invalid();
    const source = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!source || typeof source !== 'object' || Array.isArray(source) || !Object.hasOwn(source, provider)) throw invalid();
    const value = source[provider];
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
    const fields = Object.keys(value).sort().join(',');
    let login;
    if (value.type === 'api_key' && fields === 'key,type' && literal(value.key)) {
        login = { type: 'api_key', key: value.key };
    } else if (value.type === 'oauth' && fields === 'access,expires,refresh,type'
        && literal(value.access) && literal(value.refresh) && Number.isSafeInteger(value.expires) && value.expires > Date.now()) {
        login = { type: 'oauth', access: value.access, refresh: value.refresh, expires: value.expires };
    } else throw invalid();
    return Buffer.from(JSON.stringify({ [provider]: login }));
}

export async function readPiLogin(pinned, provider) {
    // Reopen only the regular file pinned by O_PATH. Do not follow the original path again or rely on its prior size.
    const file = await fs.open(`/proc/self/fd/${pinned.fd}`, 'r');
    const bytes = Buffer.alloc(LIMIT + 1);
    try {
        let length = 0;
        while (length < bytes.length) {
            const { bytesRead } = await file.read(bytes, length, bytes.length - length);
            if (!bytesRead) break;
            length += bytesRead;
        }
        return projectPiLogin(bytes.subarray(0, length), provider);
    } finally {
        bytes.fill(0);
        await file.close();
    }
}
