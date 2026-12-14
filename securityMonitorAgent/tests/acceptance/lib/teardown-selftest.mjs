import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../run.sh', import.meta.url));
function execute({ invalid = false, physical = false, ignored = false, discoveryFail = false, problem = '', crossRun = false, action = 'teardown' }) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'secmon-teardown-'));
    try {
        const workspace = path.join(root, 'secmon-acceptance-offline');
        const evidence = path.join(root, 'evidence');
        const fixture = path.join(workspace, 'secmonFixture');
        const bin = path.join(root, 'bin');
        fs.mkdirSync(path.join(workspace, '.ploinky'), { recursive: true });
        fs.mkdirSync(fixture); fs.mkdirSync(path.join(evidence, 'run'), { recursive: true }); fs.mkdirSync(bin);
        const git = (...args) => { const out = spawnSync('git', args, { cwd: fixture, encoding: 'utf8' }); assert.equal(out.status, 0, out.stderr); return out.stdout.trim(); };
        git('init', '-q'); fs.writeFileSync(path.join(fixture, 'tracked'), 'fixture'); git('add', '.');
        git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
        fs.writeFileSync(path.join(evidence, 'run', 'fixture-created.txt'), `${fixture}\n`);
        fs.writeFileSync(path.join(evidence, 'run', 'fixture-commit.txt'), `${git('rev-parse', 'HEAD')}\n`);
        if (problem === 'tracked') fs.writeFileSync(path.join(fixture, 'tracked'), 'changed');
        if (problem === 'untracked') fs.writeFileSync(path.join(fixture, 'extra'), 'changed');
        if (ignored) { fs.writeFileSync(path.join(fixture, '.git', 'info', 'exclude'), 'ignored\n'); fs.writeFileSync(path.join(fixture, 'ignored'), 'keep'); }
        const base = `ploinky_secmonFixture_plainAgent_${path.basename(workspace)}_${crypto.createHash('sha256').update(workspace).digest('hex').slice(0, 8)}`;
        const record = { type: 'agent', repoName: 'secmonFixture', agentName: 'plainAgent', containerId: 'a'.repeat(64), ...(invalid ? { alias: 'unowned' } : {}) };
        fs.writeFileSync(path.join(workspace, '.ploinky', 'agents.json'), JSON.stringify(invalid || physical ? { [base]: record } : {}));
        const box = 'ploinky-box-secmon-acceptance-offline-0123456789ab';
        const ownerDir = path.join(evidence, 'run');
        fs.writeFileSync(path.join(ownerDir, 'fixture-provenance.json'), JSON.stringify({ workspace, repo: 'secmonFixture', path: fixture, commit: git('rev-parse', 'HEAD'), box, boxId: 'b'.repeat(64) }));
        fs.writeFileSync(path.join(workspace, '.ploinky', 'repo_sources.json'), JSON.stringify({ secmonFixture: { url: `file://${fixture}` } }));
        if (problem === 'creation') fs.unlinkSync(path.join(ownerDir, 'fixture-created.txt'));
        if (problem === 'creation-wrong') fs.writeFileSync(path.join(ownerDir, 'fixture-created.txt'), `${fixture}-other\n`);
        if (problem === 'commit') fs.writeFileSync(path.join(ownerDir, 'fixture-commit.txt'), `${'f'.repeat(40)}\n`);
        if (problem === 'source') fs.writeFileSync(path.join(workspace, '.ploinky', 'repo_sources.json'), JSON.stringify({ secmonFixture: { url: 'file:///other' } }));
        if (problem === 'symlink') { fs.renameSync(fixture, `${fixture}-real`); fs.symlinkSync(`${fixture}-real`, fixture); }
        if (problem === 'box') { const receipt = JSON.parse(fs.readFileSync(path.join(ownerDir, 'fixture-provenance.json'))); receipt.boxId = 'c'.repeat(64); fs.writeFileSync(path.join(ownerDir, 'fixture-provenance.json'), JSON.stringify(receipt)); }
        const fake = path.join(bin, 'podman');
        fs.writeFileSync(fake, `#!/bin/sh\ncase "$*" in\n  'container inspect '*) printf '%s\\n' '${JSON.stringify([{ Name: box, Id: 'b'.repeat(64), State: { Running: true }, Mounts: [{ Source: workspace, Destination: workspace }] }])}' ;;\n  *' ps -a '*) ${discoveryFail ? 'exit 1' : `printf '%s\\n' '${invalid || physical ? base : ''}'`} ;;\n  *' container inspect '*) printf '%s\\n' '${JSON.stringify([{ Name: base, Id: 'a'.repeat(64) }])}' ;;\n  *) exit 2 ;;\nesac\n`); fs.chmodSync(fake, 0o755);
        const cli = path.join(bin, 'ploinky'); const calls = path.join(root, 'calls');
        fs.writeFileSync(cli, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\n`); fs.chmodSync(cli, 0o755);
        const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, SECMON_ACCEPTANCE_AUTHORIZED: '1', SECMON_BOX_NAME: box, SECMON_WORKSPACE: workspace, SECMON_BASE_URL: 'http://localhost:18091', SECMON_EVIDENCE_ROOT: evidence, SECMON_RUN_ID: crossRun ? 'other-run' : 'run', SECMON_FIXTURE_OWNER_RUN_ID: problem === 'owner' ? '../run' : crossRun ? 'run' : '', SECMON_PLOINKY_BIN: cli };
        if (action === 'prepare') { fs.rmSync(fixture, { recursive: true }); for (const name of ['fixture-created.txt', 'fixture-commit.txt', 'fixture-provenance.json']) fs.unlinkSync(path.join(ownerDir, name)); }
        const modulePath = fileURLToPath(new URL('./ploinky.mjs', import.meta.url));
        const config = { workspace, box, fixtureRepo: 'secmonFixture', evidenceRoot: evidence, runId: crossRun ? 'other-run' : 'run', fixtureOwnerRunId: crossRun ? 'run' : '', ploinkyBin: cli };
        const js = `import {createPloinky} from ${JSON.stringify(modulePath)}; await createPloinky(${JSON.stringify(config)}).run(${JSON.stringify(action === 'restart' ? ['restart', 'plainAgent'] : ['disable', 'agent', base])});`;
        const result = ['teardown', 'prepare'].includes(action) ? spawnSync('bash', [script, action === 'prepare' ? 'fixtures-prepare' : 'fixtures-teardown'], { env, encoding: 'utf8' }) : spawnSync('node', ['--input-type=module', '-e', js], { env, encoding: 'utf8' });
        return { status: result.status, stderr: result.stderr, calls: fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '', exists: fs.existsSync(fixture), receipt: fs.existsSync(path.join(ownerDir, 'fixture-provenance.json')) ? JSON.parse(fs.readFileSync(path.join(ownerDir, 'fixture-provenance.json'))) : null };
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('actual teardown refuses malformed inventory and discovery failure before any CLI mutation', () => {
    for (const options of [{ invalid: true }, { discoveryFail: true }]) {
        const result = execute(options); assert.notEqual(result.status, 0); assert.equal(result.calls, ''); assert.equal(result.exists, true);
    }
});
test('actual teardown preserves a fixture with ignored user files', () => {
    const result = execute({ ignored: true }); assert.notEqual(result.status, 0); assert.equal(result.calls, ''); assert.equal(result.exists, true);
});


test('actual teardown refuses source provenance and dirty content before any CLI mutation', () => {
    for (const problem of ['creation', 'creation-wrong', 'commit', 'source', 'box', 'tracked', 'untracked', 'symlink', 'owner']) {
        const result = execute({ problem }); assert.notEqual(result.status, 0, problem); assert.equal(result.calls, '', problem); assert.equal(result.exists, true, problem);
    }
});
test('actual teardown accepts same-Box original owner receipt for a later run', () => {
    const result = execute({ crossRun: true }); assert.equal(result.status, 0, result.stderr); assert.equal(result.calls, 'uninstall repo secmonFixture\n'); assert.equal(result.exists, false);
});


test('JS lifecycle checks source before disable; restart permits the intentional fixture edit', () => {
    for (const problem of ['creation', 'commit', 'source', 'box', 'tracked', 'untracked']) {
        const result = execute({ action: 'disable', problem }); assert.notEqual(result.status, 0, problem); assert.equal(result.calls, '', problem);
    }
    const restart = execute({ action: 'restart', problem: 'tracked' });
    assert.equal(restart.status, 0, restart.stderr); assert.equal(restart.calls, 'restart plainAgent\n');
    const wrongSource = execute({ action: 'restart', problem: 'source' });
    assert.notEqual(wrongSource.status, 0); assert.equal(wrongSource.calls, '');
});


test('actual fixture preparation records the inspected Box identity and created commit', () => {
    const result = execute({ action: 'prepare' });
    assert.equal(result.status, 0, result.stderr); assert.equal(result.calls, ''); assert.equal(result.receipt.boxId, 'b'.repeat(64));
    assert.match(result.receipt.commit, /^[a-f0-9]{40,64}$/); assert.equal(result.receipt.repo, 'secmonFixture');
});


test('actual teardown refuses before disabling an otherwise valid physical target when receipt is missing', () => {
    const result = execute({ physical: true, problem: 'creation' });
    assert.notEqual(result.status, 0); assert.equal(result.calls, ''); assert.equal(result.exists, true);
});
