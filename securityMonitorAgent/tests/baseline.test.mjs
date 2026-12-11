import test from 'node:test';
import assert from 'node:assert/strict';
import { decide, exeKey, learningTrigger, programKey, scanEntryTreatment } from '../lib/baseline.mjs';

// Program records are built from the published shape (Ploinky programState.mjs publicProgram; fingerprints as in a snapshot).
function program(overrides = {}) {
    return {
        pid: 100,
        ppid: 1,
        start: 5000,
        gen: 1,
        owner: { kind: 'agent', agent: 'repo/agent', container: 'c1', instance: 'i1', enableGeneration: 1, imageRef: 'img:1', imageId: 'sha256:aa', canary: false, codeWritableByAgents: false },
        nested: false,
        origin: 'tree',
        name: 'node',
        cmd: { text: 'node /code/tools/run.mjs', rawLength: 24, args: 2, truncated: false },
        signals: { uriSchemes: [], otherScheme: false, pipeToShell: false, downloadTool: false, base64Decode: false, devTcpRedirect: false, inlineCode: false, execListener: false, masked: 0, overLimit: false },
        exe: { path: '/usr/local/bin/node', deleted: false, dirWorldWritable: false, location: 'agent-root', fingerprint: { sha256: 'e1', bytes: 10 } },
        script: { status: 'found', path: '/code/tools/run.mjs', dirWorldWritable: false, location: 'code', fingerprint: { sha256: 's1', bytes: 5 } },
        uid: 0,
        ...overrides,
    };
}

// A fake normal list: entries are { exePath, exeSha256, scriptPath, scriptSha256 }.
function knownList(entries = []) {
    const programs = entries.map((item) => program({
        name: item.name ?? 'node',
        exe: { path: item.exePath, fingerprint: item.exeSha256 ? { sha256: item.exeSha256 } : undefined },
        script: item.scriptPath ? { status: 'found', path: item.scriptPath, fingerprint: item.scriptSha256 ? { sha256: item.scriptSha256 } : undefined } : { status: 'none' },
    }));
    const keys = new Set(programs.map(programKey));
    const exeKeys = new Set(programs.map(exeKey));
    return {
        exact: (key) => keys.has(key),
        byExe: (key) => exeKeys.has(key),
        byName: (name) => entries.filter((item) => (item.name ?? 'node') === name),
    };
}

const NOW = 1_000_000;
function state(overrides = {}) {
    return { now: NOW, learningUntil: null, mode: 'strict', ownerKind: 'agent', nested: false, origin: 'tree', known: knownList(), codeWritableByAgents: false, scriptLocation: 'code', scriptStatus: 'found', ...overrides };
}

test('programKey: fingerprint first, path as fallback, per agent', () => {
    assert.equal(programKey(program()), 'repo/agent|exe=sha256:e1|script=sha256:s1');
    const noFingerprint = program({ exe: { path: '/usr/bin/x' }, script: { status: 'found', path: '/a/b.js' } });
    assert.equal(programKey(noFingerprint), 'repo/agent|exe=path:/usr/bin/x|script=path:/a/b.js');
    assert.notEqual(programKey(program()), programKey(program({ owner: { kind: 'agent', agent: 'other/agent' } })));
    const withheld = program({ name: '***', exe: { path: null, pathWithheld: true }, script: { status: 'found', path: null, pathWithheld: true } });
    assert.equal(programKey(withheld), 'repo/agent|exe=name:***|script=withheld');
    assert.equal(programKey(program({ exe: { path: null, pathWithheld: true, memory: true }, script: { status: 'inline' } })), 'repo/agent|exe=memory|script=inline');
    assert.equal(programKey(program({ owner: { kind: 'ploinky' }, script: { status: 'none' } })), 'ploinky|exe=sha256:e1|script=none');
});

