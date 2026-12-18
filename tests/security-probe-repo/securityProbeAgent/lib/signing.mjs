import crypto from 'node:crypto';
import fs from 'node:fs';
import { fail } from './errors.mjs';

export const VERIFY_KEY_PATH_ENV = 'SECURITY_PROBE_VERIFY_KEY_PATH';
export const VERIFY_KEY_ID_ENV = 'SECURITY_PROBE_VERIFY_KEY_ID';
export const DEFAULT_VERIFY_KEY_PATH = '/etc/security-probe/driver-public.pem';

export function canonicalSort(value) {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map((item) => canonicalSort(item));
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
        if (value[key] === undefined) continue;
        sorted[key] = canonicalSort(value[key]);
    }
    return sorted;
}

export function canonicalJson(value) {
    return JSON.stringify(canonicalSort(value));
}

export function payloadDigest(value) {
    return crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export function verifySignedEnvelope({ payload, signature, publicKeyPem }) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { ok: false, reason: 'invalid_payload' };
    }
    if (typeof signature !== 'string' || signature.trim() === '') {
        return { ok: false, reason: 'missing_signature' };
    }
    if (typeof publicKeyPem !== 'string' || !publicKeyPem.includes('PUBLIC KEY')) {
        return { ok: false, reason: 'missing_verification_key' };
    }
    try {
        const message = Buffer.from(canonicalJson(payload), 'utf8');
        const sigBuf = Buffer.from(signature, 'base64');
        const valid = crypto.verify(null, message, publicKeyPem, sigBuf);
        return valid ? { ok: true, reason: null } : { ok: false, reason: 'invalid_signature' };
    } catch {
        return { ok: false, reason: 'verification_error' };
    }
}

export function loadVerificationKey({ env = process.env, fsApi = fs } = {}) {
    const inlineForbidden = env?.SECURITY_PROBE_VERIFY_KEY_INLINE;
    if (inlineForbidden) {
        return { ok: false, reason: 'untrusted_inline_key_rejected', publicKeyPem: null, path: null, keyId: null };
    }
    const keyPath = String(env?.[VERIFY_KEY_PATH_ENV] || DEFAULT_VERIFY_KEY_PATH).trim();
    if (!keyPath.startsWith('/')) {
        return { ok: false, reason: 'verify_key_path_not_absolute', publicKeyPem: null, path: keyPath, keyId: null };
    }
    try {
        const stat = fsApi.lstatSync(keyPath);
        if (stat.isSymbolicLink() || !stat.isFile()) {
            return { ok: false, reason: 'verify_key_not_regular_file', publicKeyPem: null, path: keyPath, keyId: null };
        }
        // Reject group/world writable key files so untrusted workspace writers cannot replace the key.
        if ((stat.mode & 0o022) !== 0) {
            return { ok: false, reason: 'verify_key_writable_permissions', publicKeyPem: null, path: keyPath, keyId: null };
        }
        const pem = fsApi.readFileSync(keyPath, 'utf8');
        const keyObject = crypto.createPublicKey(pem);
        if (keyObject.asymmetricKeyType !== 'ed25519') {
            return { ok: false, reason: 'verify_key_unsupported_type', publicKeyPem: null, path: keyPath, keyId: null };
        }
        const normalizedPem = keyObject.export({ type: 'spki', format: 'pem' }).toString();
        const keyId = String(env?.[VERIFY_KEY_ID_ENV] || crypto.createHash('sha256').update(normalizedPem).digest('hex').slice(0, 16));
        return { ok: true, reason: null, publicKeyPem: normalizedPem, path: keyPath, keyId };
    } catch (error) {
        return {
            ok: false,
            reason: `verify_key_unreadable:${error?.code || 'error'}`,
            publicKeyPem: null,
            path: keyPath,
            keyId: null,
        };
    }
}

export function assertVerifiedEnvelope({ payload, signature, keyState, label = 'envelope' }) {
    if (!keyState?.ok || !keyState.publicKeyPem) {
        throw fail('verification_key_unavailable', `Trusted verification key unavailable for ${label} (${keyState?.reason || 'unconfigured'}).`);
    }
    const check = verifySignedEnvelope({ payload, signature, publicKeyPem: keyState.publicKeyPem });
    if (!check.ok) {
        throw fail('invalid_signature', `Signature verification failed for ${label} (${check.reason}).`);
    }
}
