---
title: DS002-runtime-limits-and-recovery
summary: Defines packaging, two-credential IPC, admission gates, hardware and scratch quotas, launch ownership, reaper cleanup, and startup reconciliation.
---

# DS002 Runtime Limits And Recovery

## Introduction

[Security Probe](wiki.html#definition-security-probe) isolates worker launching, resource limits, and crash recovery under an explicit supervisor, single database owner, and dedicated launch owner so failed or canceled runs never leave untracked processes or unverified directories.

## Core Content

### Packaging and IPC Credentials

`manifest.json` declares `node /code/server/supervisor.mjs`, uses an immutable pinned unprivileged Node `24.20.0` image, sets `SECURITY_PROBE_WORKSPACE_MODE=read-only-shared` across `default`, `dev`, `qa`, and `prod`, and declares hardware limits (`1536m` memory, `2` CPUs, `512` PIDs) only in the opt-in `disposable-limited` profile.

`server/supervisor.mjs` creates an owner-only `0o700` runtime directory and two distinct random per-generation credentials. `server/runner.mjs` receives both credentials, tool wrappers receive only the administrator credential (plus the private supervisor drain channel for `security_probe_stop_all`), and `server/reaper.mjs` receives only the lifecycle credential. Secrets are compared in constant time, and caller class is derived strictly from the matched credential.

### Hardware Limits and Independent Quotas

Before every live worker launch, the driver and reaper verify leaf cgroup v2 `cpu.max`, `memory.max`, `pids.max`, current usage, and headroom, failing closed on missing, malformed, unlimited, or mismatched values. Provisional workload ceilings are 2 allocated CPUs, 512 MiB worker RSS, 128 child processes including threads, and 600 s hard timeout.

Independent fixture-enforced storage caps restrict scratch roots to 192 MiB under `/root/secprobe/runs` and 192 MiB under `/tmp/secprobe/runs` (384 MiB maximum total) plus a separate 64 MiB volume for the probe SQLite database, WAL, leases, and journals. Evidence summaries are capped at 256 KiB and completed runs at 100 entries while preserving unresolved recovery records.

### Single Launch Owner and Reconciliation

| Stage | Owner Responsibility |
| --- | --- |
| Reserve | `server/runner.mjs` persists admission and audit before notifying `server/reaper.mjs` |
| Register | `server/reaper.mjs` records `spawning`, creates exclusive `/root/secprobe/runs/<id>` and `/tmp/secprobe/runs/<id>` directories, and starts a fixed trusted worker waiting on an inherited pipe |
| Release | Supervisor serializes work-release with Stop, rechecks grant expiration and deadlines, and sends the single-use release signal |
| Measure and reap | Owner samples final counters while alive, enforces monotonic deadlines, kills remaining descendants, and deletes both run directories |
| Startup reconcile | Supervisor blocks ordinary launches on startup until nonterminal leases and setup journals reconcile with the external driver |

### Control verification and shutdown

The runner and launch owner compare the exact configured `SECURITY_PROBE_CGROUP_LEAF` and finite container envelope at admission and release. The owner repeats control checks while active, monitors workload memory and thread usage and captures final counters before exit. A missing or malformed required quota receipt blocks work. A driver must independently verify real quota enforcement.

Each worker has its own process group. Its registration gate stays closed until authorization and ownership are confirmed. The supervisor checks runner responsiveness through the lifecycle socket. Worker loss, control failure or a missed watchdog response closes the affected work. Directory acquisition is recorded incrementally. Failure to persist a finishing record cannot suppress termination. Uncertain ownership or storage keeps recovery pending.
