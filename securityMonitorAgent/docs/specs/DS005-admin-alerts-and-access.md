---
title: DS005-admin-alerts-and-access
summary: Defines administrator authorization, the admin tools and their audit, the stop button and Ploinky's precondition, and the alert indicator. This version sends no e-mail.
---

# DS005 Admin Alerts And Access

## Introduction

[Security Monitor](wiki.html#definition-security-monitor) exposes its controls only to a verified administrator, and keeps stop power outside the agent. Alerts are findings on the admin page and an open-findings indicator on the Explorer account-menu entry. This version sends no e-mail.

The local read worker and the standalone tool script must each authorize the current invocation before sending its arguments to the core. On a worker call the configured tool name, the per-call tool environment and the envelope must agree. Each call must use its own administrator identity and IPC connection.

## Core Content

### Authorization and tools

The tool dispatcher must resolve the invocation actor from Ploinky's authenticated metadata before it reads the input arguments, and must reject the request unless the actor is a user with the `admin` role and without the `guest` role. A client-declared actor or role without verified invocation metadata must not be sufficient, and the user name `admin` must not be accepted without the role. Ploinky's router admits any signed-in administrator to tools tagged `admin`, and the agent must check again. The core must check the actor a third time for every operation it serves.

The core must check the actor a third time for every operation it serves, and must take the caller class from the socket secret that matched (DS002). The declared tools are `security_monitor_status_get`, `security_monitor_findings_list`, `security_monitor_finding_get`, `security_monitor_finding_update`, `security_monitor_agents_list`, `security_monitor_agent_monitoring_set`, `security_monitor_agent_mode_set`, `security_monitor_agent_learn_again`, `security_monitor_programs_list`, `security_monitor_program_remove`, `security_monitor_settings_get`, `security_monitor_settings_update` and `security_monitor_audit_list`, `security_monitor_ai_models_list`, `security_monitor_ai_opinion_request` and `security_monitor_evidence_delete`, which makes sixteen tools. No tool may return evidence bytes, environment data or network data.

Every mutation must write an audit row with the administrator's verified identity, the action and its subject, in the same transaction as the change and before the tool answers. The audited actions include acknowledging, dismissing, reopening and annotating a finding, recording a stop request and its outcome, switching monitoring, setting mode and exceptions, learning again, removing a known program, updating settings, and deleting evidence. A change that concerns the Router, the monitoring switch and the private-home scan list, must be stored and audited first and then sent to Ploinky, and the answer must state the state of that handshake.

The page distinguishes a saved configuration from an unacknowledged Router policy and shows the policy-not-applied and dropped-late-answer health warnings. Settings saves send only fields edited since the form was loaded, including individual retention fields and private-home choices. Findings use severity, last-seen time and ID in descending order; the `before` finding ID continues after its current position in that ordering. If the cursor finding no longer exists, the page is empty. Concurrent changes to sort fields can move findings across a cursor.

Settings must be validated against the ranges on the Configuration page, written in the same transaction as their audit row, and returned normalized. Agent references must be qualified, such as `repo/agent`. Ploinky's own row has no monitoring switch and no mode and is always watched.

### Stop button

The stop button must be the Explorer page's call, never the agent's. For a finding that has a button, the page must record "stop requested" in the audit trail first, and only then call `POST /api/marketplace/agents` with `action: disable_agent`, the agent reference exactly as published, the container name as `instance`, and the finding's instance id and enable generation as `expectedInstanceId` and `expectedEnableGeneration`. It must use Explorer's Marketplace proof and retry once when the proof is rejected as stale. Ploinky must refuse with a stale-target answer when a different instance runs now, and the replacement must keep running. The page must then record one of the outcomes `disabled`, `stale_target`, `instance_not_found`, `refused`, `no_answer` or `not_sent`. If that write never arrives, or the outcome is `no_answer`, the processor must settle it from observation by a complete snapshot. The targeted instance being absent while the agent is present must settle it as disabled, observed as `new-instance`, and raise the running-again finding. The instance being absent with no programs must settle it as disabled, observed as `no-programs`. The same instance still running after a gap and the 60-second grace must settle it as `not_disabled`, observed as `same-instance`. A gap alone must settle nothing. A canary container must never settle a stop and never count as a reappearance. A 2xx answer without `ok: true` must be recorded as `no_answer`. The page must show "Disabled (observed)" or "Not disabled (observed)".

Each stop request receives a server-generated request ID and stores the verified administrator and target in the same transaction as its audit row. The page checks that the returned target is the one confirmed before calling Marketplace and supplies the request ID with the outcome. An outcome is accepted only from the requesting administrator for that request. Superseded, duplicate, observed or resumed requests cannot change the current state; attributable ignored outcomes are audited. Legacy uncorrelated outcomes are refused while legacy pending requests remain eligible for observation.

A finding must have no button, with the reason shown, for `AchillesIDE/explorer`, `AchillesIDE/userPersistoAgent`, `AchillesIDE/securityMonitorAgent`, Ploinky's own row, an unknown owner, a canary container, and a finding whose container name, instance id or enable generation is blank. The page decides the blank case. The tool action `stop_requested` must refuse the first six of these cases, using the agent and the canary flag of the finding, and the action `stop_outcome` must refuse a finding that has no stop request and an outcome other than the six outcomes listed earlier in this section. When a stopped agent is seen running again after a grace period of 60 seconds, the processor must raise a High finding, because a whole-workspace start, restart or update can enable default agents again. The finding has the rule `disabled-agent-running` and counts as a High finding in the open-findings indicator.

### Alerts

This version has no e-mail channel. The project owner deferred it, and the CSV Mail alert tools are not part of this delivery. The supervisor must start only the core and the scanner, the only internal operations are the scanner's, and `security_monitor_settings_update` must refuse a request that names `email`. The notifier modules in `lib/notifier/` remain in the tree unwired, with their unit tests.

An alert is a finding. `security_monitor_status_get` must answer `openFindings` with the numbers of open findings by severity (`high`, `medium` and `low`) and must answer no e-mail or notifier state. The Explorer account-menu entry must show the number of open High findings as plain text, for example "3 High", ask for the status at most once a minute and only while the page is visible, and show nothing when the call fails. An administrator therefore sees alerts only when Explorer is open, and the Limits page says so.
