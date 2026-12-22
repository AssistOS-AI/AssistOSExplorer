import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { loadAgentClient } from '../run-client.mjs';
import { invalid } from './graph.mjs';
import { describeScanPolicy, createScanIdentity, verifyScanResult } from './scan-contract.mjs';
import { inputGuardEdgeId, inputGuardNodeId } from './inputGuard-state.mjs';

// Preserve a pinned scan policy during upgrades. A conflicting pair is an
// invalid v2 pin, never a request to fall back to unversioned inspection.
export function inputGuardAnalysisId() {
    const { INPUT_GUARD_ANALYSIS_ID: current, SECURITY_FIREWALL_ANALYSIS_ID: previous } = process.env;
    if (current !== undefined && previous !== undefined && current !== previous) return '';
    return current ?? previous;
}

const quarantineId = /^[a-f0-9-]{36}$/;
const digest = text => createHash('sha256').update(text).digest('hex');
const editorialReasons = new Set(['sexually_explicit', 'sexual_exploitation', 'graphic_violence', 'violent_extremism',
    'hate_or_harassment', 'self_harm', 'dangerous_activity', 'privacy_or_abuse', 'harmful_advice', 'classification-uncertain']);

function objectiveResult(result, id, expectedDigest, length) {
    if (!result || (result.id !== undefined && result.id !== id)
        || (result.contractVersion !== undefined && result.contractVersion !== 1)
        || result.digest !== expectedDigest) return { state: 'unavailable' };
    if (result.state === 'pending') return (result.findings === undefined || Array.isArray(result.findings) && !result.findings.length)
        && (result.pendingChecks === undefined || Array.isArray(result.pendingChecks) && !result.pendingChecks.length)
        ? { state: 'pending' } : { state: 'unavailable' };
    if (!Array.isArray(result.findings) || (result.pendingChecks !== undefined
        && (!Array.isArray(result.pendingChecks) || result.pendingChecks.length))) return { state: 'unavailable' };
    const findings = result.findings;
    if (findings.some(finding => !finding || finding.field !== 'objective' || finding.index !== undefined || finding.page !== undefined
        || (finding.range !== undefined && (!Number.isSafeInteger(finding.range?.start) || !Number.isSafeInteger(finding.range?.end)
            || finding.range.start < 0 || finding.range.end <= finding.range.start || finding.range.end > length))
        || !((finding.state === 'review' && editorialReasons.has(finding.reason))
            || (finding.state === 'rejected' && finding.reason === 'control-characters')))) return { state: 'unavailable' };
    const state = findings.some(finding => finding.state === 'rejected') ? 'rejected'
        : findings.length ? 'review' : 'passed';
    return result.state === state ? { state, findings: findings.map(({ field, reason, state, range }) =>
        ({ field, reason, state, ...(range && { range: { start: range.start, end: range.end } }) })) } : { state: 'unavailable' };
}

async function callAgent(agent, tool, input) {
    const createClient = await loadAgentClient();
    const client = await createClient(agent);
    try {
        const response = await client.callTool(tool, input);
        const value = Array.isArray(response?.content)
            ? JSON.parse(response.content.find(item => item.type === 'text').text) : response;
        if (response?.isError || !value || value.error) throw Error('Input Guard request failed');
        return value;
    } finally { await client.close(); }
}

export class WorkflowInputGuard {
    constructor(database, call = callAgent) {
        this.database = database;
        this.folder = path.join(path.dirname(database.file), 'quarantine');
        this.call = call;
    }

    enabled(workflowId) {
        this.database.initialize();
        return !this.database.db.prepare('SELECT 1 FROM workflow_input_guard_disabled WHERE workflow_id=?').get(workflowId);
    }

    configure(workflowId, input, actor) {
        if (typeof input.enabled !== 'boolean') throw invalid('Choose whether Input Guard is enabled.');
        if (!input.enabled && input.confirmed !== true) throw invalid('Confirm disabling Input Guard before saving.');
        return this.database.transaction(() => {
            if (input.enabled) this.database.db.prepare('DELETE FROM workflow_input_guard_disabled WHERE workflow_id=?').run(workflowId);
            else this.database.db.prepare(`INSERT INTO workflow_input_guard_disabled VALUES (?, ?, ?)
                ON CONFLICT(workflow_id) DO UPDATE SET actor=excluded.actor, changed_at=excluded.changed_at`)
                .run(workflowId, actor, new Date().toISOString());
            return { enabled: input.enabled };
        });
    }

