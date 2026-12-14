import test from 'node:test';
import assert from 'node:assert/strict';
import * as rules from '../lib/rules.mjs';
import {
    SEVERITY, createCpuWindow, evaluateChangedRules, evaluateFingerprintRules, evaluateRecordRules, evaluateCpuRule, evaluateScanRules,
} from '../lib/rules.mjs';

// Program records are built from the published shape (Ploinky programState.mjs publicProgram).
function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const item of Object.values(value)) deepFreeze(item);
    }
    return value;
}

function program(overrides = {}) {
    const base = {
        pid: 100,
        ppid: 1,
        start: 5000,
        gen: 1,
        owner: { kind: 'agent', agent: 'repo/agent', container: 'c1', instance: 'i1', enableGeneration: 1, imageRef: 'img:1', imageId: 'sha256:aa', canary: false, codeWritableByAgents: false },
        nested: false,
        origin: 'tree',
        name: 'sleep',
        cmd: { text: 'sleep 5', rawLength: 7, args: 2, truncated: false },
        signals: {
            uriSchemes: [], otherScheme: false, pipeToShell: false, downloadTool: false, base64Decode: false, devTcpRedirect: false,
            inlineCode: false, execListener: false, masked: 0, overLimit: false,
        },
        exe: { path: '/usr/bin/sleep', deleted: false, dirWorldWritable: false, location: 'agent-root' },
        script: { status: 'none' },
        uid: 0,
    };
    const merged = { ...base, ...overrides };
    for (const key of ['cmd', 'signals', 'exe', 'script']) {
        if (overrides[key] && !Array.isArray(overrides[key]) && key !== 'script') merged[key] = { ...base[key], ...overrides[key] };
    }
    return deepFreeze(merged);
}

const strict = { mode: 'strict', ownerKind: 'agent', exceptions: new Set(), knownByName: () => [], knownBad: new Set(), r6Enabled: true };
const relaxedCtx = { ...strict, mode: 'relaxed' };
const ruleIds = (hits) => hits.map((item) => item.rule).sort();
const only = (hits, rule) => hits.filter((item) => item.rule === rule);

test('an ordinary program raises nothing', () => {
    assert.deepEqual(evaluateRecordRules(program(), strict), []);
});

test('R1: a deleted executable raises High, a live one does not', () => {
    const hits = evaluateRecordRules(program({ exe: { deleted: true } }), strict);
    assert.deepEqual(ruleIds(hits), ['R1']);
    assert.equal(hits[0].severity, SEVERITY.HIGH);
    assert.equal(only(evaluateRecordRules(program({ exe: { deleted: false } }), strict), 'R1').length, 0);
});

test('R2: world-writable directory fact, temp location and temp path raise High', () => {
    for (const exe of [{ path: '/srv/data/run', dirWorldWritable: true }, { path: '/srv/x', location: 'temp' }, { path: '/tmp/a/run' }, { path: '/var/tmp/run' }, { path: '/dev/shm/run' }]) {
        const hits = only(evaluateRecordRules(program({ name: 'run', cmd: { text: '/srv/run' }, exe }), strict), 'R2');
        assert.equal(hits.length, 1, JSON.stringify(exe));
        assert.equal(hits[0].severity, SEVERITY.HIGH);
    }
});

test('R2 near misses: private directory, similar prefix, dot-dot out of /tmp', () => {
    for (const exe of [{ path: '/opt/app/run' }, { path: '/tmpfiles/run' }, { path: '/tmp/../usr/bin/run' }, { path: '/usr/bin/run', dirWorldWritable: false, location: 'agent-root' }]) {
        assert.equal(only(evaluateRecordRules(program({ name: 'run', cmd: { text: '/x/run' }, exe }), strict), 'R2').length, 0, JSON.stringify(exe));
    }
});

test('R2 with a withheld path: the directory fact still counts, the path test cannot', () => {
    const withheld = { path: null, pathWithheld: true };
    const fact = evaluateRecordRules(program({ name: '***', exe: { ...withheld, dirWorldWritable: true } }), strict);
    assert.equal(only(fact, 'R2').length, 1);
    assert.equal(fact.find((item) => item.rule === 'R2').facts.path, null);
    assert.equal(only(evaluateRecordRules(program({ name: '***', exe: { ...withheld, location: 'temp' } }), strict), 'R2').length, 1);
    assert.deepEqual(evaluateRecordRules(program({ name: '***', cmd: { text: '*** a' }, exe: { ...withheld } }), strict), []);
});

