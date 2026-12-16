import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { documentDenied, exactKeys, hashDocument, loadDocumentConfig, manuscriptGraphDigest, manuscriptLimits,
    sealDocumentRequest, validManuscriptBinding, validManuscriptFields, validManuscriptPart } from './document-wire.mjs';
import { loadAgentClient } from './run-client.mjs';

export { manuscriptGraphDigest };

// This graph is controller code. The workspace graph, task text and model have no say in its transitions.
export const documentGraphDigest = hashDocument({
    version: 1, queue: 'add-books', kind: 'book-proposal', child: 'create-book',
    steps: ['claim', 'read', 'document_run', 'storeDraft', 'revoke'], publication: false,
});
const destinations = {
    library: ['scriptahubAgent', 'agent:ScriptaHubAgent/scriptahubAgent', 'scriptahub_document_operation'],
    reader: ['roboWorkAgent', 'agent:AchillesIDE/roboWorkAgent', 'document_run'],
};
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const requireValid = value => { if (!value) throw documentDenied(); };
const summary = row => ({ runId: row.id, state: row.state, generation: row.generation });
const digestPattern = /^[a-f0-9]{64}$/;
const configPath = database => path.join(path.dirname(database.file), 'document-controller.json');

async function sendOperation(agent, tool, input) {
    const client = await (await loadAgentClient())(agent);
    try {
        const response = await client.callTool(tool, input, { timeoutMs: 105000 });
        if (response?.isError || response?.error) throw documentDenied();
        if (Array.isArray(response?.content)) return JSON.parse(response.content.find(item => item.type === 'text').text);
        return response;
    } finally { await client.close(); }
}

function verifiedConfiguration(config) {
    requireValid(config && config.version === 1 && [documentGraphDigest, manuscriptGraphDigest].includes(config.graphDigest)
        && validId(config.policyId) && validId(config.robotId) && Array.isArray(config.submissionIds)
        && config.submissionIds.every(validId) && config.libraryKey !== config.readerKey
        && typeof config.controllerKey === 'string' && config.controllerKey.startsWith('-----BEGIN PRIVATE KEY-----'));
    for (const key of [config.libraryKey, config.readerKey]) {
        requireValid(typeof key === 'string' && Buffer.from(key, 'base64').length === 32
            && Buffer.from(key, 'base64').toString('base64') === key);
    }
    return config;
}

function verifyBinding(binding) {
    requireValid(exactKeys(binding, ['taskId', 'bookId', 'executionId', 'sourceDigest'])
        && [binding.taskId, binding.bookId, binding.executionId].every(validId)
        && typeof binding.sourceDigest === 'string' && digestPattern.test(binding.sourceDigest));
}

export class DocumentController {
    constructor({ database, send = sendOperation, now = Date.now }) {
        this.database = database;
        this.send = send;
        this.now = now;
        this.active = new Map();
    }

    initialize() {
        this.database.initialize();
        this.database.db.exec(`CREATE TABLE IF NOT EXISTS document_turns (
            id TEXT PRIMARY KEY, submission_id TEXT NOT NULL, actor TEXT NOT NULL, generation INTEGER NOT NULL,
            scope TEXT NOT NULL, policy_id TEXT NOT NULL, settings_hash TEXT NOT NULL, state TEXT NOT NULL,
            binding TEXT, draft_digest TEXT, updated_at INTEGER NOT NULL, UNIQUE(submission_id,generation))`);
    }

    row(id) {
        const row = this.database.db.prepare('SELECT * FROM document_turns WHERE id=?').get(id);
        requireValid(row);
        return row;
    }

    async settings() {
        return verifiedConfiguration(await loadDocumentConfig(configPath(this.database)));
    }

