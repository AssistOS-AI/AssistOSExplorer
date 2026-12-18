import fs from 'node:fs/promises';
import path from 'node:path';
import { captureSnapshot, collectRunEvidence } from './evidenceCollector.mjs';

// Runs inside the existing Monitor grant holder. Only projected inventory metadata crosses the boundary.
const SUBSCRIBER = String.raw`
import { signPrivateRouterAssertion } from '/Agent/lib/agentAssertion.mjs';
const [query, agent] = process.argv.slice(2);
setTimeout(() => process.exit(0), 120000).unref();
const url = String(process.env.PLOINKY_INTERNAL_ROUTER_URL || '').replace(/\/$/, '');
const header = signPrivateRouterAssertion({method:'GET',path:'/api/edge/workspace-processes',query,body:Buffer.alloc(0),env:process.env});
const response = await fetch(url + '/api/edge/workspace-processes' + query, {headers:{'ploinky-agent-assertion':header,accept:'application/x-ndjson'}});
if (!response.ok || !response.body) { process.stdout.write(JSON.stringify({kind:'error',status:response.status})+'\n'); process.exit(1); }
const emit = x => process.stdout.write(JSON.stringify(x)+'\n');
const known = new Set();
const key = p => p && [p.pid,p.start,p.gen].join('.');
const proj = p => {
 if (!p || p.owner?.agent !== agent) return null;
 known.add(key(p));
 const owner=p.owner;
 return {pid:p.pid,start:p.start,gen:p.gen,owner:{kind:owner.kind,agent:owner.agent,instance:owner.instance,enableGeneration:owner.enableGeneration},script:p.script};
};
let buffer = '';
let first = true;
for await (const chunk of response.body) {
 buffer += new TextDecoder().decode(chunk, {stream:true});
 if (buffer.length > 4194304) throw Error('oversize stream line');
 let n; while ((n=buffer.indexOf('\n')) >= 0) {
  const line=buffer.slice(0,n); buffer=buffer.slice(n+1); if (!line.trim()) continue;
  const r=JSON.parse(line);
  if (first) { first=false; if (r.t !== 'hello') throw Error('missing hello'); emit({kind:'hello',hello:{epoch:r.e,policy:r.policy}}); continue; }
  const o={t:r.t,e:r.e,s:r.s,at:r.at};
  if (r.t === 'hello') o.policy=r.policy;
  if (r.t === 'snapshot') o.programs=(r.programs || []).map(proj).filter(Boolean);
  if (r.program) { const p=proj(r.program); if (p) o.program=p; }
  if (r.t === 'fingerprint' && known.has(key(r.id))) { o.id=r.id; o.which=r.which; o.sha256=r.sha256; o.unavailable=r.unavailable; }
  emit({kind:'record',record:o});
 }
}
`;

const IDENTITY = String.raw`
import fs from 'node:fs';
const rows=[];
for (const n of fs.readdirSync('/proc')) {
 if (!/^\d+$/.test(n)) continue;
 try {
  const args=fs.readFileSync('/proc/'+n+'/cmdline','utf8').split('\0');
  if (!args.some(x => x === '/code/server/core.mjs')) continue;
  const stat=fs.readFileSync('/proc/'+n+'/stat','utf8');
  const fields=stat.slice(stat.lastIndexOf(')')+2).split(' ');
  rows.push({pid:Number(n),startedAt:Number(fields[19])});
 } catch {}
}
process.stdout.write(JSON.stringify(rows));
`;