test('R2 for a script: Medium, Low in relaxed mode, one High hit when the executable is also unsafe', () => {
    const inTmp = { script: { status: 'found', path: '/tmp/s.js', dirWorldWritable: true, location: 'temp' } };
    const node = { name: 'node', cmd: { text: 'node /tmp/s.js' }, exe: { path: '/usr/local/bin/node' } };
    assert.equal(only(evaluateRecordRules(program({ ...node, ...inTmp }), strict), 'R2')[0].severity, SEVERITY.MEDIUM);
    assert.equal(only(evaluateRecordRules(program({ ...node, ...inTmp }), relaxedCtx), 'R2')[0].severity, SEVERITY.LOW);
    const both = only(evaluateRecordRules(program({ name: 'node', cmd: { text: 'node /tmp/s.js' }, exe: { path: '/tmp/node' }, ...inTmp }), strict), 'R2');
    assert.deepEqual(both.map((item) => item.severity), [SEVERITY.HIGH]);
    const ordinary = { script: { status: 'found', path: '/app/s.js', dirWorldWritable: false, location: 'agent-root' } };
    assert.equal(only(evaluateRecordRules(program({ ...node, ...ordinary }), strict), 'R2').length, 0);
    assert.equal(only(evaluateRecordRules(program({ ...node, script: { status: 'found', path: null, pathWithheld: true, dirWorldWritable: false, location: 'other' } }), strict), 'R2').length, 0);
});

test('R3: miner names and mining schemes raise High; ordinary names and schemes do not', () => {
    assert.deepEqual(ruleIds(evaluateRecordRules(program({ name: 'xmrig', cmd: { text: '/usr/bin/xmrig -o x' }, exe: { path: '/usr/bin/xmrig' } }), strict)), ['R3']);
    assert.deepEqual(ruleIds(evaluateRecordRules(program({ name: 'XMRig-6.21', cmd: { text: 'x' }, exe: { path: '/usr/bin/XMRig-6.21' } }), strict)), ['R3']);
    for (const scheme of ['stratum+tcp', 'stratum+ssl', 'stratum', 'daemon+tcp']) {
        const hits = evaluateRecordRules(program({ signals: { uriSchemes: ['https', scheme] } }), strict);
        assert.deepEqual(ruleIds(hits), ['R3'], scheme);
        assert.equal(hits[0].severity, SEVERITY.HIGH);
    }
    assert.deepEqual(evaluateRecordRules(program({ signals: { uriSchemes: ['https', 'postgres'], otherScheme: true } }), strict), []);
    assert.equal(only(evaluateRecordRules(program({ name: 'miner-docs', cmd: { text: 'less miner-docs' }, exe: { path: '/usr/bin/less' } }), strict), 'R3').length, 0);
});

test('R4: download or decode together with a pipe into a shell raises Medium', () => {
    for (const signals of [{ downloadTool: true, pipeToShell: true }, { base64Decode: true, pipeToShell: true }]) {
        const hits = evaluateRecordRules(program({ signals }), strict);
        assert.deepEqual(ruleIds(hits), ['R4']);
        assert.equal(hits[0].severity, SEVERITY.MEDIUM);
    }
    assert.deepEqual(evaluateRecordRules(program({ signals: { downloadTool: true } }), strict), []);
    assert.deepEqual(evaluateRecordRules(program({ signals: { base64Decode: true } }), strict), []);
    assert.deepEqual(evaluateRecordRules(program({ signals: { pipeToShell: true } }), strict), []);
});

test('R7(b): a system name outside the system directories raises High in both modes (/root/mysql)', () => {
    for (const ctx of [strict, relaxedCtx]) {
        const hits = evaluateRecordRules(program({ name: 'mysql', cmd: { text: '/root/mysql --defaults-file x' }, exe: { path: '/root/mysql' } }), ctx);
        assert.deepEqual(ruleIds(hits), ['R7']);
        assert.equal(hits[0].severity, SEVERITY.HIGH);
    }
});

