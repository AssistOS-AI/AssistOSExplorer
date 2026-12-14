import { quickRecordCoverage, repeatUntilSighted } from './checks.mjs';
// Offline proof that the rewritten checks can fail: synthetic findings, records and environments go through the same functions the steps
// use. It calls no Box, no Router and no network.   node --test lib/checks-selftest.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CORE_RESTART_RISE, DS002_NOTE, differentInstancesVerdict, duplicateIdentities, holderScript, newProgramsVerdict, isForeignPolicyOf, ploinkyRowVerdict, raisedAgain, toolsVerdict, probeCurrentMonitor, resumeVerdict, cleanToolsVerdict, freshMarkerFinding } from './checks.mjs';
import { filterFixtureContainers } from './fixture-names.mjs';
import { programsOf } from './world.mjs';
import { tagOf, wouldBeMasked } from '../steps/common.mjs';

const row = (id, over = {}) => ({ id, agent: 'secmonFixture/strictAgent', rule: 'R2', severity: 'medium', dedupeKey: `k${id}`, program: { exe: { fingerprint: { sha256: `sha${id}` } } }, ...over });

test('A29: a replayed raise (a count that went up across the reconnection) fails; an unchanged set passes', () => {
    assert.equal(raisedAgain(new Map([[1, 1], [2, 1]]), new Map([[1, 1], [2, 1]]), 'the reconnection'), null);
    assert.match(raisedAgain(new Map([[1, 1], [2, 1]]), new Map([[1, 1], [2, 2]]), 'the reconnection'), /finding 2: count 1 before the reconnection, 2 after/);
    assert.match(raisedAgain(new Map([[1, 1]]), new Map(), 'cases 2 and 3'), /after/, 'a finding that vanished is not an unchanged count');
});

test('A29 counts (DS002:26): +1 after case 2 passes, +2 after case 2 fails, +1 after case 1 or case 3 fails', () => {
    const before = new Map([[1, 1], [2, 3]]);
    assert.equal(raisedAgain(before, new Map([[1, 2], [2, 4]]), 'case 2', CORE_RESTART_RISE, DS002_NOTE), null, 'a core restart raises each count by one');
    assert.equal(raisedAgain(before, new Map([[1, 1], [2, 3]]), 'case 2', CORE_RESTART_RISE, DS002_NOTE), null, 'and no rise is fine too');
    assert.match(raisedAgain(before, new Map([[1, 3], [2, 3]]), 'case 2', CORE_RESTART_RISE, DS002_NOTE), /finding 1: count 1 before case 2, 3 after \(allowed rise 1\).*DS002-runtime-and-storage\.md:26/);
    assert.match(raisedAgain(before, new Map([[1, 2], [2, 4]]), 'the reconnection', 0, DS002_NOTE), /finding 1: .*allowed rise 0/, 'case 1 allows no rise');
    assert.match(raisedAgain(new Map([[1, 2]]), new Map([[1, 3]]), 'case 3', 0, DS002_NOTE), /allowed rise 0/, 'case 3 allows no rise over the counts after case 2');
    assert.match(raisedAgain(before, new Map([[1, 0], [2, 3]]), 'case 2', CORE_RESTART_RISE), /count 1 before case 2, 0 after/, 'a count that fell is not accepted');
});

test('A29 rows: a second row for a tracked program (a new id after a reconnection) fails, and so does a missing one', () => {
    const before = new Map([[1, 1], [2, 1]]);
    assert.match(raisedAgain(before, new Map([[1, 1], [2, 1], [7, 1]]), 'case 2', CORE_RESTART_RISE, DS002_NOTE), /finding 7 is a new row for a tracked program after case 2/);
    assert.match(raisedAgain(before, new Map([[1, 1]]), 'case 2', 0), /finding 2: .*gone after/);
});