test('A17: after learning a never-seen program in a strict agent is a new-program Medium finding', () => {
    const decision = decide(program(), state({ scriptLocation: 'agent-root', script: undefined }));
    assert.equal(decision.action, 'finding');
    assert.deepEqual(decision.entry, { kind: 'new-program', severity: 'medium' });
});

test('A17: a relaxed agent, a nested container and an exec session only record a never-seen program', () => {
    assert.equal(decide(program(), state({ mode: 'relaxed', scriptLocation: 'agent-root' })).action, 'record');
    assert.equal(decide(program({ nested: true }), state({ nested: true, scriptLocation: 'agent-root' })).action, 'record');
    assert.equal(decide(program({ origin: 'exec' }), state({ origin: 'exec', scriptLocation: 'agent-root' })).action, 'record');
});

test('A13: a short tool in a relaxed agent is recorded, not a finding', () => {
    const tool = program({ name: 'rg', cmd: { text: 'rg foo' }, exe: { path: '/usr/bin/rg', fingerprint: { sha256: 'r1' } }, script: { status: 'none' } });
    const decision = decide(tool, state({ mode: 'relaxed', scriptLocation: undefined, scriptStatus: 'none' }));
    assert.equal(decision.action, 'record');
    assert.equal(decision.entry, undefined);
});

test('learning absorbs everything until learningUntil, a known program is known', () => {
    assert.equal(decide(program(), state({ learningUntil: NOW + 1, scriptLocation: 'agent-root' })).action, 'learn');
    assert.equal(decide(program(), state({ learningUntil: NOW, scriptLocation: 'agent-root' })).action, 'finding', 'the window has ended');
    const known = knownList([{ exePath: '/usr/local/bin/node', exeSha256: 'e1', scriptPath: '/code/tools/run.mjs', scriptSha256: 's1' }]);
    assert.equal(decide(program(), state({ known })).action, 'known');
    assert.equal(decide(program(), state({ known, learningUntil: NOW + 5 })).action, 'known');
});

test('A34: a script on the code mount of a known executable raises no finding when no agent can write the code', () => {
    const known = knownList([{ exePath: '/usr/local/bin/node', exeSha256: 'e1', scriptPath: '/code/tools/other.mjs', scriptSha256: 'x' }]);
    const decision = decide(program(), state({ known, codeWritableByAgents: false }));
    assert.equal(decision.action, 'record');
    assert.equal(decision.entry, undefined);
});

test('A34: the same script with a writable code mount is a Low code-script-low entry', () => {
    const known = knownList([{ exePath: '/usr/local/bin/node', exeSha256: 'e1', scriptPath: '/code/tools/other.mjs', scriptSha256: 'x' }]);
    const decision = decide(program(), state({ known, codeWritableByAgents: true }));
    assert.equal(decision.action, 'finding');
    assert.deepEqual(decision.entry, { kind: 'code-script-low', severity: 'low' });
});

test('A34: a script exited before read is judged by the executable and the mount-table location, by path', () => {
    const known = knownList([{ exePath: '/usr/local/bin/node', exeSha256: 'e1' }]);
    const exited = program({ script: { status: 'exited-before-read' } });
    assert.equal(decide(exited, state({ known, scriptStatus: 'exited-before-read', scriptLocation: 'code', scriptLocationByPath: true })).action, 'record');
    assert.equal(decide(exited, state({ known, scriptStatus: 'exited-before-read', scriptLocation: 'code', scriptLocationByPath: true, codeWritableByAgents: true })).entry.kind, 'code-script-low');
    assert.equal(decide(exited, state({ known, scriptStatus: 'exited-before-read', scriptLocation: 'other' })).entry.kind, 'new-program');
});

test('A34 near misses: an unknown executable or a script outside the code mount still raises new-program', () => {
    const known = knownList([{ exePath: '/usr/local/bin/node', exeSha256: 'e1' }]);
    const strangeExe = program({ exe: { path: '/opt/other/node', fingerprint: { sha256: 'e9' } } });
    assert.equal(decide(strangeExe, state({ known })).entry.kind, 'new-program');
    assert.equal(decide(program(), state({ known, scriptLocation: 'workspace' })).entry.kind, 'new-program');
});