test('R7(b): the claim can come from the first word of the command line alone', () => {
    const hits = evaluateRecordRules(program({ name: 'run', cmd: { text: 'sshd -D' }, exe: { path: '/root/.cache/run' } }), strict);
    assert.deepEqual(ruleIds(hits), ['R7']);
    assert.deepEqual(hits[0].facts.names, ['sshd']);
    assert.deepEqual(ruleIds(evaluateRecordRules(program({ name: 'python3.11', cmd: { text: 'python3.11 x' }, exe: { path: '/home/u/python3.11' } }), strict)), ['R7']);
});

test('R7(b) near misses: standard directories, library directories, unlisted names, withheld paths', () => {
    for (const path of ['/usr/bin/node', '/usr/local/bin/node', '/bin/sh', '/usr/sbin/sshd', '/sbin/nginx', '/usr/lib/postgresql/16/bin/postgres', '/usr/local/sbin/mysqld']) {
        const name = path.slice(path.lastIndexOf('/') + 1);
        assert.deepEqual(evaluateRecordRules(program({ name, cmd: { text: `${name} x` }, exe: { path } }), strict), [], path);
    }
    assert.deepEqual(evaluateRecordRules(program({ name: 'mytool', cmd: { text: 'mytool' }, exe: { path: '/root/mytool' } }), strict), []);
    assert.equal(evaluateRecordRules(program({ name: 'node', cmd: { text: 'node' }, exe: { path: '/usr/binx/node' } }), strict).length, 1, '/usr/binx is not /usr/bin');
    assert.deepEqual(evaluateRecordRules(program({ name: '***', cmd: { text: '*** a' }, exe: { path: null, pathWithheld: true } }), strict), []);
});

test('R7(b): a withheld executable path with a claimed system name raises High in both modes; other cases raise nothing', () => {
    const withheld = { path: null, pathWithheld: true };
    for (const ctx of [strict, relaxedCtx]) {
        const hits = evaluateRecordRules(program({ name: '***', cmd: { text: 'mysql --x' }, exe: withheld }), ctx);
        assert.deepEqual(ruleIds(hits), ['R7']);
        assert.equal(hits[0].severity, SEVERITY.HIGH);
        assert.equal(hits[0].facts.path, null);
    }
    assert.deepEqual(evaluateRecordRules(program({ name: '***', cmd: { text: 'mytool --x' }, exe: withheld }), strict), []);
    assert.deepEqual(evaluateRecordRules(program({ name: '***', cmd: { text: '*** --x' }, exe: withheld }), strict), []);
    assert.deepEqual(evaluateRecordRules(program({ name: '***', cmd: { text: '***' }, exe: withheld }), relaxedCtx), []);
});

test('R7(a): a second program of a known name from another path raises High (a second node, strict agent)', () => {
    const known = [{ exePath: '/usr/local/bin/node', exeSha256: 'aa' }];
    const ctx = { ...strict, knownByName: (name) => (name === 'node' ? known : []) };
    const second = evaluateRecordRules(program({ name: 'node', cmd: { text: 'node app.js' }, exe: { path: '/home/app/node' } }), ctx);
    assert.deepEqual(ruleIds(second), ['R7']);
    assert.equal(second[0].severity, SEVERITY.HIGH);
    assert.deepEqual(second[0].facts.comparisons, [{ name: 'node', knownPath: '/usr/local/bin/node' }]);
    assert.deepEqual(evaluateRecordRules(program({ name: 'node', cmd: { text: 'node app.js' }, exe: { path: '/usr/local/bin/node' } }), ctx), []);
    const other = { ...strict, knownByName: (name) => (name === 'tool' ? [{ exePath: '/opt/tool', exeSha256: null }] : []) };
    assert.equal(only(evaluateRecordRules(program({ name: 'tool', cmd: { text: 'tool' }, exe: { path: '/opt/tool2/tool' } }), other), 'R7').length, 1);
});

