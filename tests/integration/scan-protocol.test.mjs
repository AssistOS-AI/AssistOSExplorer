import { createPloinkyTaskContext } from '../../roboTeamAgent/copilot/src/lib/ploinky/ploinkyTaskContext.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { importFromSibling } from '../helpers/sibling-roots.mjs';
import { WorkflowInputGuard } from '../../roboTeamAgent/server/roboflow/inputGuard.mjs';
import { requestV2, v2Directory, sealCore, validateContext } from '../../inputGuardAgent/tools/scan-v2.mjs';
import { runScanAttempt, scanStatus, writeScanResult } from '../../inputGuardAgent/tools/scan-queue.mjs';
import { retryScan as resetSubmission } from '../../inputGuardAgent/tools/submission-scans.mjs';

const hub = name => importFromSibling('ScriptaHubAgent', 'scriptahubAgent', name + '.mjs');
const { inspectSubmission, retryScan } = await hub('inputGuard-scan');
const { processQuarantine, writeQuarantineControl, decideQuarantine } = await hub('submission-quarantine');
const { DashboardStore } = await hub('dashboard-store');
const { sealRecord } = await hub('record-integrity');

test('real submission contexts admit translation and librarian feedback with brief roles', async t => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'input-guard-kinds-')));
    const previous = process.env.INPUT_GUARD_ANALYSIS_ID;
    process.env.INPUT_GUARD_ANALYSIS_ID = 'e'.repeat(64);
    const previousKey = process.env.SCRIPTA_RECORD_KEY;
    process.env.SCRIPTA_RECORD_KEY = randomUUID();
    const store = new DashboardStore(dir);
    t.after(async () => {
        store.close();
        if (previousKey === undefined) delete process.env.SCRIPTA_RECORD_KEY;
        else process.env.SCRIPTA_RECORD_KEY = previousKey;
        if (previous === undefined) delete process.env.INPUT_GUARD_ANALYSIS_ID;
        else process.env.INPUT_GUARD_ANALYSIS_ID = previous;
        await fs.rm(dir, { recursive: true, force: true });
    });
    const roots = { submissions: path.join(dir, 'scans'), input: path.join(dir, 'input-guard-input') };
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
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'input-guard-protocol-')));
    const previous = process.env.INPUT_GUARD_ANALYSIS_ID;
    const secret = process.env.SCRIPTA_RECORD_KEY;
    process.env.INPUT_GUARD_ANALYSIS_ID = 'e'.repeat(64);
    process.env.SCRIPTA_RECORD_KEY = randomUUID();
    const store = new DashboardStore(dir);
    t.after(async () => {
        store.close();
        if (previous === undefined) delete process.env.INPUT_GUARD_ANALYSIS_ID;
        else process.env.INPUT_GUARD_ANALYSIS_ID = previous;
        if (secret === undefined) delete process.env.SCRIPTA_RECORD_KEY;
        else process.env.SCRIPTA_RECORD_KEY = secret;
        await fs.rm(dir, { recursive: true, force: true });
    });
    const roots = { objectives: path.join(dir, 'objectives'), submissions: path.join(dir, 'submissions'),
        input: path.join(dir, 'input-guard-input') };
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
    const guard = new WorkflowInputGuard({ file: path.join(dir, 'controller.sqlite') },
        (_agent, _tool, request) => prepare(request));
    const reference = await guard.quarantine('Translate a short text');
    assert.equal((await guard.inspectObjective(reference)).state, 'pending');
    assert.deepEqual(await guard.inspectObjective(reference), { state: 'passed', findings: [] });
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

test('callbacks reject reserved operations and untracked tasks before creating a client', async () => {
    const clients = [];
    const context = await createPloinkyTaskContext({ context: { workingDir: '/work' }, robotId: 'example',
        createClient: async agent => {
            clients.push(agent);
            return { callToolWithoutWait: async () => ({ metadata: { taskId: 'known' } }),
                getTaskStatus: async () => ({ status: 'running' }) };
        } });
    for (const tool of ['workflow_intake_admit', 'inputGuard_inspect_input', ' INPUTGUARD_INSPECT_INPUT ', 'securityFirewall_inspect_input']) {
        await assert.rejects(context.dispatch({ path: '/agent-call', body: { agent: 'alias', tool } }), { statusCode: 403 });
    }
    await assert.rejects(context.dispatch({ path: '/task-status', body: { agent: 'other', taskId: 'unknown' } }));
    await assert.rejects(context.dispatch({ path: '/task-started', body: { task: { agentName: 'other', taskId: 'unknown', toolName: 'forged' } } }));
    assert.deepEqual(clients, []);
    await context.dispatch({ path: '/agent-call', body: { agent: 'ordinary', tool: 'allowed' } });
    assert.equal((await context.dispatch({ path: '/task-status', body: { agent: 'ordinary', taskId: 'known' } })).status, 'running');
    await assert.rejects(context.dispatch({ path: '/task-status', body: { agent: 'alias', taskId: 'known' } }));
    assert.deepEqual(clients, ['ordinary']);
});

