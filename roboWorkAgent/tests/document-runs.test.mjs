import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { createDocumentRuns } from '../server/document-runs.mjs';
import { sealDocumentRequest } from '../server/document-wire.mjs';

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
