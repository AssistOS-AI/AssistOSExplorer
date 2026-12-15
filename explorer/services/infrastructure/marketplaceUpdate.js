import {callAgentTool, parseToolResult} from './explorerApi.js';

const failures = {
    git_info: 'Could not verify the checkout. Check the repository and gitAgent in the Git panel.',
    git_fetch: 'Could not fetch the upstream branch. Check access and authentication in the Git panel.',
    git_status: 'Could not verify the working tree. Check the Git panel.',
    git_pull: 'Could not confirm a fast-forward pull. Check the Git panel before trying again.',
};

// Git errors can contain private paths, URLs and command output. Show only the failed step.
async function git(name, path, signal, options = {}) {
    signal.throwIfAborted();
    const raw = await callAgentTool('gitAgent', name, {path, ...options}, {raw: true}).catch(() => null);
    signal.throwIfAborted();
    const result = parseToolResult(raw);
    if (raw?.isError || result?.ok !== true || result.skipped) throw new Error(failures[name]);
    return result;
}

function checkStatus(result, info) {
    if (result.branch !== info.branch || result.upstream !== info.upstream) {
        throw new Error('The branch or upstream changed. Check the Git panel before trying again.');
    }
    const buckets = ['staged', 'unstaged', 'untracked', 'conflicted'];
    if (!buckets.every(key => Array.isArray(result.status?.[key])) ||
        ![result.ahead, result.behind].every(count => Number.isSafeInteger(count) && count >= 0)) {
        throw new Error(failures.git_status);
    }
    if (result.mergeInProgress !== false || buckets.some(key => result.status[key].length)) {
        throw new Error('Resolve local changes in the Git panel before updating, or use Restart to run the code on disk.');
    }
    if (result.ahead) throw new Error('The checkout has local commits. Review them in the Git panel before updating.');
    return result.behind;
}

// gitAgent normally accepts a directory inside a repository. A Marketplace checkout must itself be the root.
export async function updateMarketplaceCheckout(checkout, signal, progress) {
    const info = await git('git_info', checkout, signal);
    if (info.repoRelativePath !== '' || typeof info.repoPath !== 'string' || !info.repoPath.startsWith('/') || info.repoPath === '/') {
        throw new Error('The agent folder must be the root of a Git checkout.');
    }
    if (typeof info.branch !== 'string' || !info.branch.trim() || info.branch === 'HEAD' ||
        typeof info.upstream !== 'string' || !info.upstream.trim()) {
        throw new Error('Choose a branch with an upstream in the Git panel before updating.');
    }

    progress(`Checking for changes in ${checkout}…`);
    await git('git_fetch', info.repoPath, signal);
    const incoming = async () => checkStatus(await git('git_status', info.repoPath, signal, {includeAhead: true}), info);
    const behind = await incoming();
    if (behind) {
        progress(`Pulling changes into ${checkout} for all agents that share it…`);
        await git('git_pull', info.repoPath, signal, {ffOnly: true, rebase: false});
    }
    try {
        if (behind && await incoming()) throw new Error('The checkout is still behind its upstream. Check the Git panel.');
        const current = await git('git_info', checkout, signal);
        if (current.repoRelativePath !== '' || current.repoPath !== info.repoPath ||
            current.branch !== info.branch || current.upstream !== info.upstream) {
            throw new Error('The checkout or branch changed. Check the Git panel before trying again.');
        }
    } catch (error) {
        if (behind && !signal.aborted) throw new Error(`The pull finished. ${error.message}`);
        throw error;
    }
    return behind ? 'Code updated.' : 'Code already up to date.';
}