test('R7 skips only a verified copy of the same system executable at another system path', () => {
    const hash = 'a'.repeat(64);
    const known = { agent: 'repo/agent', name: 'git', exePath: '/usr/bin/git', exeSha256: hash, key: `repo/agent|exe=sha256:${hash}|script=none` };
    const ctx = { ...strict, knownByName: name => name === 'git' ? [known] : [] };
    const file = { path: '/usr/lib/git-core/git', fingerprint: { sha256: hash } };
    const git = (exe = {}, overrides = {}) => program({ name: 'git', cmd: { text: 'git remote-https' }, exe: { ...file, ...exe }, ...overrides });
    const flagged = (p, context = ctx) => {
        const [hit] = only(evaluateRecordRules(p, context), 'R7');
        assert.equal(hit?.severity, 'high', JSON.stringify(p.exe));
        assert.ok(hit.facts.reasons.includes('known-name-other-path'));
    };
    assert.deepEqual(evaluateRecordRules(git(), ctx), []);
    assert.deepEqual(evaluateRecordRules(git(), { ...ctx, mode: 'relaxed' }), []);
    for (const sha256 of [undefined, null, '', 'not-a-hash', 'a'.repeat(63), 'a'.repeat(65), 'z'.repeat(64), 'b'.repeat(64)]) {
        flagged(git({ fingerprint: { sha256 } }));
    }
    for (const exe of [
        { fingerprint: { unavailable: 'restricted' } }, { fingerprint: { sha256: hash, unavailable: 'restricted' } },
        { path: '/opt/git' }, { path: '/usr/lib2/git' }, { path: '/usr/lib/../../tmp/git' }, { path: '/usr/lib/other' },
        { pathWithheld: true }, { memory: true }, { deleted: true }, { dirWorldWritable: true }, { dirWorldWritable: null },
        { location: 'other' }, { location: undefined },
    ]) flagged(git(exe));
    for (const script of [null, { status: 'found', path: '/srv/app.js' }, { status: 'unreadable' }, { status: 'none', path: '/tmp/x' }]) {
        flagged(git({}, { script }));
    }
    for (const change of [
        { exePath: '/opt/git' }, { exePath: '/usr/lib/../../tmp/git' }, { exePath: '/usr/bin/other' },
        { exeSha256: null }, { scriptPath: '/code/file' }, { scriptSha256: hash }, { exeUnavailable: 'restricted' },
        { agent: 'repo/other' }, { key: undefined }, { key: known.key.replace('script=none', 'script=withheld') },
    ]) flagged(git(), { ...ctx, knownByName: () => [{ ...known, ...change }] });
    const split = [{ ...known, exeSha256: 'b'.repeat(64) }, { ...known, exePath: '/opt/git' }];
    flagged(git(), { ...ctx, knownByName: () => split });
    const bad = { ...ctx, knownBad: new Set([hash]) };
    flagged(git(), bad);
    assert.deepEqual(ruleIds(evaluateFingerprintRules(git(), 'exe', hash, bad)), ['R9']);
    assert.deepEqual(ruleIds(evaluateRecordRules(git({}, { signals: { overLimit: true } }), ctx)), ['cmdline-over-limit']);
    const alias = git({}, { cmd: { text: 'other' } });
    const [remaining] = only(evaluateRecordRules(alias, { ...ctx, knownByName: () => [known] }), 'R7');
    assert.deepEqual(remaining.facts.names, ['other']);
});

test('R7 keeps unverified nested env and virtual-environment Python launches visible', () => {
    for (const ctx of [strict, relaxedCtx]) {
        const env = program({ name: 'env', nested: true, cmd: { text: '/usr/bin/env node' },
            exe: { path: '/usr/lib/cargo/bin/coreutils/env', location: 'other' }, script: { status: 'found', path: '/opt/bin/supergateway' } });
        const python = program({ name: 'python', cmd: { text: 'python worker.py' },
            exe: { path: '/opt/audio/venv/bin/python', fingerprint: { unavailable: 'restricted' } } });
        assert.deepEqual(only(evaluateRecordRules(env, { ...ctx, knownByName: () => [{ exePath: '/usr/bin/env' }] }), 'R7')[0].facts.reasons, ['known-name-other-path']);
        assert.deepEqual(only(evaluateRecordRules(python, ctx), 'R7')[0].facts.reasons, ['system-name-outside-system-directory']);
    }
});

