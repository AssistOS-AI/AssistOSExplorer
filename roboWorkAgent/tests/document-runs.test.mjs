import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { createDocumentRuns } from '../server/document-runs.mjs';
import { sealDocumentRequest, manuscriptGraphDigest, hashDocument } from '../server/document-wire.mjs';

test('private reader replays one receipt and revocation fences subsequent work', async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'document-runs-')));
    await mkdir(path.join(root, 'server-state'), { mode: 0o700 });
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const config = { version: 1, policyId: 'policy-v1', graphDigest: 'a'.repeat(64), channelKey: randomBytes(32).toString('base64'), model: 'soul_gateway/test', controllerKey: publicKey.export({ type: 'spki', format: 'pem' }) };
    await writeFile(path.join(root, 'server-state/document-reader.json'), JSON.stringify(config), { mode: 0o600 });
    const signer = { ...config, controllerKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
    const scope = { runId: 'run1', phaseId: 'phase1', robotId: 'robot1', runtimeTaskId: 'task1', submissionId: 'submission1', generation: 1 };
    const fields = { title: 'Book' };
    const binding = { taskId: 'task', bookId: 'book', executionId: 'exec', sourceDigest: createHash('sha256').update(JSON.stringify({ fields, files: [] })).digest('hex') };
    const seal = (action, args, operationId, override = scope) => sealDocumentRequest({ config: signer, audience: 'agent:AchillesIDE/roboWorkAgent', tool: 'document_run', action, scope: override, args, operationId });
    let calls = 0;
    const connection = { request: async (operation, payload) => { calls++; assert.equal(operation, 'chat'); assert.equal(payload.model, config.model); assert.equal(payload.tools, undefined); return { choices: [{ message: { content: 'Draft' } }] }; } };
    let started, release;
    const entered = new Promise(resolve => { started = resolve; });
    const blocked = new Promise(resolve => { release = resolve; });
    let changeStarted;
    const changeEntered = new Promise(resolve => { changeStarted = resolve; });
    const sandbox = async ({ fields: inputFields, infer, signal }) => {
        if (inputFields.title === 'Pending') { started(); await blocked; }
        if (inputFields.title === 'Change') {
            changeStarted();
            await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
            throw new Error('aborted');
        }
        if (inputFields.title === 'Interrupted') throw new Error('simulated interruption');
        return infer('fixed prompt', signal);
    };
    const runs = createDocumentRuns({ dataDir: root, connection, sandbox, robots: { require: async () => ({}) } });
    try {
        const first = seal('read', { binding, fields }, 'op1');
        assert.deepEqual(first.openReply(await runs.dispatch(first.input)), { draft: 'Draft' });
        const retry = seal('read', { binding, fields }, 'op1');
        assert.deepEqual(retry.openReply(await runs.dispatch(retry.input)), { draft: 'Draft' });
        assert.equal(calls, 1);
        await assert.rejects(runs.dispatch(seal('read', { binding, fields }, 'op2').input));
        await assert.rejects(runs.dispatch(seal('read', { binding, fields }, 'other', { ...scope, runId: 'other' }).input));
        const revoke = seal('revoke', {}, 'revoke1');
        assert.deepEqual(revoke.openReply(await runs.dispatch(revoke.input)), { revoked: true });
        await assert.rejects(runs.dispatch(retry.input));
        const future = { ...scope, generation: 2 };
        await assert.rejects(runs.dispatch(seal('read', { binding, fields }, 'op3', future).input));
        const next = seal('read', { binding, fields }, 'next', { ...scope, runId: 'next', generation: 2 });
        assert.deepEqual(next.openReply(await runs.dispatch(next.input)), { draft: 'Draft' });
        const pendingScope = { ...scope, runId: 'run2', submissionId: 'submission2' };
        const pendingFields = { title: 'Pending' };
        const pendingBinding = { ...binding, sourceDigest: createHash('sha256').update(JSON.stringify({ fields: pendingFields, files: [] })).digest('hex') };
        const pending = runs.dispatch(seal('read', { binding: pendingBinding, fields: pendingFields }, 'op4', pendingScope).input);
        await entered;
        await runs.dispatch(seal('revoke', {}, 'revoke2', pendingScope).input);
        release();
        await assert.rejects(pending);
        assert.equal(calls, 2);
        const changeScope = { ...scope, runId: 'run4', submissionId: 'submission4' };
        const changeFields = { title: 'Change' };
        const changeBinding = { ...binding, sourceDigest: createHash('sha256').update(JSON.stringify({ fields: changeFields, files: [] })).digest('hex') };
        const changing = runs.dispatch(seal('read', { binding: changeBinding, fields: changeFields }, 'op6', changeScope).input);
        await changeEntered;
        await writeFile(path.join(root, 'server-state/document-reader.json'), JSON.stringify({ ...config, policyId: 'changed' }), { mode: 0o600 });
        await assert.rejects(changing);
        await writeFile(path.join(root, 'server-state/document-reader.json'), JSON.stringify(config), { mode: 0o600 });
        const interruptedScope = { ...scope, runId: 'run3', submissionId: 'submission3' };
        const interruptedFields = { title: 'Interrupted' };
        const interruptedBinding = { ...binding, sourceDigest: createHash('sha256').update(JSON.stringify({ fields: interruptedFields, files: [] })).digest('hex') };
        const interrupted = seal('read', { binding: interruptedBinding, fields: interruptedFields }, 'op5', interruptedScope);
        await assert.rejects(runs.dispatch(interrupted.input));
        await runs.close();
        const restarted = createDocumentRuns({ dataDir: root, connection, sandbox, robots: { require: async () => ({}) } });
        try { await assert.rejects(restarted.dispatch(interrupted.input)); }
        finally { await restarted.close(); }
    } finally { await runs.close(); await rm(root, { recursive: true, force: true }); }
});


