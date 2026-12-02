---
title: DS006-security-and-auth
summary: Defines robot-scoped Git authentication, user selection, and delegated credential access.
---

# DS006-security-and-auth

## Introduction

The Git agent performs workspace Git operations with the identity and authentication of the calling user’s selected robot.

## Core Content

### Identity and access

Every signed-in non-guest workspace user may inspect, configure, overwrite, remove and use any robot’s Git credentials. Selecting a robot is a personal preference, not exclusive ownership. RoboTeam enforces this rule after verifying gitAgent’s delegated caller. Robot creation and deletion retain their separate administrator policies.

GitHub device login and a personal access token may coexist on one robot. The robot owns the commit name, email and active authentication method. Git operations must resolve the verified caller’s selected robot on the server. Caller-provided tokens and author overrides must not replace that selection. Git subprocesses use the robot identity without persisting it into a shared repository’s Git config. Browser code must not receive stored tokens or create GitHub remotes with a browser-held secret.

### Robot preference and default

The user preference stores only a robot id. Without a preference, gitAgent uses the robot named exactly `default`. A deleted selection resolves to the default and Authentication reports the reset. Inspecting another robot does not change the preference; only `git_robot_select` does. The workspace’s Ploinky operations continue to use the default robot regardless of personal choices.

### Credential persistence

RoboWork owns encrypted robot credentials. gitAgent must not read, migrate, alias or write retired user-owned DPU Git secrets or browser identities. Existing robot records remain usable. A new robot requires its own authentication. Authentication failures must remain visible; an unreadable credential must not fall back to another robot or user token.

Only temporary GitHub device authorization is scoped to both the initiating user and robot. Beginning and polling a flow must retain the original robot id across preference changes. The browser receives the user code and verification URI, never the device code or access token. Disconnect removes the selected method from the displayed robot and cancels that user’s pending flow on it. Removing one method preserves the other; removing all methods preserves explicitly configured robot identity unless the full credential-delete tool is used.

### Managed state and execution

Preferences and temporary device state use `GIT_AGENT_DATA_ROOT/git-robots`, or `.data/agents/gitAgent/git-robots` beneath the canonical workspace when that environment setting is absent. State helpers must reject symlinked managed directories, files and temporary files, use exclusive temporary creation and atomic rename, and never consult retired paths. Requests with no signed-in user cannot configure credentials.

Repository validation remains mandatory. Allowed roots derive from `ASSISTOS_FS_ROOT`, `WORKSPACE_ROOT` and `PLOINKY_WORKSPACE_ROOT`; paths outside them are rejected. Credential changes do not widen filesystem or invocation authority. Tokens and encoded authorization headers must be redacted from tool output. Host sandbox startup fails explicitly when Git is absent.

The delegated transport and tool contract belong to [DS007](specsLoader.html?spec=DS007-secret-store-client.md).

Legacy OAuth access tokens carrying the GitHub OAuth prefix are classified as GitHub credentials, never as personal access tokens. If an old token slot contains OAuth while a GitHub slot already exists, the current GitHub credential is preserved and the mislabeled slot is omitted. Real personal tokens remain separate. Missing method metadata does not imply a stored personal token.
