// The scanner worker (plan 4.3 processing step 4): one process, one job at a time. It never opens the database; it asks the
// core over the IPC socket for the next job (the same call is its heartbeat and says whether it can scan), fetches the file
// from the Router and verifies it (lib/routerFiles.mjs), scans it (lib/yara.mjs) and reports the result.
//
//   scanner_next { worker, available, reason, ruleSetVersion, yaraVersion }  ->  { job }   (job is null when idle)
//   scanner_report { jobId, outcome: 'scanned' | 'fetch_failed' | 'scan_failed', ... }
//
// When `yr` or the rules are absent, the worker keeps reporting "unavailable" and fetches and scans nothing. It neither
// crashes nor loops fast: an idle or unavailable worker waits `pollMs` between calls.
//
// Files: a clean file is deleted from the scratch area right after its scan. A file that matched, or that is tied to a finding
// (`job.keep`), stays under its scratch name for the core to move into the evidence area; the worker removes whatever the core
// did not take as soon as the report is answered.
import crypto from 'node:crypto';
import path from 'node:path';

import { SHA256_PATTERN } from '../evidence.mjs';
import { SIZE_LIMITS } from '../routerFiles.mjs';

const defaultSleep = (ms, signal) => new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); }
    signal?.addEventListener('abort', done, { once: true });
});

export function createScannerWorker({
    ipc,
    routerFiles,
    yara,
    scratch,
    evidenceDir,
    log = () => {},
    sleep = defaultSleep,
    pollMs = 1000,
    errorBackoffMs = [1000, 2000, 5000, 10_000],
    workerId = crypto.randomBytes(6).toString('hex'),
} = {}) {
    let lastLogged = '';
    const noteOnce = (message) => {
        if (message === lastLogged) return;
        lastLogged = message;
        log(message);
    };

    async function runFetch(job, beat) {
        const which = job.which === 'script' ? 'script' : 'exe';
        const maxBytes = Math.min(Number.isSafeInteger(job.maxBytes) ? job.maxBytes : SIZE_LIMITS[which], SIZE_LIMITS[which]);
        let fetched = null;
        let last = null;
        // What happened to each program that was asked, in order: the core settles every one of them (a failure is a fact about
        // that program), and goes on with the programs that were not asked.
        const attempts = [];
        for (const id of Array.isArray(job.ids) ? job.ids : []) {
            const result = await routerFiles.fetchVerified({ id, which, sha256: job.sha256, scratch, maxBytes });
            if (result.ok) { fetched = result; break; }
            last = result;
            attempts.push({ id: { pid: id?.pid, start: id?.start, gen: id?.gen }, outcome: result.outcome, kind: result.kind, detail: result.detail ?? result.code ?? null });
            // Another program may still have the same file: a program that changed or exited says nothing about the next
            // one, a refusal for a location is the policy of one agent, and monitoring that was switched off for one agent
            // says nothing about another's program.
            if (result.kind === 'program' || result.kind === 'off' || result.outcome === 'restricted_location') continue;
            break;
        }
        if (!fetched) {
            return {
                jobId: job.jobId, outcome: 'fetch_failed',
                fetch: { outcome: last?.outcome ?? 'invalid_request', kind: last?.kind ?? 'error', detail: last?.detail ?? last?.code ?? 'no program to ask' },
                attempts,
            };
        }
        try {
            const scan = await yara.scanFile(fetched.path);
            if (!scan.ok) {
                await scratch.remove(fetched.name);
                return { jobId: job.jobId, outcome: 'scan_failed', reason: scan.reason, detail: scan.detail };
            }
            const matched = scan.matches.length > 0;
            const retain = job.keep === true || matched;
            const report = { jobId: job.jobId, outcome: 'scanned', rulesVersion: scan.ruleSetVersion ?? beat.ruleSetVersion, bytes: fetched.bytes, matches: scan.matches };
            if (retain) report.scratch = { name: fetched.name, bytes: fetched.bytes };
            else await scratch.remove(fetched.name);
            return report;
        } catch (error) {
            await scratch.remove(fetched.name);
            return { jobId: job.jobId, outcome: 'scan_failed', reason: 'worker_error', detail: String(error?.message || error).slice(0, 200) };
        }
    }

    // A copy that is already held is scanned in place.
    async function runEvidence(job, beat) {
        if (!SHA256_PATTERN.test(String(job.sha256))) return { jobId: job.jobId, outcome: 'scan_failed', reason: 'bad_job', detail: 'bad fingerprint' };
        const scan = await yara.scanFile(path.join(evidenceDir, job.sha256));
        if (!scan.ok) return { jobId: job.jobId, outcome: 'scan_failed', reason: scan.reason, detail: scan.detail };
        return { jobId: job.jobId, outcome: 'scanned', rulesVersion: scan.ruleSetVersion ?? beat.ruleSetVersion, matches: scan.matches };
    }

    // Asks for one job and runs it. Returns true when there was one.
    async function once() {
        const beat = await yara.check();
        const heartbeat = { worker: workerId, available: beat.available, reason: beat.reason, ruleSetVersion: beat.ruleSetVersion ?? null, yaraVersion: beat.yaraVersion ?? null };
        const reply = await ipc.call('scanner_next', heartbeat);
        const job = reply?.job;
        if (!job || !beat.available) return false;
        const report = job.kind === 'evidence' ? await runEvidence(job, beat) : await runFetch(job, beat);
        try {
            await ipc.call('scanner_report', report);
        } finally {
            // Whatever the core did not move into the evidence area is not needed any more.
            if (report.scratch?.name) await scratch.remove(report.scratch.name);
        }
        return true;
    }

    async function run({ signal } = {}) {
        await scratch.purge();
        let failures = 0;
        while (!signal?.aborted) {
            try {
                const worked = await once();
                failures = 0;
                noteOnce('');
                if (!worked) await sleep(pollMs, signal);
            } catch (error) {
                noteOnce(`scanner worker: ${error?.code || 'error'}: ${String(error?.message || error).slice(0, 200)}`);
                await sleep(errorBackoffMs[Math.min(failures, errorBackoffMs.length - 1)], signal);
                failures += 1;
            }
        }
    }

    return { run, once, runFetch, workerId };
}
