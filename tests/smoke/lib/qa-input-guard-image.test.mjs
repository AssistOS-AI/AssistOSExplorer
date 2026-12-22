// The Input Guard scanner runs from its image, not from the checkout. These tests cover the QA gate that compares the two.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { INPUTS, imageRevision, runCheck } from '../../../.github/scripts/qaInputGuardImage.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const workflow = name => fs.readFileSync(path.join(ROOT, '.github/workflows', name), 'utf8');
const full = workflow('deploy-explorer-qa-ploinky.yml');
const scriptahub = workflow('deploy-explorer-qa-scriptahub.yml');
const GATE = 'Check the Input Guard image against its Explorer source';
const PUBLISHER = "container-image-builds' publish-input-guard-agent-image.yml";
const UNTOUCHED = 'Nothing on the QA host was changed.';
const CACHE_OFF = 'Nothing on the QA host was changed, but page caching was switched off and stays off until a deployment succeeds.';
const HOLD = 'Do not restart QA or run deploy-explorer-qa-bizanso.yml or update-explorer-qa-ploinky.yml until a full deployment with a matching image succeeds.';
const LIB = 'inputGuardAgent/lib/inspect.mjs';
const LOCK = 'inputGuardAgent/package-lock.json';

const run = (cwd, ...args) => {
    const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
};
// `null` leaves the label out.
const labels = (amd64, arm64 = amd64) => {
    const config = revision => ({ config: { Labels: revision === null ? {} : { 'org.opencontainers.image.revision': revision } } });
    return JSON.stringify({ 'linux/amd64': config(amd64), 'linux/arm64': config(arm64) });
};

// A published Explorer repository and a runner checkout of depth 1, as actions/checkout leaves it.
function fixture(t) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'qa-input-guard-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const published = path.join(root, 'published'), runner = path.join(root, 'runner');
    fs.mkdirSync(published);
    run(published, 'init', '-q', '-b', 'main');
    const commit = (files) => {
        for (const [name, content] of Object.entries(files)) {
            const file = path.join(published, name);
            if (content === null) { fs.rmSync(file); continue; }
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, content);
        }
        run(published, 'add', '-A');
        run(published, 'commit', '-q', '--allow-empty', '-m', 'change');
        return run(published, 'rev-parse', 'HEAD');
    };
    const built = commit({
        [LIB]: 'one\n', 'inputGuardAgent/lib/scan.mjs': 'scan\n', 'inputGuardAgent/package.json': '{}\n', [LOCK]: '{}\n',
        'inputGuardAgent/scripts/install-models.mjs': 'models\n', 'inputGuardAgent/scripts/evaluate-observations.mjs': 'offline\n',
        'inputGuardAgent/tools/inputGuard.mjs': 'tool\n', 'inputGuardAgent/README.md': 'readme\n',
    });
    const url = `file://${published}`;
    const image = path.join(root, 'image.json');
    const explorer = (id, extra = {}) => ({ name: '.ploinky/repos/AchillesIDE', origin: 'https://github.com/AssistOS-AI/AssistOSExplorer.git', branch: 'main', files: [], commits: [{ id, subject: 'x' }], ...extra });
    // The checkout on QA is the image revision unless a test says otherwise.
    const check = (scope, { text = labels(built), repos = [explorer(built)], errors = [], inspect, env = {}, prepare = () => {} } = {}) => {
        fs.rmSync(runner, { recursive: true, force: true });
        run(root, 'clone', '-q', '--depth', '1', url, runner);
        prepare(runner);
        fs.writeFileSync(image, text);
        const lines = [];
        const status = runCheck(scope, image, { GITHUB_WORKSPACE: runner, ...env }, {
            url, log: line => lines.push(line), inspect: inspect || (() => ({ inventory: { repos, errors }, receipts: {} })),
        });
        return { status, text: lines.join('\n'), lines };
    };
    return { root, published, url, built, commit, explorer, check };
}
function stopped(result, ...parts) {
    assert.equal(result.status, 1, result.text);
    assert.equal(result.lines.length, 1);
    assert.match(result.text, /^::error::[^\n]+$/);
    for (const part of parts) assert.ok(result.text.includes(part), `${part}\n${result.text}`);
}
const refused = (result, ...parts) => stopped(result, ...parts, PUBLISHER);
// Another image would not repair these.
function unreadable(result, ...parts) {
    stopped(result, ...parts, 'Repair this and deploy again.');
    assert.ok(!result.text.includes(PUBLISHER), result.text);
}