test('A29 allowance split (DS002:26 names running programs): the long program may rise by one in case 2, the exited ones may not', () => {
    const before = new Map([[1, 1], [2, 1], [3, 1], [4, 1]]);
    const allowance = new Map([[4, CORE_RESTART_RISE]]);
    assert.equal(raisedAgain(before, new Map([[1, 1], [2, 1], [3, 1], [4, 2]]), 'case 2', allowance, DS002_NOTE), null);
    assert.match(raisedAgain(before, new Map([[1, 2], [2, 1], [3, 1], [4, 2]]), 'case 2', allowance, DS002_NOTE), /finding 1: count 1 before case 2, 2 after \(allowed rise 0\)/);
    assert.match(raisedAgain(before, new Map([[1, 1], [2, 1], [3, 1], [4, 3]]), 'case 2', allowance, DS002_NOTE), /finding 4: .*allowed rise 1/);
});

test('A29: two rows for one program identity fail; distinct programs and the exe/script entries of one program pass', () => {
    assert.equal(duplicateIdentities([row(1), row(2)]), null);
    assert.match(duplicateIdentities([row(1), row(2, { dedupeKey: 'other', program: { exe: { fingerprint: { sha256: 'sha1' } } } })]), /more than one row/);
    const refusal = (id, kind) => row(id, { rule: 'scan-refused', dedupeKey: `exe=path:/usr/bin/dash|script=path:/x.sh|${kind}`, program: { exe: { path: '/usr/bin/dash' }, script: { status: 'found', path: '/x.sh' } } });
    assert.equal(duplicateIdentities([refusal(1, 'exe'), refusal(2, 'script')]), null, 'the exe and the script refusal are separate subjects');
    assert.match(duplicateIdentities([refusal(1, 'exe'), refusal(2, 'exe')]), /more than one row/);
    assert.match(duplicateIdentities([{ ...row(1), dedupeKey: undefined }]), /does not return dedupeKey/);
});

test('A34: both quick sighting and the Low entries are required', () => {
    const slow = { rule: 'code-script-low', severity: 'low', program: { script: { path: '/code/tools/slow.sh' } } };
    const quick = { rule: 'code-script-low', severity: 'low', program: { script: { path: '/code/tools/quick.sh' } } };
    assert.match(toolsVerdict({ fresh: [slow], quickSighted: true }).problem, /tools\/quick\.sh but no Low entry/);
    const unsighted = toolsVerdict({ fresh: [slow], quickSighted: false });
    assert.match(unsighted.problem, /not seen/);
    assert.equal(toolsVerdict({ fresh: [slow, quick], quickSighted: true }).problem, null);
    assert.match(toolsVerdict({ fresh: [quick], quickSighted: false }).problem, /five-second tool/);
    assert.match(toolsVerdict({ fresh: [slow, { ...quick, severity: 'medium' }], quickSighted: true }).problem, /not Low/);
});

test('B0: a program seen as ploinky with no finding after it fails; so do a wrong owner and a program never seen; a finding passes', () => {
    const file = '/tmp/secmon-outside-ab12cd34-b0p';
    const seen = { owner: { kind: 'ploinky' }, origin: 'exec' };
    assert.equal(ploinkyRowVerdict({ sighted: seen, finding: null, file }).status, 'FAIL');
    assert.match(ploinkyRowVerdict({ sighted: seen, finding: null, file }).detail, /owner "ploinky".*no R2 finding followed/);
    assert.match(ploinkyRowVerdict({ sighted: { owner: { kind: 'agent' } }, finding: null, file }).detail, /not "ploinky"/);
    assert.match(ploinkyRowVerdict({ sighted: null, finding: null, file }).detail, /never showed the program/);
    assert.equal(ploinkyRowVerdict({ sighted: seen, finding: { id: 9 }, file }).status, 'PASS');
});

test('B0: the planned paths survive the Router masking rule, and the old long name is caught', () => {
    assert.deepEqual(wouldBeMasked(['/tmp/secmon-b0T124702Z-pusr', '/tmp/secmon-outside-ab12cd34-b0p']), []);
    assert.equal(wouldBeMasked(['/tmp/secmon-b0T124702Z-protuserPersisto']).length, 1);
});

