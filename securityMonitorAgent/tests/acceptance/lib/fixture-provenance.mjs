// Fixture ownership is recorded at preparation and bound to the current Box container ID.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifyBoxMountsWorkspace } from './guard.mjs';
import { mustSucceed, parseJson, run } from './util.mjs';

function realDirectory(dir) {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(dir) !== dir) throw new Error('fixture path is not a real directory');
}
function readFile(file) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('fixture receipt is not a regular file');
    return fs.readFileSync(file, 'utf8').trim();
}
function git(target, args) {
    const result = spawnSync('git', ['-C', target, ...args], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    if (result.status !== 0 || result.error) throw new Error('fixture Git inspection failed');
    return result.stdout.trim();
}
function location(config) {
    const owner = config.fixtureOwnerRunId || config.runId;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(owner || '') || !/^[A-Za-z0-9]+$/.test(config.fixtureRepo || '')) throw new Error('invalid fixture owner or repository');
    if (!path.isAbsolute(config.evidenceRoot || '') || path.normalize(config.evidenceRoot) !== config.evidenceRoot) throw new Error('invalid evidence root');
    realDirectory(config.evidenceRoot);
    const ownerDir = path.join(config.evidenceRoot, owner);
    realDirectory(ownerDir);
    realDirectory(config.workspace);
    realDirectory(path.join(config.workspace, '.ploinky'));
    const target = path.join(config.workspace, config.fixtureRepo);
    realDirectory(target);
    realDirectory(path.join(target, '.git'));
    return { target, ownerDir };
}
async function boxId(config, runner) {
    const result = await runner('podman', ['container', 'inspect', config.box], { timeoutMs: 30000 });
    if (result.truncated) throw new Error('Box inspection truncated');
    const inspected = parseJson(mustSucceed(result, 'Box inspect'), 'Box inspect');
    const verdict = verifyBoxMountsWorkspace(inspected, { box: config.box, workspace: config.workspace });
    if (!verdict.ok || !Array.isArray(inspected) || inspected.length !== 1 || !/^[a-f0-9]{64}$/.test(inspected[0]?.Id || '')) throw new Error('Box identity or workspace mount unproved');
    return inspected[0].Id;
}
function sourceState(config, target, ownerDir, { clean, registered }) {
    const created = readFile(path.join(ownerDir, 'fixture-created.txt'));
    const commit = readFile(path.join(ownerDir, 'fixture-commit.txt'));
    if (created !== target || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) || git(target, ['rev-parse', '--show-toplevel']) !== target || git(target, ['rev-parse', 'HEAD']) !== commit) throw new Error('fixture creation or commit does not match');
    if (clean && git(target, ['status', '--porcelain', '--untracked-files=all', '--ignored'])) throw new Error('fixture source is not clean');
    if (registered) {
        const source = JSON.parse(readFile(path.join(config.workspace, '.ploinky', 'repo_sources.json')))[config.fixtureRepo];
        if ((typeof source === 'string' ? source : source?.url) !== `file://${target}`) throw new Error('installed fixture source does not match');
        const unregister = path.join(config.workspace, '.ploinky', 'unregistered_agent_repos.json');
        if (fs.lstatSync(unregister, { throwIfNoEntry: false })) {
            const entries = JSON.parse(readFile(unregister));
            if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== 'string') || entries.includes(config.fixtureRepo)) throw new Error('fixture repository is not registered');
        }
    }
    return commit;
}
export async function recordFixtureProvenance(config, { runner = run } = {}) {
    const { target, ownerDir } = location(config);
    const commit = sourceState(config, target, ownerDir, { clean: true, registered: false });
    const id = await boxId(config, runner);
    const receipt = { workspace: config.workspace, repo: config.fixtureRepo, path: target, commit, box: config.box, boxId: id };
    fs.writeFileSync(path.join(ownerDir, 'fixture-provenance.json'), `${JSON.stringify(receipt)}\n`, { flag: 'wx', mode: 0o600 });
}
export async function verifyFixtureProvenance(config, { runner = run, clean = true, registered = true } = {}) {
    const { target, ownerDir } = location(config);
    const commit = sourceState(config, target, ownerDir, { clean, registered });
    const receipt = JSON.parse(readFile(path.join(ownerDir, 'fixture-provenance.json')));
    const currentId = await boxId(config, runner);
    if (receipt.workspace !== config.workspace || receipt.repo !== config.fixtureRepo || receipt.path !== target || receipt.commit !== commit || receipt.box !== config.box || receipt.boxId !== currentId) throw new Error('fixture Box provenance does not match');
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const [mode, workspace, box, fixtureRepo, evidenceRoot, runId, fixtureOwnerRunId] = process.argv.slice(2);
    const config = { workspace, box, fixtureRepo, evidenceRoot, runId, fixtureOwnerRunId };
    const task = mode === 'record' ? recordFixtureProvenance(config) : mode === 'verify' ? verifyFixtureProvenance(config) : mode === 'local' ? verifyFixtureProvenance(config, { registered: false }) : Promise.reject(new Error('invalid provenance operation'));
    task.catch((error) => { process.stderr.write(`REFUSED: ${error.message}\n`); process.exitCode = 1; });
}
