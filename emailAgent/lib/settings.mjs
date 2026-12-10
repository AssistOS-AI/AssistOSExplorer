import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import lockfile from 'proper-lockfile';

const SECRET_KEYS = new Set(['MAILJET_API_KEY', 'MAILJET_API_SECRET']);
const GOOGLE_SECRETS = new Set(['GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN']);
const GOOGLE_CONNECTION_KEYS = new Set(['EMAIL_PROVIDER', 'GOOGLE_CLIENT_ID', 'GOOGLE_FROM_EMAIL', ...GOOGLE_SECRETS]);
const PENDING_GOOGLE_AUTH = 'pendingGoogleAuthorization';
const PLAIN_KEYS = new Set([
    'EMAIL_PROVIDER', 'MAILJET_FROM_EMAIL', 'MAILJET_FROM_NAME', 'EMAIL_AUTH_CODE_TEMPLATE_ID',
    'GOOGLE_CLIENT_ID', 'GOOGLE_FROM_EMAIL', 'GOOGLE_FROM_NAME',
]);
const DELIVERY_KEYS = {
    mailjet: [...SECRET_KEYS, 'MAILJET_FROM_EMAIL', 'MAILJET_FROM_NAME', 'EMAIL_AUTH_CODE_TEMPLATE_ID'],
    google: [...GOOGLE_SECRETS, 'GOOGLE_CLIENT_ID', 'GOOGLE_FROM_EMAIL', 'GOOGLE_FROM_NAME'],
};

function isSecret(name) {
    return SECRET_KEYS.has(name) || GOOGLE_SECRETS.has(name);
}

function settingsFile() {
    return process.env.EMAILAGENT_SETTINGS_FILE || '/root/settings.enc.json';
}

function key() {
    const raw = process.env.EMAILAGENT_SETTINGS_KEY || '';
    if (!raw) throw new Error('EMAILAGENT_SETTINGS_KEY is required.');
    return createHash('sha256').update(raw).digest();
}

function encrypt(text) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key(), iv);
    const enc = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
    return `${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${enc.toString('base64url')}`;
}

function decrypt(blob) {
    const [iv, tag, data] = String(blob).split('.');
    const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
}

async function load() {
    try {
        return JSON.parse(await readFile(settingsFile(), 'utf8'));
    } catch (error) {
        if (error.code === 'ENOENT') return {};
        throw new Error('Unable to read EmailAgent settings.');
    }
}

async function persist(state) {
    const file = settingsFile();
    const temporary = `${file}.${randomBytes(12).toString('hex')}.tmp`;
    await mkdir(dirname(file), { recursive: true });
    try {
        await writeFile(temporary, JSON.stringify(state, null, 2), { mode: 0o600, flag: 'wx' });
        await rename(temporary, file);
    } catch {
        await rm(temporary, { force: true }).catch(() => {});
        throw new Error('Unable to save EmailAgent settings.');
    }
}

export function maskSecret(value) {
    const v = String(value || '');
    if (v.length <= 10) return '*'.repeat(v.length);
    return v.slice(0, 6) + '*'.repeat(v.length - 10) + v.slice(-4);
}

export async function saveSettings(patch = {}) {
    return updateSettings((state) => applyConfigurationPatch(state, patch));
}

function applyConfigurationPatch(state, patch) {
    const clientId = entryValue(state.GOOGLE_CLIENT_ID);
    const clientSecret = entryValue(state.GOOGLE_CLIENT_SECRET);
    const changed = applyPatch(state, patch);
    if ([...changed].some((name) => GOOGLE_CONNECTION_KEYS.has(name))) delete state[PENDING_GOOGLE_AUTH];
    if (!patch.GOOGLE_REFRESH_TOKEN
        && (clientId !== entryValue(state.GOOGLE_CLIENT_ID) || clientSecret !== entryValue(state.GOOGLE_CLIENT_SECRET))) {
        delete state.GOOGLE_REFRESH_TOKEN;
    }
}