    // Only the signed administrator route can enter this controller. Never serialize the service keys or prompt.
    async request(input, actor) {
        requireValid(typeof actor === 'string' && /^user:.+/.test(actor) && actor.length <= 256);
        this.initialize();
        if (input?.action === 'start' || input?.action === 'reserve') {
            requireValid(exactKeys(input, ['action', 'submissionId']) && validId(input.submissionId));
            const config = await this.settings();
            const { submissionId } = input;
            requireValid(config.submissionIds.includes(submissionId));
            // Reconcile legacy terminal cancellations before allowing a new generation.
            const previous = this.database.db.prepare('SELECT * FROM document_turns WHERE submission_id=? ORDER BY generation DESC LIMIT 1').get(submissionId);
            if (previous?.state === 'revoked') {
                this.database.db.prepare("UPDATE document_turns SET state='revoking' WHERE id=? AND state='revoked'").run(previous.id);
                await this.fence(previous.id);
            }
            const id = this.database.transaction(() => {
                const prior = this.database.db.prepare('SELECT * FROM document_turns WHERE submission_id=? ORDER BY generation DESC LIMIT 1').get(submissionId);
                if (prior && prior.state !== 'revoked') return prior.id;
                const scope = { runId: randomUUID(), phaseId: randomUUID(), robotId: config.robotId,
                    runtimeTaskId: randomUUID(), generation: (prior?.generation ?? 0) + 1, submissionId };
                this.database.db.prepare(`INSERT INTO document_turns
                    (id,submission_id,actor,generation,scope,policy_id,settings_hash,state,updated_at)
                    VALUES(?,?,?,?,?,?,?,'reserved',?)`).run(scope.runId, submissionId, actor, scope.generation,
                    JSON.stringify(scope), config.policyId, hashDocument(config), this.now());
                return scope.runId;
            });
            return input.action === 'reserve' ? summary(this.row(id)) : this.drive(id);
        }
        requireValid(exactKeys(input, ['action', 'runId']) && validId(input.runId));
        const row = this.row(input.runId);
        if (input.action === 'status') return summary(row);
        if (input.action === 'resume') return this.drive(row.id);
        requireValid(input.action === 'revoke');
        if (['revoked', 'complete'].includes(row.state)) return summary(row);
        this.database.db.prepare("UPDATE document_turns SET state='revoking',updated_at=? WHERE id=?").run(this.now(), row.id);
        return this.fence(row.id);
    }

    drive(id) {
        const row = this.row(id);
        if (['complete', 'revoked'].includes(row.state)) return summary(row);
        if (row.state === 'revoking') return this.fence(id);
        if (this.active.has(id)) return this.active.get(id);
        const running = this.process(id).catch(() => {
            this.database.db.prepare("UPDATE document_turns SET state='paused',updated_at=? WHERE id=? AND state IN ('reserved','reading')")
                .run(this.now(), id);
            return summary(this.row(id));
        }).finally(() => this.active.delete(id));
        this.active.set(id, running);
        return running;
    }

    async invoke(id, destination, action, args) {
        const config = await this.settings();
        const current = this.row(id);
        const revoking = action === 'revoke';
        requireValid(current.policy_id === config.policyId && (revoking
            ? current.state === 'revoking'
            : current.state === 'reading' && config.submissionIds.includes(current.submission_id)
                && current.settings_hash === hashDocument(config)));
        const [agent, audience, tool] = destinations[destination];
        const key = [id, destination, action];
        if (revoking) key.push(2);
        if (action === 'readPart') key.push(args.index);
        const operationId = hashDocument(key);
        const peer = { ...config, channelKey: destination === 'reader' ? config.readerKey : config.libraryKey };
        const request = sealDocumentRequest({ config: peer, audience, tool, action, scope: JSON.parse(current.scope),
            args, operationId, now: this.now() });
        const response = request.openReply(await this.send(agent, tool, request.input));
        if (!revoking) {
            requireValid(hashDocument(await this.settings()) === current.settings_hash && this.row(id).state === 'reading');
        }
        return response;
    }

    async readProposal(id, binding) {
        const source = await this.invoke(id, 'library', 'read', { binding });
        requireValid(exactKeys(source, ['fields']) && source.fields && Object.getPrototypeOf(source.fields) === Object.prototype
            && Object.values(source.fields).every(value => typeof value === 'string'));
        const manifest = JSON.stringify({ fields: source.fields, files: [] });
        requireValid(Buffer.byteLength(manifest) <= 65536 && createHash('sha256').update(manifest).digest('hex') === binding.sourceDigest);
        return this.invoke(id, 'reader', 'read', { binding, fields: source.fields });
    }