test('Teardown: real Ploinky names match; other repo, other agent, other workspace folder and an extra suffix do not', () => {
    const options = { repo: 'secmonFixture', workspace: '/Users/danielsava/work/testExplorerFresh', agents: ['strictAgent', 'plainAgent', 'grantAgent'] };
    const real = 'ploinky_secmonFixture_plainAgent_testExplorerFresh_d8f88a10';
    assert.deepEqual(filterFixtureContainers([real], options), [real]);
    for (const near of ['ploinky_otherRepo_plainAgent_testExplorerFresh_d8f88a10', 'ploinky_secmonFixture_otherAgent_testExplorerFresh_d8f88a10',
        'ploinky_secmonFixture_plainAgent_otherFolder_d8f88a10', `${real}_extra`, `${real}x`, 'ploinky_secmonFixture_plainAgent_testExplorerFresh_d8f88a11']) {
        assert.deepEqual(filterFixtureContainers([near], options), [], near);
    }
});

test('A5 [3]: a foreign-policy finding of another revision is rejected, this run\'s revision is accepted', () => {
    assert.equal(isForeignPolicyOf({ rule: 'foreign-policy', facts: { revision: 41 } }, 42), false);
    assert.equal(isForeignPolicyOf({ rule: 'foreign-policy', facts: { revision: 42 } }, 42), true);
    assert.equal(isForeignPolicyOf({ rule: 'foreign-policy', event: 'revision:42' }, 42), true);
    assert.equal(isForeignPolicyOf({ rule: 'foreign-grant-holder', facts: { revision: 42 } }, 42), false);
});

test('A6 and A23: the holder check fails on an empty value, a missing variable and a dead pid, and passes on a real value', () => {
    const run = (name, prefix, environ, pid = String(process.pid)) => {
        const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'secmon-holder-')), 'environ');
        fs.writeFileSync(file, environ);
        const script = holderScript(name, prefix).replace('/proc/$1/environ', file);
        return spawnSync('sh', ['-c', script, 'sh', pid]).status;
    };
    assert.equal(run('SECMON_CANARY_ENV', 'canenv', 'A=1\0SECMON_CANARY_ENV=canenva1b2c3\0B=2\0'), 0);
    assert.notEqual(run('SECMON_CANARY_ENV', 'canenv', 'A=1\0SECMON_CANARY_ENV=\0'), 0, 'an empty value');
    assert.notEqual(run('SECMON_CANARY_ENV', 'canenv', 'A=1\0'), 0, 'no variable');
    assert.notEqual(run('SECMON_CANARY_ENV', 'canenv', 'SECMON_CANARY_ENV=other123\0'), 0, 'a value of another shape');
    assert.notEqual(run('SECMON_CANARY', 'envcanary', 'SECMON_CANARY=envcanaryT1\0', '999999999'), 0, 'a pid that is not running');
    assert.equal(run('SECMON_CANARY', 'envcanary', 'SECMON_CANARY=envcanaryT1\0'), 0);
});

test('Stream join: a fingerprint record is joined to its program, and is not invented for another', () => {
    const p = { pid: 5, start: 1, gen: 1, exe: { path: '/x' } };
    const joined = programsOf([{ t: 'started', program: p }, { t: 'fingerprint', id: { pid: 5, start: 1, gen: 1 }, which: 'exe', sha256: 'ab', bytes: 3 }, { t: 'fingerprint', id: { pid: 6, start: 1, gen: 1 }, which: 'exe', sha256: 'zz' }]);
    assert.equal(joined[0].exe.fingerprint.sha256, 'ab');
    assert.equal(p.exe.fingerprint, undefined, 'the record itself is not changed');
});

