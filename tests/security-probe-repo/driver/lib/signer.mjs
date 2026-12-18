import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fail } from '../../securityProbeAgent/lib/errors.mjs';
import { createNonceHex } from '../../securityProbeAgent/lib/ids.mjs';
import { canonicalJson, payloadDigest, verifySignedEnvelope } from '../../securityProbeAgent/lib/signing.mjs';

export const DEFAULT_ADMISSION_TTL_MS = 30_000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000;
export const DEFAULT_HEARTBEAT_DEADLINE_MS = 15_000;
export const EVIDENCE_SCHEMA_VERSION = '1.0.0';

const BROWSER_PATH_SEGMENTS = ['/IDE-plugins/', '/web-components/', '/public/', '/static/'];

function normalizePathSafe(targetPath, fsApi = fs) {
    const resolved = path.resolve(targetPath);
    const parent = path.dirname(resolved);
    try {
        const realParent = fsApi.realpathSync(parent);
        return path.join(realParent, path.basename(resolved));
    } catch {
        return resolved;
    }
}

/**
 * Ensure driver key paths never lie inside the test workspace, probe agent package, or browser-served paths.
 */
export function assertKeyPathOutsideForbiddenRoots(targetPath, { workspace = '', agentRoot = '', fsApi = fs } = {}) {
    if (typeof targetPath !== 'string' || !path.isAbsolute(targetPath)) {
        throw fail('invalid_key_path', 'Driver key path must be an absolute path.');
    }
    const normalized = normalizePathSafe(targetPath, fsApi);
    for (const seg of BROWSER_PATH_SEGMENTS) {
        if (normalized.includes(seg)) {
            throw fail('unsafe_key_path', `Driver key path ${normalized} must stay outside browser-served directories.`);
        }
    }
    const roots = [workspace, agentRoot].filter((entry) => typeof entry === 'string' && entry.trim() !== '');
    for (const root of roots) {
        const normRoot = normalizePathSafe(root, fsApi);
        if (normalized === normRoot || normalized.startsWith(`${normRoot}/`)) {
            throw fail('unsafe_key_path', `Driver key path ${normalized} must stay outside ${normRoot}.`);
        }
    }
    return normalized;
}

export function keyIdFromPublicPem(publicKeyPem) {
    const keyObject = crypto.createPublicKey(publicKeyPem);
    const normalized = keyObject.export({ type: 'spki', format: 'pem' }).toString();
    return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

/**
 * Generate an Ed25519 keypair outside the workspace and browser, persisting 0o600 private and 0o644 public keys.
 */
export function generateDriverKeyPair({
    privateKeyPath,
    publicKeyPath,
    workspace = '',
    agentRoot = '',
    fsApi = fs,
} = {}) {
    const privPath = assertKeyPathOutsideForbiddenRoots(privateKeyPath, { workspace, agentRoot, fsApi });
    const pubPath = assertKeyPathOutsideForbiddenRoots(publicKeyPath, { workspace, agentRoot, fsApi });

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

    fsApi.mkdirSync(path.dirname(privPath), { recursive: true, mode: 0o700 });
    fsApi.mkdirSync(path.dirname(pubPath), { recursive: true, mode: 0o755 });
    fsApi.writeFileSync(privPath, privateKeyPem, { mode: 0o600 });
    fsApi.chmodSync(privPath, 0o600);
    fsApi.writeFileSync(pubPath, publicKeyPem, { mode: 0o644 });
    fsApi.chmodSync(pubPath, 0o644);

    return {
        privateKeyPath: privPath,
        publicKeyPath: pubPath,
        privateKeyPem,
        publicKeyPem,
        keyId: keyIdFromPublicPem(publicKeyPem),
    };
}

/**
 * Load an existing Ed25519 driver keypair, verifying safe permissions and non-symlink regular files.
 */
export function loadDriverKeyPair({
    privateKeyPath,
    publicKeyPath,
    workspace = '',
    agentRoot = '',
    fsApi = fs,
} = {}) {
    const privPath = assertKeyPathOutsideForbiddenRoots(privateKeyPath, { workspace, agentRoot, fsApi });
    const pubPath = assertKeyPathOutsideForbiddenRoots(publicKeyPath, { workspace, agentRoot, fsApi });

    const privStat = fsApi.lstatSync(privPath);
    if (privStat.isSymbolicLink() || !privStat.isFile()) {
        throw fail('unsafe_private_key', 'Private key must be a regular non-symlink file.');
    }
    if ((privStat.mode & 0o077) !== 0) {
        throw fail('unsafe_private_key_permissions', 'Private key must have 0o600 permissions (no group/other access).');
    }
    const pubStat = fsApi.lstatSync(pubPath);
    if (pubStat.isSymbolicLink() || !pubStat.isFile()) {
        throw fail('unsafe_public_key', 'Public key must be a regular non-symlink file.');
    }
    if ((pubStat.mode & 0o022) !== 0) {
        throw fail('unsafe_public_key_permissions', 'Public key must not be group/world writable.');
    }

    const privateKeyPem = fsApi.readFileSync(privPath, 'utf8');
    const publicKeyPem = fsApi.readFileSync(pubPath, 'utf8');
    const privObj = crypto.createPrivateKey(privateKeyPem);
    const pubObj = crypto.createPublicKey(publicKeyPem);
    if (privObj.asymmetricKeyType !== 'ed25519' || pubObj.asymmetricKeyType !== 'ed25519') {
        throw fail('unsupported_key_type', 'Driver keys must be Ed25519.');
    }

    return {
        privateKeyPath: privPath,
        publicKeyPath: pubPath,
        privateKeyPem,
        publicKeyPem,
        keyId: keyIdFromPublicPem(publicKeyPem),
    };
}

/**
 * Sign a canonical JSON payload with Ed25519.
 */
export function signPayload(payload, privateKeyPem) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw fail('invalid_payload', 'Signed payload must be a plain object.');
    }
    if (typeof privateKeyPem !== 'string' || !privateKeyPem.includes('PRIVATE KEY')) {
        throw fail('missing_private_key', 'Ed25519 private key PEM is required.');
    }
    const message = Buffer.from(canonicalJson(payload), 'utf8');
    return crypto.sign(null, message, privateKeyPem).toString('base64');
}

