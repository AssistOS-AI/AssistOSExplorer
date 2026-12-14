---
title: DS003-main-behavior
summary: Defines robot-home ownership, resident execution and controlled interactive environments.
---

## Introduction

RoboWork provides persistent robot accounts and isolated execution for RoboTeam's conversations and workflows. RoboTeam is its sole internal controller.

## Core Content

### Main Behavior Components

| Name | Explanation |
| --- | --- |
| Persistent robot homes | Keep native accounts and files separate across disposable executions. |
| Resident task execution | Run ALA and preserve tasks across controller restarts. |
| Interactive environments | Provide robot terminals, Browser, Desktop and chosen-image execution. |

### Persistent robot homes

RoboTeam creates or configures a robot through `robot_ensure`, `robot_config_set` and related tools. RoboWork keeps its home at workspace `.data/robots/<id>/home` and presents it as `/home/<id>`. Confined helpers prepare and inspect home configuration without following robot-controlled links into another home. Deletion refuses active runs or GUI resources and removes the home, sockets, terminal state and git credential record while preserving run history for normal release and retention. Administrator plain-terminal access and indirect workflow prompting retain the limits stated in DS002. RoboTeam may configure a robot’s GitHub connection and personal token with an active method; RoboWork keeps the token encrypted outside each robot's home and mounted execution directories and serves it to git in the robot's processes through a credential helper and the robot's own socket, never writing it to the home. A verified RoboTeam-only read also supplies the active credential to gitAgent for users’ selected-robot Git operations. The default robot’s active method supplies Ploinky’s workspace credential (DS002).

Startup upgrades existing OpenCode homes to V2 while preserving original snapshots, stored accounts and native conversation identities. Robot status remains available during migration; operations wait for a completed migration or return a visible failure. Restart retries interrupted work without replacing the original backup. The migration and offline recovery boundaries belong to DS002.

### Resident task execution

RoboTeam starts a conversation turn, task or workflow phase with `run_start`. RoboWork starts ALA using the selected robot's home, the admitted project folder as the one writable place, the rest of the workspace read-only at its canonical path with `.data`, `.ploinky`, `.ploinky-box` and the root `.env` masked as empty entries, read-only skills and per-run callback channels. RoboWork adds the workspace itself; a `run_start` caller cannot grant, widen or remove it. `run_read`, `run_input` and `run_stop` carry output, messages, callback replies and cancellation. Native inference uses ALA and the runtime-configured providers, including the robot-specific Soul Gateway socket. Robot code receives no Ploinky credential. Run metadata and logs live in `/robots/<id>/runs/<runId>` separately from the service state at `/root`. Startup rebuilds the run-ID inventory from stored metadata, including runs retained after robot deletion. The authoritative run inventory lets RoboTeam reattach after restart; RoboWork restart interrupts runs. Bounded logs, startup retention and replay semantics are specified in DS002.

A failed native account invocation must expose a bounded availability category to RoboTeam so it can select a compatible replacement. Successful execution, cancellation, assistant/tool text and robot-declared task failure must not supply that signal. DS002 defines the classification and persisted `run_read` field.

### Interactive environments

An administrator can open the original coding-agent terminal or use its ALA WebChat adapter in the same robot home. Adapters supporting both interfaces share a process; other adapters retain an exclusive launch interface until the user explicitly stops the process and resumes the conversation. RoboWork supplies structured conversation observations through the confined home helper; the Router owns browser input and process authorization. DS002 defines the bounded transcript and native-terminal fallback.

RoboTeam requests `gui_ensure` to open Browser or Desktop and displays the returned authenticated RoboWork session URL. The same home is available at `/config` and `/home/<id>`. Administrators choose a robot and an Environment through the RoboWork terminal profile source. A coding agent terminal opens a robot's coding agent instead of its shell, in the same sandbox; `ploinky cs` lists the robot's coding agents and the conversations a person started in the current folder, resumes one or starts a new one, and every terminal appears among the Live Sessions (DS002). Open Terminal Here defaults to an eligible running agent with the original home and selected folder; ordinary processes in that agent can access the home. A live terminal retains the target's configured mounts and authority, and its selected folder may be read-only. A workflow Environment starts a new container from the selected agent image. RoboWork's sandboxed executions show the workspace read-only next to the writable working folder, and keep sibling homes, private service data and service loopback unreachable. Image selection does not reuse the running target's programs, credentials or localhost. DS002 defines the mounts, proxy ownership and network limits.

Supervised interactive pairs add a private worker-control MCP channel to the supervisor terminal. The Ploinky Router relays its three bounded operations to the paired worker, while task/result files preserve the user-visible record. This is interactive terminal control, separate from resident robot jobs. Closing the CLI leaves control and the user-configured session timer active. Expiration asks the worker directly, and YES or a failed check closes both role processes and their descendants; channel ownership, isolation and timeout semantics are defined in DS002.