test('the image inputs are exactly what the image build copies', () => {
    assert.deepEqual(INPUTS, ['inputGuardAgent/lib', 'inputGuardAgent/package.json', LOCK, 'inputGuardAgent/scripts/install-models.mjs']);
});

test('a full deploy passes on equal scanner inputs, also when only the README, a tool or another script changed', (t) => {
    const f = fixture(t);
    assert.equal(f.check('full').status, 0);
    for (const file of ['inputGuardAgent/README.md', 'inputGuardAgent/tools/inputGuard.mjs', 'inputGuardAgent/scripts/evaluate-observations.mjs', 'explorer/index.html']) {
        const head = f.commit({ [file]: `${file} changed\n` });
        const result = f.check('full');
        assert.equal(result.status, 0, `${file}: ${result.text}`);
        assert.ok(result.text.includes(f.built) && result.text.includes(head), result.text);
    }
});

test('a full deploy compares the published head it moves QA to, not the checkout on QA or the workflow commit', (t) => {
    for (const [file, content] of [[LIB, 'two\n'], [LOCK, '{"changed":true}\n'], ['inputGuardAgent/package.json', '{"a":1}\n'],
        ['inputGuardAgent/scripts/install-models.mjs', 'other\n'], ['inputGuardAgent/lib/added.mjs', 'new\n'], ['inputGuardAgent/lib/scan.mjs', null]]) {
        const f = fixture(t);
        const head = f.commit({ [file]: content });
        refused(f.check('full'), f.built, head, file, CACHE_OFF);
    }
});

test('a full deploy follows the branch of the checkout on QA, and main after a reset or on a fresh workspace', (t) => {
    const f = fixture(t);
    run(f.published, 'switch', '-q', '-c', 'candidate');
    const candidate = f.commit({ [LIB]: 'candidate\n' });
    run(f.published, 'switch', '-q', 'main');
    const repos = [f.explorer(f.built, { branch: 'candidate' })];
    refused(f.check('full', { repos }), candidate, LIB);
    assert.equal(f.check('full', { repos: [] }).status, 0);
    // A reset never reads the checkout, which may be the reason for it.
    const reset = f.check('full', { env: { RESET_EXPLORER_CHECKOUT: 'true' }, inspect: () => { throw new Error('not read'); } });
    assert.equal(reset.status, 0, reset.text);
    unreadable(f.check('full', { repos: [f.explorer(f.built, { branch: 'gone' })] }), 'history of branch gone could not be read', CACHE_OFF);
});

test('a reset compares main and a fresh workspace the default branch, also when they are not the same branch', (t) => {
    const f = fixture(t);
    run(f.published, 'switch', '-q', '-c', 'next');
    const next = f.commit({ [LIB]: 'next\n' });
    const env = { RESET_EXPLORER_CHECKOUT: 'true' };
    const reset = f.check('full', { repos: [], env });
    assert.equal(reset.status, 0, reset.text);
    refused(f.check('full', { repos: [] }), next, LIB);
    refused(f.check('full', { repos: [], env, text: labels(next) }), f.built, LIB);
    assert.equal(f.check('full', { repos: [], text: labels(next) }).status, 0);
});

