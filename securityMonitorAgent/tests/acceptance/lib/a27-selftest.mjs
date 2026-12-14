import test from 'node:test';
import assert from 'node:assert/strict';
import { swapTrace, deletionVerdict, matchingSwapFinding } from './a27-verdict.mjs';

const agent = 'fixture/strict';
const file = '/tmp/secmon-a27swapabcd';
const before = 'a'.repeat(64), after = 'b'.repeat(64);
const shell = { pid: 87, start: 310021, gen: 1, owner: { kind: 'agent', agent }, cmd: { text: 'sh -c <inline> sh ' + file }, exe: { path: '/usr/bin/dash' } };
const program = { ...shell, gen: 2, cmd: { text: file + ' 240' }, exe: { path: file, deleted: false } };
const swapped = { t: 'changed', at: 4000, what: 'executable', program };
const flagged = { ...swapped, at: 10012, program: { ...program, exe: { ...program.exe, deleted: true } } };
const fingerprint = (p, sha256) => ({t:'fingerprint', id:{pid:p.pid,start:p.start,gen:p.gen}, which:'exe',sha256});
const records = [{ t:'started', at:1000, program:shell },fingerprint(shell,before),swapped,fingerprint(program,after),flagged];

test('the swap proof needs adjacent generations of the exact shell, distinct hashes, and no earlier publication', () => {
    const trace = swapTrace(records, agent, file, after);
    assert.deepEqual(trace,{ pid:shell.pid, start:shell.start, gen:2, before, after });
    for (const bad of [ { t:'changed', program:{...program,gen:1} },
        { t:'snapshot', programs:[{...shell,cmd:{text:file+' 240'}}] } ]) {
        assert.match(swapTrace([...records.slice(0,2),bad,...records.slice(2)],agent,file,after).problem,/original generation/);
    }
    for (const mutation of [{pid:88}, {start:123}, {gen:3}, {owner:{agent:'other'}}, {exe:{path:'/tmp/other'}}]) {
        assert.ok(swapTrace([records[0],records[1],{...swapped,program:{...program,...mutation}},records[3]],agent,file,after).problem);
    }
    assert.ok(swapTrace(records.filter(r=>r!==records[1]),agent,file,after).problem);
    assert.ok(swapTrace([records[0],fingerprint(shell,after),...records.slice(2)],agent,file,after).problem);
    assert.ok(swapTrace(records,agent,file,'not-a-hash').problem);
});

test('deletion requires the observed replacement in its measured five-second window', () => {
    const timing = { before:10000, after:10001 };
    assert.equal(deletionVerdict(records,agent,file,program,timing),undefined);
    assert.ok(deletionVerdict(records,agent,file,program,null));
    for (const at of [9999,15001]) assert.ok(deletionVerdict([{...flagged,at}],agent,file,program,timing));
    for (const mutation of [{pid:10}, {gen:1}, {owner:{agent:'other'}}, {exe:{path:'/tmp/other',deleted:true}}]) {
        assert.ok(deletionVerdict([{...flagged,program:{...flagged.program,...mutation}}],agent,file,program,timing));
    }
});

test('R1 scan evidence is tied to this process generation and the run-specific executable', () => {
    const finding = { agent,rule:'R1',severity:'high',program,scan:{state:'clean',which:'exe',sha256:after} };
    assert.ok(matchingSwapFinding(finding,agent,file,program,after));
    assert.ok(matchingSwapFinding({...finding,scan:{...finding.scan,state:'matched'}},agent,file,program,after));
    for (const patch of [{severity:'medium'}, {rule:'R2'}, {agent:'other'}, {program:shell}, {scan:null},
        {scan:{...finding.scan,sha256:before}}, {scan:{...finding.scan,which:'script'}}, {scan:{...finding.scan,state:'unavailable'}}]) {
        assert.ok(!matchingSwapFinding({...finding,...patch},agent,file,program,after));
    }
});
