import { LOGIN_LIMIT, RENEWAL_MARGIN_MS, readPinnedLogin } from './pinned-login.mjs';

// Pi's ordinary auth store can run a command or expand environment values. A security opinion may use only
// literal credentials for the chosen provider. Catalog and inference receive the same immutable snapshot.
const literal = value => typeof value === 'string' && /^[A-Za-z0-9_.+/=~:-]{1,16384}$/u.test(value);
const invalid = () => new Error('Unsupported Pi login');

export function projectPiLogin(bytes, provider, now = Date.now()) {
    if (bytes.length > LOGIN_LIMIT || Object.hasOwn(Object.prototype, provider)) throw invalid();
    const source = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!source || typeof source !== 'object' || Array.isArray(source) || !Object.hasOwn(source, provider)) throw invalid();
    const value = source[provider];
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
    const fields = Object.keys(value).sort().join(',');
    let login;
    if (value.type === 'api_key' && fields === 'key,type' && literal(value.key)) {
        login = { type: 'api_key', key: value.key };
    } else if (value.type === 'oauth' && fields === 'access,expires,refresh,type'
        && literal(value.access) && literal(value.refresh) && Number.isSafeInteger(value.expires) && value.expires > now + RENEWAL_MARGIN_MS) {
        login = { type: 'oauth', access: value.access, refresh: value.refresh, expires: value.expires };
    } else throw invalid();
    return Buffer.from(JSON.stringify({ [provider]: login }));
}

export const readPiLogin = (pinned, provider, now, descriptors) => readPinnedLogin(pinned, bytes => projectPiLogin(bytes, provider, now), descriptors);
