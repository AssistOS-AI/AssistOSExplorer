// A core on a temporary database, an administrator, a stream and a scanner, for the tests that follow a finding from its
// record to the tool answers.
import { pathToFileURL } from 'node:url';

import { actorForIpc } from '../lib/admin.mjs';
import * as baseline from '../lib/baseline.mjs';
import * as rules from '../lib/rules.mjs';
import { startCore } from '../server/core.mjs';
import { createClock, grant, sharedInvocationAuth, tempDir } from './helpers.mjs';
import { asItems, createStream, program } from './streamRecords.mjs';

const { authInfoFromInvocation } = await import(pathToFileURL(sharedInvocationAuth).href);
export const admin = actorForIpc(authInfoFromInvocation(grant({
    tool: 'security_monitor_finding_update', sub: 'user:sso:42', actor: { kind: 'user', id: 'user:sso:42', roles: ['admin'] }, usr: { id: 'sso:42', username: 'ana', roles: ['admin'] },
})));
const scanner = { kind: 'internal', name: 'scanner' };

export const AGENT = 'AchillesIDE/dpuAgent';
export const SHA = (letter) => letter.repeat(64);

// Inline code as Ploinky publishes it: its length and a digest whose key is random per Router process.
export const inline = (shell, digest, length = 40) => `${shell} -c <inline length=${length} keyed=${digest.repeat(32)}>`;

export async function openCore(t, options = {}) {
    const directory = await tempDir(t);
    const clock = createClock();
    const env = { SECURITY_MONITOR_DATA_ROOT: directory, PLOINKY_AGENT_ID: 'agent:AchillesIDE/securityMonitorAgent' };
    const start = () => startCore({ env, now: clock.now, rules, baseline, startStream: false, timers: false, ...options });
    const stream = createStream({ at: clock.now() });
    const w = {
        core: await start(), stream, clock, directory,
        feed(...records) { w.core.processor.processBatch(asItems(records)); clock.set(Math.max(clock.now(), stream.at)); },
        call: (op, args = {}) => w.core.dispatch({ op, args, actor: admin }),
        update: (id, action, extra = {}) => w.call('security_monitor_finding_update', { id, action, ...extra }),
        get: async (id) => (await w.call('security_monitor_finding_get', { id })).finding,
        of: (rule) => w.core.store.listFindings({ rule, limit: 500 }),
        openCounts: async () => (await w.call('security_monitor_status_get')).status.openFindings,
        reopens: () => w.core.store.listAudit({ action: 'finding.auto_reopen' }),
        async restart() { await w.core.stop(); w.core = await start(); },
        // The agent has learned its shell and its learning window is over.
        learned() {
            w.feed(stream.snapshot([program(5, { agent: AGENT, name: 'sh', exe: '/usr/bin/sh', fingerprint: SHA('5') })]));
            w.core.processor.agents.update(AGENT, { learningUntil: 0 });
        },
        // Runs every queued scan; `matches` gives the YARA matches of a fingerprint.
        async scan(matches = {}) {
            const next = () => w.core.dispatch({ op: 'scanner_next', args: { worker: 'w1', available: true, ruleSetVersion: 'rules-v1', yaraVersion: '1.25.0' }, actor: scanner });
            for (let reply = await next(), count = 0; reply.job && count < 50; reply = await next(), count += 1) {
                await w.core.dispatch({ op: 'scanner_report', args: { jobId: reply.job.jobId, outcome: 'scanned', rulesVersion: 'rules-v1', bytes: 10, matches: matches[reply.job.sha256] || [] }, actor: scanner });
            }
        },
    };
    t.after(() => w.core.stop());
    return w;
}
