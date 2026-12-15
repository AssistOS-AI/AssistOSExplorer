import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';

const read = file => fs.readFileSync(new URL('../../../' + file, import.meta.url), 'utf8');
const workflow = read('.github/workflows/prepare-explorer-qa-firewall.yml');
const runner = read('.github/scripts/qaFirewall.sh');
const host = read('.github/scripts/qaFirewallHost.sh');
const sha = value => createHash('sha256').update(value).digest('hex');

test('firewall preparation is a manual operation on the QA host only', () => {
    assert.match(workflow, /^on:\n  workflow_dispatch:/m);
    assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
    assert.match(workflow, /group: deploy-explorer-qa\n  cancel-in-progress: false/);
    assert.deepEqual(workflow.match(/secrets\.\w+/g), ['secrets.EXPLORER_QA_SSH_KEY']);
    assert.match(runner, /StrictHostKeyChecking=yes.*UserKnownHostsFile/);
    assert.match(runner, /admin@45\.136\.70\.141/);
    assert.match(runner, /pcVG\+7QFbfi3Ojn3LeveNutqCWaTOIlgek1o3GKD\/KA/);
    assert.match(runner, /flock -n -E 75 --close \/home\/admin\/\.qa-deployment-operation\.lock/);
    assert.match(host, /ploinky-box-explorerqaworkspace-7a31ab7775eb/);
    assert.match(host, /--pull=never --network=none/);
    assert.doesNotMatch(host, /(?:nested|podman) (?:restart|push|login|build|stop)|ploinky" restart/);
    assert.match(host, /nested pull -q "\$candidate"/);
    assert.match(runner, /AssistOS-AI\/container-image-builds\/actions\/runs/);
    for (const script of [runner, host]) assert.equal(spawnSync('bash', ['-n'], { input: script }).status, 0);
});

test('bad input is refused before a runner can open the QA channel', () => {
    for (const [operation, expected, ref] of [['prepare', '', 'main'], ['prepare', 'A'.repeat(64), 'main'],
        ['verify', 'bad;value', 'main'], ['start', '', 'main'], ['inspect', '', 'other']]) {
        const env = { PATH: '/usr/bin:/bin', GITHUB_REPOSITORY: 'AssistOS-AI/AssistOSExplorer',
            GITHUB_SHA: 'a'.repeat(40), GITHUB_REF: 'refs/heads/' + ref, OPERATION: operation, EXPECTED_STATE: expected };
        const result = spawnSync('bash', ['-s'], { input: runner, env, encoding: 'utf8' });
        assert.notEqual(result.status, 0);
        assert.doesNotMatch(result.stderr, /Missing EXPLORER_QA_SSH_KEY/);
    }
});

test('the published index requires successful native checks from the pinned workflow revision', () => {
    const guards = runner.slice(runner.indexOf('api="https://'), runner.indexOf('mkdir -p "$HOME/.ssh"'));
    const definitions = 'd'.repeat(40);
    const metadata = { path: '.github/workflows/publish-security-firewall-agent-image.yml', head_branch: 'main',
        event: 'workflow_dispatch', head_sha: definitions, status: 'completed', conclusion: 'success' };
    const checks = ['publish', 'prove (amd64, ubuntu-24.04)', 'prove (arm64, ubuntu-24.04-arm)']
        .map(name => ({ name, conclusion: 'success' }));
    function evaluate(run, jobs) {
        const input = 'set -euo pipefail\ncurl() { if [[ "$*" == */jobs ]]; then echo "$JOBS"; else echo "$META"; fi; }\n' + guards;
        return spawnSync('bash', ['-s'], { input, encoding: 'utf8',
            env: { PATH: process.env.PATH, run: '1', attempt: '1', definitions,
                JOBS: JSON.stringify({ jobs }), META: JSON.stringify(run) } }).status;
    }
    assert.ok(guards.includes('curl -fsS'));
    assert.equal(evaluate(metadata, checks), 0);
    for (const change of [{ status: 'queued' }, { conclusion: 'failure' }, { head_sha: 'b'.repeat(40) }, { head_branch: 'other' }]) {
        assert.notEqual(evaluate({ ...metadata, ...change }, checks), 0);
    }
    for (const name of checks.map(job => job.name)) {
        assert.notEqual(evaluate(metadata, checks.filter(job => job.name !== name)), 0);
        assert.notEqual(evaluate(metadata, checks.map(job => job.name === name ? { ...job, conclusion: 'skipped' } : job)), 0);
    }
});

// Isolate the checked-in host script from real credentials, SSH, Podman and services.
function fixture(t) {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qa-fw-')));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const tools = path.join(home, '.qa-deployment-tools');
    const touch = (file, content) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, { mode: 0o700 });
    };
    fs.mkdirSync(path.join(home, 'explorerQaWorkspace'));
    touch(path.join(tools, 'node-v24.19.0-linux-x64/bin/node'), '#!/bin/sh\nexit 1\n');
    touch(path.join(tools, 'ploinky/bin/ploinky'), '#!/bin/sh\ntest "$*" = "update repo AchillesIDE" || exit 1\necho update >> "$HOME/effects"\ntouch "$HOME/updated"\n');
    const stub = `
source_revision() {
  if [[ "$FAULT" == checkout || ( "$FAULT" == advanced && -e "$HOME/updated" ) ]]; then echo wrong; else echo "$revision"; fi
}
curl() { if [[ "$FAULT" == tip ]]; then echo wrong; else echo "$revision"; fi; }
id() { echo admin; }
uname() { echo x86_64; }
df() { printf 'header\\nroot 0 0 9999999\\n'; }
podman() {
  if [[ "$1 $2" == 'container inspect' ]]; then
    case "$4" in
      '{{.Id}}') echo "$BOX" ;;
      '{{.Image}}') echo "$IMAGE" ;;
      *WorkingDir*) echo "true $root" ;;
      *Mounts*) echo "$root $root" ;;
      *) return 54 ;;
    esac
    return
  fi
  [[ "$1 $2" == 'container exec' ]] || return 55
  while [[ "$1" != "$BOX" ]]; do shift; done
  shift
  case "$1" in
    podman)
      shift
      case "$1" in
        ps)
          if [[ "$*" == *--filter* ]]; then
            [[ "$FAULT" != missing ]] || return 0
            echo "ploinky_AchillesIDE_securityFirewallAgent_01"
            if [[ "$FAULT" == duplicate ]]; then echo "second"; fi
          else echo "other"; fi ;;
        container) echo "$AGENT $LIVE true 456" ;;
        image)
          case "$*" in
            *Architecture*) if [[ "$FAULT" == label ]]; then echo wrong; else echo "amd64 $source_commit $definitions"; fi ;;
            *firewall-agent@sha256:*) if [[ "$FAULT" == wrongid ]]; then echo wrong; else echo "$NEW"; fi ;;
            *) cat "$HOME/tag" ;;
          esac ;;
        exec)
          case "$*" in
            *'test -r'*) return 0 ;;
            *node_modules*) echo dependencies ;;
            *classifier-models.json*) echo inputs ;;
            *inspect.mjs*) if [[ "$LIVE" == "$NEW" ]]; then echo newlib; else echo oldlib; fi ;;
            *manifest.json*) if [[ -e "$HOME/updated" ]]; then echo newcode; else echo oldcode; fi ;;
            *) return 57 ;;
          esac ;;
        tag) if [[ "$3" == "$tag" ]]; then echo "$2" > "$HOME/tag"; echo select >> "$HOME/effects"; fi ;;
        pull) echo pull >> "$HOME/effects"; [[ "$FAULT" != pull ]] ;;
        run)
          case "$*" in
            *node_modules*) if [[ "$FAULT" == deps ]]; then return 14; else echo dependencies; fi ;;
            *inspect.mjs*) echo proof >> "$HOME/effects"; if [[ "$FAULT" == proof ]]; then echo wronglib; else echo newlib; fi ;;
            *) return 58 ;;
          esac ;;
        *) return 59 ;;
      esac ;;
    *) return 60 ;;
  esac
}
`;
    const base = 'e35d9f06b84e1c458e87846057fdf7a7f6416885cd2087ac1088055149680c6a';
    const candidate = 'e'.repeat(64);
    const run = (operation, expected = '', fault = '') => {
        const live = operation === 'verify' ? candidate : base;
        if (operation !== 'verify') {
            fs.writeFileSync(path.join(home, 'tag'), base);
            fs.rmSync(path.join(home, 'updated'), { force: true });
        }
        fs.writeFileSync(path.join(home, 'effects'), '');
        const env = { HOME: home, PATH: '/usr/bin:/bin:/sbin:/usr/sbin:/opt/homebrew/bin',
            BOX: 'b'.repeat(64), IMAGE: 'c'.repeat(64), AGENT: 'd'.repeat(64), LIVE: live, NEW: candidate,
            FAULT: fault, operation, expected, code: sha('newcode\n'), lib: sha('newlib\n'),
            index: 'sha256:' + 'f'.repeat(64), amd64: candidate, arm64: '1'.repeat(64),
            source_commit: '6'.repeat(40), definitions: '8'.repeat(40),
            revision: 'a'.repeat(40), before: 'a'.repeat(40) };
        const script = stub + host.replaceAll('/home/admin', home);
        const result = spawnSync('bash', ['-s'], { env, input: script, encoding: 'utf8', timeout: 10000 });
        assert.ifError(result.error);
        return { ...result, effects: fs.readFileSync(path.join(home, 'effects'), 'utf8') };
    };
    return run;
}

