# securityProbeAgent Agent Guide

## Scope

`securityProbeAgent` is an administrator-only verification probe for Security Monitor. It manages bounded catalog requests, idempotent run records, independent workload supervision (`server/reaper.mjs`), signed admission/evidence verification, and the `#security-probe-page` Explorer WebSkel UI. It is test-only and must never be installed into Explorer's dependency graph, shared workspaces, QA, or production.

## Mandatory Reading Order

1. Parent `../AGENTS.md`
2. `docs/index.html` and `docs/wiki.html`
3. `docs/specs/matrix.md` and `docs/specs/DS000` through `DS004`
4. `dependencies.md`

## Invariants

- **Single DB owner**: Only `server/runner.mjs` opens the SQLite database (`node:sqlite`, WAL mode). Tools and internal reporters communicate via `lib/ipc.mjs`. Never open Security Monitor's SQLite database.
- **Single worker launcher**: Only `server/reaper.mjs` spawns fixed workers (`server/workers/*.mjs`), enforces monotonic hard deadlines, samples final counters, and deletes the two per-run directories (`/root/secprobe/runs/<id>` and `/tmp/secprobe/runs/<id>`).
- **Two IPC credential classes + supervisor channel**: `server/supervisor.mjs` creates an owner-only `0o700` runtime directory and distinct random per-generation secrets. `runner.mjs` receives `admin` and `lifecycle` secrets; tools receive only `admin` (plus emergency supervisor channel for `security_probe_stop_all` only); `reaper.mjs` receives only `lifecycle`. Compare secrets in constant time and derive caller class strictly from the matched secret.
- **Administrator authorization**: Every `security_probe_*` tool is tagged `admin` and enforces `lib/admin.mjs` (`invocation.tool` match, `actor.kind === 'user'`, nonempty `user.id`, `admin` role, no `guest` role on user or actor) in both the tool dispatcher (including reused read workers per call) and `server/runner.mjs`.
- **Fail-closed shared mode**: `default`, `dev`, `qa`, and `prod` profiles explicitly set `SECURITY_PROBE_WORKSPACE_MODE=read-only-shared`. Only `security_probe_status`, `security_probe_catalog`, and `security_probe_history` run in shared mode; missing/unknown/conflicting modes fail closed.
- **No Monitor mutations or privileged grants**: No `routerAccess.workspaceProcesses`, no Monitor settings/policy/normal-list writes, no arbitrary shell/command/file/network tools, and no credentials in history or exports.
- **Documentation & DS rules**: Specifications use only `title` and `summary` frontmatter (`title` equal to filename stem), `Introduction` and `Core Content` sections (no `Conclusion`), unwrapped paragraphs, and zero `|` characters inside table cells.

## Validation

- `npm test` (runs `node --test tests/*.test.mjs`)
