// The YARA runner: the ndjson parser, the rule-index join, and the real spawn path against a stub executable that behaves
// like `yr scan` in the ways the image's scanner was observed to (Phase 2a and Phase 4 notes in lib/yara.mjs).
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import {
    MARKER_NAMESPACE, MARKER_RULE, MARKER_STRING, YaraError, createYara, describeMatches, loadRuleIndex, parseScanOutput, readMeta, readRuleSetVersion, stderrFailure,
} from '../lib/yara.mjs';
import { tempDir } from './helpers.mjs';

const line = (rules) => `${JSON.stringify({ path: '/x', rules })}\n`;
const rule = (identifier, namespace, meta = [], tags = []) => ({ identifier, namespace, meta, tags });

test('the ndjson of a marker match: namespace, rule, tags and the first author and licence', () => {
    const output = line([rule(MARKER_RULE, MARKER_NAMESPACE, [['description', 'd'], ['author', 'container-image-builds'], ['license', 'test-only']], ['test_only'])]);
    assert.deepEqual(parseScanOutput(output), [{
        namespace: MARKER_NAMESPACE, rule: MARKER_RULE, tags: ['test_only'], metaAuthor: 'container-image-builds', metaLicense: 'test-only',
    }]);
});

test('meta is ordered pairs and a key can repeat: the first value wins, all are kept by readMeta', () => {
    const meta = [['author', 'first'], ['reference', 'a'], ['author', 'second'], ['reference', 'b'], ['license', 'DRL 1.1'], ['bad'], 'nonsense', [3, 4]];
    const { first, all } = readMeta(meta);
    assert.equal(first.author, 'first');
    assert.deepEqual(all.author, ['first', 'second']);
    assert.deepEqual(all.reference, ['a', 'b']);
    assert.equal(first.license, 'DRL 1.1');
    assert.deepEqual(readMeta(undefined), { first: {}, all: {} });
    const [match] = parseScanOutput(line([rule('r', 'ns', meta)]));
    assert.equal(match.metaAuthor, 'first');
});

test('several rules, several namespaces, several lines; a rule with no meta or tags; the same rule name in two namespaces', () => {
    const output = line([rule('a', 'one'), rule('a', 'two', [['author', 'x']], ['t1', 't2', 5])]) + line([rule('b', 'one')]);
    const matches = parseScanOutput(output);
    assert.deepEqual(matches.map((match) => `${match.namespace}:${match.rule}`), ['one:a', 'two:a', 'one:b']);
    assert.deepEqual(matches[1].tags, ['t1', 't2']);
    assert.equal(matches[0].metaAuthor, null);
    // A rule without a namespace (printed without --print-namespace) is in the default one.
    assert.equal(parseScanOutput(line([{ identifier: 'z' }]))[0].namespace, 'default');
});

test('no output is no match; blank lines are ignored', () => {
    assert.deepEqual(parseScanOutput(''), []);
    assert.deepEqual(parseScanOutput('\n  \n'), []);
    assert.deepEqual(parseScanOutput(undefined), []);
    assert.deepEqual(parseScanOutput(line([])), []);
});

test('output that cannot be trusted is an error, never "no match"', () => {
    for (const bad of ['not json\n', '{"path":"x"}\n', '[1,2]\n', line([{ namespace: 'ns' }]), line([null]), '{"path":"x","rules":{}}\n']) {
        assert.throws(() => parseScanOutput(bad), (error) => error instanceof YaraError && error.code === 'bad_output', bad);
    }
});

