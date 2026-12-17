# securityMonitorAgent Agent Guide

## Scope

securityMonitorAgent is the administrator-only Security Monitor. It consumes Ploinky's private process inventory stream, applies fixed rules and the per-agent normal list, optionally scans files with YARA-X and asks an AI model for a second opinion, stores findings in SQLite, alerts administrators on an Explorer page, and exposes administrator tools. This version sends no e-mail: alerts are the findings on the admin page plus an open-findings ("N High") indicator on the admin account-menu entry, so an administrator sees them only when Explorer is open. It never stops an agent itself: the stop button is the Explorer page's audited call to Ploinky's Marketplace. Where code and documentation differ, the code wins and the documentation must be corrected in the same change.

## Mandatory Reading Order

1. Read the parent `../AGENTS.md` for workspace-wide rules, coding style, module structure, and test-organization rules.
2. Read `docs/index.html` for the local documentation entry point and its implementation status table.
3. Read `docs/specs/matrix.md` and the relevant local DS files before changing behavior.
4. Read `docs/specs/DS001-coding-style.md` before changing code or tests. It also holds the only authorization of LLM use.
5. Read `docs/specs/DS002-runtime-and-storage.md` before touching the manifest, supervisor, core, socket, store, retention or limits.
6. Read `docs/specs/DS004-detection-and-findings.md` before touching the stream client, rules, normal list, scanner or AI opinion.
7. Read `docs/specs/DS005-admin-alerts-and-access.md` before touching authorization, the tools, the stop button or the alert indicator.

## Repository Rules

- Specifications use only `title` and `summary` frontmatter, with `title` equal to the filename stem. Keep DS numbering contiguous, reserve `DS003-main-behavior.md` for the principal product behaviors, and use `Introduction` and `Core Content` without a `Conclusion` section. Keep paragraphs unwrapped and update `docs/specs/matrix.md` with the specification set.
- The DS specifications in `docs/specs/` are the source of truth for local contracts and invariants. Preserve the numbering `DS000` to `DS005` and keep `docs/specs/matrix.md` in sync with the DS files.
- When source code changes behavior, interfaces, architecture, workflows, security boundaries, or runtime configuration, update both the HTML documentation in `docs/` and the DS specifications. Keep the status table on `docs/index.html` and the limits on `docs/limits.html` current.
- Do not put a pipe character inside a table cell of a DS file or of `matrix.md`: the specification viewer splits cells on every pipe.
- All documentation, specifications, and code comments must be written in English.
- Exactly one process opens the database: `server/core.mjs`. The tool scripts and the scanner reach it through `lib/ipc.mjs`. Never open the database anywhere else.
- The local socket has two secrets: the AgentServer and the tool scripts get only the administrator secret, the scanner only the internal secret, and the core takes the caller class from the secret that matched. Never hand the administrator secret to the notifier or the scanner, and never read the class from a message field.
- Authorization comes only from the verified invocation grant: `lib/admin.mjs` requires a user actor with the `admin` role and without the `guest` role. A user name, a user id or a principal id is never a substitute. Do not copy Workspace Monitor's helper.
- Every mutation writes its audit row, with the administrator's verified identity, in the same transaction and before it answers.
- Program names and command lines are attacker-chosen text: store and show them as text, never interpret them.
- Rule and baseline functions (`lib/rules.mjs`, `lib/baseline.mjs`) are pure; the processor takes them by injection.
- LLM use is limited to the optional AI second opinion in `lib/aiOpinion.mjs`, routed only through achillesAgentLib, off until an administrator picks a robot, coding agent and native model, and never lowering a severity or closing a finding (DS001). Its stored low-risk answer may only label a finding and suggest learning its program; the normal list changes only through the administrator's audited `learn` action (`lib/learn.mjs`). Do not add another LLM interaction without a new explicit contract.
- No credential variables, no `/root` volume and no csvMailAgent entry in `manifest.json`.
- Never add AI/coding-agent attribution to commits, release notes, changelogs, generated metadata, comments, or documentation.
- `AGENTS.md` is this agent's single instruction file for every coding agent; do not add a `CLAUDE.md`.

## Runtime Defaults

`manifest.json` uses the pinned `docker.io/assistos/security-monitor` image (YARA-X 1.25.0 and a filtered YARA Forge core package), starts `node /code/server/supervisor.mjs`, declares `routerAccess.workspaceProcesses`, enables `roboTeamAgent global no-wait`, and sets `SECURITY_MONITOR_DATA_ROOT` to the automatic private home `/root`. `mcp-config.json` declares the `security_monitor_*` tools, all tagged `admin`, run through `tools/security_monitor_tool.sh`. The supervisor starts the core and the scanner. On an image without `yr` and rules the scanner reports itself unavailable. `mcp-config.json` declares eighteen tools.

## Key Paths

- `manifest.json`, `mcp-config.json`
- `server/` (supervisor, children list, core, scanner, and the unwired `notifier.mjs`)
- `lib/` (stream client, store, processor, rules, baseline, ipc, settings, admin, `ops/`, `scanner/`, `notifier/` (deferred, unwired), AI opinion, YARA, evidence, Router file client)
- `tools/` (the tool dispatcher)
- `IDE-plugins/security-monitor/` (the Explorer page and the stop button)
- `docs/` and `docs/specs/`
- `tests/` and `tests/fixtures/` (produced by `tests/fixtures/generate.mjs` from the real Ploinky sampler)

## Known behavior and status

The scanner, the AI second opinion and the page are wired into the running agent. E-mail alerts are deferred by the project owner: the notifier modules and their unit tests stay in `lib/notifier/` unwired, the CSV Mail alert tools are not part of this delivery, there is no `security_monitor_notify_status` tool, `status_get` has `openFindings` and no e-mail state, and `settings_update` refuses `email`. The rule package drops 417 rules without an effective licence and 128 GPL rules by the owner's decision, so their coverage is absent. What is still pending is live acceptance, a decision on the sampling cadence (about 2.17 percent of one core at 1,000 processes against a target under 2 percent), and the registrations that depend on a commit. A core restart judges the running programs once more, which raises the counts on existing findings by one, and this is not fixed in this version. The status table on `docs/index.html` is the one place that tracks wiring and pending items, so update it with every change that moves one.

## Validation

Run the narrowest relevant check after edits, then broaden when touching shared behavior:

- `npm test` (runs `node --test tests/*.test.mjs`)
- `PLOINKY_ROOT=<checkout> node tests/fixtures/generate.mjs --check` compares the stream fixtures with a Ploinky checkout.
