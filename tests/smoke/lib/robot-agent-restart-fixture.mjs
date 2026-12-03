// Owned fixtures and server-side readers for the real-Box robot agent Restart scenario (spec 09).
//
// Two top-level workspace folders named with the run id hold three minimal Ploinky agents:
//   rarfix-<run>/alpha, rarfix-<run>/beta   the robot's working folder, so both are inside its scope;
//   rarout-<run>/gamma                       a sibling folder, so it is outside that scope.
// Each agent is a dependency-free Node server that reads marker.txt once at startup and returns it over HTTP.
//
// Nothing here imports Playwright: the browser-bound pieces (an Explorer tool call, an API request context) are passed in,
// so every reader below can be exercised offline. Every read of a server shape the Router side defines
// (the Marketplace listing, a lifecycle record, a Router log line) sits in one small function marked "Server shape",
// so a first real run can adjust it in one place.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { parseProof } from './hardware-limits-evidence.mjs';
import { collectWebttyRuntimeEvidence, inspectNestedContainer } from './webtty-runtime-evidence.mjs';

// The image Explorer and the other workspace agents already run (workspaceMonitorAgent/manifest.json), so it is present in the Box.
export const BASE_IMAGE = 'docker.io/assistos/ploinky-node@sha256:accd925fcbf460c1f4c7a5cd9e2d46539c615bbfad2e896cabb7556d8050a669';
export const AGENT_PORT = 7000;
export const FIRST_VERSION = 'v1';
export const ENABLE_TIMEOUT_MS = 300_000;
export const DISABLE_TIMEOUT_MS = 90_000;
export const LIFECYCLE_ACTION = 'restart_agent';
export const REFUSAL_CODE = 'agent_outside_working_folder';
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/u;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const inside = (root, candidate) => candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);

export const isUuid = value => typeof value === 'string' && UUID.test(value);

// The route the Router serves an agent's own HTTP server on (agent-port convention).
export const markerRoute = name => `/base-agent-additional-server/${name}/${AGENT_PORT}/marker`;

export function fixtureLayout(runId) {
    assert.match(String(runId), RUN_ID, 'The run id cannot name a fixture folder.');
    const inner = `rarfix-${runId}`, outer = `rarout-${runId}`;
    const agent = (repo, name) => Object.freeze({ repo, name, ref: `${repo}/${name}`, directory: `${repo}/${name}`,
        markerFile: `${repo}/${name}/marker.txt`, route: markerRoute(name) });
    const alpha = agent(inner, 'alpha'), beta = agent(inner, 'beta'), gamma = agent(outer, 'gamma');
    return Object.freeze({ runId: String(runId), inner, outer, folders: Object.freeze([inner, outer]), alpha, beta, gamma,
        agents: Object.freeze([alpha, beta, gamma]) });
}

// The manifest declares no host hook, no extra container privilege and no `routerAccess` at all. The Router relays
// /base-agent-additional-server/<agent>/<port>/... to any loopback port of the agent "subject only to the route's access policy"
// (ploinky cli/server/agentPortConvention/relayPolicy.js, header comment), and an unlisted path falls back to the route default,
// which is `authenticated` for this agent (ploinky cli/sandbox/edgeGeneration.js routeDefaultDecision). Ploinky's DS007 says undeclared
// paths are rejected, so if a first real run answers 403 or 404 on the marker route, `declareRoute: true` adds the one `httpRoutes`
// entry for the agent's own path (an access policy of its own route, not a Router capability).
export function agentManifest(agent, runId, { declareRoute = false } = {}) {
    return {
        container: BASE_IMAGE,
        about: `Smoke fixture for the robot agent restart scenario, run ${runId}`,
        agent: 'node /code/server.mjs',
        readiness: { protocol: 'tcp', port: AGENT_PORT },
        ...(declareRoute ? { routerAccess: { httpRoutes: [{ path: agent.route, access: 'authenticated' }] } } : {}),
        profiles: { default: {}, dev: {}, qa: {}, prod: {} },
    };
}

