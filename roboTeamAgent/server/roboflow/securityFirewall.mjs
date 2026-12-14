import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { loadAgentClient } from '../run-client.mjs';
import { invalid } from './graph.mjs';
import { securityFirewallEdgeId, securityFirewallNodeId } from './securityFirewall-state.mjs';

const quarantineId = /^[a-f0-9-]{36}$/;
const digest = text => createHash('sha256').update(text).digest('hex');

async function callAgent(agent, tool, input) {
    const createClient = await loadAgentClient();
    const client = await createClient(agent);
    try {
        const response = await client.callTool(tool, input);
        const value = Array.isArray(response?.content)
            ? JSON.parse(response.content.find(item => item.type === 'text').text) : response;
        if (response?.isError || !value || value.error) throw Error('securityFirewall request failed');
        return value;
    } finally { await client.close(); }
}

export class WorkflowSecurityFirewall {
    constructor(database, call = callAgent) {
        this.database = database;
        this.folder = path.join(path.dirname(database.file), 'quarantine');
        this.call = call;
    }

    enabled(workflowId) {
        this.database.initialize();
        return !this.database.db.prepare('SELECT 1 FROM workflow_security_firewall_disabled WHERE workflow_id=?').get(workflowId);
    }

    configure(workflowId, input, actor) {
        if (typeof input.enabled !== 'boolean') throw invalid('Choose whether securityFirewall is enabled.');
        if (!input.enabled && input.confirmed !== true) throw invalid('Confirm disabling securityFirewall before saving.');
        return this.database.transaction(() => {
            if (input.enabled) this.database.db.prepare('DELETE FROM workflow_security_firewall_disabled WHERE workflow_id=?').run(workflowId);
            else this.database.db.prepare(`INSERT INTO workflow_security_firewall_disabled VALUES (?, ?, ?)
                ON CONFLICT(workflow_id) DO UPDATE SET actor=excluded.actor, changed_at=excluded.changed_at`)
                .run(workflowId, actor, new Date().toISOString());
            return { enabled: input.enabled };
        });
    }

    prepareRun(graph, input, quarantine) {
        if (!quarantine && !graph.securityFirewallInput) return { graph, input };
        return { graph: withSecurityFirewall(graph), input: { ...input, securityFirewallEnabled: this.enabled(graph.id),
            securityFirewallInput: graph.securityFirewallInput, ...(quarantine ? { quarantine } : {}) } };
    }

    async quarantine(objective) {
        await fs.mkdir(this.folder, { recursive: true, mode: 0o700 });
        if (!(await fs.lstat(this.folder)).isDirectory()) throw Error('Invalid workflow quarantine directory');
        const id = randomUUID();
        await fs.writeFile(path.join(this.folder, id), objective, { flag: 'wx', mode: 0o600 });
        return { id, sha256: digest(objective) };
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

    async inspect(flow, { objectiveApproved = false } = {}) {
        if (flow.quarantine && flow.securityFirewallEnabled && !objectiveApproved) {
            const result = await this.inspectObjective(flow.quarantine);
            if (result.state !== 'passed') return result;
        }
        let deferred = 0;
        let awaitingReview = 0;
        const reviewItems = [];
        if (flow.securityFirewallInput) {
            let after;
            do {
                const response = await this.call(flow.securityFirewallInput.agent, 'workflow_intake_admit',
                    { workflowId: flow.workflowTypeId, queue: flow.securityFirewallInput.queue, inspect: flow.securityFirewallEnabled, ...(after ? { after } : {}) });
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

    async inspectObjective(quarantine) {
        const fields = { objective: await this.objective(quarantine) };
        const files = [];
        const prepared = await this.call('securityFirewallAgent', 'securityFirewall_inspect_input', { action: 'prepare', id: quarantine.id, fields, files });
        if (!quarantineId.test(prepared.id || '')) return { state: 'unavailable' };
        let result;
        try {
            result = prepared.state ? prepared
                : await this.call('securityFirewallAgent', 'securityFirewall_inspect_input', { action: 'inspect', id: prepared.id });
            if (result.digest !== digest(JSON.stringify({ fields, files }))
                || (result.state === 'review' && !Array.isArray(result.findings))) return { state: 'unavailable' };
            return result;
        } finally {
            if (result?.state !== 'pending') await this.discardObjectiveScan(prepared.id);
        }
    }

    async discardObjectiveScan(id) {
        if (!quarantineId.test(id || '')) return;
        await this.call('securityFirewallAgent', 'securityFirewall_inspect_input', { action: 'discard', id }).catch(() => {});
    }
}

function withSecurityFirewall(graph) {
    const edge = { id: securityFirewallEdgeId, sourceTaskId: securityFirewallNodeId, targetTaskId: graph.entryTaskId, sourcePort: 'right', targetPort: 'left' };
    const entry = graph.layout?.[graph.entryTaskId] || { x: 60, y: 60 };
    const layout = Object.fromEntries(Object.entries(graph.layout || {}).map(([id, point]) => [id, { ...point, x: point.x + 240 }]));
    return { ...graph, entryTaskId: securityFirewallNodeId,
        tasks: [{ id: securityFirewallNodeId, kind: 'securityFirewall', name: 'securityFirewall', skillsets: [] }, ...graph.tasks],
        edges: [edge, ...graph.edges],
        layout: { ...layout, [securityFirewallNodeId]: entry } };
}
