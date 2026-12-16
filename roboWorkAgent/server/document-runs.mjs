import { createHash } from 'node:crypto';
import { mkdir, realpath, lstat, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { documentDenied, exactKeys, hashDocument, loadDocumentConfig, openDocumentRequest, manuscriptGraphDigest, manuscriptLimits, validManuscriptFields, validManuscriptPart } from './document-wire.mjs';
import { runDocumentSandbox } from './document-sandbox.mjs';

const SUBJECT = 'agent:AchillesIDE/roboTeamAgent';
const AUDIENCE = 'agent:AchillesIDE/roboWorkAgent';
const ID = /^[A-Za-z0-9_-]{1,128}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
const scopeKeys = ['runId', 'phaseId', 'robotId', 'runtimeTaskId', 'generation', 'submissionId'];
const denied = () => { throw documentDenied(); };

export function createDocumentRuns({ dataDir, robots, connection, sandbox = runDocumentSandbox, now = Date.now }) {
    const stateDir = path.join(dataDir, 'server-state');
    const configFile = path.join(stateDir, 'document-reader.json');
    const controllers = new Map();
    let db, closed = false, ready;
    const initialize = () => ready ||= (async () => {
        if (!path.isAbsolute(dataDir) || await realpath(dataDir) !== dataDir) denied();
        await mkdir(stateDir, { mode: 0o700, recursive: true });
        if (await realpath(stateDir) !== stateDir) denied();
        const info = await lstat(stateDir);
        if (!info.isDirectory()) denied();
        const privateDir = path.join(stateDir, 'document-runs');
        await mkdir(privateDir, { mode: 0o700, recursive: true });
        if (await realpath(privateDir) !== privateDir) denied();
        const privateInfo = await lstat(privateDir);
        if (!privateInfo.isDirectory() || (privateInfo.mode & 0o077)) denied();
        const file = path.join(privateDir, 'receipts.sqlite');
        try { const stat = await lstat(file); if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077)) denied(); }
        catch (error) {
            if (error.code !== 'ENOENT') throw error;
            const handle = await open(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
            await handle.close();
        }
        db = new DatabaseSync(file);
        db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; CREATE TABLE IF NOT EXISTS runs (run_id TEXT PRIMARY KEY, scope TEXT NOT NULL, revoked INTEGER NOT NULL, operation TEXT, request_hash TEXT, state TEXT, draft TEXT)");
        db.exec('CREATE TABLE IF NOT EXISTS submissions (submission_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, scope TEXT NOT NULL, generation INTEGER NOT NULL, revoked INTEGER NOT NULL, binding TEXT)');
        db.exec(`CREATE TABLE IF NOT EXISTS manuscript_ops (
            run_id TEXT NOT NULL, idx INTEGER NOT NULL, operation TEXT NOT NULL, request_hash TEXT NOT NULL,
            bytes INTEGER NOT NULL, state TEXT NOT NULL, result TEXT,
            PRIMARY KEY(run_id,idx), UNIQUE(run_id,operation))`);
        db.exec("UPDATE manuscript_ops SET state='interrupted' WHERE state='running'");
        // A crash cannot safely establish whether inference completed. Never repeat it.
        db.exec("UPDATE runs SET state='interrupted' WHERE state='running'");
    })();
    function row(runId) { return db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId); }
    function current(claims, scope) {
        const record = row(claims.runId);
        if (!record || record.revoked || record.scope !== scope || record.state !== 'running') denied();
    }
    function fence(claims, scope, binding) {
        const entry = db.prepare('SELECT * FROM submissions WHERE submission_id=?').get(claims.submissionId);
        if (!entry) {
            if (claims.generation !== 1) denied();
            db.prepare('INSERT INTO submissions VALUES (?,?,?,?,0,?)').run(claims.submissionId, claims.runId, scope, claims.generation, binding);
        } else if (entry.run_id === claims.runId) {
            if (entry.scope !== scope || entry.generation !== claims.generation || (binding && entry.binding && entry.binding !== binding)) denied();
            if (binding && !entry.binding) db.prepare('UPDATE submissions SET binding=? WHERE submission_id=?').run(binding, claims.submissionId);
        } else {
            if (!entry.revoked || claims.generation !== entry.generation + 1 || (binding && entry.binding && binding !== entry.binding)) denied();
            db.prepare('UPDATE submissions SET run_id=?,scope=?,generation=?,revoked=0,binding=? WHERE submission_id=?').run(claims.runId, scope, claims.generation, entry.binding || binding, claims.submissionId);
        }
    }
    const validOutput = (value, limit) => typeof value === 'string' && value.isWellFormed()
        && Boolean(value.trim()) && Buffer.byteLength(value) <= limit;
    async function inferInSandbox({ claims, config, refresh, check, limit, input }) {
        const controller = new AbortController();
        controllers.set(claims.runId, controller);
        let checking = false, calls = 0, brokerResult;
        const timer = setInterval(() => {
            if (checking) return;
            checking = true;
            refresh().then(check).catch(() => controller.abort()).finally(() => { checking = false; });
        }, 250);
        try {
            if (typeof robots?.require !== 'function') denied();
            await robots.require(claims.robotId);
            const result = await sandbox({ ...input, signal: controller.signal, infer: async (prompt, signal) => {
                if (++calls !== 1 || !signal || signal.aborted || controller.signal.aborted) denied();
                await refresh(); check();
                const response = await connection.request('chat', { model: config.model, messages: [{ role: 'user', content: prompt }], stream: false }, signal);
                await refresh(); check();
                const message = response?.choices?.[0]?.message;
                if (signal.aborted || message?.tool_calls || message?.function_call || !validOutput(message?.content, limit)) denied();
                brokerResult = message.content;
                return brokerResult;
            } });
            if (calls !== 1 || controller.signal.aborted || !validOutput(result, limit) || result !== brokerResult) denied();
            await refresh(); check();
            return result;
        } finally { clearInterval(timer); controllers.delete(claims.runId); }
    }
    async function dispatch(input) {
        try {
            if (closed) denied();
            const config = await loadDocumentConfig(configFile);
            const opened = openDocumentRequest(input, { config, subject: SUBJECT, audience: AUDIENCE, tool: 'document_run', now: now() });
            const { claims, args } = opened;
            await initialize();
            if (closed) denied();
            const scope = hashDocument(Object.fromEntries(scopeKeys.map(key => [key, claims[key]])));
            const refresh = async () => { opened.assertCurrent(await loadDocumentConfig(configFile), now()); if (closed) denied(); };
            if (claims.action === 'revoke') {
                const v2 = exactKeys(args, ['receiptVersion']) && args.receiptVersion === 2;
                if (!v2 && !exactKeys(args, [])) denied();
                await refresh();
                db.exec('BEGIN IMMEDIATE');
                try {
                    fence(claims, scope, null);
                    const existing = row(claims.runId);
                    if (existing && existing.scope !== scope) denied();
                    if (existing) db.prepare('UPDATE runs SET revoked=1, draft=NULL WHERE run_id=?').run(claims.runId);
                    else db.prepare('INSERT INTO runs (run_id,scope,revoked) VALUES (?,?,1)').run(claims.runId, scope);
                    db.prepare('UPDATE submissions SET revoked=1 WHERE submission_id=?').run(claims.submissionId);
                    db.prepare("UPDATE manuscript_ops SET state='revoked', result=NULL WHERE run_id=?").run(claims.runId);
                    db.exec('COMMIT');
                } catch (error) { db.exec('ROLLBACK'); throw error; }
                controllers.get(claims.runId)?.abort();
                return opened.respond(v2 ? { receiptVersion: 2, revoked: true } : { revoked: true });
            }
            if (config.graphDigest === manuscriptGraphDigest) {
                const part = claims.action === 'readPart';
                if ((!part && claims.action !== 'finish') || !exactKeys(args, part ? ['binding', 'index', 'text', 'fields'] : ['binding', 'fields'])
                    || !validManuscriptFields(args.binding, args.fields) || (part && !validManuscriptPart(args.binding, args.index, args.text))
                    || typeof config.model !== 'string' || !config.model || config.model.length > 256 || !connection?.request) denied();
                const idx = part ? args.index : args.binding.partDigests.length;
                const requestHash = hashDocument({ scope, action: claims.action, args, policyId: claims.policyId, graphDigest: claims.graphDigest });
                await refresh();
                let existing, notes;
                db.exec('BEGIN IMMEDIATE');
                try {
                    fence(claims, scope, hashDocument(args.binding));
                    const run = row(claims.runId);
                    if (run && (run.scope !== scope || run.revoked)) denied();
                    if (!run) db.prepare('INSERT INTO runs (run_id,scope,revoked) VALUES (?,?,0)').run(claims.runId, scope);
                    existing = db.prepare('SELECT * FROM manuscript_ops WHERE run_id=? AND idx=?').get(claims.runId, idx);
                    if (existing && (existing.operation !== claims.operationId || existing.request_hash !== requestHash || existing.state !== 'complete')) denied();
                    if (!existing) {
                        const previous = db.prepare('SELECT idx, state, bytes, result FROM manuscript_ops WHERE run_id=? ORDER BY idx').all(claims.runId);
                        if (previous.length !== idx || previous.some((item, index) =>
                            item.idx !== index || item.state !== 'complete' || !validOutput(item.result, manuscriptLimits.note))) denied();
                        const bytes = part ? Buffer.byteLength(args.text) : 0;
                        if (previous.reduce((total, item) => total + item.bytes, bytes) > manuscriptLimits.text) denied();
                        if (!part) notes = previous.map(item => item.result);
                        db.prepare("INSERT INTO manuscript_ops VALUES (?,?,?,?,?,'running',NULL)")
                            .run(claims.runId, idx, claims.operationId, requestHash, bytes);
                    }
                    db.exec('COMMIT');
                } catch (error) { db.exec('ROLLBACK'); throw error; }
                const check = () => {
                    const run = row(claims.runId);
                    const op = db.prepare('SELECT * FROM manuscript_ops WHERE run_id=? AND idx=?').get(claims.runId, idx);
                    if (!run || run.revoked || run.scope !== scope || !op || op.state !== 'running') denied();
                };
                const limit = part ? manuscriptLimits.note : 65536;
                if (existing) {
                    await refresh();
                    const run = row(claims.runId);
                    if (!run || run.revoked || run.scope !== scope || !validOutput(existing.result, limit)) denied();
                    return opened.respond(part ? { accepted: true } : { draft: existing.result });
                }
                const result = await inferInSandbox({ claims, config, refresh, check, limit,
                    input: { mode: part ? 'part' : 'final', fields: args.fields, text: args.text, notes } });
                db.exec('BEGIN IMMEDIATE');
                try {
                    check();
                    db.prepare("UPDATE manuscript_ops SET state='complete',result=? WHERE run_id=? AND idx=?").run(result, claims.runId, idx);
                    db.exec('COMMIT');
                } catch (error) { db.exec('ROLLBACK'); throw error; }
                return opened.respond(part ? { accepted: true } : { draft: result });
            }
            if (!exactKeys(args, ['binding', 'fields']) || !exactKeys(args.binding, ['taskId', 'bookId', 'executionId', 'sourceDigest'])
                || !['taskId', 'bookId', 'executionId'].every(key => ID.test(args.binding[key])) || !DIGEST.test(args.binding.sourceDigest)
                || !args.fields || Object.getPrototypeOf(args.fields) !== Object.prototype
                || Object.values(args.fields).some(value => typeof value !== 'string')
                || Buffer.byteLength(JSON.stringify(args.fields)) > 65536
                || createHash('sha256').update(JSON.stringify({ fields: args.fields, files: [] })).digest('hex') !== args.binding.sourceDigest
                || typeof config?.model !== 'string' || !config.model || config.model.length > 256 || !connection?.request) denied();
            const requestHash = hashDocument({ scope, action: claims.action, args, policyId: claims.policyId, graphDigest: claims.graphDigest });
            await refresh();
            db.exec('BEGIN IMMEDIATE');
            let existing;
            try {
                fence(claims, scope, hashDocument(args.binding));
                existing = row(claims.runId);
                if (existing && (existing.scope !== scope || existing.revoked || existing.operation !== claims.operationId || existing.request_hash !== requestHash)) denied();
                if (!existing) db.prepare("INSERT INTO runs (run_id,scope,revoked,operation,request_hash,state) VALUES (?,?,0,?,?,'running')").run(claims.runId, scope, claims.operationId, requestHash);
                else if (existing.state !== 'complete') denied();
                db.exec('COMMIT');
            } catch (error) { db.exec('ROLLBACK'); throw error; }
            if (existing) { await refresh(); const latest = row(claims.runId); if (!latest || latest.revoked || latest.state !== 'complete' || latest.scope !== scope) denied(); return opened.respond({ draft: latest.draft }); }
            const check = () => current(claims, scope);
            const draft = await inferInSandbox({ claims, config, refresh, check, limit: 65536, input: { fields: args.fields } });
            db.exec('BEGIN IMMEDIATE');
            try { check(); db.prepare("UPDATE runs SET state='complete', draft=? WHERE run_id=?").run(draft, claims.runId); db.exec('COMMIT'); }
            catch (error) { db.exec('ROLLBACK'); throw error; }
            return opened.respond({ draft });
        } catch { throw documentDenied(); }
    }
    async function close() {
        closed = true;
        for (const controller of controllers.values()) controller.abort();
        try { if (ready) await ready; db?.close(); } catch { /* unavailable */ }
    }
    return { dispatch, close };
}