export function agentServerSource(name) {
    return `${[
        "import http from 'node:http';",
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "import { fileURLToPath } from 'node:url';",
        '',
        `const NAME = ${JSON.stringify(name)};`,
        `const PORT = ${AGENT_PORT};`,
        "const here = path.dirname(fileURLToPath(import.meta.url));",
        '// Read once, at startup: a later change to marker.txt stays invisible until the process starts again.',
        "const marker = fs.readFileSync(path.join(here, 'marker.txt'), 'utf8').trim();",
        '',
        'const server = http.createServer((request, response) => {',
        "    response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });",
        '    response.end(JSON.stringify({ agent: NAME, marker }));',
        '});',
        "server.listen(PORT, '0.0.0.0');",
        "process.on('SIGTERM', () => process.exit(0));",
    ].join('\n')}\n`;
}

export function agentFiles(agent, runId, options) {
    return { 'manifest.json': `${JSON.stringify(agentManifest(agent, runId, options), null, 2)}\n`, 'server.mjs': agentServerSource(agent.name),
        'marker.txt': FIRST_VERSION };
}

// The first file written into every folder this run creates. Cleanup deletes a folder only with this positive proof,
// and only for a folder this run's `owned` set names; a folder that merely has the run's name is never deleted.
export const OWNER_MARKER = '.rar-owner';
export const ownerMarkerText = runId => `rar-owner run ${runId}\n`;

// `callTool(tool, args)` is an Explorer filesystem tool call (callAgentToolViaRouter) returning `{ rawText }`.
// The files are created through Explorer, as the other owned fixtures do, and read back from the host.
// `owned` is a Set. A folder joins it only after this call created the directory and wrote the owner marker as its first file.
export async function createFixtureFolders({ callTool, layout, workspaceRoot, owned }) {
    assert.ok(owned instanceof Set, 'createFixtureFolders needs the owned-folder set.');
    for (const folder of layout.folders) {
        assert.equal(fs.existsSync(path.join(workspaceRoot, folder)), false, `Fixture folder ${folder} already exists; refusing to adopt it.`);
    }
    for (const folder of layout.folders) {
        const created = await callTool('create_directory', { path: folder });
        assert.match(created?.rawText || '', /^Successfully created directory /u);
        const marked = await callTool('write_file', { path: `${folder}/${OWNER_MARKER}`, content: ownerMarkerText(layout.runId) });
        assert.match(marked?.rawText || '', /^Successfully wrote to /u, `The owner marker of ${folder} was not written; ${folder} is left in place.`);
        assert.equal(fs.readFileSync(path.join(workspaceRoot, folder, OWNER_MARKER), 'utf8'), ownerMarkerText(layout.runId));
        owned.add(folder);
    }
    for (const agent of layout.agents) {
        const created = await callTool('create_directory', { path: agent.directory });
        assert.match(created?.rawText || '', /^Successfully created directory /u);
        for (const [file, content] of Object.entries(agentFiles(agent, layout.runId))) {
            const written = await callTool('write_file', { path: `${agent.directory}/${file}`, content });
            assert.match(written?.rawText || '', /^Successfully wrote to /u);
            assert.equal(fs.readFileSync(path.join(workspaceRoot, agent.directory, file), 'utf8'), content, `${agent.directory}/${file} differs on disk.`);
        }
    }
}

// A cleanup failure must fail the test: this throws instead of reporting a boolean. A folder is deleted only when this run
// created it (it is in `owned`) and its owner marker is on disk with this run's text. Any other existing fixture-named folder
// is left in place and reported. Every folder is examined before the error is thrown.
export async function removeFixtureFolders({ callTool, layout, workspaceRoot, owned }) {
    assert.ok(owned instanceof Set, 'removeFixtureFolders needs the owned-folder set.');
    const problems = [];
    for (const folder of layout.folders) {
        const host = path.join(workspaceRoot, folder);
        if (!fs.existsSync(host)) continue;
        if (!owned.has(folder)) {
            problems.push(`${folder} exists but this run did not create it; it is left in place.`);
            continue;
        }
        let marker = null;
        try { marker = fs.readFileSync(path.join(host, OWNER_MARKER), 'utf8'); } catch { /* reported below */ }
        if (marker !== ownerMarkerText(layout.runId)) {
            problems.push(`${folder} has no owner marker of this run; it is left in place.`);
            continue;
        }
        const foreign = layout.agents.filter(agent => agent.repo === folder).find(agent => {
            const manifest = path.join(workspaceRoot, agent.directory, 'manifest.json');
            return fs.existsSync(manifest) && !String(JSON.parse(fs.readFileSync(manifest, 'utf8')).about || '').endsWith(`run ${layout.runId}`);
        });
        if (foreign) {
            problems.push(`${foreign.directory} is not owned by this run; ${folder} is left in place.`);
            continue;
        }
        const removed = await callTool('delete_directory', { path: folder });
        if (!/^Successfully deleted directory /u.test(removed?.rawText || '')) problems.push(`Deleting ${folder} answered ${JSON.stringify(removed?.rawText)}.`);
        else if (fs.existsSync(host)) problems.push(`Fixture folder ${folder} is still on disk after removal.`);
    }
    assert.deepEqual(problems, [], `Fixture cleanup refused or failed:\n${problems.join('\n')}`);
}

