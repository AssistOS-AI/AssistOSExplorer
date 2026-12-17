import { target } from './robotFixtures.mjs';
// The processor's hook, with the real core wiring (core.mjs makes the coordinator and passes it to the processor): `started`,
// `fingerprint` and `changed` records go through `processBatch`, and the scanner worker does the rest. This file needs the
// shared changes of the Phase 4 report (processor `scans` option, core.mjs `scansFor`); it is not part of the Phase 4 files.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { createScratch, evidenceDirectory, scratchDirectory } from '../lib/evidence.mjs';
import { createIpcClient } from '../lib/ipc.mjs';
import { createRouterFiles } from '../lib/routerFiles.mjs';
import { createScannerWorker } from '../lib/scanner/worker.mjs';
import { scanFacts } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-model.js';
import { startCore } from '../server/core.mjs';
import { createClock, tempDir } from './helpers.mjs';
import { MARKER_STRING, createSigner, fakeYara, fileEntry, keyOf, sha256Of, startFileServer } from './scannerHelpers.mjs';
import { asItems, createStream, program } from './streamRecords.mjs';

const AGENT = 'AchillesIDE/explorer';

async function rig(t, { callModel = async () => { throw new Error('no ai'); } } = {}) {
    const dir = await tempDir(t, 'sm-hook-');
    const clock = createClock();
    const env = { ...process.env, SECURITY_MONITOR_DATA_ROOT: dir, PLOINKY_AGENT_ID: 'AchillesIDE/securityMonitorAgent' };
    const socketPath = path.join(dir, 'c.sock');
    const core = await startCore({ env, now: clock.now, startStream: false, timers: false, socketPath, secret: 's', aiAdapters: { loadModels: async () => [], callModel } });
    t.after(() => core.stop());
    const server = await startFileServer(t, { entries: new Map() });
    const yara = fakeYara();
    const worker = createScannerWorker({
        ipc: createIpcClient({ actor: { kind: 'internal', name: 'scanner' }, socketPath, secret: 's' }),
        routerFiles: createRouterFiles({ env: server.env, signImpl: createSigner().sign, idleMs: 2000 }),
        yara, scratch: createScratch({ dir: scratchDirectory(dir) }), evidenceDir: evidenceDirectory(dir), sleep: async () => {},
    });
    const stream = createStream({ at: clock.now() });
    const feed = (records) => core.processor.processBatch(asItems(records));
    const drain = async () => { let n = 0; while (n < 50 && await worker.once()) n += 1; return n; };
    return { dir, clock, core, server, yara, worker, stream, feed, drain, findings: (f = {}) => core.store.listFindings({ limit: 200, ...f }) };
}

test('records through the processor: a marker script and its executable are fetched, scanned, R8 is raised and the copy is kept', async (t) => {
    const w = await rig(t);
    await w.worker.once();
    const script = fileEntry(`#!/bin/sh\necho ${MARKER_STRING}\n`);
    const exe = fileEntry('the shell, clean');
    const prog = program(10, { agent: AGENT, exe: '/usr/bin/sh', script: { status: 'found', path: '/tmp/evil.sh', location: 'temp', dirWorldWritable: false } });
    w.server.entries.set(keyOf({ pid: prog.pid, start: prog.start, gen: prog.gen }, 'script'), script);
    w.server.entries.set(keyOf({ pid: prog.pid, start: prog.start, gen: prog.gen }, 'exe'), exe);
    w.feed([w.stream.started(prog), w.stream.fingerprint(prog, 'exe', exe.sha256), w.stream.fingerprint(prog, 'script', script.sha256)]);
    assert.equal(w.core.processor.status().pending, 0, 'the program was judged');
    assert.equal(await w.drain(), 2, 'one job per file');
    const r8 = w.findings({ rule: 'R8' });
    assert.equal(r8.length, 1);
    assert.equal(r8[0].severity, 'high');
    assert.equal(r8[0].agent, AGENT);
    assert.equal(r8[0].scan.evidence.state, 'stored');
    // The page shows that scan as text: result, matched rule with its credit, and the kept copy.
    const shown = Object.fromEntries(scanFacts(r8[0].scan));
    assert.equal(shown.Result, 'Scanned: a rule matched');
    assert.match(shown['Matched rule 1'], /secmon_test_marker/);
    assert.equal(shown['Evidence copy'], 'A copy of the file is kept');
    assert.equal(sha256Of(await fs.readFile(path.join(evidenceDirectory(w.dir), script.sha256))), script.sha256);
    // The executable scanned clean; R2 was raised for the script in /tmp (Medium), so that file is tied to a finding and kept as well.
    assert.equal(w.core.store.listFindings({ rule: 'R2' }).length, 1);
});

