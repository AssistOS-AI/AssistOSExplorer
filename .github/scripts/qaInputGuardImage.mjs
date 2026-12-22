// Refuses a QA deployment whose Input Guard image carries another scanner than the Explorer commit QA runs.
// The guard's tools run from the checkout, but the scanner runs from the image, so an image built before a scanner
// change would silently keep the old one. Only Git object ids are compared; nothing of either revision is executed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectRemote } from './qaPredeploy.mjs';

const EXPLORER = 'https://github.com/AssistOS-AI/AssistOSExplorer.git';
const REVISION = 'org.opencontainers.image.revision';
// What images/input-guard-agent/Dockerfile of container-image-builds copies from inputGuardAgent/.
export const INPUTS = ['inputGuardAgent/lib', 'inputGuardAgent/package.json', 'inputGuardAgent/package-lock.json',
    'inputGuardAgent/scripts/install-models.mjs'];
// Ploinky prefers a checkout at the workspace root over its managed one.
const CHECKOUTS = ['.ploinky/repos/AchillesIDE', 'AchillesIDE'];
const DEPLOYED = 'refs/qa-input-guard/deployed', PUBLISHED = 'refs/qa-input-guard/default';
const HOLD = 'Do not restart QA or run deploy-explorer-qa-bizanso.yml or update-explorer-qa-ploinky.yml until a full deployment with a matching image succeeds. Page caching stays off until then.';
const STATE = {
    full: 'Nothing on the QA host was changed, but page caching was switched off and stays off until a deployment succeeds.',
    update: `This run stopped before the next update of the Explorer checkout. It may already have started QA, pulled images and moved image tags. ${HOLD}`,
    scriptahub: 'Nothing on the QA host was changed.',
    installed: `The Explorer checkout is already updated and in use, so the guard's new tools may be active with the old scanner. This run may also have started QA, changed other repositories and moved image tags. ${HOLD}`,
};
const REMEDY = "Publish an image from the Explorer commit that QA is to run and promote it with container-image-builds' publish-input-guard-agent-image.yml, then deploy again.";
// QA or the published history could not be read or trusted, which another image does not repair.
class Unreadable extends Error {}
const RETRY = 'Repair this and deploy again.';
const oid = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) && value.length === 40;
const isInput = name => INPUTS.some(input => name === input || name.startsWith(`${input}/`));
// A value from the registry, QA or a file name must not break or forge an annotation line.
const plain = value => String(value).replace(/[^\w ./@+-]/g, '?').slice(0, 160);
const listed = names => names.slice(0, 15).map(plain).join(', ') + (names.length > 15 ? ` and ${names.length - 15} more` : '');

// The Explorer commit the image was built from, from `docker buildx imagetools inspect --format '{{json .Image}}'`.
export function imageRevision(text) {
    let image;
    try { image = JSON.parse(text); } catch { throw new Error('The Input Guard image inspection is malformed.'); }
    const [amd64, arm64] = ['linux/amd64', 'linux/arm64'].map(platform => image?.[platform]?.config?.Labels?.[REVISION]);
    if (!oid(amd64) || amd64 !== arm64) throw new Error(`The Input Guard image has no valid ${REVISION} label that is equal on linux/amd64 and linux/arm64.`);
    return amd64;
}

// The runner's own checkout. It takes no Git configuration, credential or hook from its environment.
function repository(dir) {
    const env = { PATH: process.env.PATH, HOME: os.tmpdir(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', LC_ALL: 'C' };
    return (...args) => {
        const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'maintenance.auto=false', '-C', dir, ...args],
            { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 300_000 });
        return result.error || result.status !== 0 ? null : result.stdout.trimEnd();
    };
}

// The Explorer checkout on QA, from the offline reader of the unpublished-source check.
function checkoutOnQa(inspect) {
    let inventory;
    try { ({ inventory } = inspect('full')); } catch (error) { throw new Unreadable(`The Explorer checkout on QA could not be read: ${plain(error.message)}`); }
    const failed = inventory.errors.find(({ name }) => CHECKOUTS.includes(name));
    if (failed) throw new Unreadable(`The Explorer checkout on QA could not be read: ${plain(failed.reason)}.`);
    const found = inventory.repos.filter(({ name }) => CHECKOUTS.includes(name));
    if (found.length > 1) throw new Unreadable('QA has two Explorer checkouts.');
    if (!found.length && inventory.errors.length) throw new Unreadable(`The QA workspace could not be read: ${plain(inventory.errors[0].reason)}.`);
    return found[0];
}