export function verifyPayload(payload, signature, publicKeyPem) {
    return verifySignedEnvelope({ payload, signature, publicKeyPem });
}

function requireNonEmpty(value, field) {
    if (typeof value !== 'string' || value.trim() === '') {
        throw fail('missing_binding_field', `Required signing field "${field}" is missing.`);
    }
    return value.trim();
}

function requireField(value, field) {
    if (value === undefined || value === null || value === '') {
        throw fail('missing_binding_field', `Required signing field "${field}" is missing.`);
    }
    return value;
}

/**
 * Sign a short-lived, single-use admission grant bound to workspace, Box, container, enableGeneration,
 * supervisorBootId, challenge, actorId, runId, scenarioId, presetId, artifactDigest, limits, and baselineDigest.
 */
export function signAdmissionGrant(params, privateKeyPem, { keyId = null } = {}) {
    const issuedAt = Number.isFinite(params?.issuedAt) ? params.issuedAt : Date.now();
    const ttlMs = Number.isFinite(params?.ttlMs) && params.ttlMs > 0 ? params.ttlMs : DEFAULT_ADMISSION_TTL_MS;
    const jti = String(params?.jti || params?.grantId || createNonceHex(16));
    const workspace = requireNonEmpty(params?.workspace, 'workspace');
    const box = requireNonEmpty(params?.box, 'box');
    const supervisorBootId = requireNonEmpty(params?.supervisorBootId, 'supervisorBootId');
    const actorId = requireNonEmpty(params?.actorId, 'actorId');
    const grant = {
        type: 'admission_grant',
        schemaVersion: EVIDENCE_SCHEMA_VERSION,
        jti,
        grantId: jti,
        singleUse: true,
        workspaceMode: 'disposable-test',
        guardAuthorized: true,
        issuedAt,
        expiresAt: issuedAt + ttlMs,
        workspace,
        workspaceId: params?.workspaceId || workspace,
        box,
        boxId: params?.boxId || box,
        containerId: requireNonEmpty(params?.containerId, 'containerId'),
        enableGeneration: requireField(params?.enableGeneration, 'enableGeneration'),
        supervisorBootId,
        bootId: params?.bootId || supervisorBootId,
        challenge: requireNonEmpty(params?.challenge, 'challenge'),
        actorId,
        requestingActorId: params?.requestingActorId || actorId,
        driverActorId: params?.driverActorId || actorId,
        runId: requireNonEmpty(params?.runId, 'runId'),
        scenarioId: requireNonEmpty(params?.scenarioId, 'scenarioId'),
        presetId: requireNonEmpty(params?.presetId, 'presetId'),
        artifactDigest: requireNonEmpty(params?.artifactDigest, 'artifactDigest'),
        limits: requireField(params?.limits, 'limits'),
        baselineDigest: requireNonEmpty(params?.baselineDigest, 'baselineDigest'),
        ...(keyId ? { keyId } : {}),
    };
    const signature = signPayload(grant, privateKeyPem);
    return { grant, signature, keyId };
}

