---
title: DS001-coding-style
summary: Defines module, storage, authorization, UI, export, and test conventions for Security Probe.
---

# DS001 Coding Style

## Introduction

This specification defines the coding, security, UI, documentation, and testing rules for [Security Probe](wiki.html#definition-security-probe) and its Explorer plugin.

## Core Content

The agent must use dependency-free Node.js ECMAScript modules targeting Node `24.20.0` or newer with four-space JavaScript indentation, two-space JSON indentation, `node:` built-in imports, and explicit async control flow. At startup, entry points must verify the Node version and `node:sqlite` availability before opening sockets or databases.

Exactly one process, `server/runner.mjs`, may open the probe SQLite database (`node:sqlite` in WAL mode). Tool scripts, the supervisor, and the launch owner must communicate exclusively over `lib/ipc.mjs`. Every mutation and its audit record must commit in the same database transaction before acknowledging the caller.

Every public `security_probe_*` tool must carry the `admin` tag and enforce `lib/admin.mjs` in both the tool dispatcher (including reused read workers per call) and `server/runner.mjs`. Identity checks require `actor.kind === "user"`, a nonempty `user.id`, the `admin` role, and no `guest` role on either user or actor.

The WebSkel plugin under `IDE-plugins/security-probe/` must never use `innerHTML`, `outerHTML`, or `insertAdjacentHTML`, must reject unsafe attributes (`on*`, `href`, `src`, `srcdoc`, `style`), must keep the account-menu button strictly idle with zero background timers, must read tools directly through `window.webSkel.appServices.getClient` while visible, and must abort stale requests via `AbortController`.

Exports in JSON and Markdown must redact secrets, tokens, raw file bytes, and unmasked command lines, neutralize spreadsheet formula prefixes, and escape Markdown table cells and HTML angle brackets. Documentation specifications must contain only `title` and `summary` frontmatter, only `Introduction` and `Core Content` sections, unwrapped paragraphs, and zero pipe characters inside Markdown table cells.

Offline tests under `securityProbeAgent/tests/` must run with `node --test tests/*.test.mjs` using `node:assert/strict` and zero third-party packages.
