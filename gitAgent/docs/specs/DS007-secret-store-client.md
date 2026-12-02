---
title: DS007-secret-store-client
summary: Defines delegated RoboTeam access to encrypted robot Git credentials.
---

# DS007-secret-store-client

## Introduction

The Git agent obtains robot credentials through RoboTeam while RoboWork owns their encrypted storage.

## Core Content

### Delegated transport

`lib/agent-client.mjs` loads Ploinky’s shared `AgentMcpClient`. `lib/robot-credentials.mjs` calls the `roboTeamAgent` route, overridable with `PLOINKY_ROBOTEAM_ROUTE`, using the router-minted `roboTeamGitCredentials` delegation. Each Git tool declares the RoboTeam tools it needs with scope `robot:git-credentials`. No `dpuGitSecrets` delegation or DPU secret operation participates in Git authentication.

The source client signs requests with gitAgent’s own Agent Assertion and sends them through the router. RoboTeam’s tool adapter checks the verified subject and actor against the exact gitAgent principal, requires a delegated non-guest user and verifies that the delegation admits the invoked tool. A direct browser user, another agent or an agent acting without a delegated user is refused at this boundary.

### Storage calls

`robot_git_credentials_targets` returns the robot catalog and non-secret metadata. `robot_git_credentials_update` changes identity, a method’s token, the active method, or removes one method. `robot_git_credentials_delete` removes the full robot credential record. `robot_git_credentials_read` returns the active token only on the verified gitAgent-to-RoboTeam path, for server-side execution. gitAgent must never project that result to a public tool response.

RoboTeam calls RoboWork’s internal tools under the existing exact RoboTeam caller check. RoboWork stores both methods encrypted and exposes only the active token to its per-robot credential helper. For `default`, the active token uses Ploinky’s workspace credential file; inactive methods remain encrypted in the robot record. Changing the active method updates that file. No token is copied from a retired per-user record.

### Failures and public projection

Catalog and authentication responses contain robot id, name, default marker, configured/readable state, name/email, method availability, active method, GitHub account and save metadata. Secret values are excluded. Transport, storage and authorization failures must remain visible and must not turn into a successful sign-in or a switch to another identity. A failed save preserves the active preference. Save/delete operations for one robot are serialized by the owning service.