    async readManuscript(id, binding) {
        let fields;
        let bytes = 0;
        // The two services retain receipts. Replaying a part after a pause never needs
        // manuscript text or intermediate notes in the controller database.
        for (let index = 0; index < binding.partDigests.length; index++) {
            const part = await this.invoke(id, 'library', 'readPart', { binding, index });
            requireValid(exactKeys(part, ['fields', 'text']) && validManuscriptFields(binding, part.fields)
                && validManuscriptPart(binding, index, part.text));
            bytes += Buffer.byteLength(part.text);
            requireValid(bytes <= manuscriptLimits.text);
            fields = part.fields;
            const receipt = await this.invoke(id, 'reader', 'readPart', { binding, index, fields, text: part.text });
            requireValid(exactKeys(receipt, ['accepted']) && receipt.accepted === true);
        }
        return this.invoke(id, 'reader', 'finish', { binding, fields });
    }

    async process(id) {
        this.database.db.prepare("UPDATE document_turns SET state='reading',updated_at=? WHERE id=? AND state IN ('reserved','paused','reading')")
            .run(this.now(), id);
        const receipt = await this.invoke(id, 'library', 'claim', {});
        const { draftDigest, ...binding } = receipt;
        const manuscript = (await this.settings()).graphDigest === manuscriptGraphDigest;
        if (manuscript) requireValid(validManuscriptBinding(binding));
        else verifyBinding(binding);
        const current = this.row(id);
        requireValid(!current.binding || hashDocument(JSON.parse(current.binding)) === hashDocument(binding));
        this.database.db.prepare("UPDATE document_turns SET binding=? WHERE id=? AND state='reading'").run(JSON.stringify(binding), id);
        let committed = draftDigest;
        if (committed === undefined) {
            const reply = manuscript ? await this.readManuscript(id, binding) : await this.readProposal(id, binding);
            requireValid(exactKeys(reply, ['draft']) && typeof reply.draft === 'string' && reply.draft.trim()
                && Buffer.byteLength(reply.draft) <= 65536);
            const saved = await this.invoke(id, 'library', 'storeDraft', { binding, draft: reply.draft });
            requireValid(exactKeys(saved, ['draftDigest']) && saved.draftDigest === hashDocument(reply.draft));
            committed = saved.draftDigest;
        }
        requireValid(typeof committed === 'string' && digestPattern.test(committed));
        this.database.db.prepare("UPDATE document_turns SET state='revoking',draft_digest=?,updated_at=? WHERE id=? AND state='reading'")
            .run(committed, this.now(), id);
        return this.fence(id);
    }

    async fence(id) {
        // Never allow a replacement until both services durably acknowledge the fence.
        const responses = await Promise.allSettled(['library', 'reader'].map(target => this.invoke(id, target, 'revoke', { receiptVersion: 2 })));
        const [library, reader] = responses;
        if (library.status === 'fulfilled' && reader.status === 'fulfilled'
            && exactKeys(reader.value, ['receiptVersion', 'revoked']) && reader.value.receiptVersion === 2 && reader.value.revoked === true) {
            const receipt = library.value;
            const committed = exactKeys(receipt, ['receiptVersion', 'disposition', 'draftDigest'])
                && receipt.receiptVersion === 2 && receipt.disposition === 'committed'
                && typeof receipt.draftDigest === 'string' && digestPattern.test(receipt.draftDigest);
            const cancelled = exactKeys(receipt, ['receiptVersion', 'disposition'])
                && receipt.receiptVersion === 2 && receipt.disposition === 'cancelled';
            const current = this.row(id);
            if ((committed && (!current.draft_digest || current.draft_digest === receipt.draftDigest))
                || (cancelled && !current.draft_digest)) {
                this.database.db.prepare("UPDATE document_turns SET state=?,draft_digest=?,updated_at=? WHERE id=? AND state='revoking'")
                    .run(committed ? 'complete' : 'revoked', committed ? receipt.draftDigest : null, this.now(), id);
            }
        }
        return summary(this.row(id));
    }
}