    prepareRun(graph, input, quarantine) {
        if (!quarantine && !graph.inputGuardInput) return { graph, input };
        return { graph: withInputGuard(graph), input: { ...input, inputGuardEnabled: this.enabled(graph.id),
            inputGuardInput: graph.inputGuardInput, ...(quarantine ? { quarantine } : {}) } };
    }

    async quarantine(objective) {
        await fs.mkdir(this.folder, { recursive: true, mode: 0o700 });
        if (!(await fs.lstat(this.folder)).isDirectory()) throw Error('Invalid workflow quarantine directory');
        const id = randomUUID();
        await fs.writeFile(path.join(this.folder, id), objective, { flag: 'wx', mode: 0o600 });
        return { id, sha256: digest(objective), scanReferences: [], ...(inputGuardAnalysisId() !== undefined && { contractVersion: 2 }) };
    }

    async objective(reference) {
        if (!quarantineId.test(reference?.id || '')) throw Error('Invalid workflow quarantine reference');
        const handle = await fs.open(path.join(this.folder, reference.id), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try {
            const text = await handle.readFile('utf8');
            if (digest(text) !== reference.sha256) throw Error('Workflow input changed in quarantine');
            return text;
        } finally { await handle.close(); }
    }

    async discard(reference) {
        if (quarantineId.test(reference?.id || '')) await fs.rm(path.join(this.folder, reference.id), { force: true });
    }

    async inspect(flow, { objectiveApproved = false, retryScan = false, rememberScan, forgetScan } = {}) {
        if (flow.quarantine && flow.inputGuardEnabled && !objectiveApproved) {
            const result = await this.inspectObjective(flow.quarantine, { retryScan, rememberScan, forgetScan });
            if (result.state !== 'passed') return result;
        }
        let deferred = 0;
        let awaitingReview = 0;
        const reviewItems = [];
        if (flow.inputGuardInput) {
            let after;
            do {
                const response = await this.call(flow.inputGuardInput.agent, 'workflow_intake_admit',
                    { workflowId: flow.workflowTypeId, queue: flow.inputGuardInput.queue, inspect: flow.inputGuardEnabled, ...(after ? { after } : {}) });
                if (response.state !== 'passed' || (response.cursor && (!quarantineId.test(response.cursor) || after && response.cursor <= after))) {
                    return { state: 'unavailable' };
                }
                const pending = response.deferred ?? 0;
                const review = response.awaitingReview ?? 0;
                if (![pending, review, deferred + pending, awaitingReview + review].every(
                    count => Number.isSafeInteger(count) && count >= 0
                )) return { state: 'unavailable' };
                deferred += pending;
                awaitingReview += review;
                if (Array.isArray(response.reviewItems)) {
                    for (const item of response.reviewItems) {
                        if (!quarantineId.test(item?.submissionId) || !Array.isArray(item.findings)) continue;
                        const findings = item.findings.flatMap(finding => typeof finding?.message === 'string' ? [{
                            message: finding.message,
                            ...(typeof finding.field === 'string' && { field: finding.field }),
                            ...(Number.isSafeInteger(finding.index) && { index: finding.index }),
                            ...(Number.isSafeInteger(finding.page) && { page: finding.page })
                        }] : []);
                        if (!findings.length) continue;
                        reviewItems.push({ submissionId: item.submissionId, createdAt: item.createdAt,
                            state: item.state === 'rejected' ? 'rejected' : 'review', kind: item.kind, findings });
                    }
                }
                after = response.cursor;
            } while (after);
        }
        return { state: 'passed', ...(deferred > 0 && { deferred }), ...(awaitingReview > 0 && { awaitingReview }),
            ...(reviewItems.length && { reviewItems }) };
    }

    async objectiveIdentity(quarantine) {
        const fields = { objective: await this.objective(quarantine) };
        const analysisId = inputGuardAnalysisId();
        if (analysisId === undefined) {
            if (quarantine.contractVersion === 2) throw Error('A version 2 scan is required');
            return { fields };
        }
        const policy = describeScanPolicy({ revision: 'technical-editorial-v1', analysisId });
        const descriptor = await this.call('inputGuardAgent', 'inputGuard_inspect_input', { action: 'describe', contractVersion: 2 });
        if (!descriptor || Object.keys(descriptor).sort().join() !== Object.keys(policy).sort().join()
            || Object.keys(policy).some(key => descriptor[key] !== policy[key])) throw Error('Incompatible scan policy');
        const context = { owner: 'agent:AchillesIDE/roboTeamAgent', workflow: 'objective', queue: 'objective', kind: 'objective',
            originalIndexes: [], sources: [{ id: 'objective', field: 'objective', role: 'objective' }] };
        return { fields, context, identity: createScanIdentity({ id: quarantine.id, fields, files: [], policy, ...context }) };
    }

    async reviewMatches(quarantine, review) {
        const { identity } = await this.objectiveIdentity(quarantine);
        if (!identity) return review.version === 1;
        return review.version === 2 && ['contextDigest', 'policyId', 'analysisId'].every(key => review[key] === identity[key]);
    }

    async inspectObjective(quarantine, { retryScan = false, rememberScan, forgetScan } = {}) {
        const { fields, context, identity } = await this.objectiveIdentity(quarantine);
        const files = [];
        const binding = identity ? { contractVersion: 2, identity } : {};
        const reference = { id: quarantine.id, ...binding };
        if (rememberScan) await rememberScan(reference);
        const readScan = async () => {
            const prepared = await this.call('inputGuardAgent', 'inputGuard_inspect_input',
                { action: 'prepare', id: quarantine.id, fields, files, ...binding, ...(identity ? { context } : {}) });
            if (prepared.id !== quarantine.id) return null;
            const result = prepared.state ? prepared : await this.call('inputGuardAgent', 'inputGuard_inspect_input',
                { action: 'inspect', id: quarantine.id, ...binding });
            if (!identity) return { result, core: result };
            try { return { result, core: verifyScanResult(identity, result) }; } catch { return null; }
        };
        const inputDigest = digest(JSON.stringify({ fields, files }));
        let scan = await readScan();
        // The scanner keeps an exhausted scan. Replace it once, and only on its own answer for this input.
        // The saved reference still names the scan if the discard fails.
        if (retryScan && scan?.core.state === 'unavailable' && scan.core.digest === inputDigest) {
            if (!await this.discardObjectiveScan(quarantine.id, identity)) return { state: 'unavailable' };
            scan = await readScan();
        }
        if (!scan) return { state: 'unavailable' };
        const { result, core } = scan;
        const validated = objectiveResult(core, quarantine.id, inputDigest, fields.objective.length);
        if (['passed', 'review', 'rejected'].includes(validated.state)) {
            if (await this.discardObjectiveScan(quarantine.id, identity)) await forgetScan?.(reference);
        }
        if (identity && validated.state === 'review') Object.assign(validated, { version: 2,
            contextDigest: identity.contextDigest, policyId: identity.policyId, analysisId: identity.analysisId, resultDigest: result.resultDigest });
        return validated;
    }

    async discardObjectiveScan(id, identity, objectiveSha256) {
        if (!quarantineId.test(id || '')) return false;
        const binding = identity ? { contractVersion: 2, identity }
            : objectiveSha256 !== undefined ? { contractVersion: 2, objectiveSha256 } : {};
        const result = await this.call('inputGuardAgent', 'inputGuard_inspect_input',
            { action: 'discard', id, ...binding }).catch(() => null);
        return result?.ok === true;
    }

}

function withInputGuard(graph) {
    const edge = { id: inputGuardEdgeId, sourceTaskId: inputGuardNodeId, targetTaskId: graph.entryTaskId, sourcePort: 'right', targetPort: 'left' };
    const entry = graph.layout?.[graph.entryTaskId] || { x: 60, y: 60 };
    const layout = Object.fromEntries(Object.entries(graph.layout || {}).map(([id, point]) => [id, { ...point, x: point.x + 240 }]));
    return { ...graph, entryTaskId: inputGuardNodeId,
        tasks: [{ id: inputGuardNodeId, kind: 'inputGuard', name: 'Input Guard', skillsets: [] }, ...graph.tasks],
        edges: [edge, ...graph.edges],
        layout: { ...layout, [inputGuardNodeId]: entry } };
}
