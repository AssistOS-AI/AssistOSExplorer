# RoboTeamAgent

RoboTeamAgent is a globally enabled Ploinky dependency that manages workspace-scoped robots, persistent coding-agent homes, visible GUI containers, and asynchronous ALA tasks. A robot is identified by its id: internal workspace agents list robots and run them by `robotId`, and every service addresses a robot by id. Its name is a workspace-unique display label that administrators can change; the permanent `default` robot keeps its name, and no other robot can take it. Only administrators create, rename or delete robots. Advanced Language Agent, abbreviated ALA, is the LLM execution layer. RoboTeam owns deterministic robot and container lifecycle; ALA runs the prompt through Codex, OpenCode, Pi, OMP, Claude Code, Mistral Vibe, or Antigravity CLI. RoboTeam prepares shared CLI installations dynamically. Robot shells expose every coding agent, while ALA receives only the robot's configured selection. New robots enable only OpenCode. The task-local MCP adapter connects Codex, OpenCode or Claude Code to the selected GUI server, so GUI tasks resolve to one of those backends while Pi is limited to Simple tasks.

The default robot is also the Explorer copilot. Every robot exposes the shared CLI/WebChat wrapper through `ploinky cli roboTeamAgent --robot <name>`. Use `/session`, `/tasks`, `/model`, `/permissions`, and `/skills use copilot,set/skill`. See [robot commands and message transport](docs/operations.html#robot-commands) for the complete reference, including `/session new`. The front copilot catalog is available only to default, which automatically mounts `bash` and `launch-gpt-researcher`. Every robot opened in WebChat also receives the required, read-only `list-workflows` and `launch-workflow` skills. The wrapper stores conversation sessions and task records in the opened folder under `.roboteam/`, where ALA also writes the conversation text under `.ala/sessions/`; records are not stored in or read from robot-scoped locations.

Before HTTP readiness, startup ensures the ordinary robot named exactly `default` exists. It reuses an existing record and home unchanged, or creates one through normal registry logic. Concurrent startup and ordinary creation cannot duplicate the name. This robot has no fixed ID or special marker, but it is permanent: every deletion path refuses it. Registration does not copy credentials, download tools or start a GUI.

A robot can hold one set of GitHub credentials, which users save from gitAgent. RoboWork stores the token encrypted and serves it to the robot's git through a credential helper, so it never enters the robot home; RoboTeam only decides who may change it: anyone signed in may fill an empty robot, the saver may replace or remove their own credentials, and only administrators may overwrite or remove someone else's. Robot cards show the GitHub login, the saver and the date, with a confirmed Remove git credentials action. The default robot's credentials are also used by `ploinky update`. See [Robot git credentials](docs/operations.html#git-credentials).

Each robot runs independent CLI conversations concurrently. Desktop and Browser have one graphical ALA slot; additional graphical tasks enter that robot's FIFO queue and start after the active task reaches a terminal state. The three start tools are native asynchronous Ploinky tools: the start call returns Ploinky task metadata, intermediate ALA messages appear in the task log, and the task becomes completed or failed when the ALA process exits. Desktop and Browser callers obtain the authenticated Selkies URL through the matching session-URL tool once the graphical runtime is ready.

A robot retains at most one GUI container after its ALA task stops, so a person can inspect the final visible state. RoboTeam reuses the container when the next graphical task has the same mode and resolved cwd. A different cwd or mode removes the idle retained container and starts one replacement with the requested `/workspace` mount. A Simple task starts no new container and does not remove a retained GUI container.

Desktop tasks use the current computer-use-linux release behind the current Supergateway package on a loopback-only Streamable HTTP bridge. Browser tasks use the current Playwright MCP package connected through CDP to the Chromium window shown by Selkies. These tools are resolved and installed into a persistent shared cache in the background at service startup instead of being baked into the images or declared in RoboTeam's `package.json`. In both modes RoboTeam starts ALA separately, gives it the caller's `cwd`, derives `--home` from the robot's persistent home, and injects the MCP bridge URL without rewriting saved backend configuration; ALA translates the URL into transient Codex configuration, process-only OpenCode remote `mcp` entries, or a Claude Code `--mcp-config` with `--strict-mcp-config`.

The dashboard and `openDesktopForRobot` also start a desktop without ALA. Startup prepares the current Codex, OpenCode, and Pi packages, plus OMP (with Bun), Claude Code, Mistral Vibe (through uv) and the Antigravity CLI (from Google's release manifest). A desktop mounts every coding-agent generation read-only and the matching immutable shell directory. The container PATH exposes all coding-agent executables while retaining LinuxServer's `/lsiopy/bin` directory required by Selkies. The robot home is mounted at `/config`, and ALA later receives that same directory through `--home`. Login and configuration created with `codex`, `opencode`, `pi`, or `claude` in the desktop or terminal therefore remain specific to that robot, while every robot shares the executable cache.

Claude Code is the fourth coding agent and, like Codex and OpenCode, can run Desktop and Browser tasks. All robots share one installation of the npm package `@anthropic-ai/claude-code`, passed to ALA as `CLAUDE_BIN`. To log a robot in, an administrator opens the robot's Terminal, runs `claude`, and logs in as usual; RoboTeam never handles those credentials. The robot shell sets `CLAUDE_CONFIG_DIR="$HOME/.claude"`, ALA receives `<robot home>/.claude`, and GUI containers receive `/config/.claude`, so the login, Claude Code's settings and its native sessions all stay in the robot home. Claude Code does not use Soul Gateway. `/model` in WebChat lists Claude's own models as ALA reads them from the installed CLI.

ALA itself runs in the outer RoboTeam container and starts the selected coding agent inside Bubblewrap. RoboTeam must be enabled in Ploinky global mode and invokes the workspace checkout at `/workspace/AdvancedLanguageAgent/bin/ala.mjs`, so local ALA contract changes such as `--home`, `--cwd`, and `--MCPServers` are available immediately during development. Invoking a real entrypoint also avoids the incorrect relative ESM resolution caused by Ploinky's Node.js symlink-preservation flags when an npm `.bin` symlink is used. RoboTeam enables ALA's structured event stream, forwards each coding-agent message to the native Ploinky task log, and keeps ALA's final standard output as the task result. Failed ALA tasks include a bounded diagnostic tail in the internal error.

The current nested RoboTeam environment cannot mount a private procfs inside an additional Bubblewrap user namespace. ALA probes the normal `--unshare-user` path first. When that specific probe fails, it keeps separate PID, IPC, and UTS namespaces and a private `/proc`, uses the outer container's admitted mount capability only while Bubblewrap constructs those mounts, and applies `--cap-drop ALL` before starting Codex. The filesystem remains read-only except for the selected cwd and controlled robot home, and the environment remains filtered. This is not an unsandboxed fallback: if neither private-proc path works, ALA fails closed. Codex also disables its redundant native sandbox because the complete Codex process already runs inside the ALA Bubblewrap boundary.

RoboWork stores robot homes at workspace `.data/robots/<id>/home`, mounted in its service at `/robots/<id>/home` and exposed to robot programs at `/home/<id>`. Service state is separate at `.data/agents/roboWorkAgent`, mounted at `/root`. Robot sockets, run history and terminal stubs live beside the home in `run`, `runs` and `terminal`. Credential records live at `/robots/.credentials`; the workspace default token uses `.data/dpu-data/git-credentials/credentials.json` through `/git-credentials`. RoboTeam reaches this state through RoboWork tools and has no `/robots` mount.

Creating a robot creates metadata and persistent directories only. It does not copy Codex, OpenCode, Pi, Claude Code, ALA, computer-use-linux, Playwright MCP, or an operating system into the robot. RoboWork's service startup prepares shared generations under its `/root/tool-cache`; every robot mounts or discovers those generations together with its own home and cwd. An immediate request shares and waits for any pending preparation it needs.

AchillesCLI's front copilot automatically mounts the builtin `bash` and `launch-gpt-researcher` skills. `launch-gpt-researcher` starts `legacy-agents/searchAgent` and `legacy-agents/GPTResearcher`, and no Explorer deployment installs the `legacy-agents` repository by default, so the skill works only after an administrator installs it with `ploinky install repo https://github.com/AssistOS-AI/legacy-agents.git`. Like every robot opened in WebChat, it also receives `list-workflows`, which lists the workspace workflow types, and `launch-workflow`, which starts one. Its prompt carries no workflow catalog. `launch-workflow` calls `roboflow_start_flow` through the scoped runtime channel, which submits a native asynchronous Ploinky task, attaches it to the background observer and returns immediately. The background task carries the flow's monitoring link. The copilot cannot launch individual robots or control a flow after starting it.

## Shared proxy pool

The shared proxy pool lives in the optional [proxyAgent](https://github.com/AssistOS-AI/PloinkyProxies) Ploinky agent, whose page lets administrators add provider accounts (Webshare through its API key, or a pasted list of `http://user:pass@host:port` proxies from any provider) and see the proxies. RoboTeam leases one proxy per robot from it through the Router. While an enabled or draining account lists proxies, every Browser or Desktop workstation receives one proxy and keeps it across sessions, and with no free proxy the workstation does not start. Without proxyAgent, without accounts or proxies, or with every account disabled, workstations connect directly. Each robot card shows the proxy it holds, with the exit address, timezone and language, and an administrator can release it from the robot's menu. Chromium in both modes is fixed to the robot's proxy by a managed policy, including the Chromium that Playwright MCP drives, and WebRTC cannot use direct UDP. A proxied workstation also takes the timezone and language of the address its proxy presents. Proxy credentials reach the RoboTeam service only in memory: each workstation reaches its own loopback relay, which adds them. See [DS008](docs/specs/DS008-proxy-pool.md) and [Proxy operations](docs/operations.html#proxies).

**Import CSV** in the Robots tab lets administrators create robots from a CSV of email addresses. Only the email column is kept; passwords and other columns are dropped in the browser. RoboTeam creates one robot per new address, named exactly by the address, and skips addresses that already name a robot. A robot named by an address owns that mailbox: its Browser and Desktop tasks are told that the address is theirs and that a person signs the mailbox in to the robot's Chromium; robots never receive passwords and must not sign in or recover the mailbox themselves. See [DS009](docs/specs/DS009-robot-email-identity.md) and [Email robots](docs/operations.html#emails).

## Private ScriptaHub drafts

A directly authenticated administrator can reserve a new ScriptaHub submission for a private draft. This Linux pilot is off by default. Use synthetic submissions, test accounts and isolated storage. Normal admission and funding rules still apply. The private draft leaves the ordinary task queued and excluded from normal processing. It cannot settle credits, publish or start an ordinary robot.

Choose one workflow for all three services. Finish or revoke outstanding runs and resolve pending intake under its original settings before changing workflows. The original proposal configuration grants no access to manuscripts.

| Workflow | Eligible input | Result |
| --- | --- | --- |
| `documentGraphDigest` | One inspected book proposal with up to 64 KiB of string fields and no attachments | A private proposal draft |
| `manuscriptGraphDigest` | One inspected manuscript with 1–8 PDF or DOCX files in upload order, up to 50 MB each and 100 MB combined, and up to 16 KiB of form fields | A private editorial draft based on all text sections |

Both workflows require an automatic firewall pass. Borrowed editions, annotations and changes to existing books are ineligible. A manuscript can include a separate cover. The firewall checks it and ScriptaHub verifies its fingerprint. The reader receives only text and form fields. ScriptaHub extracts each PDF page or the Word document body, including tables. Scans without selectable page text need OCR before submission. The reader does not interpret images, Word headers, comments, notes or layout.

ScriptaHub limits extracted text to 2 MiB including document separators. It refuses incomplete extraction or excess text. RoboWork makes one model request per section of up to 48 KiB, then one request to combine the ordered notes. A manuscript can require up to 45 model requests. Choose a model with enough context for these inputs. Every request runs through a fixed worker in Bubblewrap and a broker in RoboWork. No worker has a workspace, shell, direct network, general tool channel or publishing authority. Ordinary workflows and scheduled jobs keep their existing permissions.

To inspect both configuration digests, run this command from `roboTeamAgent`.

```sh
node --input-type=module -e "import {documentGraphDigest, manuscriptGraphDigest} from './server/document-action-scope.mjs'; console.log({documentGraphDigest, manuscriptGraphDigest})"
```

All three services need separate private, regular JSON files with mode `0600` in service storage, outside robot and workspace mounts. Set `version` to 1, use the same `policyId` and set `graphDigest` to the chosen digest in all three files. Select submission IDs before upload. Provision trust separately from workspace configuration.

| Service and default file | Additional settings |
| --- | --- |
| RoboTeam `/root/roboflow/document-controller.json` | `robotId`, approved `submissionIds`, `controllerKey` as a private Ed25519 PKCS#8 PEM, and distinct `libraryKey` and `readerKey` values, each 32 random bytes encoded in base64 |
| ScriptaHub `/data/server-state/document-reader.json` | Matching `submissionIds`, public Ed25519 SPKI PEM in `controllerKey`, and the library key in `channelKey` |
| RoboWork `/root/server-state/document-reader.json` | Public Ed25519 SPKI PEM in `controllerKey`, reader key in `channelKey`, and the approved gateway `model` |

Only a directly signed administrator can use `POST /api/roboflow/document-runs`. Send `action` equal to `reserve` with `submissionId` to obtain a run ID before dispatch, or `start` with the same input to run immediately. Use `status`, `resume` or `revoke` with `runId`. Only run ID, state and generation are returned with the success flag. A paused run can retry using its receipts. If a run stays in `revoking`, restore receiver connectivity and the original trust settings, then resume. A replacement needs both version 2 acknowledgements and confirmation that ScriptaHub has no stored draft. A save that succeeded before a lost reply or cancellation completes the original run. If a peer is unavailable or returns an older receipt, the turn stays in recovery.

On a paused manuscript, resume reuses completed section receipts. An interrupted model request with an unknown outcome requires revocation before a replacement. A successful save leaves only the private draft in ScriptaHub and clears the active text sections and reader notes on revocation. The status route never returns these contents.

From the Explorer root on an isolated Linux host, run `ROBOWORK_REQUIRE_BWRAP=1 node --test tests/integration/document-isolation.test.mjs tests/integration/manuscript-reader.test.mjs roboWorkAgent/tests/document-*.test.mjs`. This requires Bubblewrap, flock, Python 3, Poppler, and sibling ScriptaHub and Ploinky checkouts or their paths in `SCRIPTAHUB_ROOT` and `PLOINKY_ROOT`. The tests use synthetic keys, scan decisions and model replies.

## RoboFlow team workflows

RoboFlow owns directed task graphs end to end. Administrators create and edit global workflow types with prompts, skill selections and terminal, desktop or browser modes. RoboFlow chooses a matching robot at each visit and follows directed connections. The protected Standard development workflow (id `default`) has one task using the default robot and requires a caller-selected execution mode. The front copilot lists types and starts a workflow through `roboflow_start_flow`; it does not drive individual phases. SQLite retains immutable run graphs and task instances, with output files in the working directory and ordinary flow pages for monitoring and continuation. See [DS007](docs/specs/DS007-roboflow-team-workflow.md).

The **Cron jobs** tab lets administrators schedule a saved workflow at an interval or one or more daily times in an explicit time zone, with an optional **Prompt** each run starts with; left empty, runs inherit the workflow's default objective. Generic Standard development and Code Development require a prompt. Results default to workspace `cron-jobs-results`, created on save. **Change folder** opens a workspace directory browser with **New folder** and **Use this folder**; **Use default** restores the default. No absolute path entry is needed. Every run of a job works in one job folder below it, named after the workflow and the job, so each run sees what earlier runs left. The running RoboTeam service launches jobs through the same graph pipeline. Jobs persist across restart, but missed slots are skipped and the same job never overlaps its previous running or paused execution. Cards expose upcoming timing and the last run. The **⋮** menu groups **Run now**, **Enable/Disable**, **Edit job** and confirmed **Delete job**. Run now resets an enabled interval from the attempt time or selects the next configured daily occurrence; disabled jobs remain disabled after a manual run. Disabling or deleting a job leaves an already-started workflow intact. See [Cron job operations](docs/operations.html#cron-jobs).

Workflow `defaultObjective` captures the original generation request, with description or ordinary task prompts used for manual and legacy definitions. Explicit WebChat objectives take precedence; unchanged workflows may run with their default. Resolution and graph capture use the same SQLite transaction. Old executions retain their objective, while inheriting jobs resolve the latest saved default at each launch.

## Development

Administrators use each robot’s Manage skills dialog to register a repository Ploinky lists, by name, checkout path or HTTPS URL. A robot saves only the repository name and a flat list of active skills; locations, skills and skillsets come from the Ploinky listing on each use. Optional root skillsets.md declares named subsets selected as `repository/skillset name`. `robot_list` returns the robot description, available sets and skill frontmatter descriptions. Task calls accept comma-separated `skillSets` or its `skillset` alias for whole sets and `skills` for qualified names such as `documents/read-pdf`. AchillesCLI launch JSON also accepts arrays. Direct chat omission on the default robot selects only the copilot skillset; other robots default to empty. WebChat adds `list-workflows` and `launch-workflow` as required skills outside any selection. Workflow tasks use their configured selections: a repository's named skillsets or, when it declares none, its individual skills. Delegated task omission selects no skills. RoboTeam stores a conversation policy reference before enqueueing and captures current selected files after queue wait. RoboTeam installs the selected live links in the working directory and ALA receives no skill options; continuation resolves the current policy unless explicitly pinned. Imports and task catalogs are private robot data, separate from the shared tool cache.

`Delete robot` in the dashboard is administrator-only and requires confirmation, no unfinished tasks, and no retained container. It permanently removes that robot's home, imported repositories and task catalogs. RoboWork run history and project conversations survive robot deletion; normal run release and retention still apply. Removing a repository makes its skills unavailable to live executions; a policy that still requires that source fails until explicitly changed. Pinned catalogs retain their captured bytes. Legacy path manifests remain unchanged and require explicit pin recovery before reuse. Source repositories remain untouched. See [Robots & Runs](docs/operations.html) for selectors and examples.

```sh
npm test
npm run check
```

The canonical runtime, desktop, and browser image definitions live in `container-image-builds/images/roboteam-agent`. The published defaults are `assistos/roboteam-agent:runtime`, `assistos/roboteam-desktop:runtime`, and `assistos/roboteam-browser:runtime`. Desktop derives from a digest-pinned LinuxServer Webtop image. Browser derives from a separate digest-pinned LinuxServer Chromium image. Both outputs are custom RoboTeam images, but their graphical stacks come from LinuxServer and account for most of their size. The browser image is separate but currently close to the desktop image in size because both include Selkies and a complete graphical runtime.

RoboTeam resolves current tool versions at startup and rechecks them on demand after the fixed six-hour interval. Shell, Desktop and Browser tools prepare concurrently after HTTP listening, so downloads do not delay service readiness. Preparation reports each family in service logs; a failed family does not stop the service, and a later request retries it. Startup creates no robot GUI session. A cache hit avoids another installation. A new version is installed in a unique staging directory, probed, stamped, and atomically activated. Concurrent requests share the same preparation promise; failed resolution or installation falls back to the last valid generation. The graphical base images remain digest-pinned. The Podman publication workflow uses the immutable stable base recorded in the image source lock, with Podman 5.8.7 and the `roboteam-runtime-v6` contract. Installation requires a successful exact Podman version check and the executable image initializer before preparing persistent data. Installation and service initialization run `/usr/local/bin/roboteam-podman-init` before using the engine. The helper establishes disposable tmpfs storage at `/var/lib/roboteam-podman` and preserves images under RoboWork's `/root/podman/images`.

See [the documentation](docs/index.html) and [the design specifications](docs/specs/matrix.md) for the complete contract.


A repository may define `skillsets.md` at its root:

```markdown
# report-review

## Description

Use when a report needs PDF inspection and a written review.

## Skills

- read-pdf
- write-doc

# pdf-inspection

## Description

Use when only the PDF needs inspection.

## Skills

- read-pdf
```

Each member must match a skill's `name` in `SKILL.md` from that repository. The skillset name is its Markdown heading; no version field is required. No file means no declared skillsets. Choose the described combinations returned by `robot_list` and select them through a workflow member's `skillSets` parameter or `roboflow_create_workflow`.

Repositories without declared skillsets expose each active skill’s name and description, grouped by repository name, in robot discovery and the workflow member configuration, and toggle one skill at a time. Individual selections use `repository/skill-name` in `skills` and combine with selected skillsets. Delegated tasks never receive copilot automatically; the front copilot's direct default chat initially selects only the copilot skillset. Explicit empty selection stays empty. Resume captures current selected files unless pinned.

See [Skills & Skillsets](docs/skills.html) for repository management, Markdown definitions and the execution catalog flow.

RoboTeam does not scan the workspace for instruction skills. Skill sources are the bundled catalog and repositories registered on the robot, resolved through the Ploinky marketplace endpoint; live conversation policies capture the current registered files at execution start. See [local skill discovery](docs/local-skills.html).

The creation form uses OpenCode automatically. Administrators choose one coding agent in the dialog opened by Coding agent on an existing robot card, which also displays the enabled agent. Stop the workstation and tasks before changing it, then open a new chat or terminal. The API retains support for any nonempty `codingAgents` combination. Existing robots without this field retain all seven until configured. The robot home's `.ala/config.json` records the selected agent as `codingAgent` and holds one model and effort per agent; changing the agent keeps the models chosen for the others, and `/model` writes there. See [coding-agent configuration](docs/operations.html#coding-agents).
