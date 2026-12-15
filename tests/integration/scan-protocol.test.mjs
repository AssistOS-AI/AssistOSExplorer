import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { importFromSibling } from '../helpers/sibling-roots.mjs';
import { WorkflowSecurityFirewall } from '../../roboTeamAgent/server/roboflow/securityFirewall.mjs';
import { requestV2, v2Directory, sealCore, validateContext } from '../../securityFirewallAgent/tools/scan-v2.mjs';
import { writeScanResult } from '../../securityFirewallAgent/tools/scan-queue.mjs';

const hub = name => importFromSibling('ScriptaHubAgent', 'scriptahubAgent', name + '.mjs');
const { inspectSubmission } = await hub('securityFirewall-scan');
const { processQuarantine, writeQuarantineControl, decideQuarantine } = await hub('submission-quarantine');
const { DashboardStore } = await hub('dashboard-store');
const { sealRecord } = await hub('record-integrity');

test('real submission contexts admit translation and librarian feedback with brief roles', async t => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'firewall-kinds-')));
    const previous = process.env.SECURITY_FIREWALL_ANALYSIS_ID;
    process.env.SECURITY_FIREWALL_ANALYSIS_ID = 'e'.repeat(64);
    const previousKey = process.env.SCRIPTA_RECORD_KEY;
    process.env.SCRIPTA_RECORD_KEY = randomUUID();
    const store = new DashboardStore(dir);
    t.after(async () => {
        store.close();
        if (previousKey === undefined) delete process.env.SCRIPTA_RECORD_KEY;
        else process.env.SCRIPTA_RECORD_KEY = previousKey;
        if (previous === undefined) delete process.env.SECURITY_FIREWALL_ANALYSIS_ID;
        else process.env.SECURITY_FIREWALL_ANALYSIS_ID = previous;
        await fs.rm(dir, { recursive: true, force: true });
    });
    const roots = { submissions: path.join(dir, 'scans'), input: path.join(dir, 'security-firewall-input') };
    const caller = 'agent:ScriptaHubAgent/scriptahubAgent';
    const lock = process.platform === 'linux' ? undefined : async (_dir, callback) => callback();
    const owner = { id: 'user:author', email: 'author@example.test' };
    store.remember(owner);
    const original = sealRecord({ id: randomUUID(), owner: owner.id, createdAt: new Date().toISOString(),
        metadata: { kind: 'book-proposal', values: { description: 'A garden book' } }, files: [], state: 'received', task: null });
    const { bookId } = store.submit(original, {}, owner);
    for (const kind of ['translation', 'librarian-feedback']) {
        const id = randomUUID();
        const folder = path.join(dir, 'submission-quarantine', id);
        await fs.mkdir(folder, { recursive: true });
        const values = kind === 'translation' ? { targetLanguage: 'ro', note: 'Translate' } : { feedback: 'Improve this' };
        const record = sealRecord({ id, owner: owner.id, createdAt: new Date().toISOString(), state: 'received', task: null,
            metadata: { kind, values, ...(kind === 'translation' && { bookId }) }, files: [] });
        await writeQuarantineControl(folder, record);
        await fs.writeFile(path.join(folder, 'record.json'), JSON.stringify(record));
        let captured;
        const result = await inspectSubmission(folder, record, async request => {
            if (request.action === 'scan') captured = request;
            return requestV2(caller, request, roots, lock);
        });
        assert.equal(result.state, 'pending');
        assert.equal(captured.context.queue, 'add-books');
        assert.ok(captured.context.sources.every(source => source.role === 'brief'));
        const invalid = structuredClone(captured.context);
        invalid.sources[0].role = 'edit_instruction';
        assert.throws(() => validateContext(caller, invalid, values, []));
        assert.throws(() => validateContext(caller, { ...captured.context, queue: 'edit-book' }, values, []));
        await writeScanResult(v2Directory(roots.submissions, captured.identity),
            sealCore(captured.identity, { state: 'passed', findings: [], pendingChecks: [] }));
        const call = request => requestV2(caller, request, roots, lock);
        const admitted = await processQuarantine({ dataDir: dir, store, policy: {}, queue: 'add-books',
            inspect: true, lock, resolveActor: async () => owner, describe: call,
            scan: (source, data) => inspectSubmission(source, data, call) });
        assert.equal(admitted.deferred, 0);
        const change = store.db.prepare('SELECT kind,book_id FROM changes WHERE id=?').get(id);
        assert.equal(change.kind, kind);
        assert.equal(change.book_id, kind === 'translation' ? bookId : null);
    }
});

