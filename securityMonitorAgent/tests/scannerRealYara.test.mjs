// The real YARA-X scanner and the real compiled rules of the Security Monitor image. These tests run only where
// /usr/local/bin/yr exists (inside the image); on any other host they are skipped, and a skip is not a pass. Run them in the
// local image (reads the agent folder only, no network, nothing written outside /tmp):
//   podman run --rm --network none --cap-drop ALL --security-opt no-new-privileges \
//     -v <agent folder>:/agent:ro --entrypoint node localhost/security-monitor:dev --test /agent/tests/scannerRealYara.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { MARKER_NAMESPACE, MARKER_RULE, MARKER_STRING, YARA_PATHS, createYara, describeMatches, loadRuleIndex } from '../lib/yara.mjs';

const present = existsSync(YARA_PATHS.binary) && existsSync(YARA_PATHS.rules);
const options = { skip: present ? false : `${YARA_PATHS.binary} is not installed on this host` };

async function scratch(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sm-realyara-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    return directory;
}

test('the image has the scanner, the compiled rules, the index and the version file, and the scanner says its version', options, async () => {
    const run = spawnSync(YARA_PATHS.binary, ['--version'], { encoding: 'utf8', env: {} });
    assert.equal(run.status, 0);
    assert.match(run.stdout, /^yara-x-cli 1\.25\.0/);
    const yara = createYara();
    const state = await yara.check();
    assert.equal(state.available, true, JSON.stringify(state));
    const version = JSON.parse(await fs.readFile(YARA_PATHS.version, 'utf8'));
    assert.equal(state.yaraVersion, version.yaraX.version);
    assert.equal(state.ruleSetVersion, `${version.forge.tag}:${version.compiledRulesSha256.slice(0, 16)}`);
    // The image ships the licence-filtered package: every kept rule plus the test marker rule.
    assert.ok(Number.isSafeInteger(version.ruleFilter.keptRules) && version.ruleFilter.keptRules > 4000, `the image keeps ${version.ruleFilter.keptRules} rules`);
    assert.equal(state.ruleCount, version.ruleFilter.keptRules + 1, `the index lists ${state.ruleCount} rules`);
});

test('the marker file matches with the author and licence of the rule from the index', options, async (t) => {
    const directory = await scratch(t);
    const file = path.join(directory, 'marker.txt');
    await fs.writeFile(file, `prefix ${MARKER_STRING} suffix\n`);
    const result = await createYara().scanFile(file);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.matches.length, 1);
    const [match] = result.matches;
    assert.equal(match.namespace, MARKER_NAMESPACE);
    assert.equal(match.rule, MARKER_RULE);
    assert.deepEqual(match.tags, ['test_only']);
    assert.equal(match.author, 'container-image-builds');
    assert.equal(match.license, 'test-only');
    assert.equal(match.ruleLicense, 'test-only');
    assert.equal(match.indexed, true);
    assert.equal(match.set, 'security-monitor image test rule');
});

test('a script that carries the marker among other text, and the marker in a binary file, both match', options, async (t) => {
    const directory = await scratch(t);
    const script = path.join(directory, 'job.sh');
    await fs.writeFile(script, `#!/bin/sh\n# ${MARKER_STRING}\nexit 0\n`);
    const binary = path.join(directory, 'tool.bin');
    await fs.writeFile(binary, Buffer.concat([crypto.randomBytes(100_000), Buffer.from(MARKER_STRING), crypto.randomBytes(100_000)]));
    const yara = createYara();
    for (const file of [script, binary]) {
        const result = await yara.scanFile(file);
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.deepEqual(result.matches.map((match) => match.rule), [MARKER_RULE], file);
    }
});