/**
 * Sign a driver liveness heartbeat (default 5 s interval, 15 s loss deadline).
 */
export function signHeartbeat(params, privateKeyPem, { keyId = null } = {}) {
    const issuedAt = Number.isFinite(params?.issuedAt) ? params.issuedAt : Date.now();
    const intervalMs = Number.isFinite(params?.intervalMs) ? params.intervalMs : DEFAULT_HEARTBEAT_INTERVAL_MS;
    const lossDeadlineMs = Number.isFinite(params?.lossDeadlineMs) ? params.lossDeadlineMs : DEFAULT_HEARTBEAT_DEADLINE_MS;
    if (!Number.isSafeInteger(params?.seq) || params.seq < 1) {
        throw fail('invalid_heartbeat_seq', 'Heartbeat seq must be a positive integer.');
    }
    const jti = String(params?.jti || params?.heartbeatId || createNonceHex(12));
    const workspace = requireNonEmpty(params?.workspace, 'workspace');
    const box = requireNonEmpty(params?.box, 'box');
    const containerId = requireNonEmpty(params?.containerId, 'containerId');
    const bootId = requireNonEmpty(params?.bootId || params?.supervisorBootId, 'bootId');
    const heartbeat = {
        type: 'driver_heartbeat',
        schemaVersion: EVIDENCE_SCHEMA_VERSION,
        jti,
        heartbeatId: jti,
        runId: requireNonEmpty(params?.runId, 'runId'),
        seq: params.seq,
        issuedAt,
        intervalMs,
        lossDeadlineMs,
        expiresAt: issuedAt + lossDeadlineMs,
        workspace,
        workspaceId: params?.workspaceId || workspace,
        box,
        boxId: params?.boxId || box,
        containerId,
        bootId,
        enableGeneration: requireField(params?.enableGeneration, 'enableGeneration'),
        actorId: requireNonEmpty(params?.actorId, 'actorId'),
        stage: String(params?.stage || 'running'),
        ...(keyId ? { keyId } : {}),
    };
    const signature = signPayload(heartbeat, privateKeyPem);
    return { heartbeat, signature, keyId };
}

/**
 * Sign an independent driver evidence envelope. Refuses to sign uncollected observations.
 */