test('the scanner and objective consumer preserve old pins and reject conflicting pins', async t => {
    const keys = ['INPUT_GUARD_ANALYSIS_ID', 'SECURITY_FIREWALL_ANALYSIS_ID'];
    for (const key of keys) {
        const previous = process.env[key];
        t.after(() => {
            if (previous === undefined) delete process.env[key];
            else process.env[key] = previous;
        });
    }
    const { v2Policy } = await import('../../inputGuardAgent/tools/scan-v2.mjs');
    const guard = new WorkflowInputGuard({ file: '/unused' }, async (agent, tool, input) => {
        assert.equal(agent, 'inputGuardAgent');
        assert.equal(tool, 'inputGuard_inspect_input');
        assert.equal(input.action, 'describe');
        return v2Policy();
    });
    guard.objective = async () => 'A garden book';
    const id = randomUUID();
    delete process.env.INPUT_GUARD_ANALYSIS_ID;
    process.env.SECURITY_FIREWALL_ANALYSIS_ID = 'a'.repeat(64);
    assert.equal((await guard.objectiveIdentity({ id })).identity.analysisId, 'a'.repeat(64));
    process.env.INPUT_GUARD_ANALYSIS_ID = 'b'.repeat(64);
    assert.throws(v2Policy);
    await assert.rejects(guard.objectiveIdentity({ id }));
});

test('an exhausted scan restarts on a resumed objective and on an explicit submission retry', async t => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'input-guard-exhausted-')));
    const previous = process.env.INPUT_GUARD_ANALYSIS_ID;
    process.env.INPUT_GUARD_ANALYSIS_ID = 'e'.repeat(64);
    t.after(async () => {
        if (previous === undefined) delete process.env.INPUT_GUARD_ANALYSIS_ID;
        else process.env.INPUT_GUARD_ANALYSIS_ID = previous;
        await fs.rm(dir, { recursive: true, force: true });
    });
    const roots = { objectives: path.join(dir, 'objectives'), submissions: path.join(dir, 'submissions'), input: path.join(dir, 'input-guard-input') };
    const lock = process.platform === 'linux' ? undefined : async (_dir, callback) => callback();
    let directory;
    const exhaust = async digest => {
        for (let i = 0; i < 3; i++) await runScanAttempt(directory, async () => { throw Error('Inspector failed'); }, digest, 1 + i * 600_000);
    };

    const guard = new WorkflowInputGuard({ file: path.join(dir, 'controller.sqlite') }, (_agent, _tool, request) => {
        if (request.identity) directory = v2Directory(roots.objectives, request.identity);
        return requestV2('agent:AchillesIDE/roboTeamAgent', request, roots, lock);
    });
    const objective = await guard.quarantine('Describe the garden');
    assert.equal((await guard.inspectObjective(objective)).state, 'pending');
    await exhaust('unused');
    assert.equal((await guard.inspectObjective(objective)).state, 'unavailable');
    assert.equal((await guard.inspectObjective(objective)).state, 'unavailable');
    assert.equal((await guard.inspectObjective(objective, { retryScan: true })).state, 'pending');

    // ScriptaHub builds both requests. The scanner's published schema must accept them.
    const { tools: [{ inputSchema }] } = JSON.parse(await fs.readFile(new URL('../../inputGuardAgent/mcp-config.json', import.meta.url), 'utf8'));
    const caller = 'agent:ScriptaHubAgent/scriptahubAgent';
    for (const version of [2, 1]) {
        if (version === 1) delete process.env.INPUT_GUARD_ANALYSIS_ID;
        const id = randomUUID();
        const source = path.join(dir, 'submission-quarantine', id);
        await fs.mkdir(source, { recursive: true });
        const record = { id, owner: 'user:author', metadata: { kind: 'book-proposal', values: { description: 'A garden book' } }, files: [] };
        let digest;
        const actions = [];
        const call = async request => {
            assert.ok(inputSchema.properties.action.enum.includes(request.action));
            assert.deepEqual(Object.keys(request).filter(key => !Object.hasOwn(inputSchema.properties, key)), []);
            assert.equal(request.contractVersion ?? 1, version);
            actions.push(request.action);
            if (request.action === 'scan') ({ digest } = request);
            if (version === 2) {
                if (request.identity) directory = v2Directory(roots.submissions, request.identity);
                return requestV2(caller, request, roots, lock);
            }
            if (request.action === 'retry') return resetSubmission(caller, request.id, request.digest, { root: roots.submissions, lock });
            // The version 1 scan request has a fixed folder, so its job is created here.
            assert.equal(request.action, 'scan');
            directory = path.join(roots.submissions, `${request.id}_${request.digest}`);
            await fs.mkdir(directory, { recursive: true });
            return scanStatus(directory, request.digest, Date.now(), lock);
        };
        const scan = async () => (await inspectSubmission(source, record, call)).state;
        assert.equal(await scan(), 'pending');
        assert.equal(await retryScan(source, record, call), false);
        await exhaust(digest);
        assert.equal(await scan(), 'unavailable');
        assert.equal(await scan(), 'unavailable');
        assert.equal(await retryScan(source, record, call), true);
        assert.equal(await scan(), 'pending');
        assert.equal(actions.filter(action => action === 'retry').length, 2);
    }
});
