import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const workflow = fs.readFileSync(new URL('../../../.github/workflows/update-explorer-qa-ploinky.yml', import.meta.url), 'utf8');
const script = workflow.split('        run: |\n')[1].replace(/^          /gm, '');
const remote = script.split("<<'REMOTE'\n")[1].split('\nREMOTE')[0];

test('the manual QA update uses one locked SSH session and only the QA key', () => {
    assert.match(workflow, /^on:\n  workflow_dispatch:\n\n/m);
    assert.match(workflow, /group: deploy-explorer-qa\n  cancel-in-progress: false/);
    assert.deepEqual(workflow.match(/secrets\.\w+/g), ['secrets.EXPLORER_QA_SSH_KEY']);
    assert.equal(workflow.match(/^      - /gm).length, 1);
    assert.match(workflow, /SSH_HOST: '45\.136\.70\.141'/);
    assert.ok(workflow.includes("SSH_ED25519_FINGERPRINT: 'SHA256:pcVG+7QFbfi3Ojn3LeveNutqCWaTOIlgek1o3GKD/KA'"));
    assert.match(script, /StrictHostKeyChecking=yes.*UserKnownHostsFile=\$hosts/);
    assert.match(script, /"admin@\$SSH_HOST"[^]*exec flock -n -E 75 --close \/home\/admin\/\.qa-deployment-operation\.lock bash -s/);
    assert.match(remote, /CHECKOUT=\/home\/admin\/\.qa-deployment-tools\/ploinky\n/);
    assert.match(remote, /PLOINKY_URL=https:\/\/github\.com\/AssistOS-AI\/ploinky\.git\n/);
    const syntax = spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);
});

test('only a clean default branch fast-forwards and restart uses the updated CLI in the QA workspace', (t) => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qa-ploinky-')));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const workspace = path.join(home, 'explorerQaWorkspace');
    const tools = path.join(home, '.qa-deployment-tools');
    const checkout = path.join(tools, 'ploinky');
    const origin = path.join(home, 'upstream');
    const log = path.join(home, 'calls');
    const nodeBin = path.join(tools, 'node-v24.19.0-linux-x64/bin');
    fs.mkdirSync(workspace);
    fs.mkdirSync(nodeBin, { recursive: true });
    fs.symlinkSync(process.execPath, path.join(nodeBin, 'node'));
    const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args], { cwd, encoding: 'utf8' }).trim();
    git(home, 'init', '-q', '-b', 'stable', origin);
    git(origin, 'commit', '-qm', 'initial', '--allow-empty');
    git(home, 'clone', '-q', origin, checkout);
    fs.mkdirSync(path.join(origin, 'bin'));
    fs.writeFileSync(path.join(origin, 'bin/ploinky'), [
        '#!/bin/sh', 'echo "$PWD $PLOINKY_WORKSPACE_ROOT $(command -v node) $*" >> "$HOME/calls"', 'exit "$RESTART_STATUS"',
    ].join('\n'), { mode: 0o755 });
    git(origin, 'add', 'bin/ploinky');
    git(origin, 'commit', '-qm', 'new CLI');

    const input = [
        'id() { echo admin; }', 'uname() { echo x86_64; }', 'podman() { echo "$BOX_RUNNING image-id"; }',
        remote.replaceAll('/home/admin', home).replace('https://github.com/AssistOS-AI/ploinky.git', origin),
    ].join('\n');
    const run = (env = {}) => spawnSync('bash', ['-s'], {
        cwd: home, input, encoding: 'utf8',
        env: { HOME: home, PATH: process.env.PATH, GIT_ALLOW_PROTOCOL: 'file', BOX_RUNNING: 'true', RESTART_STATUS: '0', ...env },
    });
    const first = git(checkout, 'rev-parse', 'HEAD');
    assert.equal(run({ BOX_RUNNING: 'false' }).status, 1);
    fs.writeFileSync(path.join(checkout, 'local'), 'keep');
    assert.match(run().stderr, /uncommitted changes/);
    fs.unlinkSync(path.join(checkout, 'local'));
    git(checkout, 'switch', '-qc', 'other');
    assert.match(run().stderr, /default branch/);
    git(checkout, 'switch', '-q', 'stable');
    assert.equal(git(checkout, 'rev-parse', 'HEAD'), first);
    assert.ok(!fs.existsSync(log));

    const update = run();
    assert.equal(update.status, 0, update.stderr);
    assert.equal(git(checkout, 'rev-parse', 'HEAD'), git(origin, 'rev-parse', 'HEAD'));
    assert.equal(run({ RESTART_STATUS: '17' }).status, 17, 'restart even when current and propagate its exit code');
    git(checkout, 'commit', '-qm', 'local only', '--allow-empty');
    assert.match(run().stderr, /unpublished commits/);
    assert.equal(fs.readFileSync(log, 'utf8'), (`${workspace} ${workspace} ${nodeBin}/node restart\n`).repeat(2));
});