test('manuscript parts replay in order and finish uses all notes', async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'document-manuscript-')));
    await mkdir(path.join(root, 'server-state'), { mode: 0o700 });
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const config = { version: 1, policyId: 'policy-v1', graphDigest: manuscriptGraphDigest, channelKey: randomBytes(32).toString('base64'), model: 'test', controllerKey: publicKey.export({ type: 'spki', format: 'pem' }) };
    await writeFile(path.join(root, 'server-state/document-reader.json'), JSON.stringify(config), { mode: 0o600 });
    const signer = { ...config, controllerKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
    const scope = { runId: 'run', phaseId: 'phase', robotId: 'robot', runtimeTaskId: 'task', submissionId: 'submission', generation: 1 };
    const fields = { title: 'Book' }, parts = ['first', 'second'];
    const binding = { taskId: 'task', bookId: 'book', executionId: 'exec', sourceDigest: 'a'.repeat(64), kind: 'manuscript', fieldsDigest: hashDocument(fields), partDigests: parts.map(hashDocument) };
    const seal = (action, args, operationId) => sealDocumentRequest({ config: signer, audience: 'agent:AchillesIDE/roboWorkAgent', tool: 'document_run', action, scope, args, operationId });
    let calls = 0;
    const runs = createDocumentRuns({ dataDir: root, robots: { require: async () => ({}) }, connection: { request: async () => ({ choices: [{ message: { content: `note${++calls}` } }] }) }, sandbox: async ({ mode, text, notes, infer, signal }) => { if (mode === 'final') assert.deepEqual(notes, ['note1', 'note2']); else assert.ok(parts.includes(text)); return infer('fixed', signal); } });
    try {
        const request = index => seal('readPart', { binding, index, text: parts[index], fields }, `part${index}`);
        await assert.rejects(runs.dispatch(request(1).input));
        const first = request(0);
        assert.deepEqual(first.openReply(await runs.dispatch(first.input)), { accepted: true });
        assert.deepEqual(first.openReply(await runs.dispatch(first.input)), { accepted: true });
        await assert.rejects(runs.dispatch(seal('readPart', { binding, index: 0, text: 'changed', fields }, 'part0').input));
        await assert.rejects(runs.dispatch(seal('finish', { binding, fields }, 'finish').input));
        await runs.dispatch(request(1).input);
        const finish = seal('finish', { binding, fields }, 'finish');
        assert.deepEqual(finish.openReply(await runs.dispatch(finish.input)), { draft: 'note3' });
        assert.equal(calls, 3);
        await runs.dispatch(seal('revoke', {}, 'revoke').input);
        await assert.rejects(runs.dispatch(finish.input));
    } finally { await runs.close(); await rm(root, { recursive: true, force: true }); }
});