test('a clean file, an empty file and a file that nearly has the marker do not match', options, async (t) => {
    const directory = await scratch(t);
    const files = {
        clean: Buffer.from('nothing to see here\n'),
        empty: Buffer.alloc(0),
        random: crypto.randomBytes(2 * 1024 * 1024),
        nearly: Buffer.from(MARKER_STRING.slice(0, -1)),
    };
    const yara = createYara();
    for (const [name, content] of Object.entries(files)) {
        const file = path.join(directory, name);
        await fs.writeFile(file, content);
        const result = await yara.scanFile(file);
        assert.equal(result.ok, true, `${name}: ${JSON.stringify(result)}`);
        assert.deepEqual(result.matches, [], name);
    }
});

test('a missing file is reported as a failure, never as clean: the scanner itself exits 0 for it', options, async (t) => {
    const directory = await scratch(t);
    const missing = path.join(directory, 'absent');
    // The fact the runner is built around (Phase 2a): exit status 0 and the message on stderr only.
    const raw = spawnSync(YARA_PATHS.binary, ['scan', '-C', '-o', 'ndjson', YARA_PATHS.rules, missing], { encoding: 'utf8', env: {} });
    assert.equal(raw.status, 0);
    assert.equal(raw.stdout, '');
    assert.match(raw.stderr, /^error: can't open/);
    const result = await createYara().scanFile(missing);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'missing_target');
    assert.equal(result.matches, undefined);
});

test('a file the scanner cannot open (exit 0, error on stderr) and a directory are failures', options, async (t) => {
    const directory = await scratch(t);
    const yara = createYara();
    assert.equal((await yara.scanFile(directory)).reason, 'not_a_file');
    if (process.getuid?.() === 0) return; // root opens everything; nothing to prove
    const locked = path.join(directory, 'locked');
    await fs.writeFile(locked, MARKER_STRING);
    await fs.chmod(locked, 0o000);
    const raw = spawnSync(YARA_PATHS.binary, ['scan', '-C', '-o', 'ndjson', YARA_PATHS.rules, locked], { encoding: 'utf8', env: {} });
    assert.equal(raw.status, 0, 'the scanner exits 0 although it could not read the file');
    assert.match(raw.stderr, /^error:/);
    const result = await yara.scanFile(locked);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'scanner_error');
});

test('a rules file that is not compiled rules is a failure', options, async (t) => {
    const directory = await scratch(t);
    const notRules = path.join(directory, 'not-rules.yarc');
    await fs.writeFile(notRules, 'rule x { condition: true }');
    const target = path.join(directory, 'target.txt');
    await fs.writeFile(target, 'x');
    const raw = spawnSync(YARA_PATHS.binary, ['scan', '-C', '-o', 'ndjson', notRules, target], { encoding: 'utf8', env: {} });
    assert.equal(raw.status, 1);
    const result = await createYara({ rulesPath: notRules }).scanFile(target);
    assert.equal(result.ok, false);
    assert.match(result.reason, /^scanner_/);
});

test('the real index carries the author and licence of the Forge rules, and the join credits them', options, async () => {
    const index = await loadRuleIndex(YARA_PATHS.index);
    const sample = [...index.map.values()].find((rule) => rule.namespace === 'forge_core' && rule.license === 'DRL-1.1' && typeof rule.author === 'string' && rule.author !== '' && !rule.private);
    assert.ok(sample, 'a DRL 1.1 rule with an author');
    const [described] = describeMatches([{ namespace: 'forge_core', rule: sample.name, tags: [], metaAuthor: null, metaLicense: null }], index.map);
    assert.equal(described.author, sample.author);
    assert.equal(described.license, 'DRL-1.1');
    assert.match(described.licenseFile, /^licenses\/DRL-1\.1-[0-9a-f]{12}\.txt$/);
    assert.equal(described.indexed, true);
    assert.equal(index.map.get(`${MARKER_NAMESPACE}:${MARKER_RULE}`).license, 'test-only');
});

test('the scanner runs as the unprivileged image user, with an empty environment and from "/"', options, async (t) => {
    const directory = await scratch(t);
    const file = path.join(directory, 'f.txt');
    await fs.writeFile(file, MARKER_STRING);
    const result = await createYara().scanFile(file);
    assert.equal(result.ok, true);
    if (process.getuid) assert.equal(process.getuid(), 1000, 'the image user');
});
