---
title: DS004-detection-and-findings
summary: Defines the inventory stream contract, rules R1 to R10, the normal list and learning, the scanner, the AI second opinion and the finding shape.
---

# DS004 Detection And Findings

## Introduction

[Security Monitor](wiki.html#definition-security-monitor) turns Ploinky's [process inventory stream](wiki.html#definition-process-inventory-stream) into findings through fixed rules, a per-agent normal list, a YARA scanner and an optional AI second opinion.

## Core Content

### Stream

The stream client must request `GET /api/edge/workspace-processes?follow=1`, with `after=<epoch>.<sequence>` once it has a cursor, signed with the private Router assertion over the method, path, exact query and exact body bytes, and sent to `PLOINKY_INTERNAL_ROUTER_URL`. Before every connection, and after every change of the list, it must `POST` the action `policy` with a revision larger than any it sent before, the sorted and unique `off` list and the `scanPrivateHome` list, each of at most 512 qualified agent references. A shorter `off` list must never be sent in place of one that does not fit, and the client must refuse with `policy_too_large` instead. It must accept the three error body shapes of the Router and plain text.

Every record carries `t`, `e`, `s` and `at`. The record types are `hello`, `snapshot`, `started`, `exited`, `changed`, `fingerprint`, `usage` and `gap`. A program is identified by process id, start time and exec generation, and an event by epoch and sequence, never by process id and start time alone. The processor must treat an unknown program in a snapshot as new. It must commit the cursor with the findings it caused. A same-generation `changed` record with `what: executable` must make the processor evaluate the record rules again, and a complete snapshot must judge pending programs before it retires them. A `hello` lists every holder of the grant and the switch list in force, and the processor must raise a High finding `foreign-grant-holder` for a holder other than itself and `foreign-policy` for a list it did not send, and send its own list again when the Router echoes another list or none. A revision above 2^52 must never be adopted. The monitor must keep streaming under a foreign list, raise the High finding and show a `policy-not-applied` banner. Late fingerprint answers beyond 10,000 pending re-judgements must be counted, noted once in coverage and shown in a `late-answers-dropped` banner. A `hello` that says the deployment is unsupported must put the page in the unsupported state.

A program record carries its owner (kind agent, ploinky, pending or unknown, and for an agent the qualified reference, container, instance id, enable generation, image reference, image id, canary flag, whether any running agent can write its code, and the last Reinstall), whether it is nested, its origin (tree or exec), its name, a masked command line with raw length and argument count, signals, its executable and script, and the user id. It never carries environment variables, open files or network data. Masking happens in Ploinky, and the monitor must not try to unmask.

Usage records keep the five original tuple fields and can add an object with `v` equal to 1, a hashed boot ID, boot-relative milliseconds and process age in seconds. The optional policy list `diskMetrics` requests `io` for rates or cumulative writes and `openFiles` for allocated disk space. A rejection of that field by an older Router must trigger a new policy revision preserving all agent switches and private-home choices. Each disk observation carries its own status and, when measured, a boot-relative sample time and decimal byte counters. CPU and memory work with either tuple format. Runtime and disk alerts require the extended format.

### Fixed rules

The rules in `lib/rules.mjs` must be pure and must apply to every record, also during learning. A rule that an administrator listed as an exception for an agent must not fire for it.

| Rule | Trigger | Severity |
| --- | --- | --- |
| R1 | The executable was deleted while the program runs. | High |
| R2 | The executable lies in a world-writable directory or under `/tmp`, `/var/tmp` or `/dev/shm`. | High, and for a script Medium or Low in relaxed mode |
| R3 | A known miner or malware name, or a mining URI scheme among the signals. | High |
| R4 | A download tool or base64 decoding together with a pipe into a shell. | Medium |
| R5 | A never-seen program among Ploinky's own, or an owner that could not be determined. Decided by the normal list. | Medium |
| R6 | A program outside the normal list used at least 240 CPU seconds in the last 300 seconds. Can be switched off per agent. | High |
| R7 | A known name has a different executable path or fingerprint, or a system name appears outside a system directory. Only the verified system copy described below is exempt from the path comparison. | High |
| R8 | A YARA match on the executable or the script. | High |
| R9 | A fingerprint on the known-bad list. | High |
| R10 | A `/dev/tcp` redirection or a listener that executes a program. | High, Medium in relaxed mode |
| memory-executable | The program runs from a memory file. | High |
| cmdline-over-limit | The command line is longer than Ploinky reads. | Medium |
| arguments-rewritten | A program rewrote its own arguments more than ten times. | Medium |

### R7 comparisons

For each claimed name, R7 skips the alternate-path finding only when the observed file and one entry on that agent's [normal list](wiki.html#definition-normal-list) have the same valid, lowercase SHA-256, the same executable basename as the claim and canonical absolute paths under standard system directories. The learned path, fingerprint and script-free identity must belong to the same entry. The observed executable must be in the agent root with a directory confirmed to be non-world-writable. Deleted, memory-backed and withheld files, known-bad hashes, scripts and incomplete evidence cannot qualify.

An unverified comparison stays available for manual review. A late hash cannot close a finding. The exception leaves other claimed names, other rules, normal-list decisions and scanner requests unchanged. R7 records the reason codes and one earlier path or fingerprint per mismatched known name when the finding is created. The page uses that evidence to explain the original comparison even if the learned list changes later.

### Normal list and learning

The processor uses the executable and script facts published in a recovery snapshot to update the same process generation. A newly supplied fingerprint enters the same rule, baseline and scanner checks as a standalone fingerprint record. Each file can receive its answer independently. An unchanged observation of the same generation preserves the existing occurrence count.

The normal list must hold, for each agent, the programs seen with executable path and fingerprint, script path and fingerprint, first seen and last seen. A program's key is the fingerprint of its executable, else its path, with the fingerprint of its script, else its path, inside its agent. The script part must include the published script path for every script status, or a marker when the path is withheld. Outside a learning window the decision for a program not on the list is as follows.

| Situation | Decision |
| --- | --- |
| Same executable path as a known program, different fingerprint | Finding `program-changed`, Medium. |
| Never-seen program among Ploinky's own | Finding `ploinky-new-program`, Medium. |
| Owner could not be determined | Finding `unknown-owner`, Medium. |
| Known executable and a first-seen script on the code mount | No finding where no running agent can write that code. Otherwise Low `code-script-low`, and only a record in a relaxed agent. |
| A script that exited before it was read | The comparison uses the executable and the script path. The code-mount exception above applies only when the Router flagged the location as proven by path (`script.locationByPath` true); an unflagged location, `other` included, is never taken as the code mount. |
| Never-seen program in a relaxed agent, a nested container or an exec session | Recorded, no finding. |
| Never-seen program in a strict agent | Finding `new-program`, Medium. |
| Known only by path, and its fingerprint was never obtained | Judged again when the late fingerprint arrives, also inside a learning window: a program learned by its path while its fingerprint was awaited takes that fingerprint into the same entry and leaves no second entry. The first fingerprint of an entry learned by its path while the answer was only awaited is taken without a finding; a different fingerprint at the path of an entry that has one is `program-changed`. The fingerprint rules judge a late fingerprint against the normal list as it was before the answer changed it, as for a timely one, and a final unavailable answer that arrives late is recorded on such an entry like a timely one. If it was learned path-only because of a final Router reason (`too-large`, `budget`, `queue-full`), or a final unavailable answer arrives for a program matched only by path, `program-unverifiable`, Medium in a strict agent's own tree and a record elsewhere. |
| Image reference of the agent changed | One Medium finding `agent-image-changed`, and no learning window. |

An agent's first program must open a learning window of `learningWindowHours`, 24 by default. A later window of `relearnMinutes`, 60 by default, must open only for an administrator's Reinstall newer than the stored one, the same image reference with a different image id, an administrator's "learn again", or switching monitoring back on. A plain restart, a crash, a new instance id, a Reinstall run by an agent, and a changed image reference must never open one. Relaxed mode is the default for `AchillesIDE/roboWorkAgent` and `local-llms/local-llm`, and R6 is off by default for `local-llms/local-llm`. Hourly counters absorb known programs that restart constantly.

### Configurable process alerts

R6 applies only to programs outside the agent’s normal list. The six optional limits in [Configuration](configuration.html) also cover known programs and processes in learning and relaxed modes. The administrator can exclude each rule per agent. A finding identifies the metric, measured value, threshold, applicable duration, measurement completeness and process. A given agent, rule, boot, PID and kernel start time can produce only one finding. The exec generation guards sample correlation and is local to the sampler. For five-field legacy samples the stream epoch stands in for the boot ID.

CPU and disk I/O rates use differences between consecutive samples. Memory uses resident bytes. All three must meet or exceed the threshold for the selected duration. Gaps, missing or decreasing counters, configuration changes and intervals longer than 30 seconds reset the affected history. Runtime, cumulative writes and open file space alert on the first reading at or above the threshold. Disk counters include waited-for children, and cancelled writes are not subtracted. Only open regular files contribute allocated blocks, counted once per device and inode within the process. A partial sum can raise a finding only when that lower bound meets the threshold. No file names or contents are sent. The newest disk rates and cumulative writes may lag by 30 seconds and the open-file sum by 120 seconds. Unavailable data never counts as zero.

### Scanner

The scanner worker must never open the database. It asks the core for one job at a time, fetches the file with `POST` of the action `file` naming the program identity, the file kind and the fingerprint the stream reported, writes it to a scratch file while hashing it, and keeps or scans it only when the digest equals that fingerprint. Executables are limited to 256 MiB and scripts to 16 MiB. It must run `yr` with the compiled rules, one scan at a time, and cache a clean result by fingerprint and rule-set version for 30 days. A match is rule R8, and each matching rule's author and licence must travel with the finding so that it credits them. Without `yr` or rules the worker must report "scanner unavailable" and scan nothing. The supervisor starts the worker and the core registers its operations, and the published image carries `yr` and the filtered rule package, so the scanner is available on it. A failure must be counted per program identity and never per file. Every requester of a file must be tried in turn, and more than 64 requesters must go to an overflow job. A full queue, a busy timeout of 10 minutes from the first busy answer, a reload overflow and a job-ending error must write `scan-unavailable` records with the reason, never a finding, and must mark scan coverage degraded for 24 hours, shown as `scan-coverage-degraded`. Programs that missed the queue must be asked again, oldest first, up to 5,000. The queue must survive a core restart, and a cached result must be used only after a scanner heartbeat confirms the rule-set version. Scratch files must be written completely and their size checked against the verified byte count. An evidence delete must write the audit row `evidence.delete.intended` and the view expiry in one transaction before it removes files.

A script in a private data location is fingerprinted and not scanned unless an administrator enabled scanning of that agent's private home. The entries `scan-private-location`, `scan-refused` and `scan-unavailable` must be a Medium finding only for a program outside the normal list in a strict agent's own process tree, and a record otherwise. The executable or script tied to a stored finding must become an evidence copy as DS002 states. A finding that joins a scan after its lease was issued, or receives a cached clean result while waiting, must be linked to an existing copy or queued for a bounded copy-only fetch. Scanner requests made inside a rolled-back processor transaction must leave the pre-transaction queue and leases intact.

### AI second opinion

The opinion must follow DS001. A change of robot, coding agent or model clears queued requests and discards answers still in flight. The monitor never changes targets on failure. The core must queue new or escalated Low and Medium findings about program behavior outside the record path. It must skip unchanged repeats and High findings. A manual request for a High finding must answer `already_high` without a call. The queue holds 100 entries, and an overflow must be counted as `ai.dropped` and shown as a banner. A raise to High must show in the open-findings count like any High finding. A malformed answer, an exhausted budget, a timeout and an error must leave the finding unchanged and mark it unavailable with a reason.

Automatic review must exclude `scan-refused`, `scan-unavailable`, `scan-private-location` and `program-unverifiable` with reason `known-path-fingerprint-unavailable`. The core must check the stored rule and reason before queue admission and again before dispatch. Skipped findings consume no queue slots or calls, add nothing to `ai.dropped` and keep any existing opinion. A failed scan attached to an independent behavior finding must not suppress its review. A fingerprint obtained after an earlier final refusal (`known-path-unavailable-now-fingerprinted`) can indicate file replacement and remains eligible. Administrators may still request individual Low or Medium opinions under the same daily budget.

### Finding

A finding must have an id (a decimal integer), agent (a qualified reference, `ploinky` or `unknown`), rule, severity, status (`open`, `acknowledged`, `dismissed` or `false_positive`), title, count, first and last time, the program, its owner, an optional scan result, an optional AI opinion, notes and a stop record. Its dedupe key is the agent, the rule and the program key, or the entry's subject. The notable health rules are `foreign-grant-holder`, `foreign-policy`, `monitor-storage-nearly-full`, `too-many-programs` and `disabled-agent-running`. The security findings `foreign-grant-holder` (including a holder that disappears and returns), `foreign-policy` (one count per distinct revision), `disabled-agent-running` and `monitor-storage-nearly-full` (database and scanner evidence storage) must reopen a closed finding when they recur as a new event, and a repeat of a program rule must only update the count.

### File coverage blockers

A `gap` record with the reason `degraded` and a detail that starts with `file coverage blocked: ` says that the files of its scope (an agent reference or `all`) are not fingerprinted or scanned. The monitor must store it like any gap (13 months) and never raise a finding for it. A scope is blocked while its newest such gap is newer than the newest full snapshot (a snapshot record without a scope), and the Router repeats the gap right after every full snapshot while it lasts. `security_monitor_status_get` must answer `fileCoverage` with `blocked` and `blockers` (scope, detail without the prefix, and the time of the oldest uncleared gap), and one Medium banner `file-coverage-blocked` per blocker, in plain text, with generic advice to recreate the agent with `ploinky restart <agent>`.
