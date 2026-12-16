// Portable protocol v1. The three agents are mounted separately at /code.
// Only the private controller can sign. Each receiver has a different channel key.
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey,
    randomBytes, sign, verify } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

const subjectId = 'agent:AchillesIDE/roboTeamAgent';
const targets = new Map([
    ['agent:AchillesIDE/roboWorkAgent', ['document_run', 'read', 'revoke']],
    ['agent:ScriptaHubAgent/scriptahubAgent', ['scriptahub_document_operation', 'claim', 'read', 'storeDraft', 'revoke']],
]);
const manuscriptTargets = new Map([
    ['agent:AchillesIDE/roboWorkAgent', ['document_run', 'readPart', 'finish', 'revoke']],
    ['agent:ScriptaHubAgent/scriptahubAgent', ['scriptahub_document_operation', 'claim', 'readPart', 'storeDraft', 'revoke']],
]);
const ids = ['runId', 'phaseId', 'robotId', 'runtimeTaskId', 'submissionId'];
const scopeKeys = [...ids, 'generation'];
const claimKeys = [...scopeKeys, 'version', 'issuer', 'subject', 'audience', 'tool', 'action', 'operationId',
    'policyId', 'graphDigest', 'argsDigest', 'iat', 'exp'];
const isId = s => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(s);
const isDigest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const plain = o => !!o && typeof o === 'object' && Object.getPrototypeOf(o) === Object.prototype;
export function exactKeys(o, keys) {
    return plain(o) && Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k));
}

export function documentDenied() {
    return Object.assign(new Error('Document operation refused'), { status: 403, statusCode: 403, code: 'DOCUMENT_REFUSED' });
}

function requireValid(value) {
    if (!value) throw documentDenied();
}

function canonical(value, depth = 0) {
    requireValid(depth < 16);
    if (plain(value)) return '{' + Object.keys(value).sort().map(key =>
        JSON.stringify(key) + ':' + canonical(value[key], depth + 1)).join(',') + '}';
    if (Array.isArray(value)) return '[' + value.map(item => canonical(item, depth + 1)).join(',') + ']';
    requireValid(value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isSafeInteger(value));
    return JSON.stringify(value);
}

export const hashDocument = value => createHash('sha256').update(canonical(value)).digest('hex');

export const manuscriptLimits = Object.freeze({ fields: 16384, part: 49152, parts: 44, text: 2097152, note: 1024 });
export const manuscriptGraphDigest = hashDocument({
    version: 1, queue: 'add-books', kind: 'manuscript', extraction: 'pdf-docx-text-v1',
    limits: manuscriptLimits, targets: Object.fromEntries(manuscriptTargets), publication: false,
});

export function validManuscriptBinding(binding) {
    return exactKeys(binding, ['taskId', 'bookId', 'executionId', 'sourceDigest', 'kind', 'fieldsDigest', 'partDigests'])
        && binding.kind === 'manuscript' && [binding.taskId, binding.bookId, binding.executionId].every(isId)
        && isDigest(binding.sourceDigest) && isDigest(binding.fieldsDigest) && Array.isArray(binding.partDigests)
        && binding.partDigests.length > 0 && binding.partDigests.length <= manuscriptLimits.parts
        && binding.partDigests.every(isDigest);
}

export function validManuscriptFields(binding, fields) {
    return validManuscriptBinding(binding) && plain(fields) && Object.values(fields).every(value => typeof value === 'string')
        && Buffer.byteLength(JSON.stringify(fields)) <= manuscriptLimits.fields && hashDocument(fields) === binding.fieldsDigest;
}

export function validManuscriptPart(binding, index, text) {
    return validManuscriptBinding(binding) && Number.isSafeInteger(index) && index >= 0 && index < binding.partDigests.length
        && typeof text === 'string' && text.length > 0 && text.isWellFormed() && Buffer.byteLength(text) <= manuscriptLimits.part
        && hashDocument(text) === binding.partDigests[index];
}

export async function loadDocumentConfig(file) {
    let fd;
    try {
        const parent = path.dirname(file);
        requireValid(path.isAbsolute(file) && await fs.realpath(parent) === parent);
        fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const info = await fd.stat();
        requireValid(info.isFile() && info.nlink === 1 && !(info.mode & 0o077) && info.size > 0 && info.size <= 65536);
        const config = JSON.parse(await fd.readFile('utf8'));
        requireValid(plain(config) && config.version === 1);
        return config;
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw documentDenied();
    } finally { await fd?.close(); }
}