test('both consumers negotiate a scanner generation and keep observations outside their decisions', async t => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'firewall-protocol-')));
    const previous = process.env.SECURITY_FIREWALL_ANALYSIS_ID;
    const secret = process.env.SCRIPTA_RECORD_KEY;
    process.env.SECURITY_FIREWALL_ANALYSIS_ID = 'e'.repeat(64);
    process.env.SCRIPTA_RECORD_KEY = randomUUID();
    const store = new DashboardStore(dir);
    t.after(async () => {
        store.close();
        if (previous === undefined) delete process.env.SECURITY_FIREWALL_ANALYSIS_ID;
        else process.env.SECURITY_FIREWALL_ANALYSIS_ID = previous;
        if (secret === undefined) delete process.env.SCRIPTA_RECORD_KEY;
        else process.env.SCRIPTA_RECORD_KEY = secret;
        await fs.rm(dir, { recursive: true, force: true });
    });
    const roots = { objectives: path.join(dir, 'objectives'), submissions: path.join(dir, 'submissions'),
        input: path.join(dir, 'security-firewall-input') };
    const lock = process.platform === 'linux' ? undefined : async (_dir, callback) => callback();
    const calls = [];
    // Only the classifier is a fixture. The real server rechecks the staged manifest, identity and sealed result.
    const wire = (caller, root) => async request => {
        const response = await requestV2(caller, request, roots, lock);
        if (response.state === 'pending') {
            calls.push(request);
            const core = { state: 'passed', findings: [], pendingChecks: [] };
            await writeScanResult(v2Directory(root, request.identity), {
                ...sealCore(request.identity, core), observations: [{ reason: 'prompt_injection' }],
            });
        }
        return response;
    };
    const robot = 'agent:AchillesIDE/roboTeamAgent';
    const prepare = wire(robot, roots.objectives);
    const firewall = new WorkflowSecurityFirewall({ file: path.join(dir, 'controller.sqlite') },
        (_agent, _tool, request) => prepare(request));
    const reference = await firewall.quarantine('Translate a short text');
    assert.equal((await firewall.inspectObjective(reference)).state, 'pending');
    assert.deepEqual(await firewall.inspectObjective(reference), { state: 'passed', findings: [] });
    assert.equal(calls[0].context.sources[0].role, 'objective');

    const owner = { id: 'user:author', email: 'author@example.test' };
    store.remember(owner);
    const id = randomUUID();
    const source = path.join(dir, 'submission-quarantine', id);
    const record = sealRecord({ id, owner: owner.id, createdAt: new Date().toISOString(), state: 'received', task: null,
        metadata: { kind: 'book-proposal', values: { description: 'Scrie o poveste.' } }, files: [] });
    await fs.mkdir(source, { recursive: true });
    await writeQuarantineControl(source, record);
    await fs.writeFile(path.join(source, 'record.json'), JSON.stringify(record));
    const scanCall = wire('agent:ScriptaHubAgent/scriptahubAgent', roots.submissions);
    let stale = false;
    const describe = async query => {
        const policy = await scanCall(query);
        return stale ? { ...policy, analysisId: 'c'.repeat(64) } : policy;
    };
    const args = { dataDir: dir, store, policy: {}, queue: 'add-books', inspect: true, lock,
        resolveActor: async () => owner, describe, scan: (folder, data) => inspectSubmission(folder, data, scanCall) };
    assert.equal((await processQuarantine(args)).deferred, 1);
    assert.equal(calls[1].context.sources[0].role, 'brief');
    // Simulate a scanner upgrade between a completed scan and the final admission transaction.
    stale = true;
    assert.equal((await processQuarantine(args)).deferred, 1);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM tasks').get().n, 0);
    assert.equal((await processQuarantine(args)).deferred, 1);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM changes').get().n, 0);
    assert.ok(await fs.stat(path.join(source, 'record.json')));
    stale = false;
    await processQuarantine(args);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM tasks').get().n, 1);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM changes').get().n, 1);
    await assert.rejects(decideQuarantine({ ...args, user: { id: 'user:admin', roles: ['admin'] },
        submissionId: id, decision: 'reject', reviewId: 'stale' }), { status: 409 });
});