test('R7(a): a learned known-program entry with an empty or null exePath never counts as another path', () => {
    const emptyCtx = {
        ...strict,
        knownByName: (name) => (name === 'python3' ? [{ exePath: '', exeSha256: null }, { exePath: null, exeSha256: null }] : []),
    };
    const p = program({ name: 'python3.14', cmd: { text: '/usr/bin/python3 -I -S readerHelper.py' }, exe: { path: '/usr/bin/python3.14' } });
    assert.deepEqual(evaluateRecordRules(p, emptyCtx), []);

    // When a real known path is also present, a different executable path still raises R7 High.
    const mixedCtx = {
        ...strict,
        knownByName: (name) => (name === 'python3'
            ? [{ exePath: '', exeSha256: null }, { exePath: '/usr/local/bin/python3', exeSha256: 'aa' }]
            : []),
    };
    const realOther = evaluateRecordRules(program({ name: 'python3', cmd: { text: 'python3 x.py' }, exe: { path: '/opt/alt/python3' } }), mixedCtx);
    assert.deepEqual(ruleIds(realOther), ['R7']);
    assert.equal(realOther[0].severity, SEVERITY.HIGH);
    assert.deepEqual(evaluateRecordRules(program({ name: 'python3', cmd: { text: 'python3 x.py' }, exe: { path: '/usr/local/bin/python3' } }), mixedCtx), []);
});

test('R7(a) by fingerprint: a known name with other fingerprints raises High; the same fingerprint or no known data does not', () => {
    const ctx = { ...strict, knownByName: () => [{ exePath: '/usr/local/bin/node', exeSha256: 'aa' }, { exePath: '/usr/local/bin/node', exeSha256: null }] };
    const p = program({ name: 'node', cmd: { text: 'node a.js' }, exe: { path: '/usr/local/bin/node' } });
    const hits = evaluateFingerprintRules(p, 'exe', 'bb', ctx);
    assert.deepEqual(ruleIds(hits), ['R7']);
    assert.equal(hits[0].severity, SEVERITY.HIGH);
    assert.deepEqual(hits[0].facts.comparisons, [{ name: 'node', knownSha256: 'aa' }]);
    assert.deepEqual(evaluateFingerprintRules(p, 'exe', 'aa', ctx), []);
    assert.deepEqual(evaluateFingerprintRules(p, 'script', 'bb', ctx), []);
    assert.deepEqual(evaluateFingerprintRules(p, 'exe', 'bb', { ...strict, knownByName: () => [{ exePath: '/x', exeSha256: null }] }), []);
    assert.deepEqual(evaluateFingerprintRules(p, 'exe', 'bb', strict), []);
});

test('R7 comparisons retain one checked example per mismatched claimed name', () => {
    const ctx = { ...strict, knownByName: (name) => [{ exePath: `/known/${name}`, exeSha256: `${name}-hash` }, { exePath: `/other/${name}`, exeSha256: 'other' }] };
    const p = program({ name: 'first', cmd: { text: 'second arg' }, exe: { path: '/actual/tool' } });
    const pathHit = evaluateRecordRules(p, ctx)[0];
    assert.deepEqual(pathHit.facts.comparisons, [{ name: 'second', knownPath: '/known/second' }, { name: 'tool', knownPath: '/known/tool' }]);
    const fingerprintHit = evaluateFingerprintRules(p, 'exe', 'actual-hash', ctx)[0];
    assert.deepEqual(fingerprintHit.facts.comparisons, [{ name: 'second', knownSha256: 'second-hash' }, { name: 'tool', knownSha256: 'tool-hash' }]);
});

test('R9: a known-bad fingerprint raises High for the executable and for the script', () => {
    const ctx = { ...strict, knownBad: new Set(['bad']) };
    for (const which of ['exe', 'script']) {
        const hits = evaluateFingerprintRules(program(), which, 'bad', ctx);
        assert.deepEqual(ruleIds(hits), ['R9']);
        assert.equal(hits[0].severity, SEVERITY.HIGH);
    }
    assert.deepEqual(evaluateFingerprintRules(program(), 'exe', 'good', ctx), []);
    assert.deepEqual(evaluateFingerprintRules(program(), 'exe', 'bad', { ...ctx, exceptions: new Set(['R9']) }), []);
});