test('A15: a never-seen Ploinky program is R5 Medium and never High', () => {
    const own = program({ owner: { kind: 'ploinky' } });
    const decision = decide(own, state({ ownerKind: 'ploinky' }));
    assert.equal(decision.action, 'finding');
    assert.deepEqual(decision.entry, { kind: 'ploinky-new-program', severity: 'medium' });
    assert.equal(decide(own, state({ ownerKind: 'ploinky', mode: 'relaxed' })).entry.severity, 'medium');
    const listed = { ...knownList(), exact: (key) => key === programKey(own) };
    assert.equal(decide(own, state({ ownerKind: 'ploinky', known: listed })).action, 'known');
});

test('R5: an unknown owner is a Medium unknown-owner entry; a pending owner is only recorded', () => {
    assert.deepEqual(decide(program({ owner: { kind: 'unknown' } }), state({ ownerKind: 'unknown' })).entry, { kind: 'unknown-owner', severity: 'medium' });
    assert.deepEqual(decide(program({ owner: { kind: 'unknown' } }), state({ ownerKind: 'unknown', learningUntil: NOW + 99 })).entry, { kind: 'unknown-owner', severity: 'medium' });
    assert.equal(decide(program({ owner: { kind: 'pending' } }), state({ ownerKind: 'pending' })).action, 'record');
});

test('A22: a known program whose fingerprint changed is a program-changed Medium finding', () => {
    const known = knownList([{ exePath: '/usr/local/bin/node', exeSha256: 'old', scriptPath: '/code/tools/run.mjs', scriptSha256: 's1' }]);
    const decision = decide(program(), state({ known }));
    assert.equal(decision.action, 'finding');
    assert.deepEqual(decision.entry, { kind: 'program-changed', severity: 'medium' });
    const scriptChanged = knownList([{ exePath: '/usr/local/bin/node', exeSha256: 'e1', scriptPath: '/code/tools/run.mjs', scriptSha256: 'older' }]);
    assert.equal(decide(program(), state({ known: scriptChanged })).entry.kind, 'program-changed');
    assert.equal(decide(program(), state({ known, mode: 'relaxed' })).entry.kind, 'program-changed');
    assert.equal(decide(program(), state({ known, learningUntil: NOW + 1 })).action, 'learn', 'learning absorbs a changed file');
});

test('a program without a fingerprint yet is known by path, then changed once the fingerprint arrives', () => {
    const known = knownList([{ exePath: '/usr/local/bin/node', exeSha256: 'e1', scriptPath: '/code/tools/run.mjs', scriptSha256: 's1' }]);
    const early = program({ exe: { path: '/usr/local/bin/node' }, script: { status: 'found', path: '/code/tools/run.mjs' } });
    assert.equal(decide(early, state({ known })).action, 'known');
    const late = program({ exe: { path: '/usr/local/bin/node', fingerprint: { sha256: 'new' } }, script: { status: 'found', path: '/code/tools/run.mjs' } });
    assert.equal(decide(late, state({ known })).entry.kind, 'program-changed');
});

test('withheld paths and memory executables do not crash and are never matched by path', () => {
    const known = knownList([{ exePath: '/usr/local/bin/node', exeSha256: 'e1' }]);
    const withheld = program({ name: '***', exe: { path: null, pathWithheld: true }, script: { status: 'found', path: null, pathWithheld: true, location: 'other' } });
    assert.equal(decide(withheld, state({ known, scriptLocation: 'other' })).entry.kind, 'new-program');
    const memory = program({ name: '***', exe: { path: null, pathWithheld: true, memory: true, deleted: false }, script: { status: 'none' } });
    assert.equal(decide(memory, state({ known, scriptStatus: 'none', scriptLocation: undefined })).entry.kind, 'new-program');
    assert.equal(decide(memory, state({ known, learningUntil: NOW + 1 })).action, 'learn');
    assert.doesNotThrow(() => decide({}, {}));
    assert.doesNotThrow(() => programKey({}));
});