export function signEvidenceEnvelope(params, privateKeyPem, { keyId = null } = {}) {
    if (!params?.observations || typeof params.observations !== 'object') {
        throw fail('uncollected_evidence', 'Cannot sign evidence envelope without collected observations.');
    }
    const issuedAt = Number.isFinite(params?.issuedAt) ? params.issuedAt : Date.now();
    const ttlMs = Number.isFinite(params?.ttlMs) && params.ttlMs > 0 ? params.ttlMs : 120_000;
    const bodyForDigest = {
        baseline: requireField(params?.baseline, 'baseline'),
        interval: requireField(params?.interval, 'interval'),
        observations: params.observations,
        source: requireField(params?.source, 'source'),
    };
    const computedDigest = payloadDigest(bodyForDigest);
    if (params?.digest && params.digest !== computedDigest) {
        throw fail('evidence_digest_mismatch', 'Provided evidence digest does not match collected observations.');
    }
    const jti = String(params?.jti || params?.envelopeId || createNonceHex(16));
    const workspace = requireNonEmpty(params?.workspace, 'workspace');
    const box = requireNonEmpty(params?.box, 'box');
    const containerId = requireNonEmpty(params?.containerId, 'containerId');
    const bootId = requireNonEmpty(params?.bootId || params?.supervisorBootId, 'bootId');
    const actorId = requireNonEmpty(params?.actorId, 'actorId');
    const evidenceEnvelope = {
        type: 'evidence_envelope',
        schemaVersion: String(params?.schemaVersion || EVIDENCE_SCHEMA_VERSION),
        jti,
        envelopeId: jti,
        issuedAt,
        expiresAt: Number.isFinite(params?.expiresAt) ? params.expiresAt : issuedAt + ttlMs,
        runId: requireNonEmpty(params?.runId, 'runId'),
        requestId: requireNonEmpty(params?.requestId, 'requestId'),
        scenarioId: requireNonEmpty(params?.scenarioId, 'scenarioId'),
        presetId: requireNonEmpty(params?.presetId, 'presetId'),
        actorId,
        workspace,
        workspaceId: params?.workspaceId || workspace,
        box,
        boxId: params?.boxId || box,
        containerId,
        bootId,
        enableGeneration: requireField(params?.enableGeneration, 'enableGeneration'),
        baseline: params.baseline,
        interval: params.interval,
        observations: params.observations,
        source: params.source,
        digest: computedDigest,
        completeness: requireField(params?.completeness, 'completeness'),
        clockDomains: requireField(params?.clockDomains, 'clockDomains'),
        uncertainty: Array.isArray(params?.uncertainty) ? params.uncertainty : [],
        sourceRevisions: requireField(params?.sourceRevisions, 'sourceRevisions'),
        missingFields: Array.isArray(params?.missingFields) ? params.missingFields : [],
        truncation: requireField(params?.truncation, 'truncation'),
        ...(keyId ? { keyId } : {}),
    };
    const signature = signPayload(evidenceEnvelope, privateKeyPem);
    return { evidenceEnvelope, signature, keyId };
}

/**
 * Sign a `security_probe_journal_begin` payload.
 */
export function signJournalBegin(params, privateKeyPem, { keyId = null } = {}) {
    const issuedAt = Number.isFinite(params?.issuedAt) ? params.issuedAt : Date.now();
    const ttlMs = Number.isFinite(params?.ttlMs) && params.ttlMs > 0 ? params.ttlMs : DEFAULT_ADMISSION_TTL_MS;
    const workspace = requireNonEmpty(params?.workspace, 'workspace');
    const box = requireNonEmpty(params?.box, 'box');
    const containerId = requireNonEmpty(params?.containerId, 'containerId');
    const bootId = requireNonEmpty(params?.bootId || params?.supervisorBootId, 'bootId');
    const enableGeneration = requireField(params?.enableGeneration, 'enableGeneration');
    const journal = {
        type: 'setup_journal_begin',
        schemaVersion: EVIDENCE_SCHEMA_VERSION,
        jti: String(params?.jti || createNonceHex(16)),
        journalId: requireNonEmpty(params?.journalId, 'journalId'),
        operationId: requireNonEmpty(params?.operationId, 'operationId'),
        issuedAt,
        expiresAt: Number.isFinite(params?.expiresAt) ? params.expiresAt : issuedAt + ttlMs,
        actorId: requireNonEmpty(params?.actorId, 'actorId'),
        workspace,
        workspaceId: params?.workspaceId || workspace,
        box,
        boxId: params?.boxId || box,
        containerId,
        bootId,
        enableGeneration,
        generation: String(params?.generation ?? enableGeneration),
        expectedState: requireNonEmpty(params?.expectedState, 'expectedState'),
        originalValues: requireField(params?.originalValues, 'originalValues'),
        intendedValues: requireField(params?.intendedValues, 'intendedValues'),
        baselineKeys: Array.isArray(params?.baselineKeys) ? params.baselineKeys : [],
        policyRevision: params?.policyRevision ?? null,
        expectedEffects: Array.isArray(params?.expectedEffects) ? params.expectedEffects : [],
        recoveryOwner: requireNonEmpty(params?.recoveryOwner, 'recoveryOwner'),
        ...(keyId ? { keyId } : {}),
    };
    const signature = signPayload(journal, privateKeyPem);
    return { journal, signature, keyId };
}

/**
 * Sign a `security_probe_journal_mark` payload.
 */