test('inspection, offline proof, repo update, selection and post-restart verification are separate', t => {
    const run = fixture(t);
    const inspect = run('inspect');
    assert.equal(inspect.status, 0, inspect.stderr);
    assert.equal(inspect.effects, '');
    const state = inspect.stdout.match(/QA_STATE=([a-f0-9]{64})/)[1];
    const prepared = run('prepare', state);
    assert.equal(prepared.status, 0, prepared.stderr);
    assert.equal(prepared.effects, 'pull\nproof\nupdate\nselect\n');
    const proof = prepared.stdout.match(/QA_PREPARED=([a-f0-9]{64})/)[1];
    assert.notEqual(run('verify', state).status, 0);
    const verified = run('verify', proof);
    assert.equal(verified.status, 0, verified.stderr);
    assert.equal(verified.effects, '');
    assert.match(verified.stdout, /QA_VERIFIED=/);
});

test('wrong instance, stale state, failed pull, mismatched image and failed proof stop before update', t => {
    const run = fixture(t);
    const state = run('inspect').stdout.match(/QA_STATE=([a-f0-9]{64})/)[1];
    for (const fault of ['missing', 'duplicate', 'stale', 'pull', 'wrongid', 'label', 'deps', 'proof', 'checkout', 'tip']) {
        const failed = run('prepare', fault === 'stale' ? 'f'.repeat(64) : state, fault);
        assert.notEqual(failed.status, 0, fault);
        assert.doesNotMatch(failed.effects, /update|select/);
        if (['pull', 'wrongid', 'label', 'deps', 'proof', 'checkout', 'tip'].includes(fault)) assert.match(failed.effects, /pull/);
    }
    const advanced = run('prepare', state, 'advanced');
    assert.notEqual(advanced.status, 0);
    assert.equal(advanced.effects, 'pull\nproof\nupdate\n');
});