// ---------------------------------------------------------------------------------------------------------------------
// Marketplace administrator API over a Playwright APIRequestContext (the cookies of the signed-in page).

async function bodyOf(response) {
    const text = await response.text();
    try { return JSON.parse(text); } catch { return { raw: String(text).slice(0, 500) }; }
}

// Server shape: `{ ok, marketplace: { permissions: { production }, agents: [ { ref, active, instances: [ { alias, running, lastLifecycle } ] } ] } }`.
export const listedAgents = (listing, ref) => (Array.isArray(listing?.body?.marketplace?.agents) ? listing.body.marketplace.agents : [])
    .filter(agent => agent?.ref === ref);
export const listedNames = (listing, names) => (Array.isArray(listing?.body?.marketplace?.agents) ? listing.body.marketplace.agents : [])
    .map(agent => String(agent?.ref || '')).filter(ref => names.some(name => ref.endsWith(`/${name}`)));
export const productionOf = listing => listing?.body?.marketplace?.permissions?.production;

// Server shape: `lastLifecycle` is on each instance (the single-instance row reads instances[0].lastLifecycle); an agent-level
// record is accepted too. Returns every record found for the agent, so a test can require exactly one.
export function lifecycleRecordsOf(listing, ref) {
    const records = [];
    for (const agent of listedAgents(listing, ref)) {
        if (agent.lastLifecycle && typeof agent.lastLifecycle === 'object') records.push(agent.lastLifecycle);
        for (const instance of Array.isArray(agent.instances) ? agent.instances : []) {
            if (instance?.lastLifecycle && typeof instance.lastLifecycle === 'object') records.push(instance.lastLifecycle);
        }
    }
    return records;
}

// Server shape of one record (plan, "Record and log (D50)"): { action, result, at (ISO), actor: { kind, label, ... } }.
export function recordProblems(record, { robotName, since, until }) {
    const problems = [];
    if (record?.action !== LIFECYCLE_ACTION) problems.push(`action is ${JSON.stringify(record?.action)}, not ${LIFECYCLE_ACTION}`);
    if (record?.result !== 'succeeded') problems.push(`result is ${JSON.stringify(record?.result)}, not succeeded`);
    if (record?.actor?.kind !== 'agent') problems.push(`actor.kind is ${JSON.stringify(record?.actor?.kind)}, not agent`);
    if (record?.actor?.label !== robotName) problems.push(`actor.label is ${JSON.stringify(record?.actor?.label)}, not ${JSON.stringify(robotName)}`);
    const at = typeof record?.at === 'string' ? Date.parse(record.at) : NaN;
    if (!Number.isFinite(at)) problems.push('at is not a time');
    else if (at < since || at > until) problems.push(`at ${record.at} is outside the run window`);
    return problems;
}

