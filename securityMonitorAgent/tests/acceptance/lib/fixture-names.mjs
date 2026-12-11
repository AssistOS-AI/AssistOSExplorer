// The exact container names of this run's fixture agents. Ploinky names a container
//   ploinky_<repo>_<agent>_<basename of the workspace root>_<first 8 hex digits of sha256(workspace root)>
// (cli/sandbox/docker/common.js getAgentContainerName), with every character outside [a-zA-Z0-9_.-] of a part replaced by `_`.
// `node lib/fixture-names.mjs <repo> <workspace> <agent>...` reads container names on standard input and prints only those that match.
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const safe = (value) => String(value).replace(/[^a-zA-Z0-9_.-]/g, '_');

export function fixtureContainerNames({ repo, workspace, agents }) {
    const hash = crypto.createHash('sha256').update(workspace).digest('hex').slice(0, 8);
    const project = safe(path.basename(workspace));
    return agents.map((agent) => `ploinky_${safe(repo)}_${safe(agent)}_${project}_${hash}`);
}

export function filterFixtureContainers(names, options) {
    const exact = new Set(fixtureContainerNames(options));
    return names.filter((name) => exact.has(name) || [...exact].some((base) => name.startsWith(`${base}__candidate_`) && /^[a-f0-9]{12}$/.test(name.slice(base.length + 12))));
}

export function fixtureNameForRecord(name, record, options) {
    const base = fixtureContainerNames({ ...options, agents: [record?.agentName] })[0];
    if (!options.agents.includes(record?.agentName) || record?.repoName !== options.repo || record?.type !== 'agent' || record?.alias || Object.hasOwn(record, 'canaryOf')) return false;
    if (name === base) return true;
    if (typeof record.instanceId !== 'string' || !record.instanceId || typeof record.enableGeneration !== 'string' || !record.enableGeneration) return false;
    const suffix = crypto.createHash('sha256').update(record.instanceId).digest('hex').slice(0, 12);
    return name === `${base}__candidate_${suffix}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const [repo, workspace, ...agents] = process.argv.slice(2);
    if (!repo || !path.isAbsolute(workspace || '') || !agents.length) { process.stderr.write('usage: fixture-names.mjs <repo> <absolute workspace> <agent>...\n'); process.exit(2); }
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { input += chunk; });
    process.stdin.on('end', () => {
        const names = input.split('\n').map((line) => line.trim()).filter(Boolean);
        for (const name of filterFixtureContainers(names, { repo, workspace, agents })) process.stdout.write(`${name}\n`);
    });
}
