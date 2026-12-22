---
title: DS002-model-strategy
summary: Separates deterministic robot lifecycle from ALA-selected coding-agent and model execution.
---

## Introduction

RoboTeam's current robot and container control path does not require an LLM.

## Core Content

Robot creation, listing, browser or desktop start, stop, log retrieval, authorization, persistence, HTTP proxying, and WebSocket proxying work without a model provider.

Advanced Language Agent, abbreviated ALA, is RoboTeam's LLM execution layer. RoboTeam owns deterministic robot, task, container, and proxy lifecycle. ALA reads the task prompt, selects a coding-agent backend, runs it inside ALA's Bubblewrap sandbox, and gives it any task-local MCP server configuration.

ALA currently supports `codex`, `opencode`, `pi`, `omp`, `claude`, `vibe`, `agy`, `kiro`, `devin`, and `auto`. With `auto`, RoboTeam omits `--ca` and ALA uses the `codingAgent` saved in the robot's `.ala/config.json`, falling back to the first available agent. RoboWork resolves each backend through its native package or release source (unless an operator pins an exact version with `ROBOTEAM_<AGENT>_VERSION`), installs it in a separate shared tool-cache generation, validates its CLI, and places the requested backend on ALA's `PATH`. Automatic selection prepares only the robot's configured coding agents. New robots configure only OpenCode. Explicit backend requests must name an enabled agent; the server retains support for multiple enabled agents. The executable cache is workspace-wide, while account and configuration state comes only from the robot home supplied through `--home`.

The ALA `--MCPServers` adapter injects task-local URL configuration into Codex, OpenCode, Claude Code, Mistral Vibe, Antigravity and Kiro. Desktop and Browser tasks without an explicit caller override omit `--ca`, leaving coding-agent selection to ALA and the robot home configuration. RoboTeam must not substitute a GUI-compatible backend. Pi and OMP have no ALA-managed MCP injection; selecting either in the Coding agent dialog displays a yellow warning that it is not compatible with Browser and Desktop executions.

RoboTeam starts ALA with the selected `--ca` backend and may forward an optional `--model` override. The robot's persistent `--home` owns personal authentication and backend configuration. RoboTeam injects task-local MCP URL overrides and the local Soul Gateway provider for OpenCode. Model names, tiers and prices must come from the gateway catalog rather than a vendor-specific list in RoboTeam. Claude Code does not use Soul Gateway and runs only Claude's own models with Anthropic credentials from its own login; `/model` lists them from ALA, which reads them from the installed CLI, so RoboTeam keeps no Claude model list.

### Soul Gateway model catalog

RoboTeam must install the same repository-owned JavaScript plugin in each robot's global OpenCode plugin directory. OpenCode's asynchronous `config` hook must fetch the local Soul Gateway `/v1/models` catalog and populate `provider.soul-gateway.models` in memory. No generated `opencode.json` or wrapper-supplied `OPENCODE_CONFIG_CONTENT` is required for the gateway. Existing unrelated provider and permission settings must remain intact.

Discovery occurs when native OpenCode initializes its provider configuration, including a new model-list process or execution. There must be no periodic polling or 60-second catalog cache. Existing native instances retain their initialized model list until reinitialization; a new OpenCode process reads the current catalog. Discovery failures must produce an explicit service-unavailable error rather than silently selecting another provider.

Exact gateway model IDs, available context/output limits and token prices must map to OpenCode metadata. Absent limits and reasoning-effort choices must not be invented. Manual terminal launches, Desktop launches, WebChat autocomplete and ALA execution must use the same installed plugin from the robot home. WebChat model discovery must run OpenCode in the same canonical cwd/home sandbox as execution so the robot-home gateway socket resolves; a model-list process must not use a sandbox that hides the robot home. The selector presents `soul-gateway/<gateway-model-id>`; inference forwards the exact gateway ID. Reading the currently selected model must not fetch the catalog. This integration must not switch the coding backend or add gateway entries to a Codex or Pi catalog.

### Model and effort selection

The robot chat `/model <model-id> [effort|default]` command validates effort against ALA native model metadata before saving. A native model ID may contain spaces; the command resolves the longest known ID and treats a single trailing token as the effort. `/model` lists models and their supported efforts; WebChat autocomplete first offers models as subcommands, then the selected model's supported efforts and `default` as argument completions, and the terminal picker asks for effort when supported. RoboTeam saves the selection atomically for the conversation's agent in the robot home `.ala/config.json` under `models` and `efforts`. That config is the single source of the robot's coding agent, models and efforts; `.roboteam/settings.json` holds no coding-agent models. RoboTeam pre-populates it with the OpenCode default, the free model `opencode/deepseek-v4.1-flash-free` served by OpenCode's native provider, when the robot enables OpenCode and no OpenCode model is set, so headless runs do not fall back to whatever model OpenCode picks on its own. A saved model is never overwritten, whether the user chose it or an earlier version recorded it as the default; choosing Default model for the robot in the coding-agent dialog records the current default, while `/model default` in a chat only removes that conversation's own choice and uses the robot's saved model. `/model default` clears both overrides for the current backend. Selecting a model without effort clears its old effort. Every execution snapshots this configuration; a running turn keeps its captured selection.

Models without effort metadata must not open an effort menu. Selecting an effort must insert `/model <model-id> <effort>`; the autocomplete catalog must not enumerate model/effort combinations at the model-selection stage.

WebChat runtime state must carry the model and optional effort together at startup, session selection, model changes, and turn selection. The header must display a configured effort beside the model in the same badge. Resetting effort must clear the previous displayed value. Turn-selection events must use the effort captured for that execution, not a later configuration read.

### Kiro selection and compatibility

Kiro uses ALA's `kiro` backend and the robot's own native login. It supports Simple, Browser and Desktop tasks through ACP V3 HTTP MCP injection, and interactive sessions through the shared native-session interfaces. Full-access remains inside Bubblewrap; the Kiro adapter rejects ask-for-approval before execution. Copilot stores its opaque `sessionId` continuation exactly as for other session-based backends. Agent lists, robot configuration, model selectors, filters and task MCP schemas accept `kiro`.

Kiro CLI 3.10.2 or newer is required. Model discovery requires a robot login and obtains native model and effort choices without inference. Observed live sessions offer effort choices for the currently selected model; selecting another model refreshes that catalog. Native usage limits and importing sessions created outside ALA's interactive bridge are unsupported. Login uses `kiro-cli login` from the robot terminal. RoboTeam and RoboWork do not forward the user's Kiro credentials into robot homes.

### Devin CLI integration

Devin CLI is available as `devin` for Simple, Browser, Desktop, Copilot and interactive coding sessions. RoboWork installs the official Linux x64/arm64 archive from the Devin release manifest, verifies SHA-256, validates version 3000.17.16 or newer, and keeps the existing generation on an update failure only when it satisfies the version pin. `ROBOTEAM_DEVIN_VERSION` selects an exact version. Robot homes own credentials under `.local/share/devin`, configuration under `.config/devin`, and rules under `.devin`; service credentials are not forwarded. Sign in with `devin auth login` in the robot terminal. Authored role skills use `.config/devin/skills/<name>/SKILL.md`. ALA handles local in-process ACP, temporary MCP configuration, models, history and cancellation. Terminal uses the original Devin UI; WebChat uses the ALA bridge and stays open when sign-in is required. The two interfaces are exclusive and use the shared explicit kill-and-resume flow. Model IDs carry reasoning variants; separate effort and account quota/reset reporting are unsupported. Organization-enforced approvals or a mandatory native sandbox can prevent bypass operation.
