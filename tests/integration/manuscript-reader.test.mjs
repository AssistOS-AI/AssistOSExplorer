import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { fixturePdf, officeFixture } from '../../securityFirewallAgent/tests/document-fixtures.mjs';
import { importFromSibling, siblingPath } from '../helpers/sibling-roots.mjs';
import { DocumentController, manuscriptGraphDigest } from '../../roboTeamAgent/server/document-action-scope.mjs';
import { hashDocument } from '../../roboTeamAgent/server/document-wire.mjs';
import { RoboFlowDatabase } from '../../roboTeamAgent/server/roboflow/database.mjs';
import { createDocumentRuns } from '../../roboWorkAgent/server/document-runs.mjs';
import { createRoboWorkServer } from '../../roboWorkAgent/server/http-server.mjs';
import { invoke } from '../../roboWorkAgent/tools/robowork.mjs';


const fields = { titles: 'A manuscript' };
const parts = ['first part', 'last part'];
const binding = { taskId: 'task', bookId: 'book', executionId: 'execution', sourceDigest: 'a'.repeat(64),
    kind: 'manuscript', fieldsDigest: hashDocument(fields), partDigests: parts.map(hashDocument) };

test('controller refuses swapped manuscript parts before forwarding them to the reader', async () => {
    const calls = [];
    const controller = new DocumentController({});
    controller.invoke = async (_id, destination, action, args) => {
        calls.push({ destination, action, args });
        if (destination === 'library') return { fields, text: parts[1 - args.index] };
        assert.fail('invalid part reached the reader');
    };
    await assert.rejects(controller.readManuscript('run', binding), { code: 'DOCUMENT_REFUSED' });
    assert.equal(calls.length, 1);
});

test('controller refuses an invalid receipt before requesting another part or synthesis', async () => {
    const calls = [];
    const controller = new DocumentController({});
    controller.invoke = async (_id, destination, action, args) => {
        calls.push({ destination, action, args });
        if (destination === 'library') return { fields, text: parts[args.index] };
        return { accepted: false };
    };
    await assert.rejects(controller.readManuscript('run', binding), { code: 'DOCUMENT_REFUSED' });
    assert.deepEqual(calls.map(call => call.action), ['readPart', 'readPart']);
});


const hub = name => importFromSibling('ScriptaHubAgent', 'scriptahubAgent', name + '.mjs');
const key = () => randomBytes(32).toString('base64');
const subject = 'agent:AchillesIDE/roboTeamAgent';
const actor = 'user:admin';
const write = (file, value) => fs.writeFile(file, JSON.stringify(value), { mode: 0o600 });

