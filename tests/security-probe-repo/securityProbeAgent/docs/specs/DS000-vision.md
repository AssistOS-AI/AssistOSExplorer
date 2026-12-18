---
title: DS000-vision
summary: Defines Security Probe as a test-only administrator verification agent for Security Monitor and states its isolation and safety boundaries.
---

# DS000 Vision

## Introduction

[Security Probe](wiki.html#definition-security-probe) gives administrators and verification suites a controlled way to exercise [Security Monitor](wiki.html#definition-security-monitor) with small, fixed, benign workloads in an explicitly authorized disposable test workspace while keeping production and shared environments strictly read-only.

## Core Content

Security Probe must live in a separate test-only repository outside Explorer's dependency graph, shared workspaces, QA, and production. It must hold no `routerAccess.workspaceProcesses` grant, no Monitor credentials, no policy or settings writer, no arbitrary command execution facility, no network operations in workers, and no general file access tools.

The probe must separate workload ownership from Monitor observation. Security Probe owns catalog management, idempotent run and suite slot reservation, signed admission verification, bounded fixed worker execution through its launch owner, and redacted evidence storage. Security Monitor continues to rely exclusively on Ploinky's process inventory stream, file hand-over, and its own core store, which Security Probe must never open directly.

Live workloads must remain locked until an independent external fixture driver verifies the disposable workspace, Box identity, dedicated ownership, container image digests, delegated cgroup v2 controllers, and independent scratch and database storage quotas. Offline deterministic tests cover every rule, scanner, resource, behavior, and opinion path without requiring container privileges or live Monitor mutations.

| Boundary | Requirement |
| --- | --- |
| Shared workspaces | `default`, `dev`, `qa`, and `prod` profiles explicitly assign `read-only-shared` and block all mutations |
| Disposable live execution | Requires opt-in `disposable-limited` profile, verified external driver signature, and enforced limits |
| Administrator UI | Uses quiet direct client reads while visible, renders untrusted text safely, and never writes Monitor settings |
| Evidence trust | Browser snapshots are unverified diagnostics and only independently corroborated signed traces settle live outcomes |
