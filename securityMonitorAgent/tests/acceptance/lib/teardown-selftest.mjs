import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../run.sh', import.meta.url));
function execute({ invalid = false, ignored = false, discoveryFail = false }) {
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
        if (ignored) { fs.writeFileSync(path.join(fixture, '.git', 'info', 'exclude'), 'ignored\n'); fs.writeFileSync(path.join(fixture, 'ignored'), 'keep'); }
        const base = `ploinky_secmonFixture_plainAgent_${path.basename(workspace)}_${crypto.createHash('sha256').update(workspace).digest('hex').slice(0, 8)}`;
        const record = { type: 'agent', repoName: 'secmonFixture', agentName: 'plainAgent', containerId: 'a'.repeat(64), ...(invalid ? { alias: 'unowned' } : {}) };
        fs.writeFileSync(path.join(workspace, '.ploinky', 'agents.json'), JSON.stringify(invalid ? { [base]: record } : {}));
        const box = 'ploinky-box-secmon-acceptance-offline-0123456789ab';
        const fake = path.join(bin, 'podman');
        fs.writeFileSync(fake, `#!/bin/sh\ncase "$*" in\n  'container inspect '*) printf '%s\\n' '${JSON.stringify([{ Name: box, State: { Running: true }, Mounts: [{ Source: workspace, Destination: workspace }] }])}' ;;\n  *' ps -a '*) ${discoveryFail ? 'exit 1' : `printf '%s\\n' '${invalid ? base : ''}'`} ;;\n  *' container inspect '*) printf '%s\\n' '${JSON.stringify([{ Name: base, Id: 'a'.repeat(64) }])}' ;;\n  *) exit 2 ;;\nesac\n`); fs.chmodSync(fake, 0o755);
        const cli = path.join(bin, 'ploinky'); const calls = path.join(root, 'calls');
        fs.writeFileSync(cli, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\n`); fs.chmodSync(cli, 0o755);
        const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, SECMON_ACCEPTANCE_AUTHORIZED: '1', SECMON_BOX_NAME: box, SECMON_WORKSPACE: workspace, SECMON_BASE_URL: 'http://localhost:18091', SECMON_EVIDENCE_ROOT: evidence, SECMON_RUN_ID: 'run', SECMON_PLOINKY_BIN: cli };
        const result = spawnSync('bash', [script, 'fixtures-teardown'], { env, encoding: 'utf8' });
        return { status: result.status, stderr: result.stderr, calls: fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '', exists: fs.existsSync(fixture) };
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('actual teardown refuses malformed inventory and discovery failure before any CLI mutation', () => {
    for (const options of [{ invalid: true }, { discoveryFail: true }]) {
        const result = execute(options); assert.notEqual(result.status, 0); assert.equal(result.calls, ''); assert.equal(result.exists, true);
    }
});
test('actual teardown preserves a fixture with ignored user files', () => {
    const result = execute({ ignored: true }); assert.notEqual(result.status, 0); assert.equal(result.calls, 'uninstall repo secmonFixture\n'); assert.equal(result.exists, true);
});
