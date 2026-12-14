---
title: DS000-vision
summary: Defines Security Monitor as an administrator-only watcher of the programs that run inside Ploinky and its agents, and states the limits it keeps visible.
---

# DS000 Vision

## Introduction

[Security Monitor](wiki.html#definition-security-monitor) must tell an administrator when a program running inside Ploinky or inside one of its agents looks like malware, with enough evidence to decide whether to switch the affected agent off, while leaving collection, file access and the power to stop an agent with Ploinky.

## Core Content

The agent must follow Ploinky's private [process inventory stream](wiki.html#definition-process-inventory-stream), keep what each agent normally runs, apply fixed rules, store findings, and alert administrators on the admin page. This version has no e-mail channel: the page and an open-findings indicator on the Explorer account-menu entry are the alerts. It must add an open-source scanner and an optional AI second opinion as further evidence, and it must stay useful when either is missing. Explorer provides the administrative entry point, and the agent remains responsible for authorization, settings, persistence and operational results.

[Security Monitor](wiki.html#definition-security-monitor) must remain administrator-only. It must not stop, restart or change any agent by itself, and it must not expose a public browser API or a direct agent-port contract. The stop button belongs to the Explorer page, which uses the administrator's own Marketplace session.

The monitor is an operational companion to Ploinky, not an independent source of runtime authority. Ploinky decides which agent a program belongs to, which files may be read, how command lines are masked, and whether a disable request is still valid. The monitor must treat every program name, command line and path as text chosen by an attacker, store it as text, and never interpret it.

The following limits must stay visible in the documentation and on the page, with their reasons on the Limits page of the HTML documentation.

| Limit | Applies to |
| --- | --- |
| A program that lives less than about one second can be missed | Sampling about once per second, DS004 |
| The server outside the Box is invisible, and only Box deployments are supported | Coverage, DS004 |
| Malware present during learning becomes normal | Learning, DS004 |
| An update starts a learning window only on a signal an agent cannot fake | Learning, DS004 |
| A script in a private data location is fingerprinted and not scanned | Scanner, DS004 |
| A short-lived program's script, inline code, files on a file system an agent serves itself, and memory-file programs are not scanned | Scanner, DS004 |
| Command lines, paths and names show only what is recognised as harmless | Stream, DS004 |
| No network view and no environment data | Stream, DS004 |
| YARA finds known families only | Scanner, DS004 |
| Nothing is stopped automatically, and a stopped agent can come back without an administrator | Response, DS005 |
| An agent with a writable workspace mount can change another agent's source, and a compromised monitor could switch monitoring off | Trust boundary, DS005 |
| The two socket secrets split the caller classes and are not process isolation | Trust boundary, DS002 |
| A disabled monitor alerts nobody | Packaging, DS002 |
| E-mail alerts are deferred, so an administrator sees alerts only when Explorer is open | Alerts, DS005 |
| Robot builds can raise findings, and a core restart judges running programs once more | Findings, DS004 |
| Late fingerprint answers beyond 10,000 pending re-judgements are dropped and shown | Coverage, DS004 |
| The rule package drops the rules without an effective licence and the GPL rules, so their detection coverage is absent | Image, DS002 |

A limit that the product does not state is a defect. A change that removes a limit must update this table, the Limits page and the page's health banner together.
