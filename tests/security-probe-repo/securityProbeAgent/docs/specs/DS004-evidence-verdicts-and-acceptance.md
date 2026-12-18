---
title: DS004-evidence-verdicts-and-acceptance
summary: Defines baseline completeness, stream continuity, occurrence attribution, verdict semantics, setup journal ownership, A5 status, and T1 to T6 gates.
---

# DS004 Evidence Verdicts And Acceptance

## Introduction

[Security Probe](wiki.html#definition-security-probe) decides only what verified evidence supports, keeping launch, observation, evaluation, verdict, and cleanup distinct and blocking live claims whenever completeness, continuity, or setup exclusivity cannot be proved.

## Core Content

### Baseline Completeness and Stream Continuity

For each live check, `lib/verifier.mjs` requires a single bounded `security_monitor_findings_list` query (`status: "all"`) returning fewer than 500 rows with consistent IDs and counts, plus a bounded programs read where `total === programs.length` when seed completeness matters. A full 500-row page, moving boundary row, missing prior ID, or stream gap renders the check `INCONCLUSIVE`.

Stream continuity requires contiguous epoch and sequence numbers, unchanged Monitor process identity, and zero unexpected configuration edits across the pre-launch baseline, actual worker release, and post-run settlement window.

### Occurrence Attribution and Verdicts

Fresh artifacts require absence of the key in the complete baseline, a new finding ID with `firstAt` at or after the actual worker launch, and matching owner instance, enable generation, and artifact SHA-256 (including script SHA-256 for script scenarios). Shared or reused keys require independent per-occurrence linkage excluding concurrent contributors.

| Verdict | Meaning |
| --- | --- |
| `NOT_RUN` | Prerequisite failed before execution, including disabled rule, absent guard, or unsupported live scenario |
| `ERROR` | Worker failed to launch, crashed, or failed its workload contract, or infrastructure failed |
| `CANCELLED` | Stop or cancellation interrupted the request while preserving partial evidence and drain status |
| `INCONCLUSIVE` | Evidence was missing, untrusted, incomplete, or ambiguous after an attempt |
| `DETECTED` or `MISSED` | Expected positive finding was attributed, or a completed eligible check lacked that finding |
| `CONTROL_CONFIRMED` or `UNEXPECTED_FINDING` | Completed control produced its expected result, or an attributable finding contradicted a quiet expectation |

### Setup Journal Ownership and Pending A5

Interactive probe pages never write Monitor settings, exceptions, or normal lists. Any temporary setup change runs exclusively under the external fixture driver using two-copy durable journals (`security_probe_journal_begin` and `security_probe_journal_mark`), confirming `firstSeenAt` before `agent_learn_again` and comparing normalized `off`, `scanPrivateHome`, and `diskMetrics` lists against Router hello echoes.

A5 (`foreign-grant-holder` and `foreign-policy`) remains pending and synthetic until a separately reviewed disposable fixture preserves all three effective policy lists, enforces the off-agent guard, and verifies full recovery on every failure path.

### Delivery Gates T1 to T6

| Gate | Scope |
| --- | --- |
| T1 | Offline verifier, catalog, masking, moving 501-row page, and ambiguous attribution |
| T2 | Rule, scanner, resource, behavior, and opinion integration with isolated stores |
| T3 | Administrator identity, two-credential IPC, shared-mode blocking, and grant verification |
| T4 | Hardware limit admission, scratch quotas, launch owner races, and reaper cleanup |
| T5 | Setup journal recovery, WebSkel UI controls, quiet 401 handling, XSS safety, and exports |
| T6 | Guarded local Box acceptance after independent review and explicit authorization |

### Final evidence and recovery

The collector must establish continuous coverage through workload measurement and the committed Monitor cursor. Bind the signed baseline digest, launch, release and measurement times to the runner record. Browser snapshots are diagnostic. Require explicit evidence for quiet verdicts, including eligibility and completion of the named check. Verify the current scanner rules, expected marker and cache application separately from file retention. A shared key requires the current occurrence, exact owner and independently observed committed change.

An exclusive operator may request a single seed only after verifying the temporary setting. Bind it to the journal ID, generation and initiating actor. The seed must finish and clean up before restoration, or be proven never admitted. The driver persists a pending transition until the runner acknowledges it. Reconcile lost acknowledgments idempotently and require verified readback of the original setting. Generic lease and stop reconciliation cannot settle a setup journal.