test('R10: /dev/tcp redirection or an executing listener raises High, Medium in relaxed mode', () => {
    for (const signals of [{ devTcpRedirect: true }, { execListener: true }]) {
        assert.equal(only(evaluateRecordRules(program({ signals }), strict), 'R10')[0].severity, SEVERITY.HIGH);
        assert.equal(only(evaluateRecordRules(program({ signals }), relaxedCtx), 'R10')[0].severity, SEVERITY.MEDIUM);
    }
    assert.deepEqual(evaluateRecordRules(program({ signals: { inlineCode: true, pipeToShell: false, masked: 2 } }), strict), []);
});

test('memory executable raises High and command line over the limit raises Medium', () => {
    const memory = evaluateRecordRules(program({ name: '***', cmd: { text: '*** a' }, exe: { path: null, pathWithheld: true, memory: true, location: 'other' } }), strict);
    assert.deepEqual(ruleIds(memory), ['memory-executable']);
    assert.equal(memory[0].severity, SEVERITY.HIGH);
    const over = evaluateRecordRules(program({ signals: { overLimit: true } }), strict);
    assert.deepEqual(ruleIds(over), ['cmdline-over-limit']);
    assert.equal(over[0].severity, SEVERITY.MEDIUM);
});

test('arguments rewritten: a running count above 10 raises Medium in every mode', () => {
    for (const ctx of [strict, relaxedCtx]) {
        const hits = evaluateChangedRules({ t: 'changed', what: 'arguments', count: 11, program: program() }, ctx);
        assert.deepEqual(ruleIds(hits), ['arguments-rewritten']);
        assert.equal(hits[0].severity, SEVERITY.MEDIUM);
    }
    assert.deepEqual(evaluateChangedRules({ what: 'arguments', count: 10 }, strict), []);
    assert.deepEqual(evaluateChangedRules({ what: 'executable', count: 50 }, strict), []);
    assert.deepEqual(evaluateChangedRules(null, strict), []);
});

test('R8 is only a later hook: no record or fingerprint rule emits it and the scan hook is absent or inert', () => {
    const noisy = program({
        name: 'xmrig', cmd: { text: 'xmrig' }, exe: { path: '/tmp/xmrig', deleted: true, memory: true, dirWorldWritable: true },
        signals: { downloadTool: true, pipeToShell: true, devTcpRedirect: true, overLimit: true, uriSchemes: ['stratum+tcp'] },
    });
    const all = [...evaluateRecordRules(noisy, strict), ...evaluateFingerprintRules(noisy, 'exe', 'x', { ...strict, knownBad: new Set(['x']) })];
    assert.ok(all.length >= 6);
    assert.equal(all.some((item) => item.rule === 'R8'), false);
    if ('evaluateScanRules' in rules) assert.deepEqual(rules.evaluateScanRules({}), []);
});

test('exceptions suppress one rule for the agent and leave the others', () => {
    const p = program({ signals: { devTcpRedirect: true, downloadTool: true, pipeToShell: true } });
    assert.deepEqual(ruleIds(evaluateRecordRules(p, strict)), ['R10', 'R4']);
    assert.deepEqual(ruleIds(evaluateRecordRules(p, { ...strict, exceptions: new Set(['R10']) })), ['R4']);
    assert.deepEqual(evaluateChangedRules({ what: 'arguments', count: 99 }, { ...strict, exceptions: new Set(['arguments-rewritten']) }), []);
    assert.deepEqual(evaluateRecordRules(p, { ...strict, exceptions: undefined }).length, 2, 'a missing exception set is tolerated');
});

test('hits carry fixed titles and facts built only from stream values; inputs are not changed', () => {
    const a = evaluateRecordRules(program({ exe: { deleted: true, path: '/usr/bin/sleep' } }), strict);
    const b = evaluateRecordRules(program({ name: 'other', cmd: { text: 'other' }, exe: { deleted: true, path: '/usr/bin/other' } }), strict);
    assert.equal(a[0].title, b[0].title);
    assert.deepEqual(a[0].facts, { name: 'sleep', path: '/usr/bin/sleep' });
});