test('only an "error" line on stderr is a failure; warnings are not', () => {
    assert.equal(stderrFailure(''), null);
    assert.equal(stderrFailure('warning[slow_pattern]: this pattern may slow down the scan\n  --> forge:1:1'), null);
    assert.match(stderrFailure("error: can't open `/tmp/x`: No such file or directory (os error 2)"), /^error: can't open/);
    assert.match(stderrFailure('warning: x\nError: not a YARA-X compiled rules file'), /^Error: not a YARA-X/);
    assert.match(stderrFailure('error: scanning "big": timeout'), /timeout/);
    assert.equal(stderrFailure('the word error inside a line is not a failure'), null);
});

test('describeMatches credits the author and the licence from the rule index, and keeps a rule the index does not know', () => {
    const index = new Map([
        ['forge_core:SUSP_Thing', { namespace: 'forge_core', name: 'SUSP_Thing', author: 'Florian Roth', license: 'DRL-1.1', ruleLicense: 'Detection Rule License (DRL) 1.1', licenseFile: 'licenses/DRL-1.1-2bdfcd30c824.txt', set: 'Neo23x0 signature-base' }],
        ['secmon_test:secmon_test_marker', { namespace: 'secmon_test', name: 'secmon_test_marker', author: 'container-image-builds', license: 'test-only', ruleLicense: 'test-only', licenseFile: null, set: 'security-monitor image test rule' }],
    ]);
    const described = describeMatches([
        { namespace: 'forge_core', rule: 'SUSP_Thing', tags: ['x'], metaAuthor: 'meta author', metaLicense: 'meta lic' },
        { namespace: 'secmon_test', rule: 'secmon_test_marker', tags: [], metaAuthor: null, metaLicense: null },
        { namespace: 'forge_core', rule: 'Unknown_Rule', tags: [], metaAuthor: 'Someone', metaLicense: 'MIT' },
    ], index);
    assert.deepEqual(described[0], { namespace: 'forge_core', rule: 'SUSP_Thing', tags: ['x'], author: 'Florian Roth', license: 'DRL-1.1', ruleLicense: 'Detection Rule License (DRL) 1.1', licenseFile: 'licenses/DRL-1.1-2bdfcd30c824.txt', set: 'Neo23x0 signature-base', indexed: true });
    assert.equal(described[1].author, 'container-image-builds');
    assert.equal(described[1].license, 'test-only');
    assert.equal(described[2].indexed, false);
    assert.equal(described[2].author, 'Someone', 'a match missing from the index is still a match, with the author the rule itself names');
    assert.equal(describeMatches([{ namespace: 'n', rule: 'r', tags: [], metaAuthor: null, metaLicense: null }], new Map())[0].author, null);
});

// ----- the real spawn path, with a stub for `yr` -----

const STUB = `#!/bin/sh
# Behaves like \`yr scan -C -o ndjson ... <rules> <target>\`: the last argument is the target, the one before it the rules.
for last; do :; done
case "$1" in
  --version) echo "yara-x-cli 1.25.0"; exit 0 ;;
esac
if [ ! -r "$last" ]; then echo "error: can't open \\\`$last\\\`: No such file or directory (os error 2)" >&2; exit 0; fi
if [ -d "$last" ]; then exit 0; fi
content=$(cat "$last" 2>/dev/null)
case "$content" in
  *STUB_MATCH*) printf '%s\\n' '{"path":"t","rules":[{"identifier":"secmon_test_marker","namespace":"secmon_test","meta":[["description","d"],["author","container-image-builds"],["license","test-only"],["author","second"]],"tags":["test_only"]}]}' ;;
  *STUB_UNKNOWN*) printf '%s\\n' '{"path":"t","rules":[{"identifier":"rule_not_in_index","namespace":"forge_core","meta":[["author","Meta Author"]],"tags":[]}]}' ;;
  *STUB_BADJSON*) echo "this is not json" ;;
  *STUB_STDERR*) echo "error: scanning \\"t\\": timeout" >&2; exit 0 ;;
  *STUB_WARN*) echo "warning[slow_pattern]: slow" >&2; exit 0 ;;
  *STUB_EXIT3*) exit 3 ;;
  *STUB_SLEEP*) exec sleep 20 ;;
  *STUB_HUGE*) head -c 5000000 /dev/zero | tr '\\0' 'a'; echo ;;
  *STUB_SIGNAL*) kill -9 $$ ;;
esac
exit 0
`;

const INDEX = {
    schema: 'assistos.security-monitor-rule-index/v1',
    ruleCount: 2,
    rules: [
        { namespace: 'secmon_test', name: 'secmon_test_marker', author: 'container-image-builds', license: 'test-only', ruleLicense: 'test-only', licenseFile: null, set: 'security-monitor image test rule', private: false },
        { namespace: 'forge_core', name: 'SUSP_Thing', author: 'Florian Roth', license: 'DRL-1.1', ruleLicense: 'Detection Rule License (DRL) 1.1', licenseFile: 'licenses/DRL-1.1-2bdfcd30c824.txt', set: 'signature-base', private: false },
    ],
};

async function stubEnvironment(t, { versionJson = true } = {}) {
    const directory = await tempDir(t, 'sm-yara-');
    const binary = path.join(directory, 'yr');
    await fs.writeFile(binary, STUB, { mode: 0o755 });
    const rulesPath = path.join(directory, 'rules.yarc');
    await fs.writeFile(rulesPath, 'compiled-rules');
    const indexPath = path.join(directory, 'rule-index.json');
    await fs.writeFile(indexPath, JSON.stringify(INDEX));
    const versionPath = path.join(directory, 'version.json');
    if (versionJson) await fs.writeFile(versionPath, JSON.stringify({ yaraX: { version: '1.25.0' }, forge: { tag: '20261206' }, compiledRulesSha256: 'ab'.repeat(32) }));
    const target = async (name, content) => { const file = path.join(directory, name); await fs.writeFile(file, content); return file; };
    return { directory, binary, rulesPath, indexPath, versionPath, target, make: (extra = {}) => createYara({ binary, rulesPath, indexPath, versionPath, timeoutSeconds: 5, killGraceMs: 200, ...extra }) };
}

test('the stub scanner through the real spawn path: a marker match carries the index author and licence, a clean file does not match', async (t) => {
    const env = await stubEnvironment(t);
    const yara = env.make();
    const state = await yara.check();
    assert.equal(state.available, true, JSON.stringify(state));
    assert.equal(state.ruleSetVersion, `20261206:${'ab'.repeat(8)}`);
    assert.equal(state.yaraVersion, '1.25.0');
    const hit = await yara.scanFile(await env.target('hit.txt', `prefix STUB_MATCH ${MARKER_STRING}`));
    assert.equal(hit.ok, true, JSON.stringify(hit));
    assert.equal(hit.matches.length, 1);
    assert.deepEqual(hit.matches[0], {
        namespace: 'secmon_test', rule: 'secmon_test_marker', tags: ['test_only'], author: 'container-image-builds', license: 'test-only', ruleLicense: 'test-only',
        licenseFile: null, set: 'security-monitor image test rule', indexed: true,
    });
    assert.equal(hit.ruleSetVersion, state.ruleSetVersion);
    const clean = await yara.scanFile(await env.target('clean.txt', 'nothing here'));
    assert.deepEqual([clean.ok, clean.matches], [true, []]);
    const unknown = await yara.scanFile(await env.target('unknown.txt', 'STUB_UNKNOWN'));
    assert.equal(unknown.matches[0].author, 'Meta Author');
    assert.equal(unknown.matches[0].indexed, false);
});

test('every way a scan can go wrong is a failure and never a clean result', async (t) => {
    const env = await stubEnvironment(t);
    const yara = env.make({ timeoutSeconds: 1, killGraceMs: 300 });
    const cases = [
        ['STUB_BADJSON', 'bad_output'],
        ['STUB_STDERR', 'timeout'],
        ['STUB_EXIT3', 'scanner_exit'],
        ['STUB_SIGNAL', 'killed'],
        ['STUB_SLEEP', 'timeout'],
        ['STUB_HUGE', 'output_too_large'],
    ];
    for (const [content, reason] of cases) {
        const result = await yara.scanFile(await env.target(`${content}.txt`, content));
        assert.equal(result.ok, false, content);
        assert.equal(result.reason, reason, `${content}: ${JSON.stringify(result)}`);
        assert.equal(result.matches, undefined, 'a failure carries no matches');
    }
    // A warning alone is fine.
    assert.equal((await yara.scanFile(await env.target('warn.txt', 'STUB_WARN'))).ok, true);
});

test('a target that is missing, a directory, a relative path and a link are failures (an exit code of 0 proves nothing)', async (t) => {
    const env = await stubEnvironment(t);
    const yara = env.make();
    assert.equal((await yara.scanFile(path.join(env.directory, 'absent'))).reason, 'missing_target');
    assert.equal((await yara.scanFile(env.directory)).reason, 'not_a_file');
    assert.equal((await yara.scanFile('relative/file')).reason, 'bad_target');
    const real = await env.target('real.txt', 'x');
    const link = path.join(env.directory, 'link');
    await fs.symlink(real, link);
    assert.equal((await yara.scanFile(link)).reason, 'not_a_file', 'only a regular file is scanned');
    // The stub itself reports a missing file with exit 0 and an error on stderr, as the real scanner does.
    const stubOnly = await env.make().check();
    assert.equal(stubOnly.available, true);
});

test('the scanner is started with an empty environment, from "/", with the fixed arguments', async (t) => {
    const env = await stubEnvironment(t);
    const calls = [];
    const yara = env.make({
        spawnImpl: (command, args, options) => {
            calls.push({ command, args, options });
            throw Object.assign(new Error('spawn denied'), { code: 'EACCES' });
        },
    });
    const result = await yara.scanFile(await env.target('t.txt', 'x'));
    assert.equal(result.reason, 'spawn_failed');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, env.binary);
    assert.deepEqual(calls[0].args.slice(0, 7), ['scan', '-C', '-o', 'ndjson', '--print-namespace', '--print-meta', '--print-tags']);
    assert.deepEqual(calls[0].args.slice(7, 9), ['--timeout', '5']);
    assert.equal(calls[0].args.at(-2), env.rulesPath);
    assert.equal(calls[0].args.includes('--skip-larger'), false, 'a skipped file would look clean, and the size is enforced while fetching');
    assert.deepEqual(calls[0].options.env, {});
    assert.equal(calls[0].options.cwd, '/');
});