async function manuscriptFixture(t, { inferHook, toolProcess = false, blank = false } = {}) {
    const [{ DashboardStore }, { saveSubmission }, { processQuarantine }, { inspectSubmission },
        { describeScanPolicy, sealScanResult }, { defaultPoints }, { contributionAgreementVersion },
        { runDocumentOperation, documentTool }, { TaskExecution }] = await Promise.all([
        hub('dashboard-store'), hub('submissions'), hub('submission-quarantine'), hub('securityFirewall-scan'),
        hub('scan-contract'), hub('points-policy'), importFromSibling('ScriptaHubAgent', 'scriptahubAgent', 'site', 'assets', 'submission-policy.js'),
        hub('document-operation'), hub('task-execution'),
    ]);
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'manuscript-integration-')));
    const library = path.join(root, 'library'), reader = path.join(root, 'reader'), controllerDir = path.join(root, 'controller');
    for (const dir of [library, reader, controllerDir]) await fs.mkdir(path.join(dir, 'server-state'), { recursive: true, mode: 0o700 });
    const priorKey = process.env.SCRIPTA_RECORD_KEY, priorAnalysis = process.env.SECURITY_FIREWALL_ANALYSIS_ID;
    process.env.SCRIPTA_RECORD_KEY = key();
    process.env.SECURITY_FIREWALL_ANALYSIS_ID = 'e'.repeat(64);
    const store = new DashboardStore(library);
    const database = new RoboFlowDatabase(path.join(controllerDir, 'roboflow.sqlite'));
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const ids = [randomUUID(), randomUUID()];
    const common = { version: 1, policyId: 'pilot', graphDigest: manuscriptGraphDigest };
    const settings = { ...common, robotId: 'robot-one', controllerKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
        libraryKey: key(), readerKey: key(), submissionIds: ids };
    const trusted = { ...common, controllerKey: publicKey.export({ type: 'spki', format: 'pem' }) };
    await write(path.join(controllerDir, 'document-controller.json'), settings);
    await write(path.join(library, 'server-state/document-reader.json'), { ...trusted, channelKey: settings.libraryKey, submissionIds: ids });
    await write(path.join(reader, 'server-state/document-reader.json'), { ...trusted, channelKey: settings.readerKey, model: 'soul_gateway/test' });
    const prompts = [];
    const runs = createDocumentRuns({ dataDir: reader, robots: { require(id) { assert.equal(id, 'robot-one'); } },
        connection: { async request(operation, payload) {
            assert.equal(operation, 'chat');
            assert.equal(payload.tools, undefined);
            const prompt = payload.messages.at(-1).content;
            prompts.push(prompt);
            if (inferHook) await inferHook(prompt);
            return { choices: [{ message: { content: prompt.startsWith('Write one editorial draft') ? 'PRIVATE EDITORIAL DRAFT' : `NOTE-${prompts.length}` } }] };
        } },
    });
    const token = key();
    const server = createRoboWorkServer({ documents: runs, internalToken: token });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await runs.close(); database.close(); store.close();
        if (priorKey === undefined) delete process.env.SCRIPTA_RECORD_KEY; else process.env.SCRIPTA_RECORD_KEY = priorKey;
        if (priorAnalysis === undefined) delete process.env.SECURITY_FIREWALL_ANALYSIS_ID; else process.env.SECURITY_FIREWALL_ANALYSIS_ID = priorAnalysis;
        await fs.rm(root, { recursive: true, force: true });
    });
    const owner = { id: 'user:author', email: 'author@example.test', displayName: 'Author', emailVerified: true };
    store.remember(owner);
    const makeDocx = await officeFixture(t);
    const paragraph = text => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const body = Array.from({ length: 700 }, (_, i) => `Grădina ${i} 🌱 ` + 'A garden manuscript paragraph with repeated words and detail. '.repeat(2));
    const document = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
        + paragraph('DOCX BEGIN MARKER') + body.map(paragraph).join('')
        + paragraph('DOCX FINAL MARKER') + '</w:body></w:document>';
    const cover = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXioAAAAASUVORK5CYII=', 'base64');
    for (const [index, id] of ids.entries()) {
        const docx = await fs.readFile(await makeDocx([], { document: document.replace('DOCX BEGIN MARKER', `DOCX BEGIN MARKER ${index}`) }));
        const pdf = Buffer.from(fixturePdf({ blank, closing: `PDF END MARKER ${index}` }));
        const form = new FormData();
        form.set('metadata', JSON.stringify({ submissionId: id, kind: 'manuscript', language: 'en',
            agreementVersion: contributionAgreementVersion, agreementAccepted: true,
            values: { titles: `A private book ${index}`, coverMode: 'upload' } }));
        form.append('documents', new Blob([pdf], { type: 'application/pdf' }), 'private-source.pdf');
        form.append('documents', new Blob([docx], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), 'private-source.docx');
        form.append('coverImage', new Blob([cover], { type: 'image/png' }), 'private-cover.png');
        const request = new Request('http://localhost/upload', { method: 'POST', body: form });
        await saveSubmission({ body: Buffer.from(await request.arrayBuffer()), contentType: request.headers.get('content-type'),
            user: owner, dataDir: library, store, policy: defaultPoints, quarantine: true });
    }
    const descriptor = describeScanPolicy({ revision: 'technical-editorial-v1', analysisId: process.env.SECURITY_FIREWALL_ANALYSIS_ID });
    const scanner = async input => input.action === 'describe' ? descriptor : sealScanResult(input.identity, { state: 'passed', findings: [], pendingChecks: [] });
    const admitted = await processQuarantine({ dataDir: library, store, policy: defaultPoints, queue: 'add-books', inspect: true,
        resolveActor: async () => owner, describe: scanner, scan: (dir, record) => inspectSubmission(dir, record, scanner) });
    assert.equal(admitted.deferred, 0);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM document_enrollments').get().n, 2);
    const messages = [];
    let loseReaderAck = false;
    const send = async (target, tool, input) => {
        messages.push({ target, tool, input });
        const caller = { kind: 'agent', id: subject };
        const envelope = { input, tool, metadata: { invocation: { sub: subject, caller, actor: caller, tool } } };
        let result;
        if (target === 'scriptahubAgent') {
            assert.equal(tool, documentTool);
            if (toolProcess) {
                const entry = siblingPath('ScriptaHubAgent', 'scriptahubAgent', 'tools', 'document-operation.mjs');
                const child = spawnSync(process.execPath, [entry], {
                    input: JSON.stringify(envelope), encoding: 'utf8', timeout: 30000,
                    env: { PLOINKY_AGENT_RUNTIME_ROOT: siblingPath('ploinky', 'Agent'), SCRIPTA_EXECUTOR_AGENT_IDS: subject,
                        SCRIPTA_DATA_DIR: library, SCRIPTA_RECORD_KEY: process.env.SCRIPTA_RECORD_KEY },
                });
                assert.equal(child.status, 0);
                assert.doesNotMatch(child.stdout + child.stderr, /DOCX FINAL MARKER|private-source|controllerKey/);
                result = JSON.parse(child.stdout);
            } else result = await runDocumentOperation({ store, dataDir: library, input, subject });
        } else {
            assert.equal(target, 'roboWorkAgent');
            result = await invoke(envelope, tool,
                { env: { ROBOWORK_INTERNAL_TOKEN: token, ROBOWORK_SERVICE_PORT: String(server.address().port) } });
            if (loseReaderAck) { loseReaderAck = false; throw Error('lost reader acknowledgement'); }
        }
        messages.push({ result });
        return result;
    };
    return { ids, store, library, prompts, messages, database, TaskExecution, expectedBody: body.join('\n'),
        controller: new DocumentController({ database, send }), loseNextReaderAck() { loseReaderAck = true; } };
}