function feed(window, id, points) {
    for (const [at, cpu] of points) window.add([[id.pid, id.start, id.gen, cpu, 1024]], at);
}

test('R6: a program that burned 240 CPU seconds in the last 300 seconds is busy', () => {
    const window = createCpuWindow();
    const id = { pid: 7, start: 99, gen: 1 };
    const points = [];
    for (let at = 0; at <= 300000; at += 10000) points.push([at, 1000 + (at / 1000) * 1.0]);
    feed(window, id, points);
    assert.equal(window.busy(id), true);
    assert.equal(evaluateCpuRule(program(), strict, { cpuSeconds: 300 })[0].severity, SEVERITY.HIGH);
    assert.deepEqual(evaluateCpuRule(program(), { ...strict, r6Enabled: false }), []);
    assert.deepEqual(evaluateCpuRule(program(), { ...strict, exceptions: new Set(['R6']) }), []);
});

test('R6: a program idle for part of the window is not busy', () => {
    const window = createCpuWindow();
    const id = { pid: 8, start: 5, gen: 1 };
    const points = [];
    let cpu = 0;
    for (let at = 0; at <= 300000; at += 10000) {
        if (at <= 150000) cpu += 10;
        points.push([at, cpu]);
    }
    feed(window, id, points);
    assert.equal(window.busy(id), false);
});

test('R6: the first sample only establishes a base, old CPU time does not count, and the window slides', () => {
    const window = createCpuWindow();
    const id = { pid: 9, start: 5, gen: 1 };
    window.add([[9, 5, 1, 100000, 1]], 0);
    assert.equal(window.busy(id), false, 'one sample');
    window.add([[9, 5, 1, 100010, 1]], 10000);
    assert.equal(window.busy(id), false, 'ten seconds of use');
    // busy for 300 s, then idle for 300 s: the busy time slides out of the window
    for (let at = 20000; at <= 310000; at += 10000) window.add([[9, 5, 1, 100000 + at / 1000, 1]], at);
    assert.equal(window.busy(id), true);
    for (let at = 320000; at <= 620000; at += 10000) window.add([[9, 5, 1, 100310, 1]], at);
    assert.equal(window.busy(id), false);
});

test('R6: forget drops a program, a counter reset starts again, other programs are independent, malformed input is ignored', () => {
    const window = createCpuWindow();
    const a = { pid: 1, start: 1, gen: 1 };
    const b = { pid: 2, start: 1, gen: 1 };
    for (let at = 0; at <= 300000; at += 10000) window.add([[1, 1, 1, at / 1000, 1], [2, 1, 1, 0, 1]], at);
    assert.equal(window.busy(a), true);
    assert.equal(window.busy(b), false);
    window.add([[1, 1, 1, 0, 1]], 310000);
    assert.equal(window.busy(a), false, 'counter went backwards: new base');
    window.forget(b);
    window.add('garbage', 5);
    window.add([null, [1], ['x', 'y', 'z', 'q']], Number.NaN);
    assert.equal(window.busy(b), false);
    assert.equal(window.busy({ pid: 404, start: 0, gen: 1 }), false);
    assert.equal(createCpuWindow({ windowMs: 100, thresholdSeconds: 5 }).busy([1, 2]), false);
});

// ----- R8 (Phase 4): a YARA match on the executable or the script -----

const markerMatch = { namespace: 'secmon_test', rule: 'secmon_test_marker', tags: ['test_only'], author: 'container-image-builds', license: 'test-only', ruleLicense: 'test-only', set: 'security-monitor image test rule' };
const SHA = 'ab'.repeat(32);

test('R8: a match on the test marker rule raises one High finding, like any other rule, crediting the rule\'s author and licence', () => {
    const scan = deepFreeze({ which: 'script', sha256: SHA, matches: [markerMatch] });
    const hits = evaluateScanRules(scan, strict);
    assert.equal(hits.length, 1);
    assert.deepEqual(hits[0].rule, 'R8');
    assert.equal(hits[0].severity, SEVERITY.HIGH);
    assert.equal(typeof hits[0].title, 'string');
    assert.deepEqual(hits[0].facts, {
        which: 'script', sha256: SHA, matchCount: 1,
        rules: [{ namespace: 'secmon_test', rule: 'secmon_test_marker', author: 'container-image-builds', license: 'test-only', ruleLicense: 'test-only', set: 'security-monitor image test rule' }],
    });
});