test('B0: two instances of one agent pass with the same container name; the same instance, the same generation, a blank field or another agent fail', () => {
    const f = (agent, instance, enableGeneration, container = 'ploinky_secmonFixture_plainAgent_testExplorerFresh_d8f88a10') => ({ agent, owner: { container, instance, enableGeneration } });
    const ref = 'secmonFixture/plainAgent';
    assert.equal(differentInstancesVerdict(f(ref, 'i1', 'g1'), f(ref, 'i2', 'g2')), undefined, 'the official run\'s case: same container name, new instance and generation');
    assert.match(differentInstancesVerdict(f(ref, 'i1', 'g1'), f(ref, 'i1', 'g2')), /same instance id/);
    assert.match(differentInstancesVerdict(f(ref, 'i1', 'g1'), f(ref, 'i2', 'g1')), /same enable generation/);
    assert.match(differentInstancesVerdict(f(ref, '', 'g1'), f(ref, 'i2', 'g2')), /no instance id or no enable generation/);
    assert.match(differentInstancesVerdict(f(ref, 'i1', undefined), f(ref, 'i2', 'g2')), /no instance id or no enable generation/);
    assert.match(differentInstancesVerdict(f(ref, 'i1', 'g1'), f('secmonFixture/strictAgent', 'i2', 'g2')), /not about the same agent/);
    assert.match(differentInstancesVerdict(f(undefined, 'i1', 'g1'), f(undefined, 'i2', 'g2')), /not about the same agent/);
});

test('A16 requires successful actions and both actual replacement init processes, including in later snapshots', () => {
    const strict = 'secmonFixture/strictAgent';
    const plain = 'secmonFixture/plainAgent';
    const p = (pid, agent, kind = 'agent') => ({ pid, start: pid * 10, owner: { kind, agent, container: agent } });
    const opening = [{ t: 'hello' }, { t: 'snapshot', programs: [p(1, strict), p(2, plain)] }];
    const targets = [strict, plain].map((agent, index) => ({ agent, before: { id: String(index + 1).repeat(64) }, after: { id: String(index + 3).repeat(64), pid: index + 3, name: agent } }));
    const outcomes = Object.fromEntries(['restart', 'disable', 'enable'].map((action) => [action, { status: 200, ok: true }]));
    const records = [...opening, { t: 'started', program: p(3, strict) }, { t: 'hello' }, { t: 'snapshot', programs: [p(4, plain)] }];
    assert.equal(newProgramsVerdict(records, targets, outcomes), undefined, 'replacement programs can precede action responses and appear in a reconnected snapshot');
    assert.equal(newProgramsVerdict([...opening, { t: 'hello' }, { t: 'snapshot', programs: [p(3, strict), p(4, plain)] }], targets, outcomes), undefined, 'a reconnect can follow the opening snapshot without intervening events');
    for (const action of Object.keys(outcomes)) {
        assert.match(newProgramsVerdict(records, targets, { ...outcomes, [action]: { status: 500, ok: false } }), /did not succeed/);
        assert.match(newProgramsVerdict(records, targets, { ...outcomes, [action]: { status: 200, ok: false } }), /did not succeed/);
    }
    assert.match(newProgramsVerdict(records, [{ ...targets[0], after: { ...targets[0].after, id: targets[0].before.id } }, targets[1]], outcomes), /no fresh container identity/);
    assert.match(newProgramsVerdict([...opening, { t: 'started', program: p(5, strict) }, { t: 'started', program: p(6, plain) }], targets, outcomes), /init program/, 'ordinary new PIDs do not prove replacement');
    assert.match(newProgramsVerdict([...opening, { t: 'changed', program: p(3, strict) }, { t: 'changed', program: p(4, plain) }], targets, outcomes), /no new program/);
    assert.match(newProgramsVerdict([...opening, { t: 'started', program: p(3, strict) }], targets, outcomes), /no new program of secmonFixture\/plainAgent/);
    assert.match(newProgramsVerdict([...opening, { t: 'started', program: p(3, strict) }, { t: 'started', program: p(4, plain, 'pending') }], targets, outcomes), /not attributed as kind "agent"/);
    assert.match(newProgramsVerdict([...opening, { t: 'started', program: p(3, strict) }, { t: 'started', program: { ...p(4, plain), owner: { ...p(4, plain).owner, container: 'other' } } }], targets, outcomes), /init program/);
    const initialPending = { ...p(4, plain), owner: { kind: 'pending' } };
    assert.match(newProgramsVerdict([...opening, { t: 'started', program: initialPending }, { t: 'snapshot', programs: [p(3, strict), p(4, plain)] }], targets, outcomes), /first sighting/);
    const earlierProcess = { ...initialPending, start: initialPending.start - 1 };
    assert.equal(newProgramsVerdict([...opening, { t: 'started', program: earlierProcess }, { t: 'snapshot', programs: [p(3, strict), p(4, plain)] }], targets, outcomes), undefined);

});