const linuxSkip = process.platform !== 'linux' && process.env.ROBOWORK_REQUIRE_BWRAP !== '1'
    ? 'requires Linux Bubblewrap and Poppler' : false;

test('multipart manuscript remains private through signed extraction, replay and synthesis', { skip: linuxSkip, timeout: 180000 }, async t => {
    assert.equal(process.platform, 'linux', 'ROBOWORK_REQUIRE_BWRAP requires Linux');
    const f = await manuscriptFixture(t, { toolProcess: true });
    const ordinary = new f.TaskExecution(f.store, f.library);
    assert.deepEqual(ordinary.snapshot(subject, { batchId: 'legacy', taskType: 'add-book' }).taskIds, []);
    const task = f.store.db.prepare('SELECT id AS task_id FROM tasks WHERE change_id=?').get(f.ids[0]);
    assert.equal(ordinary.claim(subject, { runId: 'legacy', taskId: task.task_id, taskType: 'add-book' }).task, null);
    f.loseNextReaderAck();
    const first = await f.controller.request({ action: 'start', submissionId: f.ids[0] }, actor);
    assert.equal(first.state, 'paused');
    assert.equal(f.prompts.length, 1);
    const result = await f.controller.request({ action: 'resume', runId: first.runId }, actor);
    assert.equal(result.state, 'complete');
    const partPrompts = f.prompts.slice(0, -1);
    const content = prompt => JSON.parse(prompt.slice(prompt.indexOf('\n') + 1));
    const input = partPrompts.map(prompt => content(prompt).text).join('');
    assert.ok(partPrompts.length >= 2 && Buffer.byteLength(input) > 65536);
    assert.match(input, /Historical essay discussing[\s\S]*PDF END MARKER 0[\s\S]*DOCX BEGIN MARKER 0/);
    assert.ok(input.endsWith(`DOCX BEGIN MARKER 0\n${f.expectedBody}\nDOCX FINAL MARKER`));
    const final = f.prompts.at(-1);
    assert.ok(final.startsWith('Write one editorial draft'));
    assert.deepEqual(content(final).notes, partPrompts.map((_, i) => `NOTE-${i + 1}`));
    assert.doesNotMatch(f.prompts.join('\n'), /private-cover|private-source|iVBORw0KGgo/);
    assert.doesNotMatch(JSON.stringify({ messages: f.messages, result }), /DOCX FINAL MARKER|Historical essay|PRIVATE EDITORIAL DRAFT|private-source/);
    const row = f.store.db.prepare('SELECT state,draft FROM document_assignments WHERE submission_id=?').get(f.ids[0]);
    assert.equal(row.state, 'revoked');
    assert.equal(row.draft, 'PRIVATE EDITORIAL DRAFT');
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM document_parts').get().n, 0);
    const turns = f.database.db.prepare('SELECT * FROM document_turns').all();
    assert.equal(JSON.parse(turns[0].binding).partDigests.length, partPrompts.length);
    assert.doesNotMatch(JSON.stringify(turns), /DOCX FINAL MARKER|NOTE-1|PRIVATE EDITORIAL DRAFT/);
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM task_publications').get().n, 0);
    assert.equal(f.database.db.prepare('SELECT count(*) AS n FROM workflow_runs').get().n, 0);
    assert.equal((await f.controller.request({ action: 'start', submissionId: f.ids[0] }, actor)).runId, result.runId);
    assert.equal(f.prompts.length, partPrompts.length + 1);
});

