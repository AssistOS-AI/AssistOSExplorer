// The High findings of a program (DS004 "Learning from a finding"): `learn` and the likely-benign label must see every High
// finding about the program, whatever the key it was stored under. Over-warning is accepted, a missed one is not.
import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeFinding } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-contract.js';
import { isAiSuggestion, isLikelyBenign } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-model.js';
import * as baseline from '../lib/baseline.mjs';
import * as learn from '../lib/learn.mjs';
import { AGENT, SHA, openCore } from './coreRig.mjs';
import { program } from './streamRecords.mjs';

const MiB = 1024 * 1024;
const LOW = Object.freeze({ status: 'ok', risk: 'low', explanation: 'Routine.', raised: false, previousSeverity: null, at: 1 });
const script = (sha, path = '/code/server.js') => ({ status: 'found', path, location: 'code', ...(sha ? { fingerprint: { sha256: sha, bytes: 1 } } : {}) });
const usage = (prog, ms, rss) => [prog.pid, prog.start, prog.gen, 0, rss, { v: 1, bootId: '1234567890abcdef', sampledBootMs: ms, ageSeconds: 10 }];

async function refusesThenOverrides(w, id) {
    assert.equal((await w.get(id)).learn.relatedHigh, true);
    const listed = (await w.call('security_monitor_findings_list', {})).findings.find((item) => item.id === id);
    assert.equal(listed.learn.relatedHigh, true, 'the list says the same');
    await assert.rejects(w.update(id, 'learn'), { code: 'high_finding_present' });
    await w.update(id, 'learn', { allowHigh: true });
    const [{ detail }] = w.core.store.listAudit({ action: 'finding.learn' });
    assert.deepEqual([detail.overrideHigh, detail.aiSuggested], [true, false]);
}

test('High findings stored before the script fingerprint arrived warn about the program under its later key', async (t) => {
    const w = await openCore(t);
    w.feed(w.stream.snapshot([program(6, { agent: AGENT, name: 'node', exe: '/usr/bin/node', fingerprint: SHA('a'), script: script(SHA('1')) })]));
    w.core.processor.agents.update(AGENT, { learningUntil: 0 });
    const replaced = program(7, { agent: AGENT, name: 'node', exe: '/usr/bin/node', fingerprint: SHA('a'), script: script(null), signals: { devTcpRedirect: true, uriSchemes: ['stratum'] } });
    w.feed(w.stream.started(replaced));
    w.stream.advance(120_000);
    w.core.processor.tick(w.stream.at);
    w.feed(w.stream.fingerprint(replaced, 'script', SHA('2')));
    assert.deepEqual([w.of('R3').length, w.of('R10').length], [1, 1]);
    const [changed] = w.of('program-changed');
    assert.notEqual(changed.dedupeKey, w.of('R3')[0].dedupeKey);
    // Also once the process is gone and nothing live links the two keys.
    w.feed(w.stream.advance(1000).exited(replaced));
    await refusesThenOverrides(w, changed.id);
});

for (const gone of [false, true]) {
    test(`a memory alert raised before the fingerprint warns ${gone ? 'after the process has exited' : 'while the process runs'}`, async (t) => {
        const w = await openCore(t);
        await w.call('security_monitor_settings_update', { resourceAlerts: { memory: { enabled: true, threshold: 1, severity: 'high', sustainSeconds: 0 } } });
        w.learned();
        const heavy = program(6, { agent: AGENT, name: 'heavy', exe: '/usr/bin/heavy' });
        w.feed(w.stream.started(heavy));
        w.feed(w.stream.advance(1000).usage([usage(heavy, 1000, MiB)]));
        w.feed(w.stream.advance(500).fingerprint(heavy, 'exe', SHA('e')));
        const [found] = w.of('new-program');
        w.core.store.setFindingField(found.id, 'ai', LOW);
        await w.scan();
        if (gone) w.feed(w.stream.advance(1000).exited(heavy));
        const page = normalizeFinding(await w.get(found.id));
        assert.deepEqual([page.learn.scanClean, isLikelyBenign(page), isAiSuggestion(page)], [true, false, false]);
        await refusesThenOverrides(w, found.id);
    });
}

test('a resource alert of the program still warns after another file at the same path has crossed the limit', async (t) => {
    const w = await openCore(t);
    await w.call('security_monitor_settings_update', { resourceAlerts: { memory: { enabled: true, threshold: 1, severity: 'high', sustainSeconds: 0 } } });
    w.learned();
    for (const [pid, sha] of [[6, SHA('e')], [7, SHA('f')]]) {
        const heavy = program(pid, { agent: AGENT, name: 'heavy', exe: '/usr/bin/heavy', fingerprint: sha });
        w.feed(w.stream.advance(1000).started(heavy), w.stream.usage([usage(heavy, pid * 1000, MiB)]));
    }
    for (const finding of w.of('new-program')) assert.equal((await w.get(finding.id)).learn.relatedHigh, true, finding.dedupeKey);
});