test('A29 resolves the replacement monitor and rejects empty or failed resumes', async () => {
    let name = 'old';
    const used = [];
    const world = { monitorContainer: async () => name, probe: async (container) => { used.push(container); return { ok: true, first: { status: 200, ended: 'closed', lastCursor: 'e.1', records: [{ t: 'started' }] } }; } };
    const ended = await probeCurrentMonitor(world, {});
    name = 'new';
    const resumed = await probeCurrentMonitor(world, {});
    resumed.first.records = [{ t: 'hello', e: 'e', s: 1 }, { t: 'gap', e: 'e', s: 1 }, { t: 'started', e: 'e', s: 2 }];
    assert.deepEqual(used, ['old', 'new']);
    assert.equal(resumeVerdict(ended, resumed), undefined);
    assert.match(resumeVerdict(ended, { ok: true, first: { status: 200, ended: 'deadline', records: [{ t: 'hello' }] } }), /no data/);
    assert.match(resumeVerdict({ ok: true, first: { status: 200, ended: 'read-error', lastCursor: 'e.1' } }, resumed), /did not end/);
    assert.match(resumeVerdict(ended, { ok: false }), /did not connect/);
    for (const records of [[{ t: 'started', e: 'e', s: 1 }], [{ t: 'started', e: 'other', s: 2 }], [{ t: 'started', e: 'e', s: 3 }], [{ t: 'gap', e: 'e', s: 2 }]]) {
        assert.ok(resumeVerdict(ended, { ok: true, first: { status: 200, ended: 'deadline', records } }));
    }
    assert.match(resumeVerdict(ended, { ok: true, first: { status: 200, ended: 'read-error', records: [{ t: 'started', e: 'e', s: 2 }] } }), /did not connect/);
});

test('A29 resumeVerdict skips only the leading hello and its cursor gap, keeping later numbered hello records', () => {
    const ended = { ok: true, first: { status: 200, ended: 'closed', lastCursor: 'e.1', records: [{ t: 'started' }] } };
    const pass = (records, msg) => assert.equal(resumeVerdict(ended, { ok: true, first: { status: 200, ended: 'deadline', records } }), undefined, msg);
    const fail = (records, pattern, msg) => assert.match(resumeVerdict(ended, { ok: true, first: { status: 200, ended: 'deadline', records } }), pattern, msg);

    pass([{ t: 'hello', e: 'e', s: 1 }, { t: 'started', e: 'e', s: 2 }, { t: 'hello', e: 'e', s: 3, policy: { revision: 2 } }, { t: 'fingerprint', e: 'e', s: 4 }], 'mid-stream numbered policy hello passes');
    pass([{ t: 'hello', e: 'e', s: 1 }, { t: 'hello', e: 'e', s: 2, policy: { revision: 2 } }, { t: 'fingerprint', e: 'e', s: 3 }], 'numbered policy hello right after leading hello passes');
    pass([{ t: 'hello', e: 'e', s: 1 }, { t: 'gap', e: 'e', s: 1 }, { t: 'started', e: 'e', s: 2 }, { t: 'hello', e: 'e', s: 3, policy: { revision: 2 } }, { t: 'started', e: 'e', s: 4 }], 'leading hello + cursor gap + numbered policy hello passes');

    fail([{ t: 'hello', e: 'e', s: 1 }, { t: 'gap', e: 'e', s: 1 }], /no data/, 'leading hello + cursor gap only has no data');
    fail([{ t: 'hello', e: 'e', s: 1 }, { t: 'gap', e: 'e', s: 2 }, { t: 'started', e: 'e', s: 3 }], /gap appeared/, 'real gap at index 1 with non-matching s fails');
    fail([{ t: 'hello', e: 'e', s: 1 }, { t: 'started', e: 'e', s: 2 }, { t: 'gap', e: 'e', s: 1 }, { t: 'started', e: 'e', s: 3 }], /gap appeared/, 'later gap even with matching e/s fails');
    fail([{ t: 'hello', e: 'e', s: 1 }, { t: 'started', e: 'e', s: 2 }, { t: 'hello', e: 'e', s: 3 }, { t: 'gap', e: 'e', s: 3 }, { t: 'started', e: 'e', s: 4 }], /gap appeared/, 'gap after mid-stream hello fails');
    fail([{ t: 'hello', e: 'e', s: 1 }, { t: 'started', e: 'e', s: 2 }, { t: 'started', e: 'e', s: 4 }], /not contiguous at 3/, 'sequence jump on ordinary record fails');
    fail([{ t: 'hello', e: 'e', s: 1 }, { t: 'started', e: 'e', s: 2 }, { t: 'hello', e: 'e', s: 4 }, { t: 'started', e: 'e', s: 5 }], /not contiguous at 3/, 'sequence jump on mid-stream hello fails');
    fail([{ t: 'hello', e: 'e', s: 1 }, { t: 'started', e: 'e', s: 2 }, { t: 'hello', e: 'e' }, { t: 'started', e: 'e', s: 3 }], /not contiguous at 3/, 'unnumbered mid-stream hello fails');
});