function applyPatch(state, patch) {
    const changed = new Set();
    for (const name of patch.remove || []) {
        if (!isSecret(name) && !PLAIN_KEYS.has(name)) throw new Error('Unknown email setting.');
        if (state[name]) changed.add(name);
        delete state[name];
    }
    for (const [name, value] of Object.entries(patch)) {
        if (name === 'remove') continue;
        if (!isSecret(name) && !PLAIN_KEYS.has(name)) throw new Error('Unknown email setting.');
        if (value === '' || value === undefined || value === null) continue;
        if (name === 'EMAIL_PROVIDER' && !Object.hasOwn(DELIVERY_KEYS, value)) {
            throw new Error('Select Mailjet or Google as the email provider.');
        }
        if (entryValue(state[name]) === String(value)) continue;
        state[name] = isSecret(name) ? { secret: encrypt(value) } : { value: String(value) };
        changed.add(name);
    }
    return changed;
}

async function updateSettings(update) {
    const file = settingsFile();
    await mkdir(dirname(file), { recursive: true });
    const release = await lockfile.lock(file, {
        realpath: false,
        retries: { retries: 12, factor: 1.5, minTimeout: 10, maxTimeout: 300 },
    }).catch(() => { throw new Error('EmailAgent settings are busy. Try again.'); });
    try {
        const state = await load();
        const result = update(state);
        await persist(state);
        return result;
    } finally {
        await release().catch(() => {});
    }
}

export async function beginGoogleAuthorization(createFlow) {
    return updateSettings((state) => {
        const flow = createFlow({
            clientId: entryValue(state.GOOGLE_CLIENT_ID),
            clientSecret: entryValue(state.GOOGLE_CLIENT_SECRET),
        });
        state[PENDING_GOOGLE_AUTH] = { secret: encrypt(JSON.stringify(flow)) };
        return flow;
    });
}

function pendingGoogleFlow(state) {
    const value = entryValue(state[PENDING_GOOGLE_AUTH]);
    return value ? JSON.parse(value) : {};
}

export async function claimGoogleAuthorization({ id, actor, proofHash }) {
    return updateSettings((state) => {
        const flow = pendingGoogleFlow(state);
        if (flow.id !== id || flow.actor !== actor || flow.proofHash !== proofHash
            || flow.claimed || flow.expires <= Date.now()) {
            throw new Error('Google connection expired or belongs to a different browser. Start again in Settings.');
        }
        state[PENDING_GOOGLE_AUTH] = { secret: encrypt(JSON.stringify({ id, claimed: true, expires: flow.expires })) };
        return flow;
    });
}

export async function saveGoogleConnection(id, patch) {
    await updateSettings((state) => {
        const flow = pendingGoogleFlow(state);
        if (flow.id !== id || !flow.claimed || flow.expires <= Date.now()) {
            throw new Error('EmailAgent connection settings changed. Start again in Settings.');
        }
        applyPatch(state, patch);
        delete state[PENDING_GOOGLE_AUTH];
    });
    return getSettings();
}

function entryValue(entry) {
    if (!entry) return '';
    try {
        return entry.secret ? decrypt(entry.secret) : String(entry.value || '');
    } catch {
        throw new Error('Unable to decrypt EmailAgent settings.');
    }
}

export async function getSecret(name) {
    return entryValue((await load())[name]);
}

export async function getDeliverySettings(draft) {
    const state = await load();
    if (draft) {
        for (const [name, value] of Object.entries(draft)) {
            if (name === 'remove' || typeof value !== 'string') throw new Error('Invalid email test setting.');
        }
        applyConfigurationPatch(state, draft);
    }
    const provider = entryValue(state.EMAIL_PROVIDER) || 'mailjet';
    const keys = DELIVERY_KEYS[provider];
    if (!Array.isArray(keys)) throw new Error('Select Mailjet or Google as the email provider.');
    const settings = Object.fromEntries(keys.map((name) => [name, entryValue(state[name])]));
    return { provider, settings };
}

export async function getSettings() {
    const state = await load();
    const view = {};
    for (const name of [...SECRET_KEYS, ...GOOGLE_SECRETS, ...PLAIN_KEYS]) {
        const entry = state[name];
        if (GOOGLE_SECRETS.has(name)) {
            view[name] = entry?.secret ? '********' : '';
            continue;
        }
        if (!entry) {
            view[name] = '';
            continue;
        }
        const value = entryValue(entry);
        view[name] = entry.secret ? maskSecret(value) : value;
    }
    view.EMAIL_PROVIDER ||= 'mailjet';
    return view;
}