test('records through the processor: a finding raised after the clean scan (the program is deleted while it runs) gets its copy', async (t) => {
    const w = await rig(t);
    await w.worker.once();
    const exe = fileEntry(Buffer.concat([Buffer.from('\x7fELF'), Buffer.alloc(3000, 2)]));
    const prog = program(20, { agent: AGENT, exe: '/opt/tool/run', name: 'run' });
    const id = { pid: prog.pid, start: prog.start, gen: prog.gen };
    w.server.entries.set(keyOf(id, 'exe'), exe);
    w.feed([w.stream.started(prog), w.stream.fingerprint(prog, 'exe', exe.sha256)]);
    await w.drain();
    assert.equal(w.core.store.listFindings({ rule: 'R1' }).length, 0);
    assert.equal(fs_exists(path.join(evidenceDirectory(w.dir), exe.sha256)), false, 'clean and untied: no copy');
    // Later: the executable is deleted from disk while the program runs. The Router announces it as a same-generation
    // `changed` record with `what: 'executable'` and the program as published, without fingerprints (Ploinky deepCheck.mjs:73,
    // programState.mjs publicProgram). Review fix batch 1 (B1): this test fed an `arguments` record carrying a fingerprint,
    // a shape the Router never sends for a deletion, and so passed while the real record raised nothing.
    const { fingerprint: _none, ...published } = prog.exe;
    const deleted = { ...prog, exe: { ...published, deleted: true } };
    assert.equal('fingerprint' in deleted.exe, false);
    w.stream.advance(5000);
    w.feed([w.stream.changed(deleted, 'executable')]);
    const [r1] = w.findings({ rule: 'R1' });
    assert.ok(r1, 'R1 for the deleted executable');
    assert.equal(r1.severity, 'high');
    await w.drain();
    const after = w.core.store.getFinding(r1.id);
    assert.equal(after.scan?.evidence?.state, 'stored', JSON.stringify(after.scan));
    assert.equal(w.core.scans?.evidence?.has?.(exe.sha256) ?? true, true);
    assert.equal(sha256Of(await fs.readFile(path.join(evidenceDirectory(w.dir), exe.sha256))), exe.sha256);
    assert.equal(w.server.requests.length, 2, 'the executable was handed over twice: once to scan, once for the copy');
});

function fs_exists(file) {
    try { return require_fs().statSync(file) !== null; } catch { return false; }
}
import { createRequire } from 'node:module';
function require_fs() { return createRequire(import.meta.url)('node:fs'); }

test('a finding the scanner raises (R8, High) costs the model nothing, while the Medium findings of the same program are put to it', async (t) => {
    const prompts = [];
    const w = await rig(t, { callModel: async ({ prompt }) => { prompts.push(prompt); return JSON.stringify({ risk: 'medium', explanation: 'A marker rule matched.' }); } });
    w.core.processor.setSettings({ ...w.core.processor.settings, ai: { ...w.core.processor.settings.ai, ...target } });
    await w.worker.once();
    const script = fileEntry(`#!/bin/sh\necho ${MARKER_STRING}\n`);
    const prog = program(30, { agent: AGENT, exe: '/usr/bin/sh', script: { status: 'found', path: '/tmp/run.sh', location: 'temp', dirWorldWritable: false } });
    w.server.entries.set(keyOf({ pid: prog.pid, start: prog.start, gen: prog.gen }, 'script'), script);
    w.server.entries.set(keyOf({ pid: prog.pid, start: prog.start, gen: prog.gen }, 'exe'), fileEntry('the shell'));
    w.feed([w.stream.started(prog), w.stream.fingerprint(prog, 'exe', fileEntry('the shell').sha256), w.stream.fingerprint(prog, 'script', script.sha256)]);
    await w.drain();
    await w.core.aiIdle();
    const [r8] = w.findings({ rule: 'R8' });
    assert.ok(r8, 'the scan raised R8');
    assert.equal(r8.severity, 'high');
    assert.equal(w.core.store.getFinding(r8.id).ai, null, 'a High finding is not put to the model');
    const asked = w.findings().filter((finding) => finding.ai !== null);
    assert.ok(asked.length >= 1 && asked.every((finding) => finding.severity !== 'high'), 'the Medium findings were');
    assert.equal(prompts.length, asked.length);
});