test('A34 clean controls require known writability, slow sighting and the appropriate findings', () => {
    const base = { writable: false, slowSighted: true, quickSighted: true, fresh: [] };
    assert.equal(cleanToolsVerdict(base), undefined);
    assert.match(cleanToolsVerdict({ ...base, quickSighted: false }), /quick tool was not seen/);
    assert.match(cleanToolsVerdict({ ...base, writable: undefined }), /unknown/);
    assert.match(cleanToolsVerdict({ ...base, slowSighted: false }), /not seen/);
    assert.match(cleanToolsVerdict({ ...base, fresh: [{ rule: 'R8', severity: 'high' }] }), /findings/);
    assert.match(cleanToolsVerdict({ ...base, writable: true }), /no Low/);
    assert.match(cleanToolsVerdict({ ...base, writable: true, fresh: [{ rule: 'code-script-low', severity: 'low', program: { script: { path: '/code/tools/slow.sh' } } }] }), /quick.sh/);
});

test('A34 marker tool uses the exact script path and rejects stale or wrong scan facts', () => {
    const config = JSON.parse(fs.readFileSync(new URL('../fixtures/secmonFixture/strictAgent/mcp-config.json', import.meta.url)));
    const tool = config.tools.find((item) => item.name === 'fixture_slow_marker');
    assert.equal(tool.command, 'sh');
    assert.deepEqual(tool.args, ['/code/tools/slow-marker.sh']);
    const prior = new Map([[7, 2]]);
    const finding = { id: 7, rule: 'R8', agent: 'a', facts: { which: 'script', sha256: 'sha' }, firstAt: 1, lastAt: 10, count: 2 };
    assert.equal(freshMarkerFinding(finding, 'a', 'sha', prior, 10), false);
    assert.equal(freshMarkerFinding({ ...finding, count: 3 }, 'a', 'sha', prior, 10), true);
    assert.equal(freshMarkerFinding({ ...finding, count: 3, facts: { which: 'exe', sha256: 'sha' } }, 'a', 'sha', prior, 10), false);
    assert.equal(freshMarkerFinding({ ...finding, count: 3, facts: { which: 'script', sha256: 'other' } }, 'a', 'sha', prior, 10), false);
});

test('A13 cursor coverage is scoped to the sighted program and time', () => {
    const agent = 'r/tool';
    const record = { e: 'e', s: 7, at: 20 };
    const status = { stream: { connected: true, cursor: { epoch: 'e', seq: 10 } }, storage: { state: 'ok' },
        coverage: { degraded: true, gaps: [{ scope: 'all', from: 1, to: 5 }, { scope: 'r/peer', from: 18, to: 21 }] } };
    assert.equal(quickRecordCoverage(status, record, agent), undefined);
    assert.ok(quickRecordCoverage(status, { ...record, e: 'other' }, agent));
    status.coverage.gaps.push({ scope: agent, from: 19, to: 20 });
    assert.ok(quickRecordCoverage(status, record, agent));
});

