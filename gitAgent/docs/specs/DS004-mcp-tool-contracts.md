---
title: DS004-mcp-tool-contracts
summary: Defines the gitAgent contract covered by DS004-mcp-tool-contracts.
---

# DS004-mcp-tool-contracts

## Introduction

This specification defines the active contract for [gitAgent](wiki.html#definition-gitagent).

## Core Content

### DS03 - MCP Tool Contracts and Invocation Lifecycle

### Role of This Document

This document defines contract guarantees for [Model Context Protocol](wiki.html#definition-mcp) ([MCP](wiki.html#definition-mcp)) tool behavior and invocation lifecycle rules.

### Contract Surface

Tool names declared in `mcp-config.json` are public agent contracts. Contracts cover repository creation, repository inspection, branch operations, staging and restore flows, conflict handling, stash and commit flows, remote operations, identity management, and GitHub auth lifecycle operations.

`git_submodule_add` is the explicit nested-repository contract. It requires `path`, `name`, and `remoteUrl`, resolves the nearest enclosing parent repository, adds the remote at the child path, and returns canonical parent, child, and repository-relative submodule paths. GitHub HTTPS credentials may be supplied through invocation-backed auth enrichment and must never be persisted in `.gitmodules`.

Each contract shall define input schema expectations and tool identity mapping through `TOOL_NAME` semantics and dispatcher resolution.

`git_create_github_repository` validates the local target before attempting remote creation. Normal creation returns `reconciled: false` and keeps the existing authenticated-user lookup and create request. Only a create POST transport failure, HTTP 500-599 response, or successful response whose body cannot be read or parsed permits reconciliation. Preflight failures and explicit client errors do not permit it.

Reconciliation uses the same token for read-only requests to the exact requested repository and its first branch page, with redirects rejected and one shared five-second deadline. It requires a positive safe integer repository ID, case-insensitive matching owner, name and full name, the exact requested privacy, and explicit `archived: false`, `disabled: false` and `fork: false`. The branch response must be a successful empty array. The clone URL is derived from the validated identity. A confirmed branchless repository returns `reconciled: true` and proceeds to local init and origin setup. Its creator remains unknown, and the result grants no authority to delete or modify the remote. Recovery never replays POST or changes remote metadata.

An uncertain lookup, redirect, mismatch, nonempty branch list, malformed response or deadline failure returns a fixed safe error advising verification on GitHub before retry. A lookup 404 does not prove absence. Exclusive local directory creation stays outside the cleanup block so a concurrent losing request cannot delete the winner's files. A retry against an occupied local target stops before another create POST.

`git_fetch` requires `path` and retains an optional `token` input for schema compatibility, but execution resolves authentication from the selected robot. It must resolve the current named branch's configured upstream source and refresh that reference through fetch, without changing `HEAD`, working files, or staging, recursing into submodule working trees, or creating remote repositories. A branch with no upstream returns `ok: true, skipped: true, reason: "no_upstream"`. Detached HEAD, remote lookup failure, and a deleted source reference must fail explicitly. Fetch updates Git metadata, so it is not a read-only filesystem contract. Its remote credential enrichment and DPU read delegation must follow the existing authenticated remote-tool boundary. A subsequent `git_status` with `includeAhead: true` reports comparison counts against the fetched reference.

`git_pull` must explicitly disable Git's configured autostash with `--no-autostash`. It does not create a stash on behalf of the caller. Explorer's permission-gated stash and pull orchestration is specified in DS005.

`git_check_large_files` must provide a read-only preflight with required `path` and `operation` (`commit` or `push`). Push accepts optional `remote`, `branch`, and `setUpstream`. The threshold is 52,428,800 bytes (50 MiB), inclusive, measured from Git blob contents without reading complete file contents into application memory. Commit inspection must check added or modified staged versions and omit deletions, unstaged versions, and untracked files. Push inspection must check objects reachable from the selected source history but not known through the target remote's local tracking refs, including large blobs deleted in a later outgoing commit. Explicit source refspecs and configured push refspecs must be inspected; first pushes and explicit upstream setup inspect the explicitly pushed branch. Matching pushes conservatively inspect local branches, including branches without a corresponding tracked remote branch. Tracking references can be stale; preflight does not fetch and can over-warn. Blob paths are representative object names, not an exhaustive list of historical aliases.

An unapproved blob at or above the threshold must return `ok: false, code: "large_files_warning"`, `error`, `operation`, `thresholdBytes`, and `files` containing `oid`, `path`, and `sizeBytes`. `git_commit` and `git_push` must enforce the same check before commit, push, or GitHub remote creation. A caller may retry with an optional `approvedLargeFileOids` array only after obtaining user permission for those exact blob versions. Approval is supplied per invocation and is not persisted. A changed blob or another unapproved blob must return a new warning. The caller is responsible for obtaining human consent; a supplied list is not an independently verified human authorization token. Inspection failure must stop execution. This warning does not define provider upload limits, install Git LFS, alter ignore rules, delete files, rewrite history, or lock other Git writers and hooks.

Submodule gitlinks must not be treated as missing file blobs. Missing or invalid staged blob metadata must fail closed. A configured `remote.<name>.mirror` push must inspect all local references; the warning must not change existing push or mirror semantics. Push inspection depends on local tracking metadata, not a verified snapshot of the server; after remote URL changes, deletion, history rewriting, or stale fetch metadata, its estimate is not authoritative for the server's object inventory.

`git_robot_credentials_targets` returns robots with non-secret credential metadata, the displayed robot, `activeRobotId` and `selectionReset`. `git_robot_select {robotId}` stores the verified user’s personal preference. `git_robot_credentials_save {robotId, name?, email?, activeMethod?}` updates the displayed robot; it never copies a user token. `git_robot_credentials_delete {robotId}` removes the full credential record.

`git_auth_status`, `git_auth_begin`, `git_auth_poll`, `git_auth_store_token` and `git_auth_disconnect` accept an optional `robotId`, defaulting to the caller’s selected robot. The UI must send the inspected id explicitly. Token storage accepts the newly entered token, verifies its GitHub profile and saves it on that robot. Disconnect accepts optional `method: github|token`; omission removes all credentials. Responses never include stored tokens. Failures return `ok: false` with an error message; transport helpers redact token values.

Remote and identity-producing Git tools resolve the user’s robot on the server, ignoring supplied token/author overrides. `git_identity` returns robot identity and `git_set_identity` updates it. The path parameter remains part of those existing tool signatures. The delegated tool chain and public/secret boundary are specified by DS006 and DS007.

### Invocation Lifecycle Rules

Lifecycle Rule L1: each invocation begins by reading [Model Context Protocol](wiki.html#definition-mcp) ([MCP](wiki.html#definition-mcp)) envelope input from stdin.

Lifecycle Rule L2: payload normalization shall handle expected [MCP](wiki.html#definition-mcp) envelope shapes and extract effective input arguments.

Lifecycle Rule L3: argument normalization shall enforce tool-specific requirements before operation dispatch.

Lifecycle Rule L4: path arguments shall be resolved and validated against allowed roots before Git operation execution.

Lifecycle Rule L4.1: repository-executing tools shall resolve the repository deterministically from the provided path or from a path contained inside that repository.

Lifecycle Rule L4.2: repository-executing tools are not allowed to discover a substitute repository by scanning sibling directories, descendants, or workspace roots when the provided path is not inside a Git work tree.

Lifecycle Rule L4.3: repository init, clone, and GitHub-create contracts shall reject a parent path inside an existing Git worktree before creating local or remote state. Nested repositories must use `git_submodule_add`.

Lifecycle Rule L4.4: repository init and clone contracts shall reject a canonical remote already configured by another repository under the allowed workspace roots. The read-only workspace scan is permitted only as pre-mutation uniqueness validation, shall treat equivalent GitHub HTTPS and SSH URLs as one identity, and shall finish before creating the target directory.

Git reads the current remotes of each checkout, including linked worktrees. For a registered workspace copy without Git metadata, the duplicate check uses its URL in the workspace's `.ploinky/repo_sources.json`.

Lifecycle Rule L5: successful operation results shall be serialized to stdout as contract output.

Lifecycle Rule L6: failures shall return explicit JSON error payloads with `ok: false`.

### Failure Semantics

Failure Rule F1: unsupported tools fail explicitly.

Failure Rule F2: missing required arguments fail explicitly.

Failure Rule F3: Git subprocess failures remain attributable with normalized error messages.

Failure Rule F4: timeout failures remain explicit and cannot degrade into silent partial success.

Failure Rule F5: submodule addition shall reject occupied targets, paths outside the resolved parent worktree, and remotes without a checkoutable commit. Failed clone targets must not remain in the worktree.

### Constraints

Constraint M1: contracts cannot depend on undocumented input payload fields.

Constraint M2: tools cannot execute operations outside validated repository paths.

Constraint M2.1: repository discovery by recursive scan is allowed only for overview and listing contracts such as `git_repos_overview`; it is forbidden for mutating or remote-executing contracts such as branch checkout, branch create, branch merge, pull, push, commit, stash, restore, and identity writes.

Constraint M2.2: `git_repos_overview` returns repository identity, branch state, aggregate change counts, and bounded samples. It does not embed complete file-change trees. Clients obtain the complete status of an expanded or selected repository through `git_status`.

Constraint M2.3: a failed quick-status operation in `git_repos_overview` marks that repository's status as unavailable. It cannot report the repository as authoritatively clean, and clients must be able to retry through `git_status`.

Constraint M2.4: the compact overview status has a 5-second subprocess deadline per repository. The detailed `git_status` operation has a separate 120-second deadline because it enumerates all untracked and matching ignored paths. The generic 20-second subprocess default does not apply to detailed status.

Constraint M2.5: the recursive scan of `git_repos_overview` does not descend into dot-directories or `node_modules` directories, so a Git repository nested inside a `node_modules` directory is not listed in the overview. This changes discovery only; `git_status` flags and ignored-path reporting are unchanged.

Constraint M3: mixed output formats for the same contract are forbidden unless explicitly declared.

### Invariants

Invariant T1: tool contract identity remains explicit through declared name and dispatch mapping.

Invariant T2: lifecycle stages remain ordered as parse, validate, dispatch, execute, respond.

Invariant T3: remote auth helpers may enrich payloads but do not redefine contract names.

Invariant T4: a failed repository resolution remains a hard failure for execution contracts and cannot degrade into a best-effort operation on another repository.

Invariant T5: loading the complete status of one repository cannot cause another repository to disappear from the workspace overview.

### Validation Criteria

Validation is satisfied when [MCP](wiki.html#definition-mcp) clients can call declared tools with schema-compliant inputs, receive deterministic success or explicit error payloads, observe consistent lifecycle behavior across invocations, and confirm that invalid repository paths never execute against a different discovered repository.

[gitAgent](wiki.html#definition-gitagent) must preserve the responsibilities, boundaries, and observable results stated in this specification.