test('when the scanner or the rules are absent, check() says "unavailable" with the reason and scanFile scans nothing', async (t) => {
    const env = await stubEnvironment(t);
    let clock = 1000;
    for (const [name, patch, text] of [
        ['binary', { binary: path.join(env.directory, 'no-yr') }, /scanner is not installed/],
        ['rules', { rulesPath: path.join(env.directory, 'no-rules') }, /rules is not installed/],
        ['index', { indexPath: path.join(env.directory, 'no-index.json') }, /rule index cannot be read/],
    ]) {
        const yara = createYara({ binary: env.binary, rulesPath: env.rulesPath, indexPath: env.indexPath, versionPath: env.versionPath, now: () => clock, ...patch });
        const state = await yara.check();
        assert.equal(state.available, false, name);
        assert.match(state.reason, text, name);
        const scan = await yara.scanFile(await env.target(`${name}.txt`, 'x'));
        assert.deepEqual([scan.ok, scan.reason], [false, 'unavailable'], name);
    }
    // The binary exists but is not executable.
    const plain = path.join(env.directory, 'plain-yr');
    await fs.writeFile(plain, 'x', { mode: 0o644 });
    assert.match((await createYara({ binary: plain, rulesPath: env.rulesPath, indexPath: env.indexPath, versionPath: env.versionPath }).check()).reason, /not executable/);
    // A directory in place of the binary.
    assert.match((await createYara({ binary: env.directory, rulesPath: env.rulesPath, indexPath: env.indexPath, versionPath: env.versionPath }).check()).reason, /not a file/);
    // The default image paths do not exist on this host: unavailable, no throw.
    if (await fs.access('/usr/local/bin/yr').then(() => false, () => true)) {
        const state = await createYara({}).check();
        assert.equal(state.available, false);
    }
    clock += 1;
});

