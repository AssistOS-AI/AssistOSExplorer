import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEdges } from '../lib/behavior/featureEdges.mjs';

const digest = 'a'.repeat(64);
const make = (pid, ppid, start = pid) => ({ pid, ppid, start, gen: 1, owner: { agent: 'a', instance: 'i', enableGeneration: 1 }, exe: { location: 'agent-root', fingerprint: { sha256: digest } }, script: { status: 'none' } });
const id = p => `${p.pid}:${p.start}:${p.gen}`;

test('relationship needs both verified nodes and resolves a late fingerprint', () => {
    const edges = createEdges({ isKnown: () => true });
    const parent = make(2, 0); const child = make(3, 2);
    child.exe.fingerprint = undefined;
    const roster = new Map([[id(parent), parent], [id(child), child]]);
    edges.observe('a', roster, child, 1000);
    child.exe.fingerprint = { sha256: digest };
    edges.fingerprint('a', roster, child, 'exe', child.exe.fingerprint, 2000);
    const result = edges.take('a', 0);
    assert.equal(result.opportunities, 1); assert.equal(result.resolved, 1);
    assert.equal(result.edges.length, 1); assert.equal(result.edges[0].known, true);
});

test('withheld scripts and ambiguous parents cannot prove a relationship', () => {
    const edges = createEdges();
    const parent = make(2, 0); const child = make(3, 2);
    child.script.pathWithheld = true;
    const roster = new Map([[id(parent), parent], [id(child), child]]);
    edges.observe('a', roster, child, 1000);
    assert.equal(edges.take('a', 0).resolved, 0);
    const other = make(2, 0, 1); roster.set(id(other), other);
    edges.observe('a', roster, child, 61000);
    const result = edges.take('a', 60000);
    assert.equal(result.resolved, 0); assert.ok(result.reasons.includes('unresolved-identity'));
});

test('pending links pin script identity and same minute seeding does not duplicate opportunities', () => {
    const edges = createEdges();
    const parent = { ...make(2, 0), scriptToken: 'parent' };
    const child = { ...make(3, 2), scriptToken: 'old' };
    child.exe.fingerprint = undefined;
    const roster = new Map([[id(parent), parent], [id(child), child]]);
    edges.observe('a', roster, child, 1000);
    const replacement = { ...child, scriptToken: 'new', exe: make(3, 2).exe };
    roster.set(id(child), replacement);
    edges.observe('a', roster, replacement, 2000, true);
    edges.seed('a', roster, 2000);
    const result = edges.take('a', 0);
    assert.equal(result.opportunities, 1);
    assert.equal(result.resolved, 0);
    assert.equal(result.edges.length, 0);
});

test('late fingerprint after exit updates the original minute and held pair', () => {
    const edges = createEdges();
    const parent = make(2, 0); const child = make(3, 2);
    child.exe.fingerprint = undefined;
    const roster = new Map([[id(parent), parent], [id(child), child]]);
    edges.observe('a', roster, child, 59000);
    edges.retire('a', id(child), 60000); roster.delete(id(child));
    edges.fingerprint('a', roster, child, 'exe', { sha256: 'b'.repeat(64) }, 61000);
    const result = edges.take('a', 0);
    assert.equal(result.resolved, 1);
    assert.equal(result.unresolved, 0);
    assert.ok(result.hashes.includes('b'.repeat(64)));
});

test('unresolved contributor limits the minute without treating absent script as missing', () => {
    const edges = createEdges(); const p = make(2, 0);
    p.exe.fingerprint = undefined;
    edges.seed('a', new Map([[id(p), p]]), 1000);
    const result = edges.take('a', 0);
    assert.equal(result.unresolved, 1); assert.equal(result.limited, true);
    const next = make(3, 0);
    edges.seed('a', new Map([[id(next), next]]), 61000);
    assert.equal(edges.take('a', 60000).unresolved, 0);
});

test('a proof arriving after the grace period cannot repair the earlier minute', () => {
    const edges = createEdges(); const p = make(2, 0); p.exe.fingerprint = undefined;
    const roster = new Map([[id(p), p]]);
    edges.seed('a', roster, 1000);
    p.exe.fingerprint = { sha256: digest };
    edges.fingerprint('a', roster, p, 'exe', p.exe.fingerprint, 31001);
    edges.seed('a', roster, 32000);
    const result = edges.take('a', 0);
    assert.equal(result.unresolved, 1); assert.equal(result.limited, true);
    assert.equal(result.hashes.includes(digest), false);
});

test('inline and ambiguous script context do not imply missing file proof', () => {
    for (const status of ['inline', 'ambiguous']) {
        const edges = createEdges(); const p = make(2, 0); p.script = { status };
        edges.seed('a', new Map([[id(p), p]]), 1000);
        const result = edges.take('a', 0);
        assert.equal(result.unverified, 0); assert.equal(result.unresolved, 0); assert.equal(result.limited, false);
    }
});

test('rollback after a late proof and exit restores unresolved contributor', () => {
    const edges = createEdges(); const p = make(2, 0); p.exe.fingerprint = undefined;
    const roster = new Map([[id(p), p]]); edges.seed('a', roster, 1000);
    const prior = edges.snapshot(); edges.retire('a', id(p)); roster.delete(id(p));
    edges.fingerprint('a', roster, p, 'exe', { sha256: digest }, 2000);
    edges.restore(prior);
    const result = edges.take('a', 0);
    assert.equal(result.unresolved, 1); assert.equal(result.hashes.includes(digest), false);
});
