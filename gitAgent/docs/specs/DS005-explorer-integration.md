---
title: DS005-explorer-integration
summary: Defines the gitAgent contract covered by DS005-explorer-integration.
---

# DS005-explorer-integration

## Introduction

This specification defines the active contract for [gitAgent](wiki.html#definition-gitagent).

## Core Content

### DS04 - Explorer Integration and IDE Plugin Channel

### Role of This Document

This document defines integration rules for Explorer-facing usage of [`gitAgent`](wiki.html#definition-gitagent) and IDE plugin behavior.

### Integration Position

Explorer is the user interface (UI) host. [`gitAgent`](wiki.html#definition-gitagent) is the backend Git intermediary. IDE plugin artifacts in `gitAgent/IDE-plugins/` are the UI extension channel that connects Explorer interactions to [Model Context Protocol](wiki.html#definition-mcp) ([MCP](wiki.html#definition-mcp)) tool calls.

### Integration Requirements

Requirement U1: Explorer-facing UI components shall call [`gitAgent`](wiki.html#definition-gitagent) through [MCP](wiki.html#definition-mcp) application programming interfaces (APIs).

Requirement U2: Git operation decisions and execution shall remain in the agent backend, not in UI presenters.

Requirement U3: toolbar plugin integration in slot `file-exp:toolbar` shall remain documented and operational.

Requirement U4: plugin dependency components shall remain declarative through plugin configuration.

Requirement U5: asynchronous operation outcomes shall remain representable in UI state through [MCP](wiki.html#definition-mcp) success and failure payloads.

Requirement U6: Explorer selection shall be the source of truth for Git action targeting. Selecting any file or folder inside a repository shall also select that repository for repository-level actions.

Requirement U7: repository-level pull actions may execute for a selected repository, but commit and push actions shall remain restricted to the selected files within each selected repository.

Requirement U8: autosync/autocommit scheduling shall target only repositories explicitly chosen in autosync settings and shall not infer targets from transient tree selection. When there is no saved repository selection, all AutoSync repository checkboxes and the Select all control start unchecked.

Requirement U9: when an autosync push is explicitly rejected as non-fast-forward, the plugin shall synchronize the selected repository and retry the push at most once. It shall never force-push and shall stop when synchronization conflicts or the bounded retry fails.

Requirement U10: repository status shall distinguish an active merge from unresolved conflict entries and expose Git's prepared merge message. Once all merge conflicts are resolved and staged, the Git panel shall pre-fill that message for an editable manual Commit or Commit & Push; Sync and AutoSync shall complete the merge with the prepared message before attempting another pull or push.

Requirement U11: the Git toolbar shall open `git-panel` as a reactive component in Explorer's shared expanded modal, initially fullscreen. The shell exclusively owns resizing, fullscreen, Escape and close controls. The panel receives typed repository and conflict-selection properties, releases listeners and polling on removal, and notifies toolbar state refresh. Branch, stash and credential dialogs remain secondary interactions above the panel. No standalone Git window component or compatibility alias is provided.

Requirement U12: Commit, Commit & Push, Sync, Pull, and AutoSync must fetch the configured upstream before integrating remote changes and calculate incoming commits from the refreshed reference. With no incoming commits, the pre-pull phase must leave working files and staging unchanged. With incoming commits and staged, unstaged, or untracked local changes, the client must identify the repository and incoming commit count and obtain a fresh explicit Stash & pull or Abort decision before creating a stash. Missing consent and warning dismissal deny permission. Abort stops that repository's operation before commit or push and stops the AutoSync timer. Permission is not remembered for later operations. A branch change or panel closure while awaiting approval invalidates the decision.

Requirement U13: approved stash and pull operations must restore staged, unstaged, and untracked work after successful integration. Pull or restoration conflicts stop the operation and retain recoverable stash state for review. Failed remote checks and unknown incoming counts must not fall back to blind pull or stash. Credential validation must use fetch, not pull.

Requirement U14: manual Commit, Commit & Push, Push, Sync, and AutoSync must use `git_check_large_files` before commit or push, including before frontend remote creation or configuration. The warning must identify the repository and list unapproved blob paths and sizes. Only Continue commit or Continue push grants approval; Abort, dismissal, Escape, and view closure deny it. Abort stops the pending operation and AutoSync without deleting files, undoing staging, or removing existing commits. A commit made before an aborted push remains local. Approved blob IDs must be scoped to that operation; the backend recheck must prompt again for newly discovered large blobs. Concurrent changes may cause at most three mutation attempts before the client stops and requests a fresh retry. Inspection semantics and threshold are owned by DS004, not by the presenter. No file or index rollback, automatic Git LFS migration, or automatic ignore change occurs.

Requirement U15: Sync and AutoSync are available only when the Router-filtered gitAgent tool list includes git_pull, git_commit and git_push. If the list is unavailable or any tool is missing, the controls stay hidden and the AutoSync timer stops. Production also withholds branch creation because it can check out the new branch.

Requirement U16: Git controls and repository actions follow each relevant Router-filtered tool capability. A read-only branch label remains visible when branch mutations are unavailable. Clone and repository creation must not require unrelated tools; the selected operation is checked before it runs.

The warning must explain that stash temporarily removes local changes and that a coding agent using the same working tree should be paused before approval. Confirmation does not acquire a repository-wide lock or stop another writer. A batch operation may already have updated other repositories before one repository is aborted; Abort preserves the pending repository's working files and staging, not all earlier batch operations.

### Constraints

Constraint Q1: UI components are not allowed to bypass agent contracts and execute shell Git directly.

Constraint Q2: host UI refactors are not allowed to alter backend contract semantics.

Constraint Q3: plugin metadata changes are not allowed to break the declared integration slot without coordinated contract updates.

Constraint Q4: UI flows for identity, credentials, and pending Git retries are not allowed to infer a repository by taking the first discovered repository from overview data when no explicit selection exists.

### Invariants

Invariant I1: communication between Explorer and Git backend remains MCP-based.

Invariant I2: IDE plugin channel remains an integration surface, while tool contracts remain the operational source of truth.

Invariant I3: the intermediary role of [`gitAgent`](wiki.html#definition-gitagent) between Explorer intent and Git runtime remains unchanged.

Invariant I4: manual selection state and autosync repository configuration remain separate sources of truth; one cannot silently substitute for the other.

Invariant I5: autosync preserves remote history by integrating a concurrent remote update before its single push retry.

Invariant I6: clearing the conflicted-file list does not by itself mark a merge as complete; completion requires the merge commit that removes Git's active merge state.

### Validation Criteria

Validation is satisfied when Explorer-triggered plugin actions call [`gitAgent`](wiki.html#definition-gitagent) tools successfully, tool outcomes map to UI state transitions, repository targeting follows explicit selection rules, autosync runs only for explicitly configured repositories, non-fast-forward recovery remains bounded to one synchronize-and-push retry without force, and Git execution behavior remains isolated from frontend internals.

Shared expanded panels serialize ownership across pending and visible launches. Reopening the same target retains its close promise and forwards updated properties; Git applies these through `updateModalProps` without recreating its panel or clearing drafts. Superseded launches are cancelled before display. Fullscreen restore preserves the previous dimensions within the viewport. Help delegates all window controls to the shared shell.

Closing an expanded panel aborts its owned startup requests, polling and waits, removes iframe content, and prevents delayed registration from mounting content. Shared module imports and server operations already accepted are not rolled back; their late results must not continue the closed panel initialization.

The modal owns cleanup directly: closing marks it closed, aborts HTTP probes, clears its retry and readiness timers, and removes hosted content. Component loading uses normal awaits followed by closed checks. Each presenter releases its own resources in `afterUnload`; no generic promise cancellation wrapper is used.

[gitAgent](wiki.html#definition-gitagent) must preserve the responsibilities, boundaries, and observable results stated in this specification.