function channel(config) {
    requireValid(config?.version === 1 && isId(config.policyId) && isDigest(config.graphDigest));
    const key = Buffer.from(config.channelKey, 'base64');
    requireValid(key.length === 32 && key.toString('base64') === config.channelKey);
    return key;
}

function pack(value, key, label) {
    const data = Buffer.from(JSON.stringify(value));
    requireValid(data.length <= 384 * 1024);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(label));
    const encrypted = Buffer.concat([iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
    return { payload: encrypted.toString('base64url') };
}

function unpack(input, key, label) {
    requireValid(exactKeys(input, ['payload']) && typeof input.payload === 'string' && input.payload.length <= 525000);
    const data = Buffer.from(input.payload, 'base64url');
    requireValid(data.length > 28 && data.toString('base64url') === input.payload);
    const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
    cipher.setAAD(Buffer.from(label));
    cipher.setAuthTag(data.subarray(-16));
    return JSON.parse(Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]).toString('utf8'));
}

function check(claims, config, subject, audience, tool, now) {
    const allowed = (config.graphDigest === manuscriptGraphDigest ? manuscriptTargets : targets).get(audience);
    requireValid(exactKeys(claims, claimKeys) && claims.version === 1 && claims.issuer === 'controller'
        && subject === subjectId && claims.subject === subject && claims.audience === audience && tool === allowed?.[0]
        && claims.tool === tool && allowed.slice(1).includes(claims.action)
        && ids.every(k => isId(claims[k])) && Number.isSafeInteger(claims.generation) && claims.generation > 0
        && isId(claims.operationId) && claims.policyId === config.policyId && claims.graphDigest === config.graphDigest
        && Number.isSafeInteger(claims.iat) && Number.isSafeInteger(claims.exp)
        && claims.iat <= now && now < claims.exp && claims.exp - claims.iat <= 120000);
}

// The response is bound to the exact ciphertext, including its fresh nonce, even on an idempotent retry.
const replyLabel = input => 'document-reply-v1/' + hashDocument(input);
const requestLabel = 'document-operation-v1';
const signedBytes = claims => Buffer.from(requestLabel + '\n' + canonical(claims));

export function sealDocumentRequest({ config, audience, tool, action, scope, args, operationId, now = Date.now() }) {
    try {
        requireValid(exactKeys(scope, scopeKeys) && plain(args));
        const key = channel(config);
        const claims = { version: 1, issuer: 'controller', subject: subjectId, audience, tool, action, ...scope,
            operationId, policyId: config.policyId, graphDigest: config.graphDigest, argsDigest: hashDocument(args),
            iat: now, exp: now + 120000 };
        check(claims, config, subjectId, audience, tool, now);
        const signer = createPrivateKey(config.controllerKey);
        requireValid(signer.asymmetricKeyType === 'ed25519');
        const signature = sign(null, signedBytes(claims), signer).toString('base64url');
        const input = pack({ claims, args, signature }, key, requestLabel);
        const label = replyLabel(input);
        return { input, openReply(output) {
            try { return unpack(output, key, label); } catch { throw documentDenied(); }
        } };
    } catch { throw documentDenied(); }
}

export function openDocumentRequest(input, { config, subject, audience, tool, now = Date.now() }) {
    try {
        const key = channel(config);
        const body = unpack(input, key, requestLabel);
        requireValid(exactKeys(body, ['claims', 'args', 'signature']));
        const { claims, args, signature } = body;
        check(claims, config, subject, audience, tool, now);
        requireValid(plain(args) && claims.argsDigest === hashDocument(args) && typeof signature === 'string');
        requireValid(typeof config.controllerKey === 'string' && config.controllerKey.startsWith('-----BEGIN PUBLIC KEY-----'));
        const verifier = createPublicKey(config.controllerKey);
        requireValid(verifier.asymmetricKeyType === 'ed25519'
            && verify(null, signedBytes(claims), verifier, Buffer.from(signature, 'base64url')));
        const label = replyLabel(input);
        const revision = hashDocument(config);
        return { claims: Object.freeze(claims), args,
            assertCurrent(freshConfig, time = Date.now()) {
                requireValid(freshConfig && hashDocument(freshConfig) === revision);
                check(claims, freshConfig, subject, audience, tool, time);
            },
            respond: result => pack(result, key, label),
        };
    } catch { throw documentDenied(); }
}
