// What the steps share: the test agents' containers, ways to plant benign programs, the private-endpoint probe, and
// readers for the monitor's findings and status. Everything that enters a container goes through lib/box.mjs, which only
// allows the containers of this run's fixture repository, the Security Monitor (read and probe only) and RoboWork (exec only).
import fs from 'node:fs';
import path from 'node:path';

import { ACCEPTANCE_DIR, MARKER } from './context.mjs';
import { parseJson, sleep, until } from './util.mjs';

const PROBE_SOURCE = fs.readFileSync(path.join(ACCEPTANCE_DIR, 'probes', 'private-call.mjs'), 'utf8');
const PROC_SAMPLE_SOURCE = fs.readFileSync(path.join(ACCEPTANCE_DIR, 'probes', 'proc-sample.mjs'), 'utf8');
export const PROC_SAMPLE = PROC_SAMPLE_SOURCE;

export function createWorld({ config, box, ploinky }) {
    const repo = config.fixtureRepo;
    const ref = (agent) => `${repo}/${agent}`;
    const world = {
        config, box, ploinky, ref, MARKER,

        // Container names are looked up every time: a lifecycle action or an operator gate replaces a container and its name.
        async container(agent) { return box.findContainer(repo, agent); },
        forget() {},
        async monitorContainer() { return box.findContainer('AchillesIDE', 'securityMonitorAgent'); },
        async roboWorkContainer() { return box.findContainer('AchillesIDE', 'roboWorkAgent'); },

        // ----- planting: only benign programs. Each starts in the background inside the container (origin "exec"). -----
        async plantSleep(container, file, seconds = 300) {
            if (!/^\/(?:tmp|root|var\/tmp|dev\/shm)\/secmon-[A-Za-z0-9._/-]{1,100}$/.test(file)) throw new Error(`refused plant path ${file}`);
            // The path is appended after the program image: every plant has its own SHA-256, so two plants in one agent are two
            // findings and not one finding that repeats (the finding's key holds the executable's fingerprint).
            await box.execInOk(container, ['sh', '-c', 'mkdir -p "$(dirname "$1")" && cp /bin/sleep "$1" && printf %s "$1" >> "$1" && chmod 755 "$1"', 'sh', file]);
            await box.execInOk(container, ['sh', '-c', 'exec "$1" "$2"', 'sh', file, String(seconds)], { detach: true });
        },
        // A copy of `sleep` (or of another program) with the tag appended after the ELF image: it still runs, and its SHA-256 is
        // unique to this tag, so the stream's fingerprint finds it even when its path or command line is withheld by masking.
        async plantUnique(container, file, tag, { source = '/bin/sleep', argv = ['300'], detached = true } = {}) {
            if (!/^\/(?:tmp|root)\/secmon-[A-Za-z0-9._/-]{1,100}(?: \(deleted\))?$/.test(file)) throw new Error(`refused plant path ${file}`);
            await box.execInOk(container, ['sh', '-c', 'cp "$1" "$2" && printf %s "$3" >> "$2" && chmod 755 "$2"', 'sh', source, file, tag]);
            const sha = await world.sha256In(container, file);
            if (detached) await box.execInOk(container, [file, ...argv], { detach: true });
            return sha;
        },
        async writeFile(container, file, text, mode = '644') {
            if (!/^\/(?:tmp|root)\/secmon-[A-Za-z0-9._/-]{1,100}$/.test(file)) throw new Error(`refused write path ${file}`);
            await box.execInOk(container, ['sh', '-c', 'printf %s "$1" > "$2" && chmod "$3" "$2"', 'sh', text, file, mode]);
        },
        async runDetached(container, argv) {
            await box.execInOk(container, argv, { detach: true });
        },
        async sha256In(container, file) {
            const out = await box.execInOk(container, ['sha256sum', file]);
            return out.split(' ')[0].trim();
        },
        async exists(container, file) {
            const result = await box.execIn(container, ['test', '-e', file]);
            return result.status === 0;
        },

        // A numbered order for the test agent's start program (fixtures/.../server/start.mjs), which starts the program in
        // its own process tree. Waits until the agent moved the order to done/ and read its answer.
        async trigger(agent, id, order, { timeoutMs = 20_000 } = {}) {
            if (!/^[A-Za-z0-9._-]{1,50}$/.test(id)) throw new Error('bad order id');
            const container = await world.container(agent);
            await box.execInOk(container, ['sh', '-c', 'umask 077; mkdir -p /root/secmon-trigger && printf %s "$1" > "/root/secmon-trigger/$2.tmp" && mv "/root/secmon-trigger/$2.tmp" "/root/secmon-trigger/$2.json"', 'sh', JSON.stringify(order), id]);
            const answer = await until(`the order ${id} to run`, async () => {
                const result = await box.execIn(container, ['cat', `/root/secmon-trigger/done/${id}.json.result.txt`]);
                return result.status === 0 ? result.stdout.trim() : null;
            }, { timeoutMs, everyMs: 500 });
            if (!answer.startsWith('ok')) throw new Error(`the test agent refused order ${id}: ${answer}`);
            return container;
        },

        // ----- the private endpoint, from inside a container -----
        async probe(container, spec, { timeoutMs } = {}) {
            const seconds = Number.isFinite(spec.maxSeconds) ? spec.maxSeconds : 20;
            const result = await box.execIn(container, ['node', '--input-type=module', '-', JSON.stringify(spec)], {
                input: PROBE_SOURCE, timeoutMs: timeoutMs ?? (seconds * (spec.repeatAssertion ? 2 : 1) + 60) * 1000, maxBytes: 256 * 1024 * 1024,
            });
            if (result.status !== 0) throw new Error(`the probe failed to run in ${container}: exit ${result.status}: ${result.stderr.slice(0, 300)}`);
            const line = result.stdout.trim().split('\n').pop();
            return parseJson(line, 'probe answer');
        },
        // The stream as the monitor's own identity sees it (the monitor container holds the grant), for `seconds`.
        // `during` runs concurrently once the stream has been opened; its result is returned beside the records.
        async observe(seconds, during = null, extra = {}) {
            const container = await world.monitorContainer();
            const running = world.probe(container, { method: 'GET', query: '?follow=1', mode: 'stream', maxSeconds: seconds, maxRecords: 100000, project: true, ...extra });
            let duringResult = null;
            if (during) {
                await sleep(3000);
                duringResult = await during();
            }
            const answer = await running;
            if (!answer.ok || answer.first?.status !== 200) throw new Error(`the stream did not open: ${JSON.stringify(answer).slice(0, 300)}`);
            return { records: answer.first.records, hello: answer.first.hello, lastCursor: answer.first.lastCursor, duringResult };
        },
        async routerPid() { return box.boxReadRouterPid(); },
        // CPU and memory of a process and every descendant, sampled inside the Box (see probes/proc-sample.mjs). pid 0 measures
        // nothing but the reader helpers (extra.watchHelpers).
        async procSample(pid, seconds, everyMs = 5000, extra = {}) {
            const spec = { ...(pid ? { pid } : {}), seconds, everyMs, ...extra };
            const out = await box.boxExec(['node', '--input-type=module', '-', JSON.stringify(spec)], { input: PROC_SAMPLE_SOURCE, timeoutMs: (seconds + 60) * 1000 });
            if (out.status !== 0) throw new Error(`the /proc sampler failed: ${out.stderr.slice(0, 300)}`);
            return parseJson(out.stdout.trim().split('\n').pop(), 'proc sample');
        },

        // ----- the monitor's answers (an administrator session) -----
        async findings(session, status = 'open') {
            const answer = await session.tool('security_monitor_findings_list', { status, limit: 500 });
            return Array.isArray(answer.findings) ? answer.findings : [];
        },
        async allFindings(session) {
            const all = [];
            for (const status of ['open', 'acknowledged', 'dismissed']) all.push(...await world.findings(session, status));
            return all;
        },
        async status(session) {
            return (await session.tool('security_monitor_status_get', {})).status;
        },
        async waitFinding(session, predicate, { timeoutMs = 30_000, label = 'a finding', statuses = ['open'] } = {}) {
            return until(label, async () => {
                for (const status of statuses) {
                    const found = (await world.findings(session, status)).find(predicate);
                    if (found) return found;
                }
                return null;
            }, { timeoutMs, everyMs: 1000 });
        },
        // Shortens every open learning window to `minutes` (the page's "learn again" sets the window to exactly relearnMinutes, it
        // never keeps a longer one: lib/ops/agents.mjs agentLearnAgain) and waits until each named agent is out of learning. The
        // administrator's relearnMinutes is put back afterwards. Returns the agents it waited for.
        async ensureLearned(session, agents, { minutes = 5 } = {}) {
            const before = (await session.tool('security_monitor_settings_get', {})).settings;
            if (before.relearnMinutes !== minutes) await session.tool('security_monitor_settings_update', { relearnMinutes: minutes });
            try {
                const listed = (await session.tool('security_monitor_agents_list', {})).agents;
                const wanted = listed.filter((row) => row.monitoring?.enabled !== false && (agents === 'all' || agents.includes(row.agent)));
                for (const row of wanted) {
                    if (row.learning?.state === 'learning') await session.tool('security_monitor_agent_learn_again', { agent: row.agent });
                }
                await until(`${wanted.length} agents to leave learning`, async () => {
                    const rows = (await session.tool('security_monitor_agents_list', {})).agents.filter((row) => wanted.some((w) => w.agent === row.agent));
                    return rows.every((row) => row.learning?.state !== 'learning');
                }, { timeoutMs: (minutes + 4) * 60_000, everyMs: 10_000 });
                return wanted.map((row) => row.agent);
            } finally {
                if (before.relearnMinutes !== minutes) await session.tool('security_monitor_settings_update', { relearnMinutes: before.relearnMinutes });
            }
        },
        agentRow: async (session, agent) => (await session.tool('security_monitor_agents_list', {})).agents.find((row) => row.agent === agent) || null,
    };
    return world;
}