test('manuscript interrupted calls cannot repeat and revocation fences a late result', async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'document-recovery-')));
    await mkdir(path.join(root, 'server-state'), { mode: 0o700 });
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const config = { version: 1, policyId: 'policy-v1', graphDigest: manuscriptGraphDigest, channelKey: randomBytes(32).toString('base64'), model: 'test', controllerKey: publicKey.export({ type: 'spki', format: 'pem' }) };
    await writeFile(path.join(root, 'server-state/document-reader.json'), JSON.stringify(config), { mode: 0o600 });
    const signer = { ...config, controllerKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
    const fields = { title: 'Book' }, text = 'manuscript';
    const binding = { taskId: 'task', bookId: 'book', executionId: 'exec', sourceDigest: 'a'.repeat(64), kind: 'manuscript', fieldsDigest: hashDocument(fields), partDigests: [hashDocument(text)] };
    const scope = id => ({ runId: id, phaseId: 'phase', robotId: 'robot', runtimeTaskId: 'task', submissionId: id, generation: 1 });
    const seal = (id, action, args, operationId) => sealDocumentRequest({ config: signer, audience: 'agent:AchillesIDE/roboWorkAgent', tool: 'document_run', action, scope: scope(id), args, operationId });
    const request = id => seal(id, 'readPart', { binding, index: 0, text, fields }, 'part');
    let release, entered, calls = 0;
    const started = new Promise(resolve => { entered = resolve; });
    const waiting = new Promise(resolve => { release = resolve; });
    let mode = 'interrupt';
    const sandbox = async ({ infer, signal }) => {
        if (mode === 'interrupt') throw new Error('interrupted');
        if (mode === 'wait') { entered(); await waiting; }
        if (mode === 'twice') { await infer('prompt', signal); return infer('prompt', signal); }
        return infer('prompt', signal);
    };
    const options = { dataDir: root, robots: { require: async () => ({}) }, sandbox, connection: { request: async () => { calls++; return { choices: [{ message: { content: mode === 'long' ? 'x'.repeat(1025) : 'note' } }] }; } } };
    let runs = createDocumentRuns(options);
    try {
        await assert.rejects(runs.dispatch(request('interrupted').input));
        await runs.close();
        runs = createDocumentRuns(options);
        mode = 'normal';
        await assert.rejects(runs.dispatch(request('interrupted').input));
        assert.equal(calls, 0);
        mode = 'long';
        await assert.rejects(runs.dispatch(request('overflow').input));
        assert.equal(calls, 1);
        mode = 'twice';
        await assert.rejects(runs.dispatch(request('twice').input));
        assert.equal(calls, 2);
        mode = 'wait';
        const pending = runs.dispatch(request('cancel').input);
        await started;
        await runs.dispatch(seal('cancel', 'revoke', {}, 'revoke').input);
        release();
        await assert.rejects(pending);
        assert.equal(calls, 2);
        await assert.rejects(runs.dispatch(request('cancel').input));
    } finally { await runs.close(); await rm(root, { recursive: true, force: true }); }
});
