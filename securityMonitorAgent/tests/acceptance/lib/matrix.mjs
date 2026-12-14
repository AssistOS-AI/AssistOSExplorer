// The check-to-step matrix: every section 7 ID of the plan, its phase brackets, the step (or browser test) that runs it, what that
// step asserts, and the flags that say what cannot be done unattended. CHECK-MATRIX.md is rendered from this file by
// lib/render-matrix.mjs, and lib/matrix-selftest.mjs compares the IDs and the registry with it, so the two cannot drift.
//
// Flags:
//   QA-only        the plan marks the check QA only; this driver never targets QA (see QA-phase10.md)
//   deferred       not run by the owner's decision (2026-12-11, e-mail alerts); recorded as DEFERRED, never a pass
//   deferred:part  a part of the check is deferred (named in the text)
//   reserved       a part is reserved for the owner: it needs something this run must not do or does not have (named in the text)
//   gate           an operator gate: the run stops and waits for the owner's action on something it did not create
//   heavy          needs SECMON_ALLOW_HEAVY=1 and a disk or memory precheck
//   reduced        the live run is smaller than the plan's; the full size is covered elsewhere (named)
//   scanner        the [4] parts need the YARA scanner image in the monitor's manifest; without it they are NOT_RUN
//   browser        runs in tests/smoke/specs/99-security-monitor-admin.spec.mjs
//   fuse           the plan's /dev/fuse stall fixture (reserved, opt-in step written, never run here)
//   out-of-scope   removed from acceptance by the owner (2026-12-11: the agent canary branch is parked indefinitely); not in `all`,
//                  never run, retried or waited for, and never a pass
export const MATRIX = [
    { id: 'A1', step: 'A1', parts: ['[1] live', '[3] live', '[5] data'], flags: [], asserts: 'a sleep copy under /tmp is reported with its path, dirWorldWritable and a fingerprint equal to sha256sum in the container; a High R2 finding within 10 s of the first sighting; the status counts it (openFindings.high equals the open High findings of the list, which is what the account-menu indicator shows)' },
    { id: 'A2', step: 'A2', parts: ['[1] live', '[4] live'], flags: ['scanner'], asserts: 'the marker script is eligible and its fingerprint equals the file; the bytes handed over hash to it; a High R8 finding within 30 s and an evidence copy whose SHA-256 equals the file' },
    { id: 'A3', step: 'A3', parts: ['[3] live'], flags: ['reduced:optional'], asserts: 'after the learning window ends, 30 minutes with zero new or repeated findings, and the last record never older than 15 s with the stream connected at every 5 s sample' },
    { id: 'A4', step: 'A4', parts: ['[1] live', '[3] live', '[5] data', '[7b] deferred'], flags: ['deferred:part'], asserts: 'while off: no program, fingerprint or snapshot entry for the agent, only the gap, a file request refused (404 or 409); nothing stored and no finding; the agent row shows off with the admin name; after on a gap covers the interval, nothing of it is replayed, and a new plant alerts again (a finding). The [7b] part, the daily summary listing the off agent, is DEFERRED' },
    { id: 'A5', step: 'A5', parts: ['[1] live over HTTP', '[3] live'], flags: ['gate:none'], asserts: '403 for stream and file without the grant (from a fixture container); 200 with it from the monitor container, 401 on the replayed assertion; after the agent\'s own manifest names the grant, the Marketplace restart_agent is refused with 409 edge_targeted_publication_refused (process inventory access), the container is unchanged and the stream is still 403; a second holder raises a High foreign-grant-holder finding and a foreign switch list a High foreign-policy finding' },
    { id: 'A6', step: 'A6', parts: ['[1] live', '[3] live', '[6] reserved', '[7b] deferred'], flags: ['reserved', 'deferred:part'], asserts: 'canaries in eight masking forms plus an environment variable appear in no stream record (first snapshot, later records, replay after reconnect) and no stored finding; the e-mail payload part is DEFERRED; the model input cannot be read live (reserved)' },
    { id: 'A7', step: 'A7', parts: ['[1] live', '[3] live'], flags: ['scanner'], asserts: 'five links to a Box file outside the agent root are refused, no byte or fingerprint of the outside file anywhere; each raises a Medium scan-refused finding when started from the strict agent\'s own start program' },
    { id: 'A8', step: 'A8', parts: ['[1] live', '[4] live'], flags: ['scanner'], asserts: 'a 2 s program has a started and an exited record with epoch and sequence, and its executable fingerprint arrives after the exit; its finding carries a scan result for that SHA-256' },
    { id: 'A9', step: 'A9', parts: ['[1b] live over HTTP', '[5] browser'], flags: ['browser'], spec: true, asserts: 'HTTP: non-admin gets 403 on the Marketplace call (bogus expected ids) and on the tools; values of an earlier instance give 409 stale_target and the running instance keeps running; matching values disable the agent. Browser: audit order, stale message, no buttons for protected rows; the account-menu entry shows the High count ("N High", at most one refresh a minute) for an administrator and no entry or count for a non-administrator; alerts are in the UI (e-mail deferred)' },
    { id: 'A10a', step: 'A10a', parts: ['[7a] deferred', '[7b] deferred'], flags: ['deferred'], asserts: 'DEFERRED (owner, 2026-12-11): the agent has no e-mail path. Not run; never reported as passed' },
    { id: 'A10b', step: 'A10b', parts: ['[10] QA, deferred'], flags: ['QA-only', 'deferred'], asserts: 'DEFERRED (owner, 2026-12-11) and QA only: not run here (QA-phase10.md)' },
    { id: 'A11', step: 'A11', parts: ['[6] partly reserved'], flags: ['reserved'], asserts: 'no model: status says off, an opinion request makes no call, no finding carries an opinion; the stub-model half is reserved (no stub model behind the gateway)' },
    { id: 'A12', step: 'A12', parts: ['[1] live on the Router'], flags: ['gate', 'heavy', 'reduced:optional'], asserts: 'details arrive for 90% of programs first; Router plus every child minus an idle baseline (monitor off, operator gate) below 2% of one core for 10 min, then again with about 1,000 processes (the plan target stays 2%; the Phase 1 figure was 3.31%)' },
    { id: 'A13', step: 'A13', parts: ['[3] live', '[4] live'], flags: [], asserts: 'a never-seen quick tool run from a script in relaxed RoboWork raises no finding; a sleep copy under /tmp there still raises R2' },
    { id: 'A14', step: 'A14', parts: ['[3] reduced live', '[3] full by test'], flags: ['reduced'], asserts: 'two sleep 0.1 loops for 10 minutes grow the database by less than 5 MiB and raise nothing; the 170,000-pair recording is the integration test run by A20' },
    { id: 'A15', step: 'A15', parts: ['[3] live'], flags: [], asserts: 'an ordinary operator command in the Box raises no High finding and at most one Medium entry, and the open High count does not rise' },
    { id: 'A16', step: 'A16', parts: ['[1] live', '[3] live'], flags: [], asserts: 'Marketplace restart, disable and enable of fixture agents: no program has owner unknown, first sightings of new containers are attributed to their agent, zero new High findings and no rise of the open High count' },
    { id: 'A17', step: 'A17', parts: ['[3] live'], flags: [], asserts: 'strict: a Medium new-program finding for a program the agent\'s own start program launches; relaxed: recorded, no finding (the alert is the page entry; e-mail is deferred)' },
    { id: 'A18', step: 'A18', parts: ['[1] live', '[3] live'], flags: ['gate'], asserts: 'image ref and id in the stream; plain restart opens no window; admin Reinstall opens a window of relearnMinutes with reason admin-reinstall; learn again opens one and is audited; a code change raises program-changed with no window; manifest edit, image replaced under the same reference and the agent\'s own Reinstall are operator gates' },
    { id: 'A19', step: 'A19', parts: ['[7b] deferred'], flags: ['deferred'], asserts: 'DEFERRED (owner, 2026-12-11): there is no daily summary. Not run; never reported as passed' },
    { id: 'A20', step: 'A20', parts: ['[3] unit tests'], flags: [], asserts: 'rules, baseline and integration unit tests of the agent pass with no skip (R1 to R10, one record that raises and one near-miss each)' },
    { id: 'A21', step: 'A21', parts: ['[1] live', '[4] live'], flags: ['scanner'], asserts: 'a script reached through an in-agent link: fingerprint and handed-over bytes equal the linked file; R8 raised' },
    { id: 'A22', step: 'A22', parts: ['[1] live', '[3] live'], flags: [], asserts: 'a script rewritten in place with the same size and mtime has a new fingerprint and raises program-changed (version 1 must have been on the normal list: step P1)' },
    { id: 'A23', step: 'A23', parts: ['[1] live', '[3] live', 'stall by [fuse]'], flags: ['fuse'], asserts: 'fifo, /proc environ and environ-link scripts are refused within 10 s, no byte handed over, no environment canary in the stream, usage records keep coming; a scan-refused entry for each. The stalled FUSE read is reserved' },
    { id: 'A24', step: 'A24', parts: ['[1] live'], flags: ['heavy'], asserts: 'sixty 200 MiB sparse programs in a minute: budget or queue-full fingerprint answers and a degraded gap; another agent\'s fingerprint still arrives' },
    { id: 'A25', step: 'A25', parts: ['[10] QA, deferred'], flags: ['QA-only', 'deferred'], asserts: 'DEFERRED (owner, 2026-12-11) and QA only: not run here (QA-phase10.md)' },
    { id: 'A26', step: 'A9browser', parts: ['[5] browser'], flags: ['browser'], spec: true, asserts: 'a finding whose name and command line hold HTML and script text shows as plain text, nothing runs (real flow, which the masking withholds, and an injected answer)' },
    { id: 'A27', step: 'A27', parts: ['[1] live', '[3] live', '[4] live'], flags: ['scanner'], asserts: 'exec swap: changed record with the next generation and two fingerprints, deleted flag set, a look-alike name is not deleted; retitling program keeps its generation, at most one changed record per minute, exe still handed over, Medium arguments-rewritten; a High R1' },
    { id: 'A28', step: 'A28', parts: ['[1] live', '[4] live'], flags: ['scanner'], asserts: 'eligible script handed over; private-home script fingerprinted and refused (403 restricted_location); unreadable link refused; in-place rewrite 409 version_changed; rename-replace never other bytes; Medium entries from the strict agent\'s own tree, none from exec; private-home scanning on gives R8' },
    { id: 'A29', step: 'A29', parts: ['[1] live', '[3] live'], flags: ['gate'], asserts: 'case 1: contiguous sequence numbers after a 20 s disconnect, each planted start replayed once; case 2 (operator gate: every subscriber away two minutes): a gap of the real length then a snapshot; case 3: the stream ends when another agent is enabled and resumes with no gap; no duplicate findings' },
    { id: 'A30', step: 'A30', parts: ['[1] live', '[4] live'], flags: ['heavy', 'scanner', 'reserved'], asserts: '500 new programs: at most two reader children at once, queue-full answers and a degraded gap; six 200 MiB executables fill the 1 GiB evidence limit: evidence-not-kept finding, storage health finding, findings still written. Filling and trimming the 512 MiB database is NOT_RUN (no override exists)' },
    { id: 'A31', step: 'A31', parts: ['[3] unit tests', 'live'], flags: ['reserved'], asserts: 'dispatcher tests pass; an administrator session is accepted and an ordinary user refused; the user-named-admin and guest-with-admin accounts are reserved' },
    { id: 'A32', step: 'A32', parts: ['[7a] deferred', '[7b] deferred'], flags: ['deferred'], asserts: 'DEFERRED (owner, 2026-12-11): the agent has no e-mail path. Not run; never reported as passed' },
    { id: 'A33', step: 'A33', parts: ['[1] live', '[3] live'], flags: [], asserts: 'stratum scheme, /dev/tcp redirect, and base64-decode-into-shell appear in the signals, and the oversized argument is replaced by `<argument length=N>` with `rawLength > 4096` (the Router leaves `truncated` false); R3, R10 and R4 are raised' },
    { id: 'A34', step: 'A34', parts: ['[3] live', '[4] live'], flags: ['reserved', 'scanner'], asserts: 'first calls of a 200 ms and a 5 s tool on the code mount: no new-program finding where no running agent can write the code, otherwise one Low entry each; the 5 s script is scanned; the local-llm CPU stand-in is reserved' },
    { id: 'A35', step: 'A35', parts: ['[3] live'], flags: [], asserts: 'a sleep copy named mysql in relaxed RoboWork and a copied node from a non-system path in a strict agent each raise a High R7' },
    { id: 'A36', step: 'A36', parts: ['[6] live'], flags: ['gate'], asserts: 'with SECMON_AI_MODEL set and the gateway started after the monitor: the model appears without restarting the monitor, is stored provider-qualified, and a call with it succeeds' },
    { id: 'A37', step: 'A37', parts: ['[2a] cib repo', '[4] live'], flags: ['scanner'], asserts: 'the monitor container runs the Security Monitor image as 1000:1000, yr --version works, the database is in the private home and the scanner is ok with a rule-set version' },
    { id: 'A38', step: 'A38', parts: ['[1] live on the Router', '[4] live'], flags: ['heavy', 'scanner'], asserts: 'a 200 MiB executable streams with Router growth below 64 MiB and the digest of the file; the monitor tree grows by less than 64 MiB, the scan result is for that digest and the scratch area is empty' },
    { id: 'A39', step: 'A39', parts: ['[1] out of scope'], flags: ['out-of-scope'], asserts: 'OUT OF SCOPE (owner, 2026-12-11): agent canary rollouts are parked indefinitely, so nothing is asserted. The plan\'s check was: a canary container\'s programs are attributed to the agent and marked canary, pasta is owner ploinky, nothing is unknown' },
];

export const MATRIX_IDS = MATRIX.map((entry) => entry.id);

// The order of `all`: preparation first, quiet checks before noisy ones, heavy checks last.
export const ORDER = [
    'P0', 'P1', 'P2', 'A3',
    'A1', 'A2', 'A8', 'A21', 'A33', 'A6', 'A27', 'A22', 'A7', 'A23', 'A28', 'A17', 'A34', 'A35', 'A13', 'A15',
    'A4', 'A9', 'A16', 'A18', 'A11', 'A31', 'A5', 'A29', 'B0',
    'A14', 'A20', 'A37', 'A24', 'A30', 'A38', 'A12', 'A36',
    // Deferred by the owner on 2026-12-11 (e-mail alerts): each only records DEFERRED.
    'A10a', 'A19', 'A32', 'A10b', 'A25', 'A26',
    // Out of scope by the owner on 2026-12-11 (agent canary parked indefinitely): A39 is not run at all.
];

// Steps the owner removed from acceptance. They stay in the matrix (the plan still names them) and in the registry, but never in ORDER.
export const OUT_OF_SCOPE = MATRIX.filter((entry) => entry.flags.includes('out-of-scope')).map((entry) => entry.id);