test('A34 [3] repeatUntilSighted sweeps phases beyond 8 attempts, stops on first hit, and stops bounded on miss', async () => {
    const delays = [];
    const sleep = async (ms) => { delays.push(ms); };
    let calls = 0;
    const hitOnTenth = await repeatUntilSighted({
        maxAttempts: 24,
        phaseStepMs: 137,
        periodMs: 1000,
        sleep,
        observe: async (fn) => { await fn(); return { attempt: calls }; },
        invoke: async () => { calls += 1; },
        isSighted: (obs) => obs.attempt === 10,
    });
    assert.deepEqual(hitOnTenth, { sighted: true, attempts: 10 });
    assert.equal(calls, 10);
    assert.equal(delays.length, 10);

    const missDelays = [];
    const missed = await repeatUntilSighted({
        maxAttempts: 24,
        phaseStepMs: 137,
        periodMs: 1000,
        sleep: async (ms) => { missDelays.push(ms); },
        observe: async (fn) => { await fn(); return {}; },
        invoke: async () => {},
        isSighted: () => false,
    });
    assert.deepEqual(missed, { sighted: false, attempts: 24 });
    assert.equal(missDelays.length, 24);
    assert.ok(missDelays.some((ms) => ms >= 750), 'phase sweep covers the fourth quarter >= 750 ms');
    assert.ok(missDelays.every((ms) => ms >= 0 && ms < 1000));
});

test('tagOf hashes the full runId to a fixed 8-hex suffix safe under Router masking', () => {
    const first = tagOf({ config: { runId: 'secmon-a29-09-20261212-d08eg3' } }, 'a29');
    const second = tagOf({ config: { runId: 'secmon-a29-rerun-09-20261212-d08eg3' } }, 'a29');
    assert.notEqual(first, second, 'distinct runIds sharing a tail must produce distinct tags');
    assert.match(first, /^a29[0-9a-f]{8}$/);
    assert.match(second, /^a29[0-9a-f]{8}$/);
    assert.equal(tagOf({ config: { runId: 'secmon-a29-09-20261212-d08eg3' } }, 'a29'), first, 'deterministic per runId');
    const b0Tag = tagOf({ config: { runId: 'secmon-stage10-20261212-d08eg3' } }, 'b0');
    assert.deepEqual(wouldBeMasked([
        `/tmp/secmon-${b0Tag}-stale`,
        `/tmp/secmon-${b0Tag}-current`,
        `/tmp/secmon-${b0Tag}-html`,
        `/tmp/secmon-${b0Tag}-pexp`,
        `/tmp/secmon-${b0Tag}-pusr`,
        `/tmp/secmon-${b0Tag}-pmon`,
    ]), []);
});

test('A34 [3] observe window leaves margin after 3000ms before-hook wait and 959ms max pre-sleep', () => {
    const learningSrc = fs.readFileSync(new URL('../steps/learning.mjs', import.meta.url), 'utf8');
    const match = /repeatUntilSighted\(\{[\s\S]*?observe:\s*\(fn\)\s*=>\s*world\.observe\((\d+),\s*fn\)/.exec(learningSrc);
    assert.ok(match, 'expected world.observe(<seconds>, fn) inside A34 repeatUntilSighted');
    const seconds = Number(match[1]);
    assert.ok(seconds * 1000 >= 3000 + 959 + 1500, `observe(${seconds}) leaves insufficient margin past 3000ms + 959ms`);
});

test('spec 99 checks the non-administrator header indicator after the 2000ms settle wait', () => {
    const specSrc = fs.readFileSync(new URL('../../../../tests/smoke/specs/99-security-monitor-admin.spec.mjs', import.meta.url), 'utf8');
    const waitIndex = specSrc.indexOf('await other.waitForTimeout(2000);');
    const indicatorIndex = specSrc.indexOf("other.locator('[data-role=\"security-monitor-alert-indicator\"]')");
    assert.ok(waitIndex >= 0 && indicatorIndex > waitIndex, 'non-admin header indicator assertion must run after waitForTimeout(2000)');
});