test('a per-process alert stored by the earlier version keeps warning', async (t) => {
    const w = await openCore(t);
    w.learned();
    const heavy = program(6, { agent: AGENT, name: 'heavy', exe: '/usr/bin/heavy', fingerprint: SHA('e') });
    w.feed(w.stream.started(heavy));
    const { owner, ...stored } = program(6, { agent: AGENT, name: 'heavy', exe: '/usr/bin/heavy' });
    w.core.store.upsertFinding({ agent: AGENT, rule: 'resource-memory', key: 'process:1234567890abcdef:6:60', severity: 'high', title: 'T', program: stored, owner, at: w.stream.at });
    w.feed(w.stream.advance(1000).exited(heavy));
    await refusesThenOverrides(w, w.of('new-program')[0].id);
});

test('a scan finding that became High warns about its program', async (t) => {
    const w = await openCore(t);
    w.learned();
    const job = program(6, { agent: AGENT, name: 'job', exe: '/usr/bin/job', fingerprint: SHA('b') });
    w.feed(w.stream.started(job));
    const [found] = w.of('new-program');
    // The key of a scan finding names the file; a store of an earlier version may hold no program with it.
    const { id } = w.core.store.upsertFinding({ agent: AGENT, rule: 'scan-refused', key: `${found.dedupeKey}|exe`, severity: 'medium', title: 'T', at: w.stream.at });
    assert.equal((await w.get(found.id)).learn.relatedHigh, false);
    w.core.store.raiseFindingSeverity(id, 'high');
    await refusesThenOverrides(w, found.id);
});

test('a process that runs another program now links its High finding to that program', async (t) => {
    const w = await openCore(t);
    w.learned();
    const worker = (pid, gen = 1) => program(pid, { agent: AGENT, name: 'worker', exe: '/usr/bin/worker', fingerprint: SHA('d'), gen });
    w.feed(w.stream.started(worker(9)));
    const [found] = w.of('new-program');
    w.feed(w.stream.exited(worker(9)));
    const miner = program(7, { agent: AGENT, name: 'xmrig', exe: '/usr/bin/xmrig', fingerprint: SHA('f') });
    w.feed(w.stream.started(miner));
    assert.equal((await w.get(found.id)).learn.relatedHigh, false, 'another program of the agent');
    // The same process (pid and start time) replaces its executable: only the live table knows that they are one.
    const next = worker(7, 2);
    w.feed(w.stream.advance(1000).changed(next, 'executable'));
    assert.equal((await w.get(found.id)).learn.relatedHigh, true);
    await refusesThenOverrides(w, found.id);
});

test('the index: one executable and script path without a contradiction is one program; a missing fingerprint never contradicts', () => {
    const file = (path, sha, extra = {}) => ({ path, ...(sha ? { fingerprint: { sha256: sha } } : {}), ...extra });
    const stored = (exe, scriptFile, pid = 1) => ({ pid, start: pid * 10, exe, script: scriptFile });
    const none = { status: 'none' };
    const found = (path, sha, extra) => ({ status: 'found', ...file(path, sha, extra) });
    const owner = { kind: 'agent', agent: AGENT };
    const related = (high, candidate, agent = AGENT) => learn.createHighIndex([{ agent, dedupeKey: 'k', program: high, owner }], baseline.programKey)
        .has({ agent: AGENT, dedupeKey: baseline.programKey({ ...candidate, owner }), program: candidate, owner });
    const candidate = stored(file('/bin/a', SHA('1')), found('/s.js', SHA('2')), 2);
    for (const [label, high, expected] of [
        ['same files', stored(file('/bin/a', SHA('1')), found('/s.js', SHA('2'))), true],
        ['no fingerprints', stored(file('/bin/a'), found('/s.js')), true],
        ['executable only', stored(file('/bin/a', SHA('1')), found('/s.js')), true],
        ['script only, gone before it was read', stored(file('/bin/a'), { status: 'exited-before-read', path: '/s.js' }), true],
        ['the same bytes at another path, script not read', stored(file('/bin/b', SHA('1')), found('/s.js')), true],
        ['another executable at the path', stored(file('/bin/a', SHA('3')), found('/s.js', SHA('2'))), false],
        ['another script at the path', stored(file('/bin/a', SHA('1')), found('/s.js', SHA('3'))), false],
        ['another script path', stored(file('/bin/a'), found('/t.js')), false],
        ['no script', stored(file('/bin/a'), none), false],
        ['another executable path', stored(file('/bin/b'), found('/s.js')), false],
        ['the same process', stored(file('/bin/b'), none, 2), true],
    ]) assert.equal(related(high, candidate), expected, label);
    assert.equal(related(stored(file('/bin/a'), found('/s.js')), candidate, 'AchillesIDE/gitAgent'), false, 'another agent');
    // Withheld paths cannot be told apart: that warns.
    const withheld = { pathWithheld: true };
    assert.equal(related(stored(file(null, null, withheld), none), stored(file(null, SHA('1'), withheld), none, 2)), true);
    assert.equal(related(stored(file(null, null, withheld), none), stored(file('/bin/a', SHA('1')), none, 2)), false);
});