test('an unknown or unpublished image revision is refused', (t) => {
    const f = fixture(t);
    refused(f.check('full', { text: labels('a'.repeat(40)) }), 'a'.repeat(40), f.built, 'history');
    run(f.published, 'switch', '-q', '-c', 'side');
    const side = f.commit({ 'inputGuardAgent/README.md': 'side\n' });
    run(f.published, 'switch', '-q', 'main');
    refused(f.check('full', { text: labels(side) }), side, 'history');
    // Its scanner files are equal, so a runner that already holds the commit must refuse it for its history alone.
    refused(f.check('full', { text: labels(side), prepare: runner => run(runner, 'fetch', '-q', f.url, 'side') }), side, 'history');
});

test('missing, unequal and malformed labels and a malformed inspection are refused', (t) => {
    const f = fixture(t);
    for (const text of [labels(null), labels(f.built, null), labels(null, f.built), labels(f.built, 'b'.repeat(40)), labels('main'), labels(f.built.toUpperCase()),
        labels(`${f.built}\n`), labels([f.built]), '', 'not json', 'null', '[]', '{}', JSON.stringify({ config: { Labels: { 'org.opencontainers.image.revision': f.built } } })]) {
        assert.throws(() => imageRevision(text), undefined, text);
        refused(f.check('full', { text }), CACHE_OFF);
    }
});

test('a ScriptaHub deploy compares the Explorer checkout that is on QA now', (t) => {
    const f = fixture(t);
    const newer = f.commit({ [LIB]: 'two\n' });
    // QA has not moved yet, so the image it already fits still passes.
    assert.equal(f.check('scriptahub').status, 0);
    refused(f.check('scriptahub', { repos: [f.explorer(newer)] }), f.built, newer, LIB, UNTOUCHED);
    // An image built after the checkout on QA needs the Explorer deployment first.
    refused(f.check('scriptahub', { text: labels(newer) }), newer, f.built, LIB, 'deploy-explorer-qa-ploinky.yml');
    // A newer image with equal inputs is the same scanner.
    const f2 = fixture(t);
    assert.equal(f2.check('scriptahub', { text: labels(f2.commit({ 'inputGuardAgent/README.md': 'later\n' })) }).status, 0);
});

test('an unreadable, missing, ambiguous, unpublished or edited Explorer checkout is refused', (t) => {
    const f = fixture(t);
    const cases = {
        'no checkout': { repos: [] },
        'two checkouts': { repos: [f.explorer(f.built), f.explorer(f.built, { name: 'AchillesIDE' })] },
        'reader error': { errors: [{ name: '.ploinky/repos/AchillesIDE', reason: 'Detached HEAD' }] },
        'unpublished commit': { repos: [f.explorer('c'.repeat(40))] },
        'edited scanner': { repos: [f.explorer(f.built, { files: [{ status: ' M', path: LIB }] })] },
        'reader failure': { inspect: () => { throw new Error('Another QA operation holds the deployment lock.'); } },
        'hostile branch': { repos: [f.explorer(f.built, { branch: '--upload-pack=x' })] },
    };
    for (const options of Object.values(cases)) {
        for (const scope of ['scriptahub', 'installed']) {
            unreadable(f.check(scope, options), scope === 'installed' ? HOLD : UNTOUCHED);
        }
    }
    unreadable(f.check('scriptahub', cases['edited scanner']), LIB);
    unreadable(f.check('scriptahub', cases['reader failure']), 'holds the deployment lock');
    assert.equal(f.check('scriptahub', { repos: [f.explorer(f.built, { files: [{ status: ' M', path: 'inputGuardAgent/README.md' }] })] }).status, 0);
    // A full deploy with an unreadable checkout cannot know its branch.
    unreadable(f.check('full', cases['reader error']), 'Detached HEAD');
    unreadable(f.check('full', { repos: [], errors: [{ name: 'workspace', reason: 'Unsafe source path' }] }));
});

