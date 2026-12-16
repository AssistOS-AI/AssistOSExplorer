---
title: DS001-coding-style
summary: Defines module, storage, security, UI, test and LLM-use conventions for Security Monitor, including the authorization of the optional AI second opinion.
---

# DS001 Coding Style

## Introduction

This specification defines the implementation rules for the [Security Monitor](wiki.html#definition-security-monitor) agent and its Explorer plugin.

## Core Content

The agent must use ES modules, four-space indentation, native Node.js APIs where they cover the requirement, and explicit async control flow. Persistent state must be written under the configured data root and must not depend on process memory surviving a supervisor restart. The database is `node:sqlite` in WAL mode, and exactly one process, `server/core.mjs`, opens it. The tool scripts, the scanner and the notifier must reach it only through `lib/ipc.mjs`.

The tool dispatcher must derive identity from the verified invocation grant and must apply the administrator check of `lib/admin.mjs` before it reads the request arguments or contacts the core. The check requires an actor of kind user, the `admin` role, and no `guest` role on the user or the actor. A user name, a user id or a principal id must never stand in for the role, and the helper of another agent must not be copied. Every mutation must write its audit row, with the administrator's verified identity, in the same transaction and before it answers. Logs and errors must not expose secrets, assertions or the socket secret, and a failure that is not a deliberate monitor error must be reported with a fixed message.

Program names, command lines and paths are attacker-chosen text. The code must store and show them as text, and the Explorer page must render them without interpreting them. The functions in `lib/rules.mjs` and `lib/baseline.mjs` must stay pure: they must not read the database, the clock or the environment, and the processor must take them by injection. The manifest must declare no credential variable, no `/root` volume and no CSV Mail entry.

The Explorer plugin must use the shared WebSkel lifecycle, call tools only, and not read agent storage directly. The page's assumptions about tool answers must live in one contract module, and a test must call each tool through the real operations and validate the answers against it.

Tests must remain under `securityMonitorAgent/tests/` and must cover rule and normal-list decisions, the processor, the store and its limits, the stream client and its reconnects, the local socket, the administrator check, each tool, the scanner and its limits, the AI module, and the page. The notifier modules in `lib/notifier/` are unwired and keep their unit tests as module tests. Stream fixtures must come from the real Ploinky sampler through `tests/fixtures/generate.mjs`, and `PLOINKY_ROOT=<checkout> node tests/fixtures/generate.mjs --check` must compare them with a Ploinky checkout. The local package test command is `npm test`, which runs `node --test tests/*.test.mjs`.

AchillesAgentLib use is authorized when supplied by the Ploinky runtime. This specification explicitly authorizes the optional AI second opinion on a finding, including a bounded behavior episode summary when the behavior opinion release gate is enabled. It must go through achillesAgentLib's runtime LLM agent only, with no direct vendor HTTP, using an administrator-selected robot, coding agent and native model. It must stay off, with no call made, until all three are selected. Legacy model-only settings remain disabled. LLMAgent.complete uses a custom invoker calling RoboTeam robot_security_opinion, which uses RoboWork's restricted text-only CLI with the robot's own native login, an empty workspace, and no tools, skills or MCP. Only Claude Code and Pi with safe text controls are supported. There is no ordinary task or fallback route. It may raise a finding's severity and attach a short explanation, and it must never lower a severity, dismiss a finding or close one. Its input must come from an allow-list of masked finding fields and must never include file contents or environment data, and its prompt must state that the program text is untrusted data. Only the fixed answer shape of a risk and an explanation may be read from the reply, the daily call budget must apply, and an error or timeout must leave the finding unchanged and marked "AI opinion unavailable". Behavior opinions use only bounded metrics, thresholds, duration, coverage, relationship novelty counts and masked labels. They never receive a graph, training history or unmasked text. The agent must not add any other LLM interaction without a new explicit contract.

Small modules, one database owner, verified authorization, pure rules and colocated tests keep [Security Monitor](wiki.html#definition-security-monitor) safe to operate.
