import { createHash } from 'node:crypto';

const hash = value => createHash('sha256').update(value).digest('hex');
const fail = () => { throw Error('Invalid scan contract'); };
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const token = value => typeof value === 'string' && /^[\w:./@-]{1,200}$/.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
function canonical(value) {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (!object(value)) return fail();
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}

export function describeScanPolicy({ revision, analysisId }) {
    if (!token(revision) || !hex(analysisId)) fail();
    return { contractVersion: 2, policyId: hash(canonical({ revision, mode: 'observe' })), analysisId, mode: 'observe' };
}

export function createScanIdentity({ id, owner, workflow, queue, kind, fields, files, originalIndexes, policy, sources }) {
    if (![id, owner, workflow, queue, kind].every(token) || !object(fields) || !Array.isArray(files)
        || !Array.isArray(originalIndexes) || files.length !== originalIndexes.length
        || !exact(policy, ['contractVersion', 'policyId', 'analysisId', 'mode']) || policy.contractVersion !== 2
        || policy.mode !== 'observe' || !hex(policy.policyId) || !hex(policy.analysisId)) fail();
    const names = Object.keys(fields);
    if (names.some(name => !/^[\w.\[\]-]{1,120}$/.test(name) || typeof fields[name] !== 'string')
        || !Array.isArray(sources) || sources.length !== names.length + files.length) fail();
    const ids = new Set();
    for (const [index, source] of sources.entries()) {
        if (!object(source) || !token(source.id) || ids.has(source.id)) fail();
        ids.add(source.id);
        if (index < names.length) {
            if (!exact(source, ['id', 'role', 'field']) || source.field !== names[index]
                || !['objective', 'brief', 'edit_instruction', 'annotation'].includes(source.role)
                || (source.field === 'objective') !== (source.role === 'objective')
                || (/^annotations\.\d+\.[\w-]+$/.test(source.field)) !== (source.role === 'annotation')) fail();
        } else {
            const n = index - names.length, file = files[n], original = originalIndexes[n];
            if (!exact(source, ['id', 'role', 'originalIndex']) || source.originalIndex !== original
                || !Number.isSafeInteger(original) || original < 0 || (n && original <= originalIndexes[n - 1])
                || !exact(file, ['format', 'size', 'sha256']) || !Number.isSafeInteger(file.size) || file.size < 0
                || !hex(file.sha256) || !(source.role === 'manuscript' && ['pdf', 'docx'].includes(file.format)
                    || source.role === 'cover' && ['png', 'jpg', 'webp'].includes(file.format))) fail();
        }
    }
    const digest = hash(JSON.stringify({ fields, files }));
    const contextDigest = hash(canonical({ contractVersion: 2, id, owner, workflow, queue, kind, digest, sources,
        files: files.map((file, index) => ({ ...file, filteredIndex: index, originalIndex: originalIndexes[index] })) }));
    return { contractVersion: 2, id, digest, contextDigest, policyId: policy.policyId, analysisId: policy.analysisId, mode: 'observe' };
}

const identityKeys = ['contractVersion', 'id', 'digest', 'contextDigest', 'policyId', 'analysisId', 'mode'];
function validateIdentity(identity) {
    if (!exact(identity, identityKeys) || identity.contractVersion !== 2 || !token(identity.id)
        || ![identity.digest, identity.contextDigest, identity.policyId, identity.analysisId].every(hex) || identity.mode !== 'observe') fail();
}
const metricKeys = ['index', 'pages', 'words', 'repeated', 'transitions', 'linked', 'replacements', 'form', 'illustrated', 'empty'];
function validSemantic(value) {
    return exact(value, ['windows', 'continuity', 'centroid'])
        && Number.isSafeInteger(value.windows) && value.windows > 0
        && (value.continuity === null || (Number.isFinite(value.continuity) && Math.abs(value.continuity) <= 1))
        && Array.isArray(value.centroid) && value.centroid.length === 384 && value.centroid.every(Number.isFinite)
        && Math.abs(Math.hypot(...value.centroid) - 1) < 0.01;
}

export function validDocumentMetrics(rows) {
    return Array.isArray(rows) && rows.every(row => exact(row, row?.semantic === undefined ? metricKeys : [...metricKeys, 'semantic'])
        && metricKeys.every(key => Number.isSafeInteger(row[key]) && row[key] >= 0)
        && (row.semantic === undefined || validSemantic(row.semantic))
        && row.repeated <= row.words && row.linked <= row.transitions
        && row.form <= 1 && row.illustrated <= 1 && row.empty <= 1 && !(row.empty && row.words))
        && new Set(rows.map(row => row.index)).size === rows.length;
}

function coreProjection(core) {
    if (!object(core) || !['pending', 'passed', 'review', 'rejected', 'unavailable'].includes(core.state)
        || !Array.isArray(core.findings) || !Array.isArray(core.pendingChecks) || core.pendingChecks.length) fail();
    for (const finding of core.findings) {
        if (!object(finding) || !['review', 'rejected'].includes(finding.state) || !token(finding.reason)
            || Object.keys(finding).some(key => !['state', 'reason', 'field', 'index', 'page', 'detail', 'category', 'score', 'range', 'excerpt'].includes(key))
            || (finding.field !== undefined && (typeof finding.field !== 'string' || finding.field.length > 120))
            || ['index', 'page'].some(key => finding[key] !== undefined && (!Number.isSafeInteger(finding[key]) || finding[key] < 0))
            || ['detail', 'category', 'excerpt'].some(key => finding[key] !== undefined && (typeof finding[key] !== 'string' || finding[key].length > 4096))
            || (finding.score !== undefined && (typeof finding.score !== 'number' || !Number.isFinite(finding.score)))
            || (finding.range !== undefined && (!exact(finding.range, ['start', 'end']) || !Number.isSafeInteger(finding.range.start)
                || !Number.isSafeInteger(finding.range.end) || finding.range.start < 0 || finding.range.end < finding.range.start))) fail();
    }
    const expected = core.findings.some(f => f.state === 'rejected') ? 'rejected' : core.findings.length ? 'review' : 'passed';
    if (['passed', 'review', 'rejected'].includes(core.state) ? core.state !== expected : core.findings.length !== 0) fail();
    const { documentMetrics } = core;
    if (documentMetrics !== undefined && !validDocumentMetrics(documentMetrics)) fail();
    return { state: core.state, findings: core.findings, pendingChecks: [], ...(documentMetrics && { documentMetrics }) };
}
export function sealScanResult(identity, core) {
    validateIdentity(identity);
    const projection = coreProjection(core);
    return { ...identity, ...projection, resultDigest: hash(canonical({ identity, core: projection })) };
}
export function verifyScanResult(identity, result) {
    validateIdentity(identity);
    if (!object(result) || identityKeys.some(key => result[key] !== identity[key]) || !hex(result.resultDigest)) fail();
    const core = coreProjection(result);
    if (hash(canonical({ identity, core })) !== result.resultDigest) fail();
    return { ...core, digest: identity.digest };
}