test('one listing builds one map of the running processes, and its cost follows the findings and not their product', async (t) => {
    const w = await openCore(t);
    w.learned();
    const sha = (index) => index.toString(16).padStart(64, '0');
    const { owner } = program(1, { agent: AGENT });
    // Ten thousand High findings under one executable path and one script path, the worst case for an index by path.
    const highs = Array.from({ length: 10_000 }, (_, index) => ({
        agent: AGENT, dedupeKey: `k${index}`, owner,
        program: { pid: index + 10, start: index, exe: { path: '/usr/bin/node', fingerprint: { sha256: sha(index) } }, script: { status: 'found', path: '/s.js', fingerprint: { sha256: sha(index + 50_000) } } },
    }));
    let looked = 0;
    const index = learn.createHighIndex(highs, baseline.programKey, () => { looked += 1; return []; });
    const ask = (pid, exe, scriptSha) => index.has({ agent: AGENT, owner, dedupeKey: 'x', program: { pid, start: 1, exe: { path: '/usr/bin/node', fingerprint: { sha256: exe } }, script: { status: 'found', path: '/s.js', fingerprint: { sha256: scriptSha } } } });
    assert.deepEqual([ask(1, sha(7), sha(50_007)), ask(1, sha(7), sha(50_008))], [true, false]);
    const started = performance.now();
    for (let turn = 0; turn < 5000; turn += 1) ask(1, sha(99_999), sha(99_999));
    // A scan of all of them for each question would be fifty million comparisons (several seconds).
    assert.ok(performance.now() - started < 1000, `${performance.now() - started} ms`);
    assert.ok(looked <= highs.length);
});

test('a finding that cannot be learned says so and still carries the related High, so the page shows no benign label', async (t) => {
    const w = await openCore(t);
    w.learned();
    w.feed(w.stream.started(program(6, { agent: AGENT, name: 'svc', exe: '/usr/bin/svc', fingerprint: SHA('f'), exeExtra: { deleted: true } })));
    w.feed(w.stream.started(program(7, { agent: AGENT, name: 'plain', exe: '/usr/bin/plain' })), w.stream.advance(500));
    w.stream.advance(10_000);
    w.core.processor.tick(w.stream.at);
    const [deleted, plain] = ['svc', 'plain'].map((name) => w.of('new-program').find((finding) => finding.program.name === name));
    for (const finding of [deleted, plain]) w.core.store.setFindingField(finding.id, 'ai', LOW);
    assert.equal(w.of('R1').length, 1);
    const first = await w.get(deleted.id);
    assert.deepEqual(first.learn, { eligible: false, reason: 'executable-not-on-disk', relatedHigh: true });
    assert.equal(isLikelyBenign(normalizeFinding(first)), false);
    const second = await w.get(plain.id);
    assert.deepEqual(second.learn, { eligible: false, reason: 'executable-not-fingerprinted', relatedHigh: false });
    assert.equal(isLikelyBenign(normalizeFinding(second)), true, 'no High finding: the label stays');
    const listed = (await w.call('security_monitor_findings_list', {})).findings.find((item) => item.id === deleted.id);
    assert.equal(listed.learn.relatedHigh, true);
});

test('a file with YARA matches is never "scan clean", also where R8 is excepted and raises nothing', async (t) => {
    const w = await openCore(t);
    w.learned();
    await w.call('security_monitor_agent_mode_set', { agent: AGENT, mode: 'strict', exceptions: ['R8'] });
    w.feed(w.stream.started(program(6, { agent: AGENT, name: 'job', exe: '/usr/bin/job', fingerprint: SHA('b') })));
    const [found] = w.of('new-program');
    w.core.store.setFindingField(found.id, 'ai', LOW);
    await w.scan({ [SHA('b')]: [{ namespace: 'n', rule: 'Miner', tags: [], author: 'a', license: 'l', ruleLicense: 'l', set: 's' }] });
    assert.equal(w.of('R8').length, 0);
    const finding = await w.get(found.id);
    assert.deepEqual([finding.learn.eligible, finding.learn.relatedHigh, finding.learn.scanClean], [true, false, false]);
    assert.equal(isAiSuggestion(normalizeFinding(finding)), false);
    assert.equal(w.core.scans.isClean(SHA('5')), true, 'control: the shell was scanned under the same rules without a match');
});
