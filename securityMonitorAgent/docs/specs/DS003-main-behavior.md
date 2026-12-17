---
title: DS003-main-behavior
summary: Defines the four essential Security Monitor behaviors, observation with coverage accounting, judgement, administrator response, and alerts on the admin page.
---

# DS003 Main Behavior

## Introduction

[Security Monitor](wiki.html#definition-security-monitor) lets an administrator learn that something unexpected is running inside Ploinky or one of its agents, see why it was flagged, and decide to switch the affected agent off, without granting any of those operations to ordinary participants.

## Core Content

### Main Behavior Components

| Name | Explanation |
| --- | --- |
| Observation with coverage accounting | The monitor follows Ploinky's inventory stream from a cursor, applies the per-agent monitoring switch, and records every interval in which nothing was observed. |
| Judgement | Each program is compared with the fixed rules, configurable process alerts and the agent's [normal list](wiki.html#definition-normal-list), optionally scanned with YARA, and optionally given an AI opinion, and the result is a deduplicated [finding](wiki.html#definition-finding). |
| [Administrator](wiki.html#definition-administrator) response | Verified administrators review findings, change monitoring, mode and exceptions, edit the normal list, and press the audited [stop button](wiki.html#definition-stop-button). |
| Alerts on the admin page | Findings are the alerts. The page lists them by severity, and the Explorer account-menu entry shows the number of open High findings. This version sends no e-mail. |

### Observation with coverage accounting

The affected actor is an administrator who needs to trust that silence means nothing happened. Ploinky's private stream triggers the stream client, which posts the switch list before every connection, opens the stream with the cursor of the last committed record, and hands records in batches to the processor, so a slow database never stops the reader. The monitor treats a closed stream as an ordinary disconnect and replays from the cursor, and treats only a gap record as missing coverage. The observable result is a stream state, a last-record age, a list of coverage gaps, and a health banner when the stream is older than 15 seconds, a gap was recorded in the last 24 hours, storage is nearly full, or the deployment type is unsupported. The governing boundary is that collection, masking and the switch are enforced by Ploinky, so for an agent that is switched off nothing is collected and the page and the daily e-mail show that gap.

### Judgement

The affected actor is an administrator who needs few, explainable findings. Each program record triggers the processor to drop records of switched-off owners, apply the fixed rules R1 to R10 and the added checks, consult the normal list, request a scan for a newly seen fingerprint, and store a finding with a rule, a severity, the program, its owner and its evidence. A repeat for the same agent, rule and program updates a counter instead of adding a row. During a learning window every program becomes normal while the rules and the scanner still apply. The observable result is an open finding with a severity of High, Medium or Low, a scan result when one exists, and an optional explanation from the robot, coding agent and model the administrator selected. The governing boundary is that program names and command lines are attacker-chosen text, so a match raises a finding, no rule treats a familiar name as proof of innocence, and the AI may only raise a severity.

Administrators can opt a monitored agent into behavioral observation and inspect profile readiness and coverage. Shadow comparison does not publish behavioral alerts. Production alert activation remains gated off.

Automatic [second opinions](wiki.html#definition-second-opinion) focus on program behavior. A scan failure consumes no automatic review budget. An independent alert on the same program remains eligible.

### Administrator response

The affected actor is an administrator deciding what to do about a finding. Each of the tools first resolves the verified invocation and applies the administrator check. The administrator can acknowledge, dismiss, mark as a false positive, reopen or annotate a finding, switch monitoring for an agent, set strict or relaxed mode and rule exceptions, open a learning window with "learn again", add the fingerprinted program of a normal-list finding to the normal list, optionally on the AI's suggestion after a clean scan for never-seen programs without a High finding, remove a known program (reopening false-positive normal-list findings for it), and change settings, including the six process alert limits and their severity. The stop button records "stop requested" in the audit trail, calls Ploinky's Marketplace with the instance the finding was about, and records the outcome. The observable result is an audited change with the administrator's identity, and for the stop button either a disabled agent or a stale-target answer that leaves a newer instance running. The governing boundary is that the monitor holds no stop power, each mutation is audited before it answers, and a client-declared role is never authority.

### Alerts on the admin page

The affected actor is an administrator who needs to notice that something was found. When several agents report the same mount verification problem together, the page groups the affected Medium findings under an expandable warning. Administrators can still inspect each finding and act on it separately. The status tool answers the counts of open findings by severity, and the account-menu entry shows the number of open High findings as plain text, asking at most once a minute and only while Explorer is visible. The observable result is a finding on the Findings tab and a High count on the entry. The governing boundary is that e-mail alerts are deferred by the project owner, so an administrator sees alerts only when Explorer is open, and the limit is stated on the Limits page.

The product succeeds when an administrator can trust the monitor's coverage statement, understand each finding from its evidence, act on it through audited tools, and see new High findings on the account-menu entry, while Ploinky's authority over collection and over stopping agents stays intact.