export function createMarketplaceApi({ request, wait = sleep, now = Date.now } = {}) {
    assert.ok(request && typeof request.get === 'function' && typeof request.post === 'function', 'The Marketplace API needs an API request context.');
    const common = { accept: 'application/json', connection: 'close' };
    const proof = async () => {
        const response = await request.get('/auth/token', { headers: common, maxRetries: 0 });
        assert.equal(response.status(), 200, `The session proof request answered ${response.status()}.`);
        return parseProof(await bodyOf(response));
    };
    const get = async target => {
        const response = await request.get(target, { headers: common, maxRetries: 0, failOnStatusCode: false });
        return { status: response.status(), body: await bodyOf(response) };
    };
    const post = async (body, extra = {}) => {
        let result;
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const session = await proof();
            const response = await request.post('/api/marketplace/agents', { data: JSON.stringify(body), maxRetries: 0, failOnStatusCode: false,
                headers: { ...common, 'content-type': 'application/json', origin: session.origin, [session.header]: session.csrfToken, ...extra } });
            result = { status: response.status(), body: await bodyOf(response) };
            // A stale proof does nothing and is renewed once, as the Marketplace modal does.
            if (!(result.status === 403 && ['csrf_invalid', 'browser_csrf_invalid'].includes(result.body?.error))) break;
        }
        return result;
    };
    const listing = () => get('/api/marketplace/agents');
    async function activeState(ref) {
        const agents = listedAgents(await listing(), ref);
        return agents.length === 1 && agents[0].active === true;
    }
    return {
        listing,
        // Enable as an administrator and wait for the operation receipt to end (Prefer: respond-async, then ?operation=<id>).
        async enable(ref, { timeoutMs = ENABLE_TIMEOUT_MS } = {}) {
            const accepted = await post({ action: 'enable_agent', agentRef: ref }, { prefer: 'respond-async' });
            if (accepted.status === 200 && accepted.body?.ok !== false) return accepted.body;
            assert.equal(accepted.status, 202, `Enable of ${ref} answered ${accepted.status}: ${JSON.stringify(accepted.body).slice(0, 300)}`);
            const id = accepted.body?.operation?.id;
            assert.ok(isUuid(id), `Enable of ${ref} returned no operation id.`);
            const deadline = now() + timeoutMs;
            for (;;) {
                await wait(2000);
                const read = await get(`/api/marketplace/agents?operation=${encodeURIComponent(id)}`);
                if (![502, 503, 504].includes(read.status)) {
                    assert.equal(read.status, 200, `Enable receipt of ${ref} answered ${read.status}: ${JSON.stringify(read.body).slice(0, 300)}`);
                    const state = read.body?.operation?.state;
                    assert.notEqual(state, 'failed', `Enable of ${ref} failed: ${JSON.stringify(read.body?.operation?.error || {}).slice(0, 300)}`);
                    if (state === 'succeeded') return read.body;
                }
                assert.ok(now() < deadline, `Enable of ${ref} did not finish within ${timeoutMs} ms.`);
            }
        },
        // Disables the agent when it is enabled and waits until the listing says it is not. A failure throws.
        async disableIfActive(ref, { timeoutMs = DISABLE_TIMEOUT_MS } = {}) {
            if (!(await activeState(ref))) return false;
            const result = await post({ action: 'disable_agent', agentRef: ref });
            assert.ok(result.status === 200 && result.body?.ok !== false, `Disable of ${ref} answered ${result.status}: ${JSON.stringify(result.body).slice(0, 300)}`);
            const deadline = now() + timeoutMs;
            while (await activeState(ref)) {
                assert.ok(now() < deadline, `${ref} is still enabled ${timeoutMs} ms after Disable.`);
                await wait(1000);
            }
            return true;
        },
    };
}

// ---------------------------------------------------------------------------------------------------------------------
// The agents' own answers, read through the Router as the administrator.

export async function readAgentMarker(request, agent, { timeout = 8000 } = {}) {
    try {
        const response = await request.get(agent.route, { headers: { accept: 'application/json', connection: 'close' },
            maxRetries: 0, failOnStatusCode: false, timeout });
        const body = await bodyOf(response);
        const status = response.status();
        return { status, agent: body?.agent, marker: body?.marker, ok: status === 200 && body?.agent === agent.name && typeof body?.marker === 'string' };
    } catch (error) {
        return { status: 0, ok: false, error: String(error?.message || error).slice(0, 200) };
    }
}

