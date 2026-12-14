// Read-only preflight. The CLI remains responsible for the locked lifecycle operation and final runtime ownership check.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixtureNameForRecord } from './fixture-names.mjs';
import { verifyBoxMountsWorkspace } from './guard.mjs';
import { mustSucceed, parseJson, run } from './util.mjs';

export function correlateFixtureInventory(registry, inspected, options) {
    if (!registry || typeof registry !== 'object' || Array.isArray(registry) || !Array.isArray(inspected)) throw new Error('invalid fixture inventory');
    const prefix = `ploinky_${options.repo}_`;
    const records = Object.entries(registry).filter(([key, record]) => key.startsWith(prefix) || record?.repoName === options.repo);
    const physical = inspected.filter((item) => String(item?.Name || '').replace(/^\//, '').startsWith(prefix));
    const targets = [];
    for (const [key, record] of records) {
        if (!fixtureNameForRecord(key, record, options)) throw new Error(`unproven fixture registry target ${key}`);
        const matches = physical.filter((item) => String(item.Name).replace(/^\//, '') === key);
        if (matches.length !== 1 || !/^[a-f0-9]{64}$/.test(record.containerId || '') || matches[0].Id !== record.containerId) throw new Error(`unproven physical identity for ${key}`);
        targets.push({ key, agent: record.agentName, instanceId: record.instanceId || null, enableGeneration: record.enableGeneration || null, containerId: record.containerId });
    }
    if (new Set(targets.map((target) => target.agent)).size !== targets.length || physical.length !== targets.length) throw new Error('ambiguous or unregistered fixture physical target');
    return targets;
}

export async function fixtureInventory(config, { runner = run, agents = ['strictAgent', 'plainAgent', 'grantAgent'] } = {}) {
    const registry = JSON.parse(fs.readFileSync(path.join(config.workspace, '.ploinky', 'agents.json'), 'utf8'));
    const box = parseJson(mustSucceed(await runner('podman', ['container', 'inspect', config.box], { timeoutMs: 30000 }), 'Box inspect'), 'Box inspect');
    const verdict = verifyBoxMountsWorkspace(box, { box: config.box, workspace: config.workspace });
    if (!verdict.ok) throw new Error(verdict.reason);
    const nested = (args) => runner('podman', ['container', 'exec', '--user', 'podman', config.box, 'podman', '--cgroup-manager=cgroupfs', ...args], { timeoutMs: 30000 });
    const list = await nested(['ps', '-a', '--format', '{{.Names}}']);
    if (list.truncated) throw new Error('fixture inventory was truncated');
    const names = mustSucceed(list, 'fixture inventory').split('\n').map((line) => line.trim()).filter((name) => name.startsWith(`ploinky_${config.fixtureRepo}_`));
    if (new Set(names).size !== names.length) throw new Error('duplicate fixture physical names');
    const inspection = names.length ? await nested(['container', 'inspect', ...names]) : null;
    if (inspection?.truncated) throw new Error('fixture inspection was truncated');
    const inspected = inspection ? parseJson(mustSucceed(inspection, 'fixture inspect'), 'fixture inspect') : [];
    if (!Array.isArray(inspected) || inspected.length !== names.length || names.some((name) => inspected.filter((item) => String(item?.Name || '').replace(/^\//, '') === name).length !== 1)) throw new Error('fixture inspection did not account for every listed name');
    return correlateFixtureInventory(registry, inspected, { repo: config.fixtureRepo, workspace: config.workspace, agents });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const [workspace, box, fixtureRepo] = process.argv.slice(2);
    fixtureInventory({ workspace, box, fixtureRepo }).then((targets) => {
        for (const target of targets) process.stdout.write(`${target.key}\n`);
    }).catch((error) => { process.stderr.write(`REFUSED: ${error.message}\n`); process.exitCode = 1; });
}
