# explorer Agent Guide

## Scope

Explorer is the AchillesIDE workspace shell. It owns the routed file browser, preview/editing surfaces, static-agent behavior, runtime plugin hosting, and the dependencies that attach domain agents to the IDE.

## Mandatory Reading Order

1. Read the nearest parent `AGENTS.md` for workspace-wide rules.
2. Read `../docs/index.html` for the local documentation entry point.
3. Read `../docs/specs/matrix.md` and the relevant local DS files before changing behavior.
4. Read `../docs/specs/DS002-ploinky-runtime.md` before touching auth, routing, guest access, MCP, HTTP services, files, logs, or runtime configuration.
5. Read `../AGENTS.md` for coding style, module structure, and test-organization rules when that file exists; otherwise inherit the parent repository coding-style authority.

## Current Skill Catalog

- No local skill catalog is declared for this agent.

## Repository Rules

- The DS specifications are the source of truth for local contracts and invariants.
- When source code changes behavior, interfaces, architecture, workflows, security boundaries, or runtime configuration, update both the HTML documentation and the DS specifications.
- Keep DS numbering gap-free within each specification set. Preserve existing local numbering conventions unless a migration updates all links in the same change.
- All documentation, specifications, and code comments must be written in English.
- Do not add imported-skill DS files or skill pages to a downstream host project's docs tree.
- Keep Ploinky runtime invariants in local context: router-mediated entry, secure-wire invocation JWTs, scoped guest mode, manifest-declared HTTP services, workspace-confined paths, and redacted logs.
- Never add AI/coding-agent attribution to commits, release notes, changelogs, generated metadata, comments, or documentation.
- `AGENTS.md` is this agent's single instruction file for every coding agent; do not add a `CLAUDE.md`.

## Runtime Defaults

Runs as the static Ploinky agent and enables coupled agents declared by `explorer/manifest.json`.

Explorer enables Soul Gateway (`soul-gateway`, held in this repository) as a Ploinky agent. That local Soul Gateway is the reference gateway for Explorer. Generated-local credentials and Router transport values are Ploinky-owned, supplied through the mounted verified Router descriptor, and must not be declared as protected legacy manifest overrides. The local Soul Gateway is the LLM hub; it does not delegate to a remote gateway. Do not use explicit deployment secrets to bypass the local gateway. Explorer's recursive graph must not enable the retired `proxies/default-local-llm` agent (`tests/unit/retiredLocalModelGraph.test.js`); its `default` and `dev` profiles enable the `local-llms/local-llm` agent (`no-wait`, from the `local-llms` repository), the `qa` and `prod` profiles do not, and Soul Gateway seeds a restricted free OpenRouter provider (bundled free-only credential, shared daily quota, internet required) with the tiers `fast`, `code`, `plan`, `write`, `deep`, `ultra`, and `web-assist`. OpenCode's free models are available through the optional `legacy-agents/opencode-free` agent, which `ploinky start explorer` does not enable; its `legacy-agents` repository is not installed by default either, so to add it to a workspace run `ploinky install repo https://github.com/AssistOS-AI/legacy-agents.git` and then `ploinky enable agent legacy-agents/opencode-free` from the workspace root. The agent wraps the unmodified OpenCode CLI; once enabled, Soul Gateway discovers it like any other agent and adds it to no tier by default: plain-text chat only, no tool calls and no images, one answer per request delivered as a single chunk after several seconds, a free quota shared by every installation that uses the bundled key, and prompts subject to the free models' data-use terms. Native OpenCode execution through RoboTeam's installed OpenCode CLI is unchanged. The `soul-gateway-settings` IDE plugin provides an admin-only settings entry and the `proxies/soul-gateway` `soul-gateway-tool-button` toolbar plugin provides an admin-only toolbar button; both ensure the agent runs and open the agent-served Soul Gateway dashboard in a maximized, administrator-only Explorer modal that embeds the Router-prefixed `/base-agent-additional-server/soul-gateway/7000/management/` URL in an iframe. Do not create a second management store, a duplicate dashboard, or a parallel settings implementation.

Explorer toolbar plugins open their surface in one shared expanded modal (`shared/ui/expanded-modal.js`, exposed as `assistOS.UI.openExpandedModal`). The modal receives a title and either an iframe URL or a WebSkel component, and owns the dragged resize, fullscreen/restore, reload, and close actions. A plugin declares its default descriptor as `toolbarModal` in its config; the host forwards it to the presenter as `pluginToolbarModal`, and the presenter may override or augment it at click time. Git mounts the reactive `git-panel` component in this shared modal; the shell exclusively owns its window controls and closing lifecycle.

## Key Paths

- `manifest.json`
- `../docs/specs/DS002-ploinky-runtime.md`
- `services/`
- `web-components/`
- `tests/`

## Validation

Run the narrowest relevant check after edits, then broaden when touching shared behavior:

- `npm test`