// Samples `read()` every `intervalMs` until stopped, with the time of each sample. A sample never throws.
export function startPoller(read, { intervalMs = 250, now = Date.now, wait = sleep } = {}) {
    const samples = [];
    let running = true;
    const loop = (async () => {
        while (running) {
            const at = now();
            let result;
            try { result = await read(); } catch (error) { result = { ok: false, error: String(error?.message || error).slice(0, 200) }; }
            samples.push({ at, ...result });
            await wait(intervalMs);
        }
    })();
    return { samples, async stop() { running = false; await loop; return samples; } };
}

// Two interleaved series of one poller (the peer and the restarted agent) give the restart window: it runs from the last
// restarted-agent sample still on the first version to its first sample on the second. Returns the peer samples inside it.
export function samplesInsideRestart(peerSamples, targetSamples, { before, after }) {
    const last = targetSamples.filter(sample => sample.ok && sample.marker === before).at(-1);
    const next = targetSamples.find(sample => sample.ok && sample.marker === after);
    if (!last || !next || next.at <= last.at) return null;
    return peerSamples.filter(sample => sample.at > last.at && sample.at < next.at);
}

// ---------------------------------------------------------------------------------------------------------------------
// Container identities and the RoboTeam source, from the Box itself.

export function readRuntime({ release, workspaceRoot, baseURL, boxBaseURL = baseURL, collect = collectWebttyRuntimeEvidence }) {
    return collect({
        baseURL, boxBaseURL, workspaceRoot, selectedDirectory: workspaceRoot,
        expectedContainerName: release.liveBox.box.containerName, expectedImageId: release.imageDigest,
        expectedImageRef: release.liveBox.box.imageRef, expectedPloinkySource: release.ploinkySource.path,
        requireFreshImage: false,
    });
}

export function identityOf(evidence, agent) {
    const matches = evidence.agents.filter(entry => entry.repoName === agent.repo && entry.agentName === agent.name);
    if (matches.length !== 1) throw new Error(`Expected exactly one live ${agent.ref} runtime; found ${matches.length}.`);
    const { containerId, instanceId, enableGeneration } = matches[0];
    return Object.freeze({ containerId, instanceId, enableGeneration });
}

export const sameIdentity = (left, right) => Boolean(left && right && left.containerId === right.containerId
    && left.instanceId === right.instanceId && left.enableGeneration === right.enableGeneration);

// Precondition: RoboTeam must run from a managed checkout (D51), that is, its /code bind source is inside <workspace>/.ploinky/repos.
export function roboTeamSource({ evidence, workspaceRoot, inspect = inspectNestedContainer, realpath = fs.realpathSync }) {
    const matches = evidence.agents.filter(entry => entry.agentName === 'roboTeamAgent');
    if (matches.length !== 1) throw new Error(`Expected exactly one live roboTeamAgent runtime; found ${matches.length}.`);
    const inspected = inspect(evidence.outerContainerId, matches[0].containerId);
    if (!inspected) throw new Error('The roboTeamAgent container is not present in the Box.');
    const code = (Array.isArray(inspected.Mounts) ? inspected.Mounts : []).filter(mount => mount?.Destination === '/code');
    if (code.length !== 1) throw new Error(`The roboTeamAgent container has ${code.length} mounts at /code, not one.`);
    const repos = realpath(path.join(workspaceRoot, '.ploinky', 'repos'));
    const source = realpath(String(code[0].Source || ''));
    if (!inside(repos, source) || source === repos) {
        throw new Error(`RoboTeam's agent source ${source} is not inside ${repos}. This scenario needs a new local deployment whose managed checkout of the Explorer repository carries the candidate code.`);
    }
    return Object.freeze({ source, repos });
}

// ---------------------------------------------------------------------------------------------------------------------
// The conversation, as RoboTeam stores it in the robot's working folder.