const CLEANUP = String.raw`
import fs from 'node:fs';
import path from 'node:path';
const runId=process.argv[2];
let reaper=null, reaperCount=0, matches=0, inaccessible=0, processes=[];
for (const n of fs.readdirSync('/proc')) {
 if (!/^\d+$/.test(n) || Number(n) === process.pid) continue;
 try {
  const stat=fs.readFileSync('/proc/'+n+'/stat','utf8');
  const fields=stat.slice(stat.lastIndexOf(')')+2).split(' ');
  const start=Number(fields[19]);
  if (!Number.isSafeInteger(start)) throw Error('invalid process start');
  processes.push(n+':'+start);
  if (runId === 'baseline') continue;
  const cmd=fs.readFileSync('/proc/'+n+'/cmdline','utf8').split('\0');
  const env=fs.readFileSync('/proc/'+n+'/environ','utf8').split('\0');
  if (env.includes('SECPROBE_RUN_ID='+runId)) matches++;
  if (cmd.some(x => /(?:^|\/)server\/reaper\.mjs$/.test(x))) {
   reaperCount++;
   const get=k => env.find(x => x.startsWith(k+'='))?.slice(k.length+1);
   const root=get('SECURITY_PROBE_DATA_ROOT') || '/root';
   reaper={data:get('SECURITY_PROBE_DATA_SCRATCH_ROOT') || path.join(root,'secprobe','runs'), tmp:get('SECURITY_PROBE_TMP_SCRATCH_ROOT') || '/tmp/secprobe/runs'};
  }
 } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ESRCH') inaccessible++; }
}
if (runId === 'baseline') { process.stdout.write(JSON.stringify({processes,inaccessible})); process.exit(0); }
function missing(root) {
 if (!path.isAbsolute(root)) return false;
 try { if (!fs.statSync(root).isDirectory()) return false; } catch { return false; }
 try { fs.lstatSync(path.join(root,runId)); return false; } catch (e) { return e.code === 'ENOENT'; }
}
const absent = reaperCount === 1 && [reaper.data,reaper.tmp].every(missing);
process.stdout.write(JSON.stringify({reaperFound:reaperCount === 1, absent:Boolean(absent), matches, inaccessible, processes}));
`;

function parseResult(result, label) {
    if (result?.status !== 0) throw new Error(`${label} failed`);
    try { return JSON.parse(result.stdout); } catch { throw new Error(`${label} returned invalid JSON`); }
}
function assertId(id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid immutable container ID');
    return id;
}
function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

// Capture the post-run snapshot only after the Monitor has committed a real
// Router record at or beyond measurement. A settled worker alone is insufficient.
export async function awaitMeasurementCommit({ monitor, epoch, endRecord, timeoutMs = 12000 }) {
    const until = Date.now() + timeoutMs;
    while (true) {
        const status = (await monitor.tool('security_monitor_status_get', {}))?.status;
        const cursor = status?.stream?.cursor;
        if (!status?.stream?.connected || cursor?.epoch !== epoch || !Number.isSafeInteger(cursor.seq)) {
            throw new Error('Monitor disconnected or changed epochs before commit');
        }
        if (cursor.seq >= endRecord.s && status.stream.lastRecordAt >= endRecord.at) return cursor;
        if (Date.now() >= until) throw new Error('Monitor has not committed the measured interval');
        await delay(150);
    }
}