function scannerFiles(git, commit) {
    const listing = git('ls-tree', '-r', '-z', '--full-tree', commit, '--', ...INPUTS);
    if (listing === null) throw new Unreadable(`The scanner files of Explorer ${commit} could not be read.`);
    return new Map(listing.split('\0').filter(Boolean).map(entry => entry.split('\t')).map(([id, ...name]) => [name.join('\t'), id]));
}

// scope: `full` compares the published head of the checkout's branch, to which a full deployment moves QA, and `update` does
// so again right before the move. `scriptahub` compares the checkout as it is, and `installed` the one just updated.
export function checkImage(scope, text, { workspace, reset = false, url = EXPLORER, inspect = inspectRemote }) {
    const moves = scope === 'full' || scope === 'update';
    const revision = imageRevision(text);
    const checkout = scope === 'full' && reset ? undefined : checkoutOnQa(inspect);
    if (!checkout && scope !== 'full') throw new Unreadable('QA has no Explorer checkout.');
    // A reset selects main. A fresh workspace clones the default branch.
    const branch = checkout?.branch ?? (reset ? 'main' : '');
    if (branch && (!/^[A-Za-z0-9][\w./-]*$/.test(branch) || branch.includes('..'))) throw new Unreadable('The Explorer checkout on QA is on an unsupported branch.');

    const git = repository(workspace);
    const complete = git('rev-parse', '--is-shallow-repository') === 'true' ? ['--unshallow'] : [];
    if (git('fetch', '--quiet', '--no-tags', ...complete, url, `+HEAD:${PUBLISHED}`, `+${branch ? `refs/heads/${branch}` : 'HEAD'}:${DEPLOYED}`) === null) {
        throw new Unreadable(`The published Explorer history${branch && ` of branch ${branch}`} could not be read.`);
    }
    const commit = moves ? git('rev-parse', '--verify', `${DEPLOYED}^{commit}`) : checkout.commits[0]?.id;
    const known = id => oid(id) && git('cat-file', '-e', `${id}^{commit}`) !== null;
    if (!known(commit)) throw new Unreadable(`Explorer on QA is at ${plain(commit)}, which is not in the published history.`);
    const where = `Explorer ${commit}${branch && ` (${branch})`}`;
    if (!known(revision) || ![commit, PUBLISHED].some(ref => git('merge-base', '--is-ancestor', revision, ref) !== null)) {
        throw new Error(`The Input Guard image was built from ${revision}, which is not in the published Explorer history. This deployment runs ${where}.`);
    }

    // A full deployment refuses every edit on QA as unpublished work.
    const edited = moves ? [] : checkout.files.map(file => file.path).filter(isInput);
    if (edited.length) throw new Unreadable(`The Explorer checkout on QA has uncommitted scanner files: ${listed(edited)}.`);
    const built = scannerFiles(git, revision), source = scannerFiles(git, commit);
    const changed = new Set([...built.keys(), ...source.keys()].filter(name => built.get(name) !== source.get(name)));
    for (const input of INPUTS) if (![...source.keys()].some(name => name === input || name.startsWith(`${input}/`))) changed.add(input);
    if (changed.size) {
        const newer = scope === 'scriptahub' && revision !== commit && git('merge-base', '--is-ancestor', commit, revision) !== null
            ? ' The image is newer than Explorer on QA: if it was built for the published Explorer, run deploy-explorer-qa-ploinky.yml first.' : '';
        throw new Error(`The Input Guard image was built from Explorer ${revision}, but this deployment runs ${where}, and its scanner files differ: ${listed([...changed].sort())}.${newer}`);
    }
    return { revision, where };
}

export function runCheck(scope, file, env, { log = console.log, ...options } = {}) {
    try {
        const { revision, where } = checkImage(scope, fs.readFileSync(file, 'utf8'), {
            workspace: env.GITHUB_WORKSPACE, reset: env.RESET_EXPLORER_CHECKOUT === 'true', ...options,
        });
        log(`[deploy-qa] The Input Guard image of Explorer ${revision} carries the scanner of ${where}.`);
        return 0;
    } catch (error) {
        log(`::error::${error.message.replace(/[\r\n]+/g, ' ')} ${STATE[scope]} ${error instanceof Unreadable ? RETRY : REMEDY}`);
        return 1;
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const [scope, file] = process.argv.slice(2);
    if (!Object.hasOwn(STATE, scope) || !file) throw new Error('Usage: qaInputGuardImage.mjs <full|update|scriptahub|installed> <image inspection>');
    process.exitCode = runCheck(scope, file, process.env);
}