export function signJournalMark(params, privateKeyPem, { keyId = null } = {}) {
    const issuedAt = Number.isFinite(params?.issuedAt) ? params.issuedAt : Date.now();
    const ttlMs = Number.isFinite(params?.ttlMs) && params.ttlMs > 0 ? params.ttlMs : DEFAULT_ADMISSION_TTL_MS;
    const workspace = requireNonEmpty(params?.workspace, 'workspace');
    const box = requireNonEmpty(params?.box, 'box');
    const containerId = requireNonEmpty(params?.containerId, 'containerId');
    const bootId = requireNonEmpty(params?.bootId || params?.supervisorBootId, 'bootId');
    const enableGeneration = requireField(params?.enableGeneration, 'enableGeneration');
    const expectedState = requireNonEmpty(params?.expectedState, 'expectedState');
    const mark = {
        type: 'setup_journal_mark',
        schemaVersion: EVIDENCE_SCHEMA_VERSION,
        jti: String(params?.jti || createNonceHex(16)),
        journalId: requireNonEmpty(params?.journalId, 'journalId'),
        operationId: requireNonEmpty(params?.operationId, 'operationId'),
        issuedAt,
        expiresAt: Number.isFinite(params?.expiresAt) ? params.expiresAt : issuedAt + ttlMs,
        actorId: requireNonEmpty(params?.actorId, 'actorId'),
        workspace,
        workspaceId: params?.workspaceId || workspace,
        box,
        boxId: params?.boxId || box,
        containerId,
        bootId,
        enableGeneration,
        generation: String(params?.generation ?? enableGeneration),
        expectedState,
        priorState: params?.priorState || expectedState,
        nextState: requireNonEmpty(params?.nextState, 'nextState'),
        previousValues: params?.previousValues ?? null,
        intendedValues: params?.intendedValues ?? null,
        verifiedValues: params?.verifiedValues ?? null,
        policyRevision: params?.policyRevision ?? null,
        outcome: params?.outcome ?? null,
        ...(keyId ? { keyId } : {}),
    };
    const signature = signPayload(mark, privateKeyPem);
    return { mark, signature, keyId };
}

/**
 * Sign a `security_probe_reconcile` payload.
 */
export function signReconcile(params, privateKeyPem, { keyId = null } = {}) {
    const issuedAt = Number.isFinite(params?.issuedAt) ? params.issuedAt : Date.now();
    const ttlMs = Number.isFinite(params?.ttlMs) && params.ttlMs > 0 ? params.ttlMs : DEFAULT_ADMISSION_TTL_MS;
    const jti = String(params?.jti || params?.reconcileId || createNonceHex(12));
    const workspace = requireNonEmpty(params?.workspace, 'workspace');
    const box = requireNonEmpty(params?.box, 'box');
    const containerId = requireNonEmpty(params?.containerId, 'containerId');
    const bootId = requireNonEmpty(params?.bootId || params?.supervisorBootId, 'bootId');
    const actorId = requireNonEmpty(params?.actorId, 'actorId');
    const reconciliation = {
        type: 'probe_reconcile',
        schemaVersion: EVIDENCE_SCHEMA_VERSION,
        jti,
        reconcileId: jti,
        issuedAt,
        expiresAt: Number.isFinite(params?.expiresAt) ? params.expiresAt : issuedAt + ttlMs,
        actorId,
        driverActorId: params?.driverActorId || actorId,
        workspace,
        workspaceId: params?.workspaceId || workspace,
        box,
        boxId: params?.boxId || box,
        containerId,
        bootId,
        enableGeneration: requireField(params?.enableGeneration, 'enableGeneration'),
        targetType: requireNonEmpty(params?.targetType, 'targetType'),
        targetId: requireNonEmpty(params?.targetId, 'targetId'),
        resolution: requireNonEmpty(params?.resolution, 'resolution'),
        outcome: requireNonEmpty(params?.outcome, 'outcome'),
        readback: params?.readback ?? null,
        policyAck: params?.policyAck ?? null,
        retired: params?.retired === true,
        ...(Array.isArray(params?.resolvedLeases) ? { resolvedLeases: params.resolvedLeases } : {}),
        ...(Array.isArray(params?.stopIds) ? { stopIds: params.stopIds } : {}),
        ...(keyId ? { keyId } : {}),
    };
    const signature = signPayload(reconciliation, privateKeyPem);
    return { reconciliation, signature, keyId };
}