export function createLiveObserver({ fixture, box, streamBox, sessions, explorerRoot, evidenceDir } = {}) {
    if (!fixture || typeof box !== 'function' || typeof streamBox !== 'function' || typeof sessions?.monitor?.tool !== 'function') throw new Error('Missing observer dependencies');
    const monitorId = assertId(fixture.agentContainerIds?.securityMonitorAgent);
    const probeId = assertId(fixture.agentContainerIds?.securityProbeAgent);
    const boxId = assertId(fixture.boxContainerId);
    const monitor = sessions.monitor;
    let stream = null;
    let state = null;
    let latestStatus = null;
    let baselineProcesses = null;
    const session = { async tool(name, args) {
        const result = await monitor.tool(name, args);
        if (name === 'security_monitor_status_get') latestStatus = result?.status || null;
        return result;
    } };
    async function identity() {
        const result = await box(['podman', 'exec', '-i', monitorId, 'node', '--input-type=module', '-'], { input: IDENTITY, timeoutMs: 10000, maxBytes: 16384 });
        const rows = parseResult(result, 'Monitor identity');
        return Array.isArray(rows) && rows.length === 1 && Number.isSafeInteger(rows[0].pid) && Number.isFinite(rows[0].startedAt) ? rows[0] : null;
    }
    function start(cursor) {
        if (stream) throw new Error('Observer already active');
        const query = `?follow=1&after=${encodeURIComponent(`${cursor.epoch}.${Math.max(0, cursor.seq - 1)}`)}`;
        state = { records: [], hellos: [], error: null, truncated: false, ended: false, buffer: '' };
        const current = state;
        stream = streamBox(['podman', 'exec', '-i', monitorId, 'node', '--input-type=module', '-', query, fixture.agentRef], {
            input: SUBSCRIBER, timeoutMs: 180000, maxBytes: 32 * 1024 * 1024,
            onChunk(chunk) {
                if (state !== current) return;
                state.buffer += chunk;
                if (state.buffer.length > 2 * 1024 * 1024) { state.truncated = true; return; }
                let end;
                while ((end = state.buffer.indexOf('\n')) !== -1) {
                    const line = state.buffer.slice(0, end); state.buffer = state.buffer.slice(end + 1);
                    try {
                        const item = JSON.parse(line);
                        if (item.kind === 'hello') state.hellos.push(item.hello);
                        else if (item.kind === 'record') {
                            if (state.records.length >= 100000) state.truncated = true;
                            else state.records.push(item.record);
                        } else state.error = 'stream_error';
                    } catch { state.error = 'invalid_stream_record'; }
                }
            },
        });
        stream.promise.then(() => { current.ended = true; }, () => { current.ended = true; current.error = 'stream_failed'; });
    }
    async function waitFor(predicate, timeoutMs = 10000) {
        const until = Date.now() + timeoutMs;
        while (!predicate()) {
            if (state.error || state.ended || state.truncated) throw new Error('Observer stream ended or became incomplete');
            if (Date.now() >= until) throw new Error('Observer stream timeout');
            await delay(50);
        }
    }
    async function captureBaseline({ runStart } = {}) {
        if (runStart?.scenarioId && runStart.scenarioId !== 'r2-temp-script') throw new Error('Unsupported live scenario');
        const initial = (await monitor.tool('security_monitor_status_get', {}))?.status?.stream?.cursor;
        if (!initial?.epoch || !Number.isSafeInteger(initial.seq) || initial.seq < 1) throw new Error('Missing initial Monitor cursor');
        if (!stream) start(initial);
        else if (state.error || state.ended || state.truncated || state.hellos[0]?.epoch !== initial.epoch) throw new Error('Observer stream cannot be reused');
        await waitFor(() => state.hellos.length > 0);
        const sampled = parseResult(await box(['podman', 'exec', '-i', probeId, 'node', '--input-type=module', '-', 'baseline'], { input: CLEANUP, timeoutMs: 10000, maxBytes: 262144 }), 'Baseline processes');
        if (!Array.isArray(sampled.processes) || sampled.inaccessible !== 0) throw new Error('Cannot establish complete baseline process identities');
        baselineProcesses = new Set(sampled.processes);
        const baseline = await captureSnapshot({ session, agent: fixture.agentRef, rule: 'R2', monitorIdentityProbe: identity,
            streamProbe: async () => ({ hello: state.hellos[0], records: [], truncated: state.truncated }) });
        await waitFor(() => state.records.some(r => r.e === baseline.status?.stream?.cursor?.epoch && r.s >= baseline.status.stream.cursor.seq && Number.isFinite(r.at) && r.at >= baseline.capturedAtMs));
        return baseline;
    }
    async function collect({ runStart, finishedRun, baseline, keyPair, sourceRevisions } = {}) {
        if (!state || !stream || !baseline) throw new Error('Missing active baseline');
        const run = finishedRun;
        const targetEvidence = {};
        const epoch = baseline.status?.stream?.cursor?.epoch;
        if (!Number.isFinite(run?.measuredAt) || !epoch) throw new Error('Missing end of measurement');
        const measurement = () => state.records.find(row => row.e === epoch && Number.isSafeInteger(row.s)
            && Number.isFinite(row.at) && row.at >= run.measuredAt);
        await waitFor(measurement, 15000);
        await awaitMeasurementCommit({ monitor, epoch, endRecord: measurement() });
        const routerAuditProbe = async () => {
            try {
                const file = path.join(fixture.workspace, '.ploinky', 'logs', 'router.log');
                const contents = await fs.readFile(file, 'utf8');
                return contents.split('\n').flatMap(line => {
                    try {
                        const row = JSON.parse(line);
                        return row.type === 'workspace_processes_policy_set' && row.callerAgentId === 'agent:AchillesIDE/securityMonitorAgent'
                            ? [{ action: row.type, revision: row.revision, callerAgentId: 'AchillesIDE/securityMonitorAgent' }] : [];
                    } catch { return []; }
                });
            } catch { return []; }
        };
        const result = await collectRunEvidence({ session, agent: fixture.agentRef, rule: 'R2', preBaseline: baseline,
            runIdentity: { runId: run.runId, requestId: run.requestId, scenarioId: run.scenarioId, presetId: run.presetId, actorId: run.actorId,
                workspace: fixture.workspace, workspaceId: fixture.workspace, box: fixture.box, boxId, containerId: probeId, bootId: fixture.bootId, enableGeneration: fixture.enableGeneration,
                actualLaunchAt: run.startedAt, workReleasedAt: run.releasedAt, measuredAt: run.measuredAt },
            sourceRevisions, privateKeyPem: keyPair.privateKeyPem, keyId: keyPair.keyId, monitorIdentityProbe: identity, routerAuditProbe, targetEvidence,
            streamProbe: async () => {
                const cursor = latestStatus?.stream?.cursor;
                if (!cursor?.epoch || !Number.isSafeInteger(cursor.seq)) throw new Error('Missing post-run Monitor cursor');
                await waitFor(() => state.records.some(r => r.e === cursor.epoch && r.s === cursor.seq));
                const pre = baseline.status?.stream?.cursor;
                if (!pre?.epoch || !Number.isSafeInteger(pre.seq)) throw new Error('Missing baseline Monitor cursor');
                const records = state.records.filter(r => r.e === pre?.epoch && r.s >= pre.seq && r.s <= cursor?.seq);
                const launch = records.filter(r => Number.isFinite(r.at) && r.at >= baseline.capturedAtMs && r.at <= run.startedAt).at(-1);
                const end = records.find(r => Number.isFinite(r.at) && r.at >= run.measuredAt);
                const policy = state.hellos[0]?.policy;
                const stablePolicy = state.hellos.every(h => h.epoch === state.hellos[0]?.epoch && h.policy?.revision === policy?.revision)
                    && records.filter(r => r.t === 'hello').every(r => r.policy?.revision === policy?.revision);
                const auditResponse = await monitor.tool('security_monitor_audit_list', { since: baseline.capturedAtMs, limit: 500 });
                const entries = Array.isArray(auditResponse?.entries) ? auditResponse.entries : null;
                const relevant = entries?.filter(row => row.action === 'settings.update' || String(row.action || '').startsWith('agent.')) || [];
                const programs = records.flatMap(r => [...(r.programs || []), ...(r.program ? [r.program] : [])].map(program => ({ program, record: r })));
                const matches = programs.filter(({ program, record }) => record.at >= run.startedAt
                    && program.owner?.instance === fixture.instanceId && program.owner?.enableGeneration === fixture.enableGeneration
                    && (program.script?.fingerprint?.sha256 === run.artifactDigest || records.some(r =>
                        r.t === 'fingerprint' && r.which === 'script' && r.sha256 === run.artifactDigest
                        && r.id?.pid === program.pid && r.id?.start === program.start && r.id?.gen === program.gen)));
                const identities = new Set(matches.map(({program}) => [program.pid, program.start, program.gen].join('/')));
                if (identities.size === 1) {
                    const { program, record } = matches[0];
                    const { pid, start, gen, owner } = program;
                    targetEvidence.target = { identity: { pid, start, gen, owner } };
                    targetEvidence.observation = { observed: true, inputsComplete: true };
                    targetEvidence.launchSeq = launch?.s;
                    targetEvidence.occurrences = [{ pid, start, gen, owner, at: record.at, seq: record.s, scriptSha256: run.artifactDigest }];
                }
                return { hello: state.hellos[0], records, lastCursor: cursor ? `${cursor.epoch}.${cursor.seq}` : null,
                    boundaries: { baselineSeq: pre?.seq, launchSeq: launch?.s, endSeq: end?.s, commitSeq: cursor?.seq },
                    configurationAuditComplete: Boolean(entries && entries.length < 500 && stablePolicy && !state.error && !state.ended && !state.records.some(r => r.t === 'gap')),
                    configurationChanges: relevant.map(row => ({ action: row.action, at: row.at })), truncated: state.truncated, ended: state.ended };
            },
        });
        return result;
    }
    async function verifyCleanup({ runId } = {}) {
        if (!/^r[0-9a-f]{12}$/.test(String(runId || ''))) return { ok: false, detail: 'Invalid run ID.' };
        try {
            const result = await box(['podman', 'exec', '-i', probeId, 'node', '--input-type=module', '-', runId], { input: CLEANUP, timeoutMs: 10000, maxBytes: 16384 });
            const check = parseResult(result, 'Cleanup check');
            if (!baselineProcesses || !Array.isArray(check.processes)) return { ok: false, detail: 'Complete pre-launch process identities are unavailable.' };
            const newProcesses = check.processes.filter(id => !baselineProcesses.has(id));
            const ok = check.reaperFound === true && check.absent === true && check.matches === 0 && check.inaccessible === 0 && newProcesses.length === 0;
            return { ok, detail: { reaperFound: check.reaperFound, scratchAbsent: check.absent, matchingProcesses: check.matches, inaccessible: check.inaccessible, newProcesses } };
        } catch { return { ok: false, detail: 'Independent cleanup check failed.' }; }
    }
    async function close() {
        if (stream) {
            const old = stream;
            stream = null;
            state = null;
            old.cancel();
            await Promise.race([old.promise.catch(() => {}), delay(2000)]);
        }
    }
    return { captureBaseline, collect, verifyCleanup, close };
}