const stored = { imageRef: 'img:1', imageId: 'sha256:aa', lastReinstallAt: 1000 };
const ownerOf = (overrides = {}) => ({ kind: 'agent', agent: 'repo/agent', instance: 'i1', imageRef: 'img:1', imageId: 'sha256:aa', ...overrides });

test('A18: an admin Reinstall newer than the stored one opens learning', () => {
    const result = learningTrigger(stored, ownerOf(), { lastReinstall: { at: 2000, actorKind: 'admin' } });
    assert.equal(result.learn, true);
    assert.equal(result.reason, 'admin-reinstall');
    assert.deepEqual(result.entries, []);
});

test('A18: the same image reference with a new image id opens learning', () => {
    const result = learningTrigger(stored, ownerOf({ imageId: 'sha256:bb' }), { lastReinstall: { at: 1000, actorKind: 'admin' } });
    assert.equal(result.learn, true);
    assert.equal(result.reason, 'image-id-changed');
});

test('A18: an agent-actor Reinstall, an old Reinstall, an instance id change and a plain restart do not open learning', () => {
    assert.equal(learningTrigger(stored, ownerOf(), { lastReinstall: { at: 2000, actorKind: 'agent' } }).learn, false);
    assert.equal(learningTrigger(stored, ownerOf(), { lastReinstall: { at: 1000, actorKind: 'admin' } }).learn, false);
    assert.equal(learningTrigger(stored, ownerOf(), { lastReinstall: { at: 500, actorKind: 'admin' } }).learn, false);
    assert.equal(learningTrigger(stored, ownerOf({ instance: 'i2', enableGeneration: 9 }), {}).learn, false);
    assert.equal(learningTrigger(stored, ownerOf(), {}).learn, false);
    assert.equal(learningTrigger(stored, ownerOf({ imageId: '' }), {}).learn, false, 'a missing image id is no signal');
    assert.equal(learningTrigger(null, ownerOf(), {}).learn, false);
});

test('A18: a changed image reference is one agent-image-changed Medium entry and opens no learning', () => {
    const result = learningTrigger(stored, ownerOf({ imageRef: 'img:2', imageId: 'sha256:cc' }), {});
    assert.equal(result.learn, false);
    assert.deepEqual(result.entries, [{ kind: 'agent-image-changed', severity: 'medium' }]);
});

test('learning trigger reads the Reinstall from the owner when the context has none', () => {
    const owner = ownerOf({ lastReinstall: { at: 5000, actorKind: 'admin' } });
    assert.equal(learningTrigger({ ...stored, lastReinstallAt: null }, owner, {}).learn, true);
});

test('scan entries: a finding only for a new program in a strict agent own tree, otherwise a record', () => {
    const base = program({ script: { status: 'found', path: '/x', location: 'private-home' } });
    assert.equal(scanEntryTreatment(base, state()), 'finding');
    assert.equal(scanEntryTreatment(base, state({ mode: 'relaxed' })), 'record');
    assert.equal(scanEntryTreatment(base, state({ nested: true })), 'record');
    assert.equal(scanEntryTreatment(base, state({ origin: 'exec' })), 'record');
    assert.equal(scanEntryTreatment(base, state({ ownerKind: 'ploinky' })), 'record');
    assert.equal(scanEntryTreatment(base, state({ ownerKind: 'unknown' })), 'record');
    assert.equal(scanEntryTreatment(base, state({ learningUntil: NOW + 1 })), 'record');
    assert.equal(scanEntryTreatment(base, state({ known: knownList([{ exePath: '/usr/local/bin/node', exeSha256: 'e1', scriptPath: '/x' }]) })), 'record', 'already on the normal list');
});