test('the comparison right before the update uses the published head and does not claim that QA is untouched', (t) => {
    const f = fixture(t);
    assert.equal(f.check('update').status, 0);
    const pushed = f.commit({ [LIB]: 'pushed during the run\n' });
    // The checkout on QA still fits the image. A reset has already run, so the checkout is read here too.
    for (const env of [{}, { RESET_EXPLORER_CHECKOUT: 'true' }]) {
        const result = f.check('update', { env });
        refused(result, pushed, LIB, 'stopped before the next update of the Explorer checkout', 'may already have started QA', HOLD);
        assert.doesNotMatch(result.text, /Nothing on the QA host/);
    }
    unreadable(f.check('update', { repos: [], env: { RESET_EXPLORER_CHECKOUT: 'true' } }), HOLD);
});

test('the check of the updated checkout warns that new tools may run with the old scanner', (t) => {
    const f = fixture(t);
    assert.equal(f.check('installed').status, 0);
    const pushed = f.commit({ [LIB]: 'pushed during the run\n' });
    const result = f.check('installed', { repos: [f.explorer(pushed)] });
    refused(result, pushed, LIB, "the guard's new tools may be active with the old scanner", 'may also have started QA', HOLD);
    assert.doesNotMatch(result.text, /Nothing on the QA host|no restart|no start/);
});

test('file names in a refusal are bounded and cannot forge a workflow command', (t) => {
    const f = fixture(t);
    const files = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`inputGuardAgent/lib/file-${index}.mjs`, 'x\n']));
    files['inputGuardAgent/lib/a\n::warning::forged'] = 'x\n';
    f.commit(files);
    const result = f.check('full');
    refused(result, 'more');
    assert.doesNotMatch(result.text, /\n|::warning::/);
    assert.ok(result.text.length < 3000);
});

const step = (source, name) => {
    const start = source.indexOf(`      - name: ${name}\n`);
    assert.notEqual(start, -1, name);
    const end = source.indexOf('\n      - name: ', start + 1);
    return source.slice(start, end === -1 ? undefined : end);
};
const script = text => text.split('        run: |\n')[1].split('\n').map(line => line.slice(10)).join('\n');

// The gate comes after the image is resolved and before the step that first changes the QA host.
function assertGate(source, scope, deployStep) {
    const names = [...source.matchAll(/^ {6}- name: (.+)$/gm)].map(match => match[1]);
    const gate = names.indexOf(GATE);
    assert.notEqual(gate, -1, 'gate step');
    assert.equal(names[gate - 1], 'Resolve the ScriptaHub source and the published images');
    assert.ok(names.indexOf('Prepare SSH key') < gate && gate < names.indexOf(deployStep));
    const body = step(source, GATE);
    assert.doesNotMatch(body, /\n\s+(?:if|continue-on-error):|\|\| true/);
    assert.match(body, new RegExp(`\\n          node \\.github/scripts/qaInputGuardImage\\.mjs ${scope} "\\$RUNNER_TEMP/qa-input-guard-image\\.json"\\n*$`));
    for (const mutation of ['podman tag ', 'podman pull ', 'ploinky_locked ', "bash -s\" <<'REMOTE'"]) {
        const first = source.indexOf(mutation);
        assert.ok(first !== -1 && source.indexOf(`- name: ${GATE}\n`) < first, mutation);
    }
}

test('both workflows run the gate before the step that changes QA, and a workflow without it fails this check', () => {
    for (const [source, scope, name] of [[full, 'full', 'Bootstrap the host and deploy through Ploinky commands'], [scriptahub, 'scriptahub', 'Deploy ScriptaHub through Ploinky commands']]) {
        assertGate(source, scope, name);
        const gate = step(source, GATE);
        assert.throws(() => assertGate(source.replace(gate, ''), scope, name));
        assert.throws(() => assertGate(source.replace(gate, gate.replace(/node \.github.*/, 'true')), scope, name));
        assert.throws(() => assertGate(`${source.replace(gate, '')}\n${gate}`, scope, name));
        assert.match(step(source, 'Test these workflows'), /tests\/smoke\/lib\/qa-input-guard-image\.test\.mjs/);
    }
    assert.match(step(full, GATE), /RESET_EXPLORER_CHECKOUT: \$\{\{ inputs\.maintenance == 'reset' \}\}/);
});