test('a PDF without page text stops before the other document can produce a partial draft', { skip: linuxSkip }, async t => {
    const f = await manuscriptFixture(t, { blank: true });
    const result = await f.controller.request({ action: 'start', submissionId: f.ids[0] }, actor);
    assert.equal(result.state, 'paused');
    assert.deepEqual(f.prompts, []);
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM document_parts').get().n, 0);
});

test('a source changed after enrollment cannot be claimed', { skip: linuxSkip, timeout: 180000 }, async t => {
    assert.equal(process.platform, 'linux', 'ROBOWORK_REQUIRE_BWRAP requires Linux');
    const f = await manuscriptFixture(t);
    const dir = path.join(f.library, 'inbox', f.ids[1]);
    const record = JSON.parse(await fs.readFile(path.join(dir, 'record.json'), 'utf8'));
    const file = path.join(dir, record.files[0].name);
    const bytes = await fs.readFile(file);
    bytes[bytes.indexOf('PDF END MARKER')] ^= 1;
    await fs.writeFile(file, bytes);
    const result = await f.controller.request({ action: 'start', submissionId: f.ids[1] }, actor);
    assert.equal(result.state, 'paused');
    assert.equal(f.prompts.length, 0);
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM document_assignments').get().n, 0);
});


test('cancellation during a manuscript part fences the late model reply', { skip: linuxSkip, timeout: 180000 }, async t => {
    assert.equal(process.platform, 'linux', 'ROBOWORK_REQUIRE_BWRAP requires Linux');
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const f = await manuscriptFixture(t, { inferHook: async () => { started.resolve(); await release.promise; } });
    const reserved = await f.controller.request({ action: 'reserve', submissionId: f.ids[0] }, actor);
    const pending = f.controller.request({ action: 'resume', runId: reserved.runId }, actor);
    await Promise.race([started.promise, pending.then(() => assert.fail('model did not start'))]);
    const revoked = await f.controller.request({ action: 'revoke', runId: reserved.runId }, actor);
    release.resolve();
    assert.equal(revoked.state, 'revoked');
    assert.equal((await pending).state, 'revoked');
    assert.equal(f.store.db.prepare('SELECT draft FROM document_assignments WHERE submission_id=?').get(f.ids[0]).draft, null);
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM document_parts').get().n, 0);
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM task_publications').get().n, 0);
});
