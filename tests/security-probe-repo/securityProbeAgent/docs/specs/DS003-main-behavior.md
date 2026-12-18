---
title: DS003-main-behavior
summary: Defines the core probe behaviors covering catalog requests, signed admission, bounded execution, stop-all cancellation, and administrator UI diagnostics.
---

# DS003 Main Behavior

## Introduction

[Security Probe](wiki.html#definition-security-probe) coordinates four main behaviors: catalog-driven request reservation, driver-signed admission and evaluation, safe worker cancellation via Stop all, and read-only administrator visibility on `#security-probe-page`.

## Core Content

### Main Behavior Components

| Behavior | Governing Boundary |
| --- | --- |
| Catalog and slot reservation | `security_probe_run_start` and `security_probe_suite_start` allocate idempotent slots and challenges without spawning workers |
| Signed admission and evaluation | Only the external driver holding the private Ed25519 key outside the workspace and browser may admit runs or submit trusted evidence |
| Bounded stop and drain | `security_probe_stop_all` cancels probe workloads only, audits emergency supervisor drains, and separates cancellation accepted from cleanup verified |
| Administrator WebSkel UI | `#security-probe-page` reads status, catalog, history, and Monitor diagnostics quietly while visible and never modifies Monitor settings |

### Request, Admit, Measure, and Resume

When an administrator selects a live-eligible scenario in `disposable-test` mode, `security_probe_run_start` records the `requestId`, `scenarioId`, `presetId`, expected template SHA-256, and fresh challenge, returning immediately. Repeated identical requests return the existing `runId`, while payload changes under an existing `requestId` are rejected.

The external driver inspects the pending request, verifies fixture controls and baselines, and submits a signed single-use grant via `security_probe_run_admit`. If no grant arrives before the 30 s admission deadline, the run transitions to `NOT_RUN`. During measurement and the 120 s post-measurement evidence window, the driver supplies signed heartbeats (`5` s cadence, `15` s loss deadline). On browser reload, `#security-probe-page` resumes from `security_probe_history` by `runId` or `requestId` and never calls `security_probe_run_start` again.

### Administrator UI and Quiet Direct Reads

The Explorer account-menu button (`security-probe-button`) remains strictly idle with zero timers and zero tool calls, hiding for non-admin or guest users. On `#security-probe-page`, periodic reads invoke `window.webSkel.appServices.getClient` directly for `securityProbeAgent` and `securityMonitorAgent`, pause when `document.visibilityState` is `hidden`, abort stale requests via `AbortController` on navigation or unload, and display a local session-expired or unavailable banner on `401` or missing client without global alert popups or login redirect loops.

### Serial requests and visibility

One suite may reserve the workload slot. Forward runs each selected case once, repeat runs the selection twice, reverse runs the selection in reverse order, and full runs forward twice then reverse. Each case waits for an independent signed grant. Advance only after a reconciled case has verified cleanup and passed all required assertions. Stop cancels queued cases. A restart interrupts the suite without relaunching work.

Resolve the Monitor row by the qualified probe agent identity, using the unique matching probe row only when no qualified identity was supplied. Do not select an arbitrary first agent. Missing or ambiguous policy evidence stays unverified. Only live presets appear on the live launcher.