test('the full deploy repeats the comparison right before each Explorer update and on the updated checkout', () => {
    const gate = scope => `node .github/scripts/qaInputGuardImage.mjs ${scope} "$RUNNER_TEMP/qa-input-guard-image.json"\n`;
    const verify = (source) => {
        const body = step(source, 'Bootstrap the host and deploy through Ploinky commands');
        // The two places that move the Explorer checkout.
        assert.equal(body.split('ploinky_locked update repo AchillesIDE\n').length, 2);
        assert.ok(body.includes(`\n              ${gate('update')}              ploinky_locked update repo AchillesIDE\n`));
        assert.ok(body.includes(`\n          ${gate('update')}          update_kept_repos\n`));
        const at = body.indexOf(`\n          ${gate('installed')}          qa_publication_locked restart\n`);
        assert.ok(at > body.indexOf('\n          update_kept_repos\n'));
    };
    verify(full);
    const calls = [...full.matchAll(/\n +node \.github\/scripts\/qaInputGuardImage\.mjs (?:update|installed).*/g)];
    assert.equal(calls.length, 3);
    for (const { 0: call, index } of calls) assert.throws(() => verify(full.slice(0, index) + full.slice(index + call.length)));
});

test('the gate steps run end to end against a stub registry, QA reader and published repository', (t) => {
    const f = fixture(t);
    const bin = path.join(f.root, 'bin'), temp = path.join(f.root, 'temp'), checkout = path.join(f.root, 'workspace');
    for (const directory of [bin, temp]) fs.mkdirSync(directory);
    run(f.root, 'clone', '-q', '--depth', '1', f.url, checkout);
    fs.cpSync(path.join(ROOT, '.github/scripts'), path.join(checkout, '.github/scripts'), { recursive: true });
    const real = spawnSync('sh', ['-c', 'command -v "$0"', 'git'], { encoding: 'utf8' }).stdout.trim();
    const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    stub('git', `exec '${real}' -c protocol.file.allow=always -c 'url.${f.url}.insteadOf=https://github.com/AssistOS-AI/AssistOSExplorer.git' "$@"`);
    stub('docker', `echo "$*" >> '${f.root}/docker.calls'\ncat '${f.root}/image.json'`);
    stub('ssh', `cat > /dev/null\ncat '${f.root}/inventory.json'`);
    const index = `sha256:${'1'.repeat(64)}`;
    const execute = (source) => spawnSync('bash', ['-c', script(step(source, GATE))], {
        cwd: checkout, encoding: 'utf8',
        env: { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: f.root, RUNNER_TEMP: temp, GITHUB_WORKSPACE: checkout, QA_INPUT_GUARD_INDEX: index, RESET_EXPLORER_CHECKOUT: 'false' },
    });
    const qa = id => fs.writeFileSync(path.join(f.root, 'inventory.json'), JSON.stringify({ inventory: { repos: [f.explorer(id)], copies: [], errors: [] }, receipts: {} }));
    qa(f.built);
    fs.writeFileSync(path.join(f.root, 'image.json'), labels(f.built));
    for (const source of [full, scriptahub]) {
        const result = execute(source);
        assert.equal(result.status, 0, result.stdout + result.stderr);
    }
    assert.match(fs.readFileSync(path.join(f.root, 'docker.calls'), 'utf8'), new RegExp(`imagetools inspect docker\\.io/assistos/input-guard-agent@${index} --format`));
    const head = f.commit({ [LIB]: 'changed\n' });
    const moved = execute(full);
    assert.equal(moved.status, 1);
    assert.match(moved.stdout, new RegExp(`^::error::.*${f.built}.*${head}.*${LIB}`, 'm'));
    assert.equal(execute(scriptahub).status, 0);
    qa(head);
    assert.equal(execute(scriptahub).status, 1);
    stub('docker', 'exit 1');
    const unread = execute(full);
    assert.equal(unread.status, 1);
    assert.ok(unread.stdout.includes(`::error::The Input Guard image configuration could not be read. ${CACHE_OFF}`), unread.stdout);
});