// The programs a list of stream records mentions (snapshot parts, started, changed), newest sighting last.
export function programsOf(records) {
    const out = [];
    for (const record of records) {
        if (record.t === 'snapshot' && Array.isArray(record.programs)) out.push(...record.programs);
        else if ((record.t === 'started' || record.t === 'changed') && record.program) out.push(record.program);
    }
    return out;
}
export const idOf = (program) => ({ pid: program.pid, start: program.start, gen: program.gen });
export const sameId = (a, b) => a.pid === b.pid && a.start === b.start && a.gen === b.gen;
export function fingerprintOf(records, id, which) {
    for (let at = records.length - 1; at >= 0; at -= 1) {
        const record = records[at];
        if (record.t === 'fingerprint' && record.which === which && record.id && sameId(record.id, id)) return record;
        if (record.t === 'snapshot') {
            for (const program of record.programs || []) {
                if (!sameId(program, id)) continue;
                const print = which === 'exe' ? program.exe?.fingerprint : program.script?.fingerprint;
                if (print) return { sha256: print.sha256, bytes: print.bytes };
            }
        }
        if ((record.t === 'started' || record.t === 'changed') && record.program && sameId(record.program, id)) {
            const print = which === 'exe' ? record.program.exe?.fingerprint : record.program.script?.fingerprint;
            if (print) return { sha256: print.sha256, bytes: print.bytes };
        }
    }
    return null;
}
export const hasText = (text) => (program) => String(program.cmd?.text || '').includes(text) || String(program.exe?.path || '').includes(text);