// Server shape (roboTeamAgent copilot/src/lib/storage/sessionPaths.mjs and server/live-skill-install.mjs): each conversation has
// <folder>/.roboteam/sessions/<uuid>/, and every execution stages one link per offered skill in <uuid>/skills/<name>. The link
// to restart-agent exists only when the Router reported the feature available for that folder before the turn started.
export function conversationSessions(workspaceRoot, folder, { fsApi = fs } = {}) {
    const directory = path.join(workspaceRoot, folder, '.roboteam', 'sessions');
    let names;
    try { names = fsApi.readdirSync(directory); } catch (error) {
        if (error?.code === 'ENOENT') return [];
        throw error;
    }
    return names.filter(isUuid).sort().map(id => {
        let skillLink = false;
        try { skillLink = fsApi.lstatSync(path.join(directory, id, 'skills', 'restart-agent')).isSymbolicLink(); } catch (error) {
            if (!['ENOENT', 'ENOTDIR'].includes(error?.code)) throw error;
        }
        return Object.freeze({ id, skillLink });
    });
}

// ---------------------------------------------------------------------------------------------------------------------
// The Router log (<workspace>/.ploinky/logs/router.log, one JSON object per line).

export const routerLogPath = workspaceRoot => path.join(workspaceRoot, '.ploinky', 'logs', 'router.log');
const LOG_CAP_BYTES = 64 * 1024 * 1024;

export function readRouterLog(workspaceRoot, { fsApi = fs } = {}) {
    const file = routerLogPath(workspaceRoot);
    let text;
    try {
        const size = fsApi.statSync(file).size;
        const descriptor = fsApi.openSync(file, 'r');
        try {
            const length = Math.min(size, LOG_CAP_BYTES);
            const buffer = Buffer.alloc(length);
            fsApi.readSync(descriptor, buffer, 0, length, size - length);
            text = buffer.toString('utf8');
        } finally { fsApi.closeSync(descriptor); }
    } catch (error) {
        if (error?.code === 'ENOENT') return [];
        throw error;
    }
    return text.split('\n').flatMap(line => {
        if (!line.trim().startsWith('{')) return [];
        try { const entry = JSON.parse(line); return entry && typeof entry === 'object' ? [entry] : []; } catch { return []; }
    });
}

// Server shape of the two lines (plan, "Record and log (D50)"): appendLog('marketplace_lifecycle', { actorKind, callerAgentId,
// actorId, actorLabel, workingFolder, session, agentRef, alias, action, result, code }) and the same fields under
// 'marketplace_lifecycle_refused'. Lines are matched by exact agentRef, and the names carry the run id.
export const lifecycleLines = (entries, ref, type) => entries.filter(entry => entry.type === type && entry.agentRef === ref);

export function loggedLineProblems(line, { agent, robotName, workingFolder }) {
    const problems = [];
    if (line?.action !== LIFECYCLE_ACTION) problems.push(`action is ${JSON.stringify(line?.action)}, not ${LIFECYCLE_ACTION}`);
    if (line?.result !== 'succeeded') problems.push(`result is ${JSON.stringify(line?.result)}, not succeeded`);
    if (line?.actorKind !== 'agent') problems.push(`actorKind is ${JSON.stringify(line?.actorKind)}, not agent`);
    if (line?.actorLabel !== robotName) problems.push(`actorLabel is ${JSON.stringify(line?.actorLabel)}, not ${JSON.stringify(robotName)}`);
    if (line?.workingFolder !== workingFolder) problems.push(`workingFolder is ${JSON.stringify(line?.workingFolder)}, not ${JSON.stringify(workingFolder)}`);
    if (!isUuid(line?.session)) problems.push('session is not a UUID');
    if (line?.agentRef !== agent.ref) problems.push(`agentRef is ${JSON.stringify(line?.agentRef)}`);
    return problems;
}

export function refusedLineProblems(line, { agent, workingFolder }) {
    const problems = [];
    if (line?.actorKind !== 'agent') problems.push(`actorKind is ${JSON.stringify(line?.actorKind)}, not agent`);
    if (line?.code !== REFUSAL_CODE) problems.push(`code is ${JSON.stringify(line?.code)}, not ${REFUSAL_CODE}`);
    if (line?.workingFolder !== workingFolder) problems.push(`workingFolder is ${JSON.stringify(line?.workingFolder)}, not ${JSON.stringify(workingFolder)}`);
    if (!isUuid(line?.session)) problems.push('session is not a UUID');
    if (line?.agentRef !== agent.ref) problems.push(`agentRef is ${JSON.stringify(line?.agentRef)}`);
    return problems;
}