test('R8: the same for an ordinary rule of the package, in strict and in relaxed mode (a relaxed agent still gets High)', () => {
    const scan = { which: 'exe', sha256: SHA, matches: [{ namespace: 'forge_core', rule: 'MAL_Thing', author: 'Someone', license: 'DRL-1.1', ruleLicense: 'Detection Rule License (DRL) 1.1', set: 'signature-base' }] };
    for (const ctx of [strict, relaxedCtx, undefined]) {
        const hits = evaluateScanRules(scan, ctx);
        assert.deepEqual(ruleIds(hits), ['R8']);
        assert.equal(hits[0].severity, SEVERITY.HIGH);
        assert.equal(hits[0].facts.which, 'exe');
    }
});

test('R8: no match, no hit; a malformed scan raises nothing; a match without a rule name is not a match', () => {
    assert.deepEqual(evaluateScanRules({ which: 'exe', sha256: SHA, matches: [] }, strict), []);
    for (const scan of [null, undefined, 'x', 5, {}, { matches: 'yes' }, { matches: [null, 5, {}, { rule: '' }] }]) assert.deepEqual(evaluateScanRules(scan, strict), []);
});

test('R8: it can be listed as an exception for an agent, and only then', () => {
    const scan = { which: 'exe', sha256: SHA, matches: [markerMatch] };
    assert.deepEqual(evaluateScanRules(scan, { ...strict, exceptions: new Set(['R8']) }), []);
    assert.deepEqual(ruleIds(evaluateScanRules(scan, { ...strict, exceptions: new Set(['R2', 'R9']) })), ['R8']);
});

test('R8: one hit per scan with the rules capped at 20 and the real count kept; unknown author and licence are null, never invented', () => {
    const matches = Array.from({ length: 35 }, (_, index) => ({ namespace: 'forge_core', rule: `R_${index}` }));
    const [hit] = evaluateScanRules({ which: 'script', sha256: SHA, matches }, strict);
    assert.equal(hit.facts.matchCount, 35);
    assert.equal(hit.facts.rules.length, 20);
    assert.deepEqual(hit.facts.rules[0], { namespace: 'forge_core', rule: 'R_0', author: null, license: null, ruleLicense: null, set: null });
    // Anything but 'script' is the executable.
    assert.equal(evaluateScanRules({ which: 'other', sha256: SHA, matches: [markerMatch] }, strict)[0].facts.which, 'exe');
    // Rule names and text of the scanner are bounded.
    const long = evaluateScanRules({ which: 'exe', sha256: SHA, matches: [{ rule: 'x'.repeat(500), namespace: 'n' }] }, strict)[0];
    assert.equal(long.facts.rules[0].rule.length, 200);
});

test('R8 does not overlap the other rule groups: record and fingerprint rules never raise it, and it never raises them', () => {
    const marker = program({ exe: { path: '/tmp/x' } });
    assert.deepEqual(only(evaluateRecordRules(marker, strict), 'R8'), []);
    assert.deepEqual(only(evaluateFingerprintRules(marker, 'exe', SHA, { ...strict, knownBad: new Set([SHA]) }), 'R8'), []);
    assert.deepEqual(evaluateScanRules({ which: 'exe', sha256: SHA, matches: [markerMatch] }, { ...strict, knownBad: new Set([SHA]) }).map((hit) => hit.rule), ['R8']);
});

test('CPU window restores prior samples and forgotten processes after rollback', () => {
    const cpu = rules.createCpuWindow();
    const id = { pid: 7, start: 70 };
    cpu.add([[7, 70, 1, 0]], 1000);
    cpu.beginTransaction();
    cpu.add([[7, 70, 1, 250]], 301000);
    assert.equal(cpu.busy(id), true);
    cpu.forget(id);
    cpu.rollbackTransaction();
    cpu.add([[7, 70, 1, 100]], 301000);
    assert.equal(cpu.busy(id), false);
    cpu.add([[7, 70, 1, 250]], 302000);
    assert.equal(cpu.busy(id), true);
});