test('an unavailable scanner is looked at again after the recheck time; an available one is not probed again', async (t) => {
    const env = await stubEnvironment(t);
    let clock = 0;
    const missing = path.join(env.directory, 'late-yr');
    const yara = createYara({ binary: missing, rulesPath: env.rulesPath, indexPath: env.indexPath, versionPath: env.versionPath, now: () => clock, recheckMs: 1000 });
    assert.equal((await yara.check()).available, false);
    await fs.copyFile(env.binary, missing);
    await fs.chmod(missing, 0o755);
    clock = 500;
    assert.equal((await yara.check()).available, false, 'cached inside the recheck time');
    clock = 1500;
    assert.equal((await yara.check()).available, true, 'noticed without a restart');
    await fs.rm(missing);
    clock = 99_999;
    assert.equal((await yara.check()).available, true, 'an available scanner is not probed again');
    assert.equal((await yara.check({ force: true })).available, false);
});

test('the rule-set version comes from the version file, or from the digest of the rules file when that file is missing', async (t) => {
    const env = await stubEnvironment(t, { versionJson: false });
    const computed = await readRuleSetVersion({ versionPath: env.versionPath, rulesPath: env.rulesPath });
    assert.match(computed.version, /^sha256:[0-9a-f]{16}$/);
    await fs.writeFile(env.rulesPath, 'other rules');
    assert.notEqual((await readRuleSetVersion({ versionPath: env.versionPath, rulesPath: env.rulesPath })).version, computed.version);
    await fs.writeFile(env.versionPath, JSON.stringify({ compiledRulesSha256: 'not a digest' }));
    assert.match((await readRuleSetVersion({ versionPath: env.versionPath, rulesPath: env.rulesPath })).version, /^sha256:/);
});

test('the rule index loader reads the namespaced names and refuses a file that lists no rules', async (t) => {
    const env = await stubEnvironment(t);
    const index = await loadRuleIndex(env.indexPath);
    assert.equal(index.map.get('forge_core:SUSP_Thing').author, 'Florian Roth');
    assert.equal(index.map.has('secmon_test:secmon_test_marker'), true);
    await fs.writeFile(env.indexPath, '{"rules": 5}');
    await assert.rejects(() => loadRuleIndex(env.indexPath), /lists no rules/);
});

test('private rules: the index lists them, a scan never reports them, and their presence changes nothing in the join', async (t) => {
    const env = await stubEnvironment(t);
    const withPrivate = { ...INDEX, ruleCount: 3, rules: [...INDEX.rules, { namespace: 'forge_core', name: 'helper_private', author: 'x', license: 'MIT', ruleLicense: null, private: true }] };
    await fs.writeFile(env.indexPath, JSON.stringify(withPrivate));
    const index = await loadRuleIndex(env.indexPath);
    assert.equal(index.map.get('forge_core:helper_private').private, true);
    // A private rule never appears in a scan's output (the image's check compares the index with that output, leaving private rules out), so the stub's marker match is the only match.
    const result = await env.make().scanFile(await env.target('m.txt', 'STUB_MATCH'));
    assert.deepEqual(result.matches.map((match) => match.rule), ['secmon_test_marker']);
});
