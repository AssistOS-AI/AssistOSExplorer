# AssistOS Explorer Headless Smoke Suite

This package contains the maintainable Playwright smoke suite for Explorer, WebChat, WebMeet, DPU/OnlyOffice, and GitHub plugin paths.

## Quick Start

### Optional local-llm model suite

Run `npm run test:local-llm -- --help` for the explicit interface. This Node dispatcher calls the fixed sibling `ploinky/tests/hardware-limits/verify.mjs`. The canonical runner owns authorization, staging, model inference, evidence and owned-resource cleanup. The command is opt-in; it adds no Playwright specs or default/full-suite selection.

| Profile | Canonical block / case | Required target |
| --- | --- | --- |
| `apple` | `mac-model-venus` / `LIVE-L6` | Already selected rootless libkrun machine with Venus |
| `apple-cpu` | `mac-model-cpu` / `LIVE-L7` | Same selected rootless libkrun machine, fresh workspace with GPU withdrawal before first startup |
| `nvidia` | `apparatus-model-nvidia` / `LIVE-L4` | Native Linux CUDA, no MPS |
| `cpu` | `apparatus-model-cpu` / `LIVE-L5` | Native Linux with workspace-wide GPU withdrawal before startup |
| `amd-apu` | `linux-model-amd-apu` / `LIVE-L13`, `LIVE-L9`, `LIVE-L11`, `LIVE-L12` | Separately selected Linux AMD integrated GPU host with the experimental switch |
| `amd-apu-pressure` | `linux-model-amd-apu-pressure` / `LIVE-L10` | Same AMD host, fresh cohort with a pinned raised runtime guard floor |
| `amd-apu-cpu` | `linux-model-amd-apu-cpu` / `LIVE-L8` | Same AMD host, fresh cohort with workspace-wide GPU withdrawal |

Every invocation requires `--profile`, `--action` and an absolute `--run` manifest file path. Prepare also requires absolute config and observed-pins paths. For example, using operator-selected paths:

```bash
npm run test:local-llm -- --profile cpu --action prepare --run /absolute/evidence/cpu-run.json --config /absolute/config.json --pins /absolute/cpu-pins.json
npm run test:local-llm -- --profile cpu --action provision --run /absolute/evidence/cpu-run.json --authorization /absolute/authorization-provision.json
npm run test:local-llm -- --profile cpu --action live --run /absolute/evidence/cpu-run.json --authorization /absolute/authorization-live.json
npm run test:local-llm -- --profile cpu --action cleanup --run /absolute/evidence/cpu-run.json --authorization /absolute/authorization-cleanup.json
```

Prepare maps to `prepare-live` and checks the resulting manifest's profile and block. The other actions check that binding before invocation and require the canonical execution-time authorization for that action and exact manifest. The dispatcher creates no approval. It propagates canonical exit codes; an interrupted runner, binding mismatch or missing proof cannot establish a pass.

Use separate fresh sequential NVIDIA and CPU cohorts. The Apple suite uses the selected machine and its reviewed setup/restoration envelope; it never installs, creates, switches, stops or deletes machines. A passing functional case needs canonical backend, model/image/source and nonempty inference evidence, positive generation rate, successful owned-resource cleanup and, for Apple, restoration evidence. Failed cleanup or missing retrieved artifacts keeps recovery evidence and remains non-PASS. These optional checks do not replace broader release gates.

AMD APU runs are experimental and require separately selected host pins and authorization. Run the three profiles as separate fresh sequential cohorts. The canonical runner supplies the experimental switch through exact manifest defaults and adds the pinned runtime guard floor only for the pressure cohort. Admission refusal, guard termination and cancellation each require their own case evidence. Load cancellation must observe the current runner's tensor-load marker and a continuous event sequence through idle; a missed window cannot pass. Generation cancellation (`LIVE-L12`) remains pending until its observation and settlement proof is implemented and verified. Pending or not-exercised cases prevent a passing block even when cleanup succeeds. These runs do not establish APU hardware qualification.

For a same-Mac comparison, run `apple` and `apple-cpu` in separate fresh sequential workspaces under the reviewed Apple envelope. The Linux `cpu` profile remains Linux-only. Prepare may freeze `pins.model.measurement` with the canonical scenario, comparison ID, cohort and baseline context. Later actions consume that manifest; the dispatcher accepts no scenario or parameter overrides. Without measurement pins, the single functional smoke case remains unchanged. A selected measurement case that is refused, blocked, failed or not exercised cannot count as a benchmark pass. Complete comparison evidence requires both baseline pairs, owned-action settlement, cleanup and recorded machine restoration.

Offline dispatcher checks use `node --test lib/local-llm-e2e.test.mjs` from this directory. Injected runner results prove argument binding and error handling only; they do not prove model execution.

### Robot coding agents

`npm run test:robot-coding-agents` runs `specs/11-robot-coding-agents.spec.mjs` through `scripts/run-robot-coding-agents.mjs` (Chromium headless, one worker, no retries) against one deployment, normally a local `ploinky start explorer` workspace at `SMOKE_BASE_URL=http://localhost:8080`. It signs in as an administrator (`SMOKE_LOGIN_EMAIL`, `SMOKE_SIGN_IN_METHOD`, `SMOKE_ACCOUNT_PASSWORD` or its alternatives), creates one run-owned robot with Codex, OpenCode, Pi and Claude Code, opens one robot terminal through the routes the RoboTeam Open terminal button uses (prepare, profile discovery, WebTTY session, SSE output, input; `lib/robot-terminal.mjs`) and deletes the terminal and the robot afterwards. It never touches the `default` robot and is not in `acceptance-ledger.json`.

| Test | What it proves | Needs a credential |
| --- | --- | --- |
| sandbox | The terminal is the Bubblewrap sandbox with the robot home, a private PID namespace and all four agents selected | No |
| binaries | `ps` (observed failing Codex) and the baseline tools `git`, `rg`, `curl` and `bash` are in the sandbox; other helpers (`fd`, `pgrep`, `pkill`, `infocmp`, `which`, `tput`, `clear`, `lsof`, `script`, `file`, `hostname`, `zip`, `patch`, `make`) are reported as an `advisory-missing` annotation and do not fail the run | No |
| Codex | `--version`, `login status`, the `app-server --stdio` initialize and `model/list` handshake, and the interactive client, which starts the background app-server and shells out to `ps`: the test checks that the app-server is actually running afterwards, and a recorded negative control runs the same client with `ps` hidden from `PATH` and requires the exact missing-`ps` failure. The client is signed in with a synthetic API key that no provider accepts, only inside the run-owned robot home | No |
| OpenCode | `--version`, `models`, the authenticated `serve` health endpoint, and one real turn through the Soul Gateway free OpenRouter route. The robot must list the Soul Gateway models and that route; a refusal by the provider's rate limit or quota (HTTP 429 or 402) is the only outcome that falls back to OpenCode's hosted free model, any other Soul failure fails the suite, and the verdict and summary print which route answered | No |
| Pi | `--version`, `--list-models`, and the `--mode rpc` `get_state` request. The Pi turn is always skipped: Pi has no keyless route and the suite injects no Pi credential | Skipped |
| Claude Code | `--version`, `auth status`, the stream-json `initialize` control request and the interactive client's first screen | No |
| Codex and Claude Code turns | One real turn each. Implemented but not exercised: no credential was available when the suite was written | `SMOKE_ROBOT_CODEX_API_KEY` / `SMOKE_ROBOT_CLAUDE_API_KEY`; skipped with the reason when unset |

The wrapper prints every skipped test with its reason and fails on a failure, a flaky retry, an interruption or zero passing tests. A credential is read from the environment and typed into the terminal only after `read -rs` has printed its prompt (echo off) and never written to the evidence, which is checked for secret values before it is attached as `robot-coding-agents-evidence.json`. No model runs locally. Terminal-launched interactive clients of Pi and OpenCode are not probed, because their full-screen interface waits for terminal capability replies that this headless reader does not give. The robot-run path (a RoboWork run or a Copilot chat started through RoboTeam) is not covered. On a Mac where Podman shares the workspace through virtiofs, RoboWork's `robot_models` call was reported to fail with `ENOTSUP` because the Soul Gateway socket under the robot's Soul directory cannot be listened on; the terminal path of this suite reached the Soul Gateway from OpenCode (it answered HTTP 429), so that limit was not seen here. Offline checks: `node --test lib/robot-terminal.test.mjs`.

### DGX Spark suite

`npm run test:dgx-spark` runs specs 93-97 on an NVIDIA DGX Spark (GB10, unified memory) against the Explorer deployment of one workspace, normally `~/work/testExplorerFresh` after `ploinky start explorer`. It runs on the Spark itself, through `scripts/run-dgx-spark-e2e.mjs`, with Chromium headless, one worker and no retries. It is a hardware E2E profile, not a Box release-acceptance gate, so it is not in `acceptance-ledger.json`. The wrapper records `provenance.json` (Ploinky and test checkouts, Box name, ID, image and start time) and `verdict.json`, and fails unless every discovered test passed with no skip.

| Spec | What it proves | Changes the deployment |
| --- | --- | --- |
| 93 | GB10 host facts and no foreign GPU compute; the Box gets only `/dev/nvidia0`, `/dev/nvidiactl`, `/dev/nvidia-uvm` and read-only driver binds, no privilege and the two publications; local-llm is the only agent with `ploinky.local/gpu=all` and sees the host GB10; the `unified` profile with the host pool, 16 GiB host reserve and 8 GiB floor; admission previews; the dashboard's unified-memory card | No |
| 94 | qwen2.5-0.5b on CUDA llama.cpp reaches ready with every layer on `CUDA0 (NVIDIA GB10)`, as uid 1000 with no MPS variables; three admin test prompts generate text; Stop frees the GPU and the weights are deleted | Runs and deletes a model |
| 95 | The hardware-limits gate is on and prepared (turned on with `PLOINKY_BOX_HARDWARE_LIMITS=on ploinky restart` when off) and keeps the GPU wiring; a GPU share is refused for the unified GB10 (`gpu_sharing_unavailable`, policy unchanged, panel fields disabled); a 4 CPU budget with the smallest RAM percentage unified admission accepts is applied and read back from the agent's cgroup leaf and local-llm's own budget; admission sizes the model against that budget and it runs on the GB10 without an OOM kill (whether its GPU memory is charged to the agent's cgroup is recorded, not asserted: on the GB10 it is not, so a RAM budget does not bound CUDA allocations); a smaller RAM budget refuses the Run before launch with `admission_incompatible`; clearing restores the unlimited agent | Restarts the graph once if the gate is exactly off (an unreadable gate fails); recreates local-llm; the gate stays on |
| 96 | `ploinky gpu revoke --agent local-llms/local-llm` leaves no GPU agent and local-llm falls back to the CPU profile and still answers; `ploinky gpu grant --agent local-llms/local-llm` restores the GB10 and the unified profile | Replaces the Box twice; ends with an explicit operator grant (`GPU grant: nvidia for local-llms/local-llm`), because the CLI lifts a per-agent deny only by granting |
| 97 | vLLM, experimental on unified memory: a Hugging Face model pinned to one commit is added through `local_llm_model_lookup`/`local_llm_model_add`; with `LOCAL_LLM_VLLM_UNIFIED` off vLLM is refused with the switch's instructions; `ploinky var LOCAL_LLM_VLLM_UNIFIED experimental` plus `ploinky restart local-llm` enables it, it installs from the image's runner lock, admission sizes it from the requested 0.1 GPU memory share of the unified pool, the model runs with the vLLM engine as the Box's only GPU process, and three test prompts answer; Stop, then the weights, the model, the install and the switch are removed | Sets the `LOCAL_LLM_VLLM_UNIFIED` workspace variable and puts its earlier value back (an existing `experimental` stays; anything else ends as `off`, because there is no unset), restarts local-llm, downloads about 3.9 GB of vLLM and 1 GB of weights; refuses to start when its model is left over from an interrupted run |

Inputs: `SMOKE_WORKSPACE_ROOT` (absolute workspace), `SMOKE_PLOINKY_BIN` (the `bin/ploinky` of the checkout that created the deployment), `SMOKE_BASE_URL=http://localhost:8080`, and the claimed installation's administrator sign-in inputs (`SMOKE_LOGIN_EMAIL`, `SMOKE_SIGN_IN_METHOD`, `SMOKE_ACCOUNT_PASSWORD` or its alternatives). The Box is derived from the workspace through `ploinky gpu status` and proved with its role and path-hash labels; `SMOKE_PLOINKY_BOX_CONTAINER` is refused. Select specs with `--spec 93` (repeatable); `--list` only discovers. The RAM percentages of spec 95 are computed from local-llm's own admission estimate, so they follow model or reserve changes. Spec 95 also records, in `dgx-spark/95-budget-run.json`, whether the runner's GPU memory is charged to the agent's memory cgroup on the unified GB10. Every `ploinky` call pins `PLOINKY_WORKSPACE_ROOT` to `SMOKE_WORKSPACE_ROOT` and drops an inherited `PLOINKY_BOX_HARDWARE_LIMITS`; `SMOKE_WORKSPACE_ROOT` must be its own real path. When a test fails, each spec's `afterAll` undoes only what that spec recorded (stops the model, deletes its weights, clears its limits, uninstalls a runner it installed, grants the GPU back) and writes `dgx-spark/9x-restore.json`. Offline checks: `node --test lib/dgx-spark.test.mjs`.

Run `npm run test:optional-agents` in a separate fresh cohort to prove the unchanged
four-agent default/activation workflow. This opt-in gate requires OnlyOffice, WebMeet Scribe,
WebMeet STT, and Umami to be disabled in both Marketplace and the real runtime snapshot.
It enables all four through the actual Marketplace UI (OnlyOffice in global
mode), waits for Running in the UI and independent runtime evidence, and leaves
them enabled for subsequent editor and meeting gates. It fails if any agent is
already enabled; rerunning it requires another fresh deployment. Each service
has a ten-minute startup allowance for uncached image pulls. The evidence
attachment contains only agent identities and lifecycle states.

For the official release cohort, activate OnlyOffice alone through the authenticated
Marketplace UI. Resolve its unique installed catalog reference, select `global`,
click Enable, verify the successful POST to `/api/marketplace/agents`, then require
Running in the UI and the exact enabled/running runtime. Record setup duration.
This setup does not establish a spec03 pass or change default enablement.

### Production Git and Marketplace controls

Run spec 62 against a dedicated test workspace and an account that can open Git. Set `SMOKE_EXPECT_PROD` to the expected captured mode, either `true` or `false`. Set `SMOKE_GIT_STATUS_PATH` to a local Git repository visible to gitAgent. The path defaults to `.` for workspaces whose root is a Git repository. A new, empty repository with no remote is sufficient.

From `tests/smoke`, run `npm test -- --project=chromium --workers=1 --retries=0 specs/62-prod-gates.spec.mjs`. The test reads Git status in the selected repository. Its production-denial probe supplies an invalid path to `git_pull`, so it cannot update a checkout.

## Box acceptance preflight and outcomes

Use `npm test -- --project=chromium --workers=1 --retries=0` with complete
`specs/*.spec.mjs` filenames and an escaped distinctive title grep when selecting
one case. Never use `file:line`. `acceptance-ledger.json` preserves the 44
original identities, including 24 required local outcomes and 20 separate or blocked
profiles. Spec 15 (WebAssist guest) moved to a separate profile when the default
Explorer graph stopped including `legacy-agents`; see `SMOKE_WEBASSIST` below. The recorded failures and skips remain historical observations. The
ledger and `--list` discovery authorize no live run.
Execution without explicit spec filenames is refused before the legacy no-spec
Copilot envelope can wrap a full suite. `test:quick` and `test:full` are therefore
not planned acceptance commands; select valid fresh cohorts instead.

Every selected Box profile requires `SMOKE_DEPLOYMENT_MODE=box`,
`SMOKE_PLOINKY_BOX_CONTAINER`, immutable `SMOKE_EXPECT_BOX_IMAGE_ID`,
`SMOKE_EXPECT_BOX_IMAGE_REF`, explicit `SMOKE_BASE_URL`, `SMOKE_BOX_BASE_URL`,
absolute `SMOKE_WORKSPACE_ROOT`, and an absolute `SMOKE_RELEASE_MANIFEST`.
Explicit local development instead supplies `SMOKE_SOURCE_VERIFICATION=local-snapshot`
and `SMOKE_LOCAL_SNAPSHOT_MANIFEST`; its evidence cannot establish release acceptance.
The selected Ploinky verifier must be available at the established sibling path.
`SMOKE_ACCEPTANCE=1` also selects these Box acceptance requirements.

Local browser and inspected Box URLs must name the same normalized loopback HTTP
origin, either `http://localhost:<port>` or `http://127.0.0.1:<port>`. Different
ports, hosts or spellings (for example `localhost` against `127.0.0.1`) fail before
collection; the runner never redirects the selected browser target. A trailing
slash or explicit default HTTP port may normalize to the same origin. The Router
is always published on the IPv4 loopback address, so a `localhost` origin is matched
against the exact `127.0.0.1:<port>` publication and is rejected when
`SMOKE_BOX_ROUTER_BIND_ADDRESS` selects a wildcard or host address.

A default local Explorer deployment makes UserPersisto's built-in local Google
sign-in available, and Ploinky restarts any login that starts on another loopback
origin on the provider's canonical origin
(`http://127.0.0.1:8080/auth/login` answers `303` to `http://localhost:8080/auth/login`).
While local Google sign-in is available, the canonical browser origin is
`http://localhost:8080`, so set both `SMOKE_BASE_URL` and `SMOKE_BOX_BASE_URL` to
`http://localhost:8080`. The sign-in helper still fails when authentication leaves
the configured `SMOKE_BASE_URL` origin, so `http://127.0.0.1:8080` only works for a
deployment whose provider does not canonicalize the loopback origin. The separate
`SMOKE_WEBMEET_SCREEN=1` profile keeps its exact `http://127.0.0.1:<port>`
requirement. The separately selected QA profile
retains its fixed QA origin and existing optional edge-IP validator. A configured
edge IP does not prove that the edge routes to the inspected Box. Common Box
acceptance for that split-origin profile remains blocked until owner evidence
establishes the binding. Separate QA artifacts cannot close the 24 local outcomes
or claim that common preflight proved edge-to-Box identity.

Common preflight independently verifies the source manifest, inspected Box name,
immutable image and reference, same-path workspace bind and inactive Explorer
worker descriptor. It repeats the inspection after execution and refuses changed
source/Box generations. It records image creation time, explicit pin policy and
the hard 30-minute generation limit in `profile-preflight_codex.json`. Explicit
Box acceptance disables the common image-age check; screen/network profiles retain
their existing additional image-age policies. DPU fallback discovery still requires
an image younger than four hours. Changing selection to evade that limit is not
acceptance.

### Standard release manifest and source inventory

`SMOKE_RELEASE_MANIFEST` must be a current `explorer-release-bundle` manifest
(`schemaVersion` 1) read by `ploinky/tests/release/verifyExplorerReleaseBundle.mjs`, the
verifier the runner selects in release mode and hands, as one exact absolute path, to every
spec through `SMOKE_COPILOT_RELEASE_VERIFIER`. Versionless legacy manifests, other
versions and other kinds are refused with no fallback to `verifyCopilot421Bundle.mjs`, which
still requires a separate AchillesCLI source and is kept unchanged. The local-snapshot
verifier is unchanged and remains development evidence that cannot replace release
acceptance.

The manifest holds exactly the schema version, the kind, the absolute path and SHA-256 of a
frozen source inventory, and the immutable `images.ploinkyBox.digest`. Before writing it, the
operator and an independent coordinator freeze the inventory outside every workspace and
source directory and record its SHA-256 in the reviewed task checkpoint. Completeness comes
from recursively examining the exact original-source manifests, selected agents, repos,
enable and link-install steps and Git package dependencies; the verifier proves every listed
source but cannot discover an omitted one. The inventory is a strict JSON file with the
fields `schemaVersion` 1, `kind` `explorer-source-inventory`, `roboTeam`
(`{"repository": "explorer", "path": "roboTeamAgent"}`) and `repositories`. Each repository
name maps to exactly a canonical absolute Git `root`, an exact 40-hex `commit` and a `role`
of `deployed-source` or `provenance-reference`. The required core keys are `ploinky`,
`explorer` and `achillesAgentLib`; every actual participating source (for example `webmeet`,
`OnlyOfficeAgent`, `UmamiAgent`, `local-llms`, ALA and `DocumentationSkills`) is listed too.
Never add an `achillesCLI` entry: RoboTeam is owned by `explorer/roboTeamAgent`, which the
verifier proves is a tracked real directory inside the verified Explorer checkout.

```sh
node <ploinky>/tests/release/verifyExplorerReleaseBundle.mjs write \
  --inventory /abs/evidence/source-inventory.json --inventory-sha256 <reviewed sha256> \
  --image-digest sha256:<64 hex> --output /abs/evidence/<cohort>/standard-release.json
node <ploinky>/tests/release/verifyExplorerReleaseBundle.mjs verify \
  --manifest /abs/evidence/<cohort>/standard-release.json
```

The writer validates the reviewed hash and every Git root, commit and clean state (including
untracked files and submodules) first, creates the output exclusively with mode 0600, never
overwrites, and offers no subset or filter option. Removing a dependency from the inventory
without updating its reviewed hash fails. The verified result keeps the complete source map
with each entry's role, and the native Live Sessions evidence must carry that complete map; a
three-core-only map is refused when the release evidence contains dependencies.

Unit prerequisite: unlike the other ordinary Explorer unit checks, `lib/acceptance-profile.test.mjs`
exercises the real verifier and therefore reads `ploinky/tests/release/verifyExplorerReleaseBundle.mjs`
from the sibling Ploinky checkout (`PLOINKY_ROOT` overrides the default `../ploinky`, see
`tests/helpers/sibling-roots.mjs`). It fails, never skips, when that file is absent, so publish
the Ploinky verifier before or together with this Explorer change; an older sibling Ploinky
breaks that unit run (only the opt-in acceptance runs use it today, no CI workflow does).

Role semantics follow the Box's actual AgentLib mode. An `image`-mode Box is verified
against the AgentLib commit its immutable image records, and the clean Git counterpart of
that commit must be labeled `provenance-reference` and kept outside
`<workspace>/achillesAgentLib` so it cannot select local mode; it is not proof of the
packaged bytes or of the latest deployed default-branch source. A deliberately selected
`local` mode requires the `deployed-source` label and keeps its existing commit and semantic
identity checks against the real checkout; a `managed` Box accepts either label. The Live
Sessions runtime reader still rejects managed `.ploinky/repos` source paths: list the
original clean source checkouts that the runtime actually uses.

### Standard cohorts and the 30-minute budget

The standard selection is every ledger entry whose disposition is
`required-local-acceptance` plus the `fresh-live-sessions` cohort, an actual array of 26
identities (ignore the historical `counts.total` of 44). Other profiles are outside the
selection; they are neither skipped tests nor passes. Run each cohort on a fresh deployment
bound to the same candidate and inventory pins:

| Cohort (spec) | Count | Setup |
| --- | ---: | --- |
| supporting-00 (`00`) | 2 | Default admitted graph and routed WebChat agent |
| fresh-webtty (`01`) | 1 | Own early fresh cohort, `SMOKE_WEBTTY_CORE=1`, distinct accounts and private inputs |
| optional-defaults-and-activation (`03`) | 1 | Own fresh cohort with the four optional selections initially disabled, `SMOKE_OPTIONAL_AGENTS=1` |
| supporting-04 (`04`) | 1 | Umami catalog initially disabled; the test intercepts lifecycle responses |
| official-release (`05`) | 1 | Exact title `opens a working Copilot from a newly created folder`; `SMOKE_ROBOWORK_MODEL_SETUP=1` |
| supporting-10 (`10`) | 2 | Default graph; owned upload fixtures |
| supporting-20 (`20`) | 1 | Default graph |
| official-release (`30`) | 2 | Separate public-room and media commands; primary administrator uses the toolbar; WebMeet and LiveKit ready |
| supporting-31 (`31`), supporting-40 (`40`) | 2, 1 | WebMeet and LiveKit ready |
| supporting-33 (`33`) | 1 | Umami ready, `SMOKE_UMAMI=1`, private dashboard inputs |
| official-release (`50`) | 1 | OnlyOffice globally enabled and ready, `SMOKE_ONLYOFFICE=1`, absolute candidate `SMOKE_PLOINKY_BIN` |
| supporting-60 (`60`), supporting-61 (`61`) | 1, 3 | `SMOKE_GITHUB=1`; distinct accounts; synthetic tokens rather than a real PAT |
| semantic (`70`) | 4 | Four separate exact titles, `SMOKE_OPEN_INTERPRETER=1`, `SMOKE_ROBOWORK_MODEL_SETUP=1` and real provider prerequisites |
| fresh-live-sessions (`07`) | 2 | Own fresh cohort, both cases together, `SMOKE_LIVE_SESSIONS=1`, `SMOKE_ROBOWORK_MODEL_SETUP=1`, three distinct accounts, native evidence, candidate CLI and ALA command |

The four official-release passes (specs 05, 30 twice and 50) must come from one fresh Box
generation, each in its own invocation and artifact directory. For the media pass set
`SMOKE_WEBMEET_HEADLESS=1`, `SMOKE_WEBMEET_MEDIA=1` and `SMOKE_MEDIA_TIMEOUT_MS=60000`; the
public room needs neither media flags nor a secondary account. WebMeet is disabled by
default; the primary administrator's toolbar entry activates it and waits for its runtime
before mounting the dashboard iframe. Activation queues its declared LiveKit dependency
asynchronously, so prove both runtimes ready before preflight. Prepare OnlyOffice
separately; neither Scribe nor STT is a prerequisite.
Spec 03 stays a separate fresh cohort: record its full
transitive graph (Scribe transitively enables LiveKit) and never pre-enable its four
selections. Measure startup, account and service setup, all four commands, postflight and a
margin inside the hard 30-minute generation limit. When the measured sequence cannot fit,
report a concrete scheduling blocker rather than splitting the official passes across
generations. A missing, extra, skipped, cancelled, flaky, retried, expected-failure or
zero-test outcome never counts as a selected pass.

Before lengthy execution, the runner requires the ledger's exact flags and the
selected account sign-in inputs. Supply `SMOKE_LOGIN_EMAIL` and
`SMOKE_SIGN_IN_METHOD`, with `SMOKE_ACCOUNT_PASSWORD` for `password`,
`SMOKE_TOTP_SECRET` for `totp`, or `SMOKE_EMAIL_CODE_COMMAND` for `emailCode`.
Profiles using two users require the corresponding `SMOKE_SECONDARY_*` inputs.
The WebTTY core gate (`npm run test:webtty`) also needs a third, distinct administrator that watches a
shell in Live Sessions. `SMOKE_WEBTTY_WATCHER_USERNAME` is required. `SMOKE_WEBTTY_WATCHER_SIGN_IN_METHOD`
(`password`, `emailCode` or `totp`, default `emailCode`), `SMOKE_WEBTTY_WATCHER_LOGIN_EMAIL` (default: the
username), `SMOKE_WEBTTY_WATCHER_PASSWORD`, `SMOKE_WEBTTY_WATCHER_ACCOUNT_PASSWORD` and
`SMOKE_WEBTTY_WATCHER_TOTP_SECRET` are supplied as the chosen sign-in method needs them. Never commit their values.
Browser setup verifies the configured administrator and a distinct ordinary user
through the authenticated identity endpoint. It does not print private values.
Spec04 additionally requires the installed `UmamiAgent/umamiAgent` catalog fixture, which
Explorer installs but does not enable by default;
its lifecycle interception proves UI gating, not real-agent startup.
Umami requires both `SMOKE_UMAMI_USERNAME` and `SMOKE_UMAMI_PASSWORD`. OnlyOffice
requires absolute `SMOKE_PLOINKY_BIN` for targeted restarts. Spec61 generates
synthetic tokens and needs no real GitHub PAT. Unused optional secrets are not
required. The official meeting identity requires `SMOKE_WEBMEET_HEADLESS=1`,
`SMOKE_WEBMEET_MEDIA=1`, and `SMOKE_MEDIA_TIMEOUT_MS=60000`.

### Deployed RoboTeam Live Sessions

Run `npm run test:live-sessions` from this package on a fresh, owned Box. This is the separate `fresh-live-sessions` cohort. It adds two ledger identities and preserves the historical 44 identities, with 24 required outcomes and the WebAssist guest case in its separate opt-in profile. Both browser and inspected Box origins must equal the selected loopback origin, including any custom port. Supply the existing Box/image/source-manifest inputs and an absolute `SMOKE_PLOINKY_BIN` from that exact source candidate.

The runtime guard requires the canonical RoboTeam source directly at `/code`, read-only, and `/Agent` staged under the full registered container key, read-only. It validates the current admitted dependency object through Ploinky's read-only dependency-store validator and requires its exact `node_modules` tree read-only at both `/code/node_modules` and its own canonical path. The dependency toolchain key is distinct from the container key. Inner and outer mounts must preserve these verified sources without shadows.

The source hash reader accepts distinct canonical bind names only when pinned directory and file descriptors prove the same device and inode at the original source and `/code`. The original same-path workspace source grant remains read/write; matching identities do not prove mount permissions. It reads the runtime descriptor and fences both pathnames, descriptors and roots before returning the complete digest map. Symlink staging, copied bytes, hardlinks, replacements and observed metadata changes fail. File checks use bigint identities and nanosecond modification/change timestamps, exclude access time, and limit each contract file to 4 MiB. This observational check cannot guarantee an atomic multi-file snapshot or detect every transient replace-and-restore between checkpoints. Snapshot, orchestration and delegation serialize the shared helper and retain their original `/code` imports and dependency namespace.

The primary account is the administrator observer. The secondary account is the ordinary `user` who creates the Explorer folder and starts the native WebChat turn. Supply a third ordinary account through `SMOKE_LIVE_SESSIONS_FOREIGN_LOGIN_EMAIL` and `SMOKE_LIVE_SESSIONS_FOREIGN_SIGN_IN_METHOD`. The supported methods are `password`, `totp` and `emailCode`. They require `SMOKE_LIVE_SESSIONS_FOREIGN_ACCOUNT_PASSWORD`, `SMOKE_LIVE_SESSIONS_FOREIGN_TOTP_SECRET`, or the existing `SMOKE_EMAIL_CODE_COMMAND`, respectively. Optional `SMOKE_LIVE_SESSIONS_FOREIGN_USERNAME` identifies the configured account name. All three verified IDs and account names must differ. Prepare accounts through supported password signup and authenticated role grants before running the suite. Do not place private values in commands, source, or evidence.

Set `SMOKE_LIVE_SESSIONS_NATIVE_EVIDENCE` to an absolute external JSON file collected by the operator from the selected deployment before browser execution. It records the real configured provider-backed native CLI and its cache generation. Set up the required model before collecting it. The feature cases keep that backend, model, effort, executable and version fixed. No fixture coding-agent binary or provider fallback is supported. Missing authentication, a first provider refusal, or changed native identity fails the cohort. The serial tests prevent a failed first case from launching another native attempt. A skipped remainder still fails acceptance.

For RoboWork plan acceptance, the deployment operator first installs the OpenRouter key through Soul Gateway's authenticated provider API. Every Copilot cohort requires `SMOKE_ROBOWORK_MODEL_SETUP=1`; the canonical runner refuses an unset or different value before source collection or browser execution. Authenticated account preflight calls `configureFreeCopilotRobots`, which calls `configureFreeCopilotRobot` for `default` and every deployed probe. Each uses the normal `PATCH api/robots/<id>/coding-agents` route with an authenticated `mutationRoute=roboTeamAgent` browser proof, then GET readback, selecting OpenCode with exactly `soul-gateway/openrouter-free/nvidia/nemotron-3-ultra-550b-a55b:free`. Product defaults stay unchanged. The integrated free-route cohorts use existing robots; no later-created feature probe is claimed as configured by an absent spec 09. Any later-created model probe must complete the same helper before its first turn.

`copilot-model-setup.json` records only public setup receipts. The turn observer counts browser message envelopes with visible, nonempty text that starts a model turn, including `/exec` skill submissions. Empty or malformed bodies, hidden housekeeping such as `/tasks`, other slash commands and control input do not count. An intervening non-model input on the same connection ends the preceding submission's route association, so a selection response cannot supply its missing proof. Each accepted model submission must have a matching post-submission `runtime-state` SSE event from its actual Router stream, origin, tab and page instance with that exact backend and model. The per-case `copilot-model-route.json` attachment records those events without prompt bodies. A model test with zero accepted model submissions fails. The multi-account Live Sessions fixture shares its test-owned attempts across observer, owner and foreign contexts, so observer-only contexts need no invented submission. Non-model cases do not install this turn observer. Initial model selection alone, a missing event, another backend or a fallback model fails the check. These events prove the route selected for the turn; the case's completion and native execution assertions remain required. HTTP workflow generation and execution have no WebChat submission evidence and cannot borrow this proof.

The separate Codex profiles do not become free-route passes. C5 remains NOT PASSING under the existing SET-2 and `default`-must-resolve-to-Codex prerequisite; no Codex credential is seeded for this free-route acceptance, and no OpenCode approval evidence branch replaces it. Approval or denied-mutation assertions exercised by other free-route cases retain their own scope and do not establish C5's native Codex approval behavior. This blocker does not waive the other cohorts.

| Native evidence field | Required value |
| --- | --- |
| `schemaVersion` | `1` |
| `robotId` | Actual persistent ID of the single robot named `default`, read from the authenticated robot inventory |
| `workspaceRoot`, `outerContainerId`, `imageDigest` | Exact selected workspace and inspected immutable Box identity |
| `repositories` | Complete verified source graph, identical to the canonical runner's `SMOKE_COPILOT_RELEASE_EVIDENCE.repositories` |
| `initialRoboTeam` | Initial `containerId`, `containerName`, `instanceId`, and `enableGeneration` from exact runtime inspection |
| `initialRoboWork` | Initial execution-owner `containerId`, `containerName`, `instanceId`, and `enableGeneration`; must remain unchanged across a RoboTeam restart |
| `native.backend`, `native.model`, `native.effort` | Selected backend and configured model/effort; use JSON null for unconfigured values |
| `native.version`, `native.cliVersion` | Canonical cache version and actual bounded `--version` output from that executable |
| `native.executablePath`, `native.realpath`, `native.sha256` | Absolute selected executable, resolved file, and SHA-256 digest |
| `native.cacheRoot`, `native.generation` | Absolute tool-cache root and 64-hex generation |

The suite rechecks the real executable hash, resolved path, cache descriptor and generation stamp in the exact RoboWork container before execution. After a targeted RoboTeam restart it requires the same native executable identity in the unchanged RoboWork container. The initial RoboTeam binding applies only before controller replacement. Producer and native process proofs link through service-owned resident-run metadata; project files are selectors only. Source reads execute inside their exact verified owner containers. RoboWork's PID 1 is accepted only in resident mode and remains bound to the outer inspected container, generation and mounts. A nondumpable launch wrapper may hide its namespace link from RoboWork. For an `EACCES` namespace or executable link only, the observer can use the Box's independently read link after matching namespace-mapped PID, parent and start stamp. The Box repeats those exact process proofs after the owner read. A missing proof, reused PID, changed namespace or another error fails. No ancestor is dropped and no privilege is added. The bridge keeps the 64 KiB subprocess output bound and a 512-process proof bound. The original scanner still refuses PID 1 in its default mode.

Set `SMOKE_ALA_COMMAND` to the exact selected deployed ALA `bin/ala.mjs`, under the admitted workspace. The orchestration reader binds its exported transcript implementation and command to the verified source hashes and uses the existing release/runtime mount guards.

The supported workload asks the workspace copilot to list workflows and launch `default` exactly once with a bounded execution objective. Before enrollment and submission, the suite opens the WebChat menu and waits for the visible Conversation skills link and href within the existing expectation timeout. It validates that URL against the selected origin, robot and conversation UUID. The launcher finishes after delegation. Its workflow phase executes the marker command and stays active for owner and observer checks. No system prompt, workflow definition, native configuration or provider is changed.

| Run kind | Required evidence |
| --- | --- |
| `copilot-turn` | A new verified-owned row, foreign invisibility, the exact browser conversation and request, and an active native process captured before the launcher ends |
| `workflow-phase` | The complete durable delegation chain, a new verified-owned row in the exact cwd, the phase's own SSE marker and command-created file, native configuration and identity, owner message, observer replay, pause, transcript and restart |

Sustained owner and observer controls on a `copilot-turn` remain unproved by this cohort. Front capture starts before the single request; missing it fails without another provider attempt. The read-only projection uses canonical `sessionPath` to read each bounded config once and validates its raw cwd/engine/session/robot binding before transcript access. It derives fields from that validated config and the scoped native transcript, without `loadSession` reopening a config or following its engine cwd. ALA's exported `sessionTranscriptPath` selects the scoped path; its exported record reader receives an already-open `O_NOFOLLOW` descriptor with canonical `/proc/self/fd` fences, and its exported fold derives native turns. It opens workflow SQLite read-only in one transaction and uses canonical `getSync` decoding without initializing a store, executing DML or checkpointing. Existing regular WAL/SHM sidecars are required before opening the database; observed replacement, missing/type changes or changed SHM geometry fail the surrounding identity fences. These checks do not claim to prevent every possible filesystem race. Ordinary canonical-writer changes to live DB/WAL bytes are allowed. It requires the selected front session/turn/assistant references to match one background task, one default flow, one phase/runtime task and one ALA session/turn. Missing, stale, foreign or ambiguous links fail. Only bounded identities, states, booleans and digests leave the reader; prompts, reasoning, credentials and complete logs do not.

The process observer receives the orchestration reader's immutable guard-derived ALA binding. It classifies the exact pinned `bin/ala.mjs` at argv position 1 under a proved Node or Bun interpreter before parsing control, cwd, session and turn flags. It reads that public entrypoint through the process root with a bounded read-only descriptor and verifies its frozen hash before and after observation. Exact workflow `robot-task.mjs` wrappers require control, cwd and session flags; their producer grammar has no turn ID. Unknown control advertisements, equals-form flags, malformed actual ALA arguments, source substitution and ambiguous associations fail immediately, including malformed known roles in another cwd.

Selection requires full cwd and observed ALA session/turn IDs. Distinct same-cwd workers are allowed. The resident observer proves two ancestries linked by the same RoboWork-owned run ID. RoboTeam's exact container holds the trusted `robot-cli` or `robot-task` producer. RoboWork's separate exact container holds the resident service, launch ancestor, ALA and native process. Private run metadata supplies the original producer PID and start stamp. Namespace PID mapping accounts for pasta and unshare forks, so the persisted launch PID may identify an ancestor of ALA. Source hashes, mount and dependency bindings, container generations, owner and process incarnations are fenced before settlement. A missing initial producer, another producer or container, source substitution and drift fail. Every resident observation independently inventories scoped `robot-task` wrappers in RoboTeam before and after the RoboWork proof, even when private active-run records are empty. An unassociated live wrapper remains a `producer-pending` blocker. A validated private `starting` record remains a `resident-pending` blocker without claiming a native process. Only an exact independently proved controller incarnation, cwd and session coalesces with its resident run. The original same-container scanner remains available with its existing grammar, pending-wrapper census and negative controls. Exactly one frozen native executable must descend from the selected ALA. Bubblewrap wrappers are excluded; a native sandbox may have a different PID namespace.

Public rows expose no native session or turn ID. Correlation uses verified ownership, exact cwd, the durable chain, lifecycle and independent native/file/SSE proof. Public row, view and transcript IDs are never treated as native IDs. Observer windows compare all scoped durable conversation, turn, background-task, flow, phase and runtime-execution ID sets, including completed short-lived turns, plus unchanged selected process identity. Negative probes must produce no native input acceptance. The one authorized owner POST requires one workflow progress acceptance, exactly one matching native follow-up digest, the owner command-created file and Unicode/literal HTML marker in the phase stream and both viewers. A delivery receipt alone is insufficient.

The UI must say `Pause workflow` and `Confirm pause`. Feature proof requires HTTP 200, stopped SSE, paused flow and phase, no scoped native process, a bounded transcript marker and repeat Stop 409. Cleanup separately terminates only exact correlated disposable flows through authenticated `/api/roboflow/flows/<flowId>/terminate`. It closes readers and viewers, stops owned active rows and requires settled flows, terminal rows, zero viewers and an empty scoped process census before deleting the cwd. Failed or ambiguous ownership/settlement retains the cwd and fails cleanup. RoboTeam restart preserves the exact resident flow and native process. RoboWork restart must pause the flow and empty the native census, as the separate RA7 case asserts.

Primary errors and every required cleanup failure are projected through own data descriptors, with bounded nested causes/aggregate children, cycle and truncation markers. Configured and lexical credentials are redacted before truncation and checked for residue. Safe JSON is attached, and the thrown summary includes the same child details because Playwright omits `AggregateError.errors`. Attachment failure is another required error and cannot erase the primary failure.

Native process subprocess failures become a short `NativeProcessEvidenceError` before finalization. The host reads only own data fields for stderr, code, signal and killed status. It accepts at most 128 KiB of string or Buffer stderr, redacts configured and lexical credentials, then retains at most 4096 UTF-8 bytes with approximately 512 bytes from the head and the remaining allowance from the tail. Larger input gets a fixed omission marker; credential residue gets the existing safe redaction marker. The cause contains this safe stderr and validated status. Raw error messages, eval commands, stdout, stacks and original causes are excluded. This preserves terminal assertions through the existing finalizer without changing its budgets or the process scanner. Run `node --test lib/live-sessions-process-errors.test.mjs lib/live-sessions-diagnostics.test.mjs` for real exit, signal, timeout, spawn and output-overflow checks plus provider-free Playwright JSON and attachment verification.

The actual metadata subprocess wrapper uses an in-memory bundle of the four canonical diagnostic modules. The host reads their exact source bytes with hashes and validates the fixed relative/builtin import and export graph; no private redactor fork or additional runtime source mount is used. Generated programs must fit below Linux's 128 KiB single-argument bound. Child failures cross as bounded safe projected JSON, including query, connection-close and sidecar-fence children. The host reprojects that payload before throwing it into the fixture finalizer. Raw process error objects, commands and stderr are never substituted for this safe envelope.

The outer orchestration binding uses bounded `podman container inspect <exact-id>` JSON rather than Go templates. It requires exactly one matching immutable container and the required state, image and mount fields, then retains only ID, start time, running state, image and the complete mounts array for the existing generation and shadow-mount fences. The command keeps its eight-second timeout, one-MiB output bound and `SIGKILL` timeout signal. Unrelated inspect fields such as environment values are excluded; command and decoding failures produce a generic error without raw stdout, stderr or causes.

The orchestration reader accepts canonical ALA `.jsonl.lock` files as private auxiliary storage. It opens each lock read-only, validates its owner shape, effective UID, mode, link count, size and descriptor identity, and fences the sessions directory and pathname before and after the read. Lock owner fields, tokens, bytes and hashes never enter results or diagnostics. Recovery files, malformed or partial JSON, symlinks, replacements and mutations fail immediately. The sessions directory permits 512 logical session IDs with at most one transcript and one ordinary lock each, up to 1024 physical leaves. Other directory inventories retain their 512-leaf limit.

A valid lock without its transcript returns a separate incomplete envelope with bounded session IDs and no census, front, task, flow, phase or execution fields. The host retries only validated incomplete envelopes. One monotonic 12-second deadline covers attempts, waits and lightweight source/runtime fences; each command receives its remaining allowance. Polling stops at 128 observations, waits at most 100 ms, and retains at most 512 pending IDs. Every observed pending ID must resolve to its same-ID validated transcript before capture succeeds. A disappeared lock cannot become an empty settlement snapshot. Full guards retain their existing budgets outside this window: one at initialization, two around a normal capture, and none around a `frontOnly` capture.

Run `node --test lib/live-sessions-transcript-locks.test.mjs` on Linux with both pinned `LIVE_SESSIONS_ORCHESTRATION_SOURCE` and `LIVE_SESSIONS_ORCHESTRATION_ALA` inputs, plus `ACHILLES_ALA_COMMAND` pointing to that ALA's `bin/ala.mjs`. Missing inputs or Linux procfs fail the qualified check. The suite calls the real canonical `openSessionState`, compares held-lock and lock-free collector evidence, and checks races, private diagnostics, descriptor cleanup, incomplete decoding, deadlines and guard counts. No provider turn or service start is needed. The canonical metadata probe also compares complete task/flow/native evidence with real producer locks held and after their normal close on Linux.

The observer's portable checks run from this package:

```sh
node --test lib/live-sessions-process.test.mjs
node --test lib/live-sessions-orchestration.test.mjs lib/live-sessions-diagnostics.test.mjs lib/release-gate-failures.test.mjs lib/redacted-reporter.test.mjs
```

On Linux, the process suite executes the exported production observer against neutral Node processes with a sibling init, real descendant native children and two distinct same-cwd workers under exact producer scripts. It checks pinned ALA and native hashes, ID selection, census coalescing, repeated unchanged observations, wrapper-before-child publication, child retirement while its wrapper remains alive, and complete retirement to an empty census. These processes make no provider requests. Metadata fixtures cover malformed flags, unknown/eval advertisements, wrong namespaces/workspaces, ambiguity, missing processes, hash drift and races on every proof member. macOS reports the real `/proc` cases as skipped; Linux acceptance requires no skips. `LIVE_SESSIONS_BASELINE_SNAPSHOT` can supply an immutable historical observer program to reproduce its same-cwd multiplicity or canonical-wrapper grammar failure while both children are alive. Routine checks need no historical checkout. The diagnostic suite runs actual provider-free Playwright subprocesses to reproduce aggregate-child loss and verify complete safe candidate JSON and attachments.

The external metadata API probe is opt-in and needs exact pinned AchillesCLI and ALA source copies. Ordinary Explorer unit checks have no sibling-checkout prerequisite. Set `LIVE_SESSIONS_ORCHESTRATION_SOURCE` to the AchillesCLI repository and `LIVE_SESSIONS_ORCHESTRATION_ALA` to the ALA repository, then run `node --test lib/live-sessions-orchestration.test.mjs`. The same exported collector uses test-only I/O/path injection with actual canonical `sessionPath`, ALA transcript and `getSync` APIs plus real SQLite. Production invokes fixed `/code`, `/data` and real fs defaults. Foreign raw/engine cwd, a config reread race and an actual descriptor-path race prove the foreign transcript is never opened. The generated wrapper also carries simultaneous real query/close/fence failures through host decoding and finalization. The neutral fixture holds an idle canonical writer open and requires unchanged file inventory and exact DB/WAL/session/task bytes. Only existing SHM readmark bytes 100 through 119 may differ; it decodes their five host-endian values and rejects changes to the header, bytes 120 through 127 lock payload, or any other byte. `LIVE_SESSIONS_ORCHESTRATION_EVIDENCE_DIR` optionally saves before/after hashes and decoded changed offsets. Missing WAL and SHM each fail before open without creating files; source drift and foreign runtime owner are also checked. This fixture byte-equality claim does not apply to a live application writer.

```sh
SMOKE_LIVE_SESSIONS=1 SMOKE_ROBOWORK_MODEL_SETUP=1 npm test -- --project=chromium --workers=1 --retries=0 specs/07-live-sessions.spec.mjs --list
SMOKE_ROBOWORK_MODEL_SETUP=1 npm run test:live-sessions
```

The first case launches an ordinary owner's real Copilot through Explorer. The native turn computes unpredictable digest markers, writes bounded run-owned proof files, emits their values, and stays active for a bounded wait. An owner message must produce a second file and native assistant/output correlation; a delivery receipt or echoed message cannot satisfy that check. Owner and administrator Watch views receive the same output. The case checks private scope, denied mutations, cursor replay and resync, reopen ordering, literal HTML and Unicode, standalone viewing, administrator Stop, transcript, and reader cleanup. Exact active ALA turn process snapshots show that adding observers creates no additional execution. The suite makes no CPU-zero claim.

The second case closes readers and browser pages before restarting only RoboTeam. It proves the old controller is absent and its replacement has new exact generation IDs, while RoboWork, its run record, ALA and native process stay unchanged. The initial producer proof stays frozen in memory. A new `robot-task --attach-run` process must descend from the replacement controller and name that same trusted resident run and session. JSON copies and project records cannot supply this retained authority. The dead original producer is never treated as live. Old public row IDs retire with 404 responses. The case explicitly pauses the continuing flow before opening a fresh WebChat turn with a new public ID and verified ordinary owner. Cleanup stops remaining marker-owned runs, waits for terminal state and zero viewers/native turn workers, removes the run folder, and closes every context. Browser diagnostics remain strict throughout.

RA7 is a required separate Final command, `SMOKE_ROBOWORK_MODEL_SETUP=1 npm run test:robowork-restart`, using the same account, source, native and CLI prerequisites as spec 07. Its fixed one-test profile is recorded in `robowork-restart-ledger.json` with coverage `planned-robowork-ra7`. The canonical runner checks exact discovery and terminal outcomes, refusing zero tests, extra identities, skips, retries and failed or cancelled outcomes. It adds nothing to the 46-entry standard ledger or spec 07's two selected tests. It restarts only RoboWork, requires RoboTeam to stay unchanged, and asserts paused flow/phase plus an empty scoped native census. Resume must create a new resident run and native process in the same ALA conversation, then execute one owner's command and write its unpredictable proof file. The resumed observer requires the exact interrupted task and prior turn plus exactly one new turn. Standard captures retain their one-turn requirement. The usual owner, source, generation and cleanup checks still apply. Discovery and helper checks do not establish an RA7 live pass.

Spec 09 is unavailable in this candidate. The E1/E2/E7 source is parked outside this branch and has no accepted actual route proof for E7's HTTP generation and workflow actions. Selecting `SMOKE_ROBOWORK_FEATURES=1` or `specs/09-robowork-features.spec.mjs` fails explicitly, including discovery. Configuration readback and zero WebChat attempts cannot establish workflow model execution. E1's dashboard-only actions require no invented model turn. No E1/E2/E7 feature-profile pass is claimed.

### Robot-triggered agent restart

This separate profile runs one real-Box scenario for the `restart-agent` skill: a robot that changed an agent's code in its own working folder restarts that agent and nothing else. It is a planned profile with its own ledger, `robot-agent-restart-ledger.json` (coverage `robot-agent-restart`, one identity, `requiredForFinal` false), and it is not part of the standard ledger or of the unavailable RoboWork feature spec above. The Box must be a new local deployment whose managed checkout of this repository (`.ploinky/repos/AchillesIDE`) carries the candidate code and whose Ploinky is the candidate. RoboTeam's agent source must resolve inside `<workspace>/.ploinky/repos`; the test checks the `/code` mount of the running RoboTeam container first and fails, never skips, when it does not. It also fails when PROD is on or when an agent named `alpha`, `beta` or `gamma` already exists.

```sh
cd tests/smoke
SMOKE_ROBOT_AGENT_RESTART=1 SMOKE_ROBOWORK_MODEL_SETUP=1 npm run test:robot-agent-restart
```

The command is `SMOKE_ROBOT_AGENT_RESTART=1 SMOKE_ROBOWORK_MODEL_SETUP=1 node ./scripts/run-playwright.mjs --project=chromium --workers=1 --retries=0 specs/09-robot-agent-restart.spec.mjs`. Required environment: `SMOKE_PLOINKY_BOX_CONTAINER`, `SMOKE_EXPECT_BOX_IMAGE_ID`, `SMOKE_EXPECT_BOX_IMAGE_REF`, `SMOKE_BOX_BASE_URL`, `SMOKE_WORKSPACE_ROOT`, `SMOKE_BASE_URL`, `SMOKE_RELEASE_MANIFEST` (or `SMOKE_SOURCE_VERIFICATION=local-snapshot` with `SMOKE_LOCAL_SNAPSHOT_MANIFEST`), and the administrator sign-in inputs `SMOKE_LOGIN_EMAIL` and `SMOKE_SIGN_IN_METHOD` with their method-specific secret. The profile needs one account, no native evidence file and no `SMOKE_PLOINKY_BIN`. Free-model setup is required like every Copilot cohort.

The test creates two top-level workspace folders named with the run id: `rarfix-<run>` with the agents `alpha` and `beta`, and `rarout-<run>` with the agent `gamma`. Each agent is a dependency-free Node server that reads `marker.txt` once at startup and returns it through the Router; its manifest declares no host hook, no container privilege and no Router capability. An administrator enables all three through the Marketplace API. Turn 1 of a conversation in `rarfix-<run>` only writes `alpha/marker.txt`; with no turn running, alpha must still serve `v1` in the same container. Turn 2 of the same conversation runs the skill script for `rarfix-<run>/alpha` and then for `rarout-<run>/gamma`. Every assertion comes from the server and never from the model's text: alpha serves the new marker in a new container, beta keeps its container and answers every poll including inside the restart window, gamma keeps its container, the administrator's listing shows `lastLifecycle` with the robot's name and a time, the Marketplace row shows the note, and the Router log holds one `marketplace_lifecycle` line for alpha and one `marketplace_lifecycle_refused` line for gamma. A model that does not run the commands fails the test. Cleanup disables the agents and deletes both folders and the conversation they hold, and a cleanup failure fails the test. Discovery and the library tests do not establish a live pass. Cleanup deletes a folder only if this run created it and wrote its `.rar-owner` marker first; a fixture-named folder it did not create is left in place and reported.

### Required Final commands and coverage inventory

The standard cohorts and official four passes above remain required. Final also requires both commands below on the exact candidate and selected runtime. Discovery can check RA7's fixed count without starting a browser; it cannot close its execution gate.

| Required command | Required outcome |
| --- | --- |
| `SMOKE_ROBOWORK_MODEL_SETUP=1 npm run test:robowork-restart` | Exactly one RA7 discovered identity and one passing terminal outcome, no skips or retries |
| `npm run test:copilot-live-skills-alias-linux -- --ala-command "$SMOKE_ALA_COMMAND" --bwrap "$SMOKE_BWRAP"` | In the operator-verified exact Linux RoboWork runtime, all four real-kernel cases: exact read-only alias accepted; copied source refused; writable alias refused; different native home refused. Result kind `live-skill-real-linux-alias`, four `expectedOutcomeObserved: true` records, `modelCalls: 0`, exit 0 |

Run the alias command from the verified source's smoke directory inside the selected RoboWork runtime, with absolute paths to its already installed, source-bound ALA and Bubblewrap. Use the existing release/source/runtime guards and record the exact candidate, Box and RoboWork generation before and after; the command does not select or authorize a runtime. A macOS run, missing prerequisites, failed case, or a result from an older candidate does not close this gate. This provider-free control does not establish a C5 model pass.

This inventory assigns every RA1-RA6 and E1-E8 requirement to committed source or an explicit coverage gap. It records no live passing outcomes; operator debugging evidence and final release evidence must be named with their exact revisions separately.

| Requirement | Source or explicit gap in this candidate |
| --- | --- |
| RA1 long simple task across RoboTeam restart | `specs/07-live-sessions.spec.mjs` covers a continuing workflow run and native process. The distinct long-simple-task acceptance has no complete committed smoke spec |
| RA2 human-input phase across restart | No complete committed smoke spec. Spec 07 does not answer a persisted human-input question after restart |
| RA3 report-task-blocked while RoboTeam is down | No committed smoke spec for this outage window |
| RA4 Copilot turn across restart | No complete committed smoke spec. Spec 07's workflow continuity does not establish this separate Copilot-turn claim |
| RA5 terminal across restart | No committed smoke spec for typing across a RoboTeam restart; terminal controller checks alone do not establish continuity |
| RA6 GUI across restart | No committed smoke spec for unchanged GUI container identity and stream reconnection across restart |
| E1 dashboard, create/import/delete, summary, admin, MCP | Spec 09 unavailable; no complete committed feature cohort |
| E2 configuration, model/effort/login, gateway through OpenCode | Required setup proves normal PATCH/GET; spec 05 checks a real Copilot turn. Spec 09 unavailable, so these do not establish the complete E2 feature set |
| E3 Browser/Desktop, view, WebSocket, control, stop, logs, ninth-robot refusal | No complete committed smoke feature cohort; operator breadth checks must be reported by their actual evidence and limits |
| E4 task types, skills and lifecycle/MCP | Spec 07 covers its one workflow's execution and controls. No complete committed feature cohort covers every task type and skill operation |
| E5 Copilot, CLI, slash commands, default skills, logs and diagnostics | Specs 05 and 70 cover their selected Copilot cases, and 07 covers its launcher. No complete cohort covers all E5 commands and the GPT Researcher path. C5 remains NOT PASSING |
| E6 proxy on/off and release | No committed smoke feature cohort for the complete proxy path |
| E7 workflow types/generation/controls/human input/schedules | Spec 09 unavailable. Spec 07's workflow controls do not establish CRUD, generation, human input or schedules, and its WebChat route proof cannot certify HTTP-only model actions |
| E8 Live Sessions and Observability panel | Spec 07's two fixed identities cover owner/observer/message/stop behavior and the separate RA7 spec covers interrupted/resumed execution. The full Observability-panel feature has no complete committed cohort |

The spec 07 cohort requires exactly two discovered identities and two passed terminal outcomes on attempt zero, with zero skips, retries, or errors. Source discovery and helper checks do not prove deployed behavior. Provider readiness and all deployed observations remain unverified until the actual run. This cohort complements the existing terminal WebTTY suite and does not cover every task/workflow producer or resolve the documented ALA socket limitations.
Authenticated WebMeet smoke navigation opens Explorer's WebMeet toolbar button, waits for on-demand activation, and uses the dashboard inside `/webmeetAgent/roomLoader.html`. Helpers direct WebMeet DOM and RTC checks to that iframe while authentication and browser diagnostics retain the outer page. Standalone public-room navigation uses the published invitation URL. WebMeet is disabled in the default graph, and the primary administrator enters first. Activation queues the declared LiveKit dependency asynchronously; a ready room list alone does not prove LiveKit readiness. Both runtimes must be ready before the WebMeet gates.

When sign-in navigation restores an existing WebMeet panel, the helper waits for restoration, waits for the restored WebMeet document to settle, clicks its normal Close panel control, and waits for closure before reopening through the toolbar. This lets the iframe's close hook finish room and media cleanup. A refused close fails reentry. The official media gate verifies the configured primary account again before room deletion.

The helpers leave a WebMeet document (close its panel, or navigate the page away from a standalone room loader or from an Explorer page holding WebMeet panels) only at its idle point (`lib/webmeet-settle.mjs`): the document is complete and nothing is marked `data-app-loading="true"` (the room loader finished its auth check, plugin config, page components and first dashboard render, which is also Explorer's own panel-ready rule); the dashboard is not joining, leaving or switching rooms; and no request of that frame or its child frames is in flight and none started or ended during the last second, as observed by Playwright's request events, which the helpers record from before the page first opens WebMeet. A frame that never settles fails the helper with the requests still in flight. Leaving earlier made the public-room gate flaky: on a cold deployment the helper closed the panel Explorer had just restored while its room loader was still starting, and the aborted request (`/auth/token?mutationRoute=webmeetAgent…`, the plugin `config.json`, `webskel.json` or a page component) failed the strict owner browser-error check. The loader's own finished state is not enough by itself, because the dashboard fetches its browser mutation proof and room list (and may rejoin a resumed room) right after it renders. No request failure is acknowledged or filtered for this; the wait only removes the early leave. `node --test lib/webmeet-navigation.test.mjs` holds a fixture room loader's startup and post-ready requests open and fails if any is cut or the restored panel is closed before its close hook exists; `lib/webmeet-settle.test.mjs` covers the idle rules, and `lib/webmeet-settle-browser.test.mjs` checks in real Chromium that the wait outlasts a request starting inside the quiet window, a loader still marked loading, and a room join in progress.

Room deletion uses the settings Lifecycle tab and its native browser confirmation. The helper checks the selected room ID and title, accepts its exact permanent-deletion prompt once, and requires the room to disappear. Unexpected native dialogs are dismissed and fail cleanup. The handler is removed when the deletion attempt ends.

Public-room creation checks the form title and room type, then dismisses the native invitation confirmation to choose No. The helper validates the prompt's canonical same-origin room link and matches its room ID to the created room after the dialog closes. Team-room creation expects no confirmation. The pinned WebMeet creation code attempts a clipboard write even after No; this helper does not change that product behavior. A failed invitation check can follow a successful creation, so the caller retains room cleanup ownership.

The official release cohort has a second WebMeet gate, the public-room gate, which
proves that anyone with the URL of a public room can join that room. It is
`specs/30-webmeet-room-chat.spec.mjs` with the title grep
`standalone loader serves the authenticated dashboard and a guest invitation`:

```bash
npm test -- --project=chromium --workers=1 --retries=0 \
  specs/30-webmeet-room-chat.spec.mjs \
  --grep 'standalone loader serves the authenticated dashboard and a guest invitation'
```

Like every official-release identity it needs the Box and image pins, but it needs
only the primary administrator sign-in inputs (no secondary account) and no
`SMOKE_WEBMEET_*` flag or media. The administrator creates a public room and a team
room and reads each room link from the Room settings dialog; each must equal
`<origin>/webmeetAgent/roomLoader.html?roomId=<room id>`. The administrator joins
the public room. A second browser context that starts with no cookies or storage
and never signs in opens the exact public link, enters a unique display name, and
must hold a router guest session and no signed-in session. The administrator's
participant list must show that name under the guest's own participant identity,
the guest's message must appear in the administrator's chat attributed to that
name, and the administrator's message must appear in the guest's chat. A third
cookie-less context opening the team room's own link must see the "Authentication
required" page with its exact "not available as a public room" message and a
sign-in link, WebMeet must answer `webmeet_room_public_get` with `Public room not
found.`, the visitor must send no guest admission or guest chat call, and neither
the name field nor the chat input may appear. Browser errors stay strict in all
three contexts with no allowance for a 401/403 response. Both rooms are deleted
afterwards.

The runner checks discovery against the selected ledger identities before execution
and checks every terminal result afterward. `ledger-discovery_codex.json` and
`ledger-outcomes_codex.json` must agree exactly with that selection. Each outcome
must be one pass, expected to pass, on attempt zero. Missing tests, skips, retries,
flakes, cancellations, expected failures, blocked results and exit zero without
those outcomes fail acceptance. Artifact paths cannot be overridden or reused.
Keep `SMOKE_GPT_RESEARCHER=0`, browser errors disallowed. The explorer tool-worker pool is active (see DS002); the preflight no longer requires the opt-in to be absent.
`--list` checks source discovery without account/browser/Box execution and is never
a terminal pass. Required opt-in flags still apply to listing.

The established explicit `SMOKE_WEBMEET_SCREEN=1` spec30 profile remains separate
headed screen evidence with its existing screen validator, fresh-image checks and
pre/post generation checks. Its artifacts say
`separate-screen-profile-no-ledger-acceptance`; that run cannot close the planned
headless/media spec30 identity. `SMOKE_ACCEPTANCE=1` never permits this exception.

Each official release gate uses a different run ID and artifact directory on one
exact candidate and one fresh Box generation. Budget readiness, OnlyOffice-only
setup, bootstrap, Copilot, OnlyOffice, both WebMeet gates, postflight and cleanup from the
actual Box start time. Measure successful qualification durations and reserve a
stated margin. If the sequence cannot fit 30 minutes, leave scheduling blocked.
Give WebTTY its own early fresh cohort and longer supporting cases separately
identified fresh cohorts. Do not combine official passes from different generations.

WebTTY attaches bounded `webtty-readiness_codex.json` evidence before rethrowing
the original readiness failure. It distinguishes collector, workspace-binding,
eligibility and unstable-signature failures, requires three consecutive stable
samples, and immediately rejects a definitively stale generation. A failed artifact
write remains visible alongside the primary error. Copilot attaches
`copilot-terminal_codex.json` with the first visible terminal error and observation
time, submission times and reply outcome. An error bubble cannot count as an
assistant reply. Strict browser errors and the feature assertions remain required.

Scoped harness checks run with `node --test lib/acceptance-profile.test.mjs
lib/readiness-diagnostics.test.mjs lib/playwright-config.test.mjs
lib/webtty-core-profile.test.mjs lib/copilot-release-evidence.test.mjs`. They use
fabricated/stubbed runtime evidence and source-only Playwright discovery. Actual
Box deployment, account sign-in and the 24 live outcomes require a selected
deployment/E2E task.

From this directory:

```bash
npm ci
npm run install:browsers
# Supply the common Box pins/manifest and selected private inputs described above.
# Default local deployment (local Google sign-in available): the canonical origin is localhost.
SMOKE_DEPLOYMENT_MODE=box SMOKE_BASE_URL=http://localhost:8080 SMOKE_BOX_BASE_URL=http://localhost:8080 \
npm test -- --project=chromium --workers=1 --retries=0 specs/00-router-auth.spec.mjs
```

Run the exact Confidential `.docx` persistence gate with the repository-owned
selector. The command scopes collection to the OnlyOffice spec and uses the
distinctive test title without a start anchor because Playwright prepends the
project and spec filename to its internal grep title:

```bash
SMOKE_BASE_URL=http://localhost:8080 \
SMOKE_WORKSPACE_ROOT=/path/to/explorer-workspace \
SMOKE_DEPLOYMENT_MODE=box \
SMOKE_BOX_BASE_URL=http://localhost:8080 \
SMOKE_PLOINKY_BOX_CONTAINER=<exact-box-container> \
SMOKE_PLOINKY_BIN=/absolute/path/to/candidate/ploinky/bin/ploinky \
npm run test:onlyoffice-confidential
```

`SMOKE_PLOINKY_BIN` is mandatory for this Box-mode gate so the targeted restart
uses the exact Ploinky checkout mounted read-only at `/opt/ploinky`. A different
checkout is rejected even when it happens to name the same commit.

Box evidence requires the selected host workspace at the same absolute path
inside the container. Its inspected `PLOINKY_WORKSPACE_ROOT`, working directory,
and sole writable workspace bind must agree; `SMOKE_WORKSPACE_ROOT` must select
that same host directory. DPU observers use this inspected root and immutable
container ID. The image itself has `/` as its working directory and carries no
workspace-root environment default. Release pins, freshness, and pre/post
generation checks remain mandatory.

The sign-in helper uses UserPersisto accounts; it does not seed local browser
credentials. No account or password ships with UserPersisto. The three release
gates require two distinct accounts:

1. Claim the fresh installation first, before any other account signs in: sign
   in with Google, or enter an email, choose **Sign up** and create a password.
   Under the default policy **Create account** creates the account immediately
   with an unverified mailbox, so email sign-up needs no delivery; a workspace
   with `USERPERSISTO_SIGNUP_EMAIL_VERIFICATION_REQUIRED=true` instead opens
   the code screen, whose code needs working email delivery (or
   `USERPERSISTO_DEV_BOOTSTRAP=true` on a trusted development host) through
   `SMOKE_EMAIL_CODE_COMMAND`. Either first account becomes the administrator.
2. Sign up the second account the same way, then have the administrator grant
   it the `user` role. Later public sign-ups receive `selfRegistered`, which
   permits My Account but not Explorer access.

Both accounts use the same email-first wizard: **Email** and **Next**, then
**Enter your password**, or **Try another way** for an email code or an
authenticator app. `SMOKE_SIGN_IN_METHOD` and `SMOKE_SECONDARY_SIGN_IN_METHOD`
accept `password`, `emailCode` (the default for both accounts) or `totp`.
`SMOKE_ACCOUNT_PASSWORD` and `SMOKE_SECONDARY_ACCOUNT_PASSWORD` supply the
UserPersisto account passwords. Email codes come from
`SMOKE_EMAIL_CODE_COMMAND`, a shell command that prints the newest code for the
address in `$SMOKE_EMAIL` (for example a test-mailbox reader, or the agent log
when `USERPERSISTO_DEV_BOOTSTRAP=true` makes an undelivered code visible as
`DEVELOPMENT email code`); the helper only accepts a code different from the one
visible before the send. `SMOKE_TOTP_SECRET` and `SMOKE_SECONDARY_TOTP_SECRET`
supply an enrolled authenticator's base32 secret instead. Treat all of these as
secrets. `SMOKE_PASSWORD` and `SMOKE_SECONDARY_PASSWORD` apply only to Ploinky's
local `/auth/login` form, never to UserPersisto.

When the configured email has no account, the helper signs up through **Sign
up** and **Create your password**, using the configured account password or,
when none is configured, the run password. Under the default policy **Create
account** completes the sign-up and sign-in without a code; when the workspace
requires email verification it opens the code screen and the helper needs
`SMOKE_EMAIL_CODE_COMMAND` (or the development log fallback). The configuration
creates that random run
password once as `SMOKE_RUN_ACCOUNT_PASSWORD` in the Playwright runner process, so
its workers share it and the existing `*PASSWORD*` redaction keeps it out of
reports and traces. The helper refuses to sign in or sign up while the
installation is unclaimed, so a test account cannot become its administrator by
accident. A refused password or code fails immediately with the wizard's message,
and an unavailable method, a failed code delivery, or a missing code command
fails as `BLOCKED`.

For sustained suites, enroll an authenticator through My Account after proving
the account with its existing sign-in method. Email-code delivery is rate-limited
and is unsuitable for repeated fresh-context logins. Every TOTP login waits for
the next 30-second counter plus a 250 ms boundary margin before generating and
submitting the code through the wizard. This avoids reusing a counter consumed
by enrollment or a preceding test, including after a worker restart. The wait
is bounded by the navigation timeout and canceled when the page closes or
crashes. Allow up to 31 seconds per TOTP login in test budgets, keep the host and
server clocks synchronized, and run suites sharing an account serially.

`SMOKE_USERNAME` and `SMOKE_SECONDARY_USERNAME` identify the expected Router
usernames when known. Set `SMOKE_LOGIN_EMAIL` and
`SMOKE_SECONDARY_LOGIN_EMAIL` to the UserPersisto sign-in emails; these are
independent account selectors and may differ from the stored usernames. Login
emails otherwise default to the corresponding `SMOKE_USERNAME` value.

```bash
SMOKE_USERNAME=owner SMOKE_LOGIN_EMAIL=owner@example.test \
SMOKE_SECONDARY_USERNAME=member SMOKE_SECONDARY_LOGIN_EMAIL=member@example.test \
SMOKE_EMAIL_CODE_COMMAND='<command printing the newest code for $SMOKE_EMAIL>' \
SMOKE_BASE_URL=http://127.0.0.1:8080 \
npm test
```

For UserPersisto, the helper enters the account email and continues with the
account password, or with an email code or authenticator through **Try another
way**, for every role. It then verifies the resulting
Router principal. A returned username matches only the configured username, and
a returned email matches only the configured login email; either exact
normalized field match identifies the configured account. The returned username
remains the canonical principal label when it is present. Both accounts must
have distinct immutable user ids and canonical principal labels and must not be
guests.
The verified result also exposes the signed `id` unchanged and the normalized
signed `email` (empty when absent), so storage assertions can derive ownership
from the authenticated principal without substituting configured account data.

Run the dedicated public QA acceptance gate in headless Chromium with:

```bash
SMOKE_USERNAME=owner SMOKE_LOGIN_EMAIL=owner@example.test \
SMOKE_EMAIL_CODE_COMMAND='<command printing the newest code for $SMOKE_EMAIL>' \
npm run test:qa
```

`test:qa` is pinned to `https://explorer-qa.axiologic.dev`. Its two run-scoped
Explorer users sign up under `SMOKE_ACCOUNT_EMAIL_DOMAIN` (default
`example.test`) with the run password and an emailed verification code, then sign
in with that password; the administrator then assigns their roles through the
Administration UI. It runs exactly two
browser tests, and blocks the generated users afterward. The first test
creates a `.docx` under `/Confidential/My Space`, proves the active
editor is writable OnlyOffice with autosave enabled, makes a browser edit
without clicking Save, and reopens the document to prove persistence. The
second test has the two generated users create and join one WebMeet room and
proves that a message from each user is visible to the other. It also opens the
standalone WebMeet loader as an authenticated user, creates a public room, and
proves an unauthenticated guest can join through its direct invitation URL.

If the machine still has a negative DNS cache from before the QA record was
created, set `SMOKE_QA_EDGE_IP` to one of the hostname's current public
Cloudflare IPv4 addresses. The override is accepted only by the QA profile.

Artifacts are written outside tracked source by default:

```text
../../.ploinky/test-artifacts/headless-smoke/<run-id>/
```

Playwright traces, screenshots, videos, and JSON reports stay under `tests/smoke/test-results/` and `tests/smoke/playwright-report/`.

## Explorer UI A/B Benchmark

`benchmark:ui` measures the same read-only Explorer interaction sequence against
two deployments. Each iteration uses a fresh Chromium context with the browser
cache disabled. The sequence covers Router/login, Explorer interactive
readiness, a root refresh, normal workspace directory navigation, DPU-backed
Confidential navigation, a normal workspace file open, and Git modal readiness.

The runner signs in through whichever login surface the Router serves: Ploinky's
local `/auth/login` form, or the UserPersisto email-first wizard at its exact
service path on the benchmark origin. The local form uses
`UI_BENCHMARK_USERNAME` and `UI_BENCHMARK_PASSWORD` (then `SMOKE_USERNAME` and
`SMOKE_PASSWORD`, then the local `admin` defaults). UserPersisto supports only an
existing password account: `UI_BENCHMARK_LOGIN_EMAIL` (then `SMOKE_LOGIN_EMAIL`,
or a username that is already an email) and `UI_BENCHMARK_ACCOUNT_PASSWORD`
(then `SMOKE_ACCOUNT_PASSWORD`). Credentials are read only from the
environment. The runner never signs up, never uses email codes or
authenticators, and never substitutes the local-form password or a generated
run password; it refuses as `BLOCKED` when the email or account password is
missing, the account is unknown or has no password sign-in, or the
installation is unclaimed. An unknown account sends no sign-up request, so the
benchmark is safe against QA. The origin and login path are checked before any
credential is entered, and a different origin or service path refuses with
the fields untouched. A refused password is reported with fixed text, never
the wizard's message.

`router-login-page` ends when the login surface is rendered. Email discovery
and credential entry happen between the two measured steps, and
`login-to-explorer-interactive` starts immediately before the final **Log in**
or local form submit. That final submit is a scripted click bound to the
validated login document rather than a simulated mouse click, so
`login-to-explorer-interactive` from earlier runner revisions that used a mouse
click is not strictly comparable. The default origin is `http://localhost:8080`; results
recorded against `http://127.0.0.1:8080` have a different target and are not
comparable with it. Pass `--directory-path` and `--file-path` naming a safe,
existing, non-secret workspace entry rather than relying on the `/.env`
default. Both must be entries of the workspace root listing, for example
`--directory-path /AdvancedLanguageAgent --file-path /test1.backlog`: the
runner opens the directory from the root and returns with one Up, and it opens
the file after returning to the root. A nested file such as
`/AdvancedLanguageAgent/README.md` is never found and fails readiness; the
runner does not navigate into folders to find it. Offline checks:
`node --test lib/ui-benchmark-auth.test.mjs lib/ui-benchmark-readiness.test.mjs`.

Git is mandatory. Explorer loads the Git toolbar component only on first use,
so before that the toolbar shows the host's on-demand trigger
(`#fileExpToolbarPlugins button[data-app-plugin-trigger="gitAgent/git"]`) and,
once mounted, the component's `#gitButton`. Explorer readiness accepts exactly
one visible control of either form, and no other trigger, text match or
location. That control must pass Playwright's non-activating trial click: it
must not be disabled, `aria-disabled`, busy, loading, hidden, detached or
covered. The trial may hover the control but never presses, clicks or focuses
it, so readiness does not import, mount or open Git. Two visible controls are
ambiguous and fail. The root listing is checked again after the Git check, and
the whole readiness wait shares the one `--timeout-ms` budget.
`open-git-panel` clicks that control once and still waits for the Git panel to
finish its repository overview or credentials gate with no global loader; a
modal shell alone does not count. Earlier runner revisions waited for
`#gitButton` before Git was used, so they could not become interactive against
an Explorer that loads Git on demand.

Run the baseline only after its full agent graph is admitted and stable:

```bash
UI_BENCHMARK_LABEL=master \
UI_BENCHMARK_BASE_URL=http://localhost:8080 \
UI_BENCHMARK_PLOINKY_SHA=<deployed-ploinky-sha> \
UI_BENCHMARK_EXPLORER_SHA=<deployed-explorer-sha> \
npm run benchmark:ui
```

Cleanly replace the deployment, wait for the comparison graph to reach the same
readiness state, and run the identical command with a different label and the
deployed SHAs:

```bash
UI_BENCHMARK_LABEL=ploinky-proxy \
UI_BENCHMARK_BASE_URL=http://localhost:8080 \
UI_BENCHMARK_PLOINKY_SHA=<deployed-ploinky-sha> \
UI_BENCHMARK_EXPLORER_SHA=<deployed-explorer-sha> \
npm run benchmark:ui
```

The runner defaults to three fresh iterations and writes a mode-`0600`
`result.json` below:

```text
../../.ploinky/test-artifacts/ui-benchmark/<run-id>/
```

Compare the reports with the first result as the baseline:

```bash
npm run benchmark:ui:compare -- \
  <master-result.json> \
  <ploinky-proxy-result.json> \
  --output <comparison.json>
```

Negative comparison deltas mean the candidate is faster. The artifact contains
per-operation visible and network-settled latency, request timing grouped by
Router/Explorer/DPU/Git route, transfer and cache counts, duplicate and aborted
requests, browser long tasks, rendering/JavaScript CPU counters, and initial
page metrics. It deliberately excludes request and response bodies, headers,
cookies, credentials, URL queries, console text, screenshots, and traces.

Each step records whether its fixed 1,500 ms network tail completed the quiet
window or reached the cutoff. Cutoff samples include only a bounded active
request count and are excluded from settled-latency aggregates; their final
request summaries are rebuilt from the same immutable waterfall snapshot
written for the iteration. Long-task values also include observer support and
availability state, so unavailable instrumentation is reported as missing
rather than as zero work.

For a valid A/B result, use the same host, clean workspace fixture, browser
version, viewport, iteration count, paths, and fully admitted deployment state.
The comparison command validates the complete scenario fingerprint and the
recorded target, browser, headless/cache, viewport, platform, architecture, OS,
and Node controls before producing output. Do not run the deployments
concurrently. This benchmark is a performance probe; it does not replace the
functional smoke or release suites.

## Explorer Deployment Resource A/B Benchmark

`benchmark:resources` measures steady-state resource consumption for the full
Explorer graph. The first report is required to come from the direct-host
`master` deployment; the second is required to come from the nested
`ploinky-proxy` Box deployment. Run both sequentially on the same dedicated
Linux host with the same clean workspace data, exact 16-target graph, container
runtime version, kernel, Node version, CPU, and memory.

Keep the benchmark harness itself at one fixed commit outside the workspace
being replaced. The harness source is not part of the deployment under test.
After the direct-host master graph is admitted and has no active browser or
external workload, record the reference:

```bash
RESOURCE_BENCHMARK_LABEL=master \
RESOURCE_BENCHMARK_VARIANT=master \
RESOURCE_BENCHMARK_DEPLOYMENT_ID=<non-secret-master-deployment-id> \
RESOURCE_BENCHMARK_PLOINKY_SHA=<exact-deployed-master-sha> \
RESOURCE_BENCHMARK_EXPLORER_SHA=<exact-deployed-master-explorer-sha> \
npm run benchmark:resources
```

Cleanly replace the deployment with `ploinky-proxy`, admit the same exact graph,
leave it idle, and record the candidate:

```bash
RESOURCE_BENCHMARK_LABEL=ploinky-proxy \
RESOURCE_BENCHMARK_VARIANT=ploinky-proxy \
RESOURCE_BENCHMARK_DEPLOYMENT_ID=<non-secret-proxy-deployment-id> \
RESOURCE_BENCHMARK_PLOINKY_SHA=<exact-deployed-proxy-sha> \
RESOURCE_BENCHMARK_EXPLORER_SHA=<exact-deployed-proxy-explorer-sha> \
npm run benchmark:resources
```

The v1 protocol uses a five-minute warmup followed by 30 minutes of sampling
every ten seconds. It reads whole-host CPU counters, memory, swap, load,
processes, and zombies directly from `/proc`. It queries Podman only before
warmup, after warmup, and after sampling. A report fails if the direct master
contains an outer Box, the proxy does not contain exactly one outer Box, the
running target count is not exactly 16, or any target/Box identity changes
during the run.

Results are mode-`0600` files below:

```text
../../.ploinky/test-artifacts/resource-benchmark/<run-id>/result.json
```

Compare them with the master report first:

```bash
npm run benchmark:resources:compare -- \
  <master-result.json> \
  <ploinky-proxy-result.json> \
  --output <comparison.json>
```

The comparison rejects different host or scenario fingerprints and reports
master-relative p95 CPU, memory, swap, load, and process counts; maximum zombie
count; and memory, process, and zombie growth per minute. Positive deltas mean
the proxy candidate consumed more. The initial comparison is evidence, not an
arbitrary pass/fail budget: establish explicit release thresholds only after a
valid master reference and a corrected proxy candidate have both been captured.

No historical master resource artifact exists in this repository. Do not
substitute the currently overloaded proxy measurements for the reference, and
do not claim comparability if the exact historical master deployment cannot be
reproduced on the controlled host.

## Fixed Router/Auth Release Baseline

The Ploinky release harness runs this exact Chromium baseline after the full
graph and topology-aware listener gate succeed. The harness keeps the graph
alive while it runs and executes it before cleanup or graph destruction, with
no retry, skip, or weakened assertion:

```bash
cd ${WORKSPACE_ROOT}/AssistOSExplorer/tests/smoke
SMOKE_BASE_URL=http://127.0.0.1:18080 npm test -- --project=chromium specs/00-router-auth.spec.mjs
```

It proves the active Router root landing, Explorer shell, and routed WebChat
shell. The root case enters `/` and waits for the selected Explorer surface to
finish loading. Other cases authenticate directly into their intended surface,
without first booting and abandoning Explorer. Credentials are submitted only
on Router's `/auth/login` page; the retired `/dashboard` route is not a login destination. It is not the separate
WebMeet external-network or two-account
ScreenShare gate, and none of those gates substitutes for another.

The focused authentication navigation regression uses installed Chromium:
`node --test lib/auth-navigation.test.mjs`.

### Google script abort during password sign-in

When Google sign-in is available, the UserPersisto wizard loads Google's script
(`https://accounts.google.com/gsi/client`) on its own page. If that script is
still loading when a password sign-in navigates to the Router callback, Chromium
aborts it with `net::ERR_ABORTED`. On a page with attached diagnostics,
`signIn` opens one checkpoint for the sign-in and may acknowledge exactly that
abort, and only after the authenticated principal is verified. The proof comes
from the existing metadata-only CDP observer: one GET `Script` request at the
exact address, without redirect, from the bound wizard document's main-frame
loader; a successful (200) password submission from that document; a main-frame
navigation from that document to the same-origin `/auth/callback` and then the
intended destination, which finishes loading; the abort timestamped after that
navigation starts and before the destination loads, observed identically by CDP
and Playwright; and no other actionable event in the checkpoint. The original
abort stays in the evidence next to a separate `navigationcancellation` record
of the sanitized proof (no query, fragment, header, cookie, body, account,
transaction or credential value). Unsupported CDP, truncated evidence, a
missing or ambiguous observation, another sign-in method, or any other error
closes the checkpoint without acknowledging anything, and the original sign-in
exception is still the one reported. Cleanup POST failures, Google HTTP, TLS or
network errors, unrelated requests, console errors and page errors are never
acknowledged.

Google renders its button on the wizard's email screen in a cross-site child
frame (`https://accounts.google.com/gsi/button`), and the wizard removes that
frame when it shows the next screen. The removal aborts whatever the frame still
has in flight (its document or its Google Sans fonts) and the
`play.google.com/log` ping it sends while unloading. A sign-in that left the
email screen after Google had rendered its button therefore failed the strict
check with unacknowledged aborts; this happened once on 2026-11-24. No wait
helps, because the ping is sent whenever the frame is removed. `signIn` instead
holds the wizard's request for the exact script address with a Playwright route
until the wizard has left the email screen, then passes it on unchanged. The
script then loads on a screen that renders no button. When Google does not
answer, the request stays pending and becomes the proven navigation abort
described above. Nothing waits for Google, the held request is never aborted,
and no rule acknowledges a request from Google's button frame. As a
consequence, a sign-in through `signIn` that completes never renders Google's
button, whatever its method.

Before following a password handoff, the wizard retires its Google transaction
through `google/cancel` and waits a bounded time for that request, so a clean
sign-in has no failed cleanup request. A cleanup that fails, is refused or times
out releases the valid sign-in but remains a strict diagnostics failure. The
actual-service Chromium regression is
`node --test lib/auth-navigation-cancellation.test.mjs`; it never contacts
Google, because Google's address resolves to a local socket that never answers.
Its button subtests serve a stand-in script, button frame, fonts and log
endpoint through browser routes. They keep the email screen up until the button
frame has requested its document or fonts, or for long enough that it would
have. A button already rendered when the sign-in starts must still produce
actionable aborts.

## Ploinky Core WebTTY Release Gate

Run the administrator/ordinary-user WebTTY gate against a fresh local Box and
its exact host workspace:

```bash
SMOKE_BASE_URL=http://127.0.0.1:18080 \
SMOKE_WORKSPACE_ROOT=/absolute/path/to/the/box/workspace \
SMOKE_DEPLOYMENT_MODE=box \
SMOKE_PLOINKY_BIN=/absolute/path/to/the/verified/ploinky/bin/ploinky \
SMOKE_PLOINKY_BOX_CONTAINER=ploinky-box-workspace-0123456789ab \
SMOKE_EXPECT_BOX_IMAGE_ID=sha256:<exact-64-hex-image-id> \
SMOKE_EXPECT_BOX_IMAGE_REF=docker.io/assistos/ploinky-box:<immutable-candidate> \
npm run test:webtty
```

The gate requires the canonical local `admin` and `user` accounts. It proves
the administrator-only Explorer launcher, the native chooser's accessible
name, Box-first ordering, and that the chooser renders exactly the bounded
safe target rows independently derived from exact current registry, immutable
container, ownership-label, and mount evidence. The fresh graph must include
the global `gitAgent` and isolated `workspaceMonitorAgent`; the former must be
eligible and the latter must be absent for the selected folder. Any naturally
present effective read-only or destination-shadowed mount is evaluated by the
same independent physical inventory instead of being fabricated by the test.

The gate selects both Box and agent targets through opaque fragment-only
launches. It proves immediate fragment stripping and no-referrer handoff,
single-use replay and cross-session rejection, origin/CSRF enforcement, safe
target banners, independently translated working directories, two-way PTY I/O,
resize, disconnect cleanup with a foreground child, targeted agent replacement,
stale launch rejection, real chooser refresh, authentication-revocation
cleanup, default Router restart recovery, and Box availability after agent and
Router lifecycle events. It also proves that an ordinary user does not receive
the launcher and gets `403` from the page, discovery, and exact launch-record
session mutation. A direct `?dir=` URL is required to fail closed without
creating a session. The browser mutation proof cookie is bound to the edge
generation and re-issued only by an authenticated request, so after the
targeted agent restart the gate refreshes it with one `GET
/webtty/live-sessions` before its single DELETE, as the WebTTY client's
confirmed Kill does; every other mutation must succeed or be refused on its
first attempt. Missing workspace root, non-loopback target, missing exact
fresh graph runtime, softened assertion, or skipped target state is a hard
failure while this gate is selected.
The Box generation must be fresh, but its prebuilt image may be older only when
the gate binds the exact container name, immutable image ID/reference, and
read-only mounted Ploinky candidate derived from `SMOKE_PLOINKY_BIN`.
Run WebTTY immediately after cold-start graph readiness and account setup,
before warm starts, updates, and the other browser gates. Its shared freshness
validator retains a hard 30-minute limit measured from the inspected Box
`StartedAt`; this gate has no deployment-start timestamp override. An expired
generation needs a fresh authorized deployment, not a later timestamp or a
larger age limit.

The independently verified workspace bind must use the canonical
`SMOKE_WORKSPACE_ROOT` as both source and destination. Agent ownership hashes,
terminal working directories, and the Router recovery pid-file path derive
from that same absolute root. The retired `/workspace` alias is rejected.

The gate's deliberate logout of the primary page returns to the public
`/auth/logged-out` page, never to the protected Explorer root. It requires the
same origin, the exact pathname, the `Signed out` heading and one bounded,
non-retrying, non-redirecting read of `/auth/token` that must answer exactly
HTTP 401 `{"ok":false,"error":"not_authenticated"}` (a 503, transport error,
redirect, other payload or malformed body fails). It observes only that page's
requests from before the logout confirmation until the intentional re-login:
no `/auth/login` navigation, UserPersisto wizard document, same-origin wizard
`google/start` POST or `accounts.google.com/gsi` request may occur, and the
page diagnostics must be clean first. Only the counts are
recorded, as the `webtty-logout-lifecycle.json` attachment. A logout to the
root sends the logged-out page to an idle login wizard that starts Google
sign-in; the later intentional sign-in then abandons that earlier document and
its cleanup and script requests abort with it. That is abandonment of the old
document, not a failure of the sign-in finish barrier. The same
`node --test lib/auth-navigation-cancellation.test.mjs` run executes the gate's
own observer and probe functions, with their negative controls, and reproduces
both sequences against the actual UserPersisto service behind the fixture's Router
stand-in.

The intentional Router crash targets the recovery terminal, not unrelated
Explorer background traffic. The gate first requires clean primary-page
diagnostics, navigates that Explorer page to `about:blank`, and keeps the
terminal's exact prior-epoch transport-error oracle active. Only after a new
Router identity and healthy authenticated endpoint are verified does it reopen
Explorer and require clean diagnostics again. Before navigation, WebTTY quiescence
waits for Explorer's deferred runtime-plugin render chain and its outstanding
finite requests through body completion, including authorization and icon loads
outside that render chain. Observation begins before the first navigation;
only successful responses with an exact `text/event-stream` media type are
excluded from the bounded wait. Failed requests remain diagnostic failures,
and both pre-navigation and post-navigation checks remain strict. This wait is
not evidence of a fix for terminal startup or cleanup failures. Evidence records the quiesce,
Router recovery, and Explorer reopen timestamps; no global error filter is used.

The recovery terminal's expected diagnostics are derived from independent records, never from diagnostic counts. Before
the terminal opens, the gate arms a transparent native `EventSource` observer for terminal documents, a context request
recorder and a CDP session that records request identity, frame, loader and paired start and terminal times. After the
Router restarts and the independent backend cleanup assertions pass, one bounded HTTP request to the exact retired
stream with the prior credential proves that route's body (404 `not_found` for both modes: the SSO session survives the
restart); it is not evidence about the unreadable bodies of the browser's EventSource attempts. The gate then
dispatches the terminal document's own `pagehide` event: the unchanged client sends one close intent (view and keep
policy), clears its retry timer and closes its stream, and shows `Disconnected` with Kill disabled. The gate waits for
every owned request to settle and validates a unique one-to-one join between the Playwright and CDP records: the
original stream's `ERR_INCOMPLETE_CHUNKED_ENCODING`, at least one refused retry (404, JSON, correlated native
CLOSED error) with at most its own `ERR_ABORTED`, at most one headerless stream cancelled by the stop, and exactly one
close intent. Missing, duplicate, redirected, overlapping, foreign-frame or ambiguous records fail. Only then does the
unchanged ledger acknowledge the derived set, the terminal closes natively without a second intent, and the gate proves
that no new sign-in was needed: the surviving prior credential, SSO or local, still answers `/auth/token` with the same
administrator, and for SSO the `ploinky_sso` cookie read from the browser afterwards is exactly the cookie held before
the restart (a changed value fails). The sanitized projection (`webtty-router-recovery-oracle.json`) keeps aliases,
statuses, failures and relative times, never the view, session or returnTo values. Every wait ends at the existing deadline with a classified failure, including a close-intent response whose body
never finishes. A failed proof leaves every event actionable and forbids the normal session-continuity and reopen
assertions. Before the authorized outer teardown signs in, failure finalization ends the owned producer (its own
`pagehide`, or closing its page), keeps a sanitized non-empty snapshot labelled as failure cleanup (never as evidence
that the backend cleanup passed), closes the open checkpoints without acknowledgement and releases the recorders; the
primary error is always the one thrown and finalization failures are recorded by stage and name only. Run
`node --test lib/webtty-router-recovery.test.mjs lib/webtty-router-recovery-browser.test.mjs lib/webtty-core-profile.test.mjs lib/diagnostic-ledger.test.mjs lib/page-diagnostics.test.mjs`
with `PLOINKY_ROOT` set to a Ploinky checkout whose `cli/server/webtty/webtty.js` is the pinned client.

The listener gate always requires `required-loopback`, requires exactly one
listener for each eligible `required-assigned-managed-gateway`, and requires no
listener for an `inactive-unassigned-managed-gateway`. The inactive state
remains fail-closed and does not prove managed-bridge activation or
reachability. Missing or stale assignment evidence, cross-interface assignment,
a missing or extra listener, a wildcard, or an unrelated bind fails closed.

## Sign-in budget and session reuse

UserPersisto allows 20 password sign-ins per 15 minutes for one request source, and the Router derives that source from the TCP peer address, so every local run shares one budget. The harness therefore signs each configured account (the primary and secondary smoke accounts) in once and reuses the session cookies in later browser contexts, in the account preflight and in other gate invocations. Before a saved session is used, the harness asks `/auth/token` whether the deployment still accepts it for exactly that account; otherwise the file is deleted and one fresh sign-in follows.

| Item | Rule |
| --- | --- |
| Location | `SMOKE_SESSION_DIR` (absolute), default `<repo>/.ploinky/test-artifacts/headless-smoke/sessions`, which is untracked. It is not under a per-run artifact directory, so later gate invocations can reuse it. |
| Protection | The directory is forced to mode 700 and each file is written mode 600 through a temporary file. A file that is group or world accessible, or not owned by the current user, is deleted unread. File names carry the role and a hash, never the account. Cookie values are never printed. |
| Opt out | `SMOKE_REUSE_SESSIONS=0` (or `false`, `off`) disables reading and writing saved sessions. `signIn(..., { reuseSession: false })` does so for one call. |
| Specs that always sign in for real | `01-webtty-core` (real logout, browsers with independent sessions), `10-webchat-upload-scope` (sibling session of the same account) and `80-explorer-qa-acceptance` (sign-up and wizard sign-in are the behaviour under test). They call `requireRealSignIns(test)`. Accounts other than the two configured ones never reuse. |
| Rate limit | A 429 from a same-origin `/auth/` response during sign-in fails with `Sign-in for the <role> smoke account was rate limited by UserPersisto (429)` and the `Retry-After` seconds and reset time when the answer carries a numeric one. The account preflight reports its failure class (`rate_limited`, `roles`, `fixture`, `network` or `sign-in`) and never forwards other messages. |

Delete the sessions directory after a run on a shared machine; the cookies it holds are valid until the deployment expires or revokes them.

## Coverage

Default smoke checks:

- Router auth, root landing, Explorer shell, and WebChat shell.
- WebChat file and folder uploads through the browser.
- WebChat direct-workspace upload containment: exact `relativePath`, selected-project `workspacePath`, and encoded `/workspace-files/` download URL.
- WebChat `@` file suggestions shared by sibling sessions opened at the same selected project directory.
- WebChat provider-looking `@open-interpreter` text is not offered as a dispatch suggestion.
- WebMeet room creation, two-account join, chat delivery, and cleanup.
- WebMeet provider-looking `@open-interpreter` text stays ordinary meeting chat.

Each upload test creates a unique empty project directory through Explorer's
authenticated filesystem MCP, selects it in both relevant WebChat contexts, and
requires the exact `__ASSISTOS_EXPLORER_EMPTY_TEXT__` transport sentinel from its
initial directory listing. An arbitrary empty/missing/error response is not
accepted as proof that the fixture is empty: the MCP helper validates a sole text
block and a successful result before decoding, so error flags or extra blocks
cannot be discarded into a false empty-directory result. The test deletes that
exact fixture through the same MCP during cleanup. Setup authenticates
into an inert same-origin WebChat CSS document, without starting a root chat or
displaying credential responses. Cancellation waits for the exact control request's
successful, completed HTTP 204 response rather than optimistic idle UI. Cleanup
requires clean diagnostics and identifies the sole active, successful EventSource
for that project before navigating back to the inert document. It requires that
stream to terminate and the document's successful response and exact origin/path
before deleting the project. Only the captured stream's intentional navigation
abort may be acknowledged through the exact diagnostic ledger; other, duplicate,
prior, and later failures remain fatal, and evidence is retained. No active WebChat
page watches a removed working directory. Folder suggestions are tested by selecting
the uploaded folder, then its nested folder, then the exact uploaded relative path:
`@` lists the active folder, not all descendants recursively. Browser diagnostics
remain enabled throughout. Ordinary source
checkouts at the workspace root must not determine the upload fixture's quota
usage. The production file-count/byte quotas and reserved-path exclusions remain
unchanged.

`npm run test:unit` includes isolated Chromium regressions for these cleanup and
diagnostic boundaries, so run `npm run install:browsers` before that suite. Missing
Chromium is a test failure, not a silently skipped lifecycle check. The
authentication cancellation regression also starts the actual UserPersisto
service, so install `userPersistoAgent` dependencies (`npm ci` there) first; a
missing dependency is likewise a failure.

The Marketplace lifecycle test controls both the Marketplace snapshot and the
runtime NDJSON stream with one synthetic lifecycle. It verifies Starting up,
Running, Stopped, and Disabled, including labels, accessibility, Configure and
runtime-mode readiness. This is UI lifecycle evidence, not proof that the mocked
agent was actually started or stopped.

Opt-in checks:

- `SMOKE_OPEN_INTERPRETER=1` runs Copilot semantic routing and AKU memory checks that require configured external provider runtime.
- `SMOKE_CODEX_DELEGATION=1` selects the current C4 workflow delegation spec. Copilot starts one run-owned terminal workflow through `launch-workflow`; exactly one canonical matching Codex-only worker must produce the requested file, helper receipt and completed native child proof. The front backend is recorded separately through `SMOKE_C4_FRONT_BACKEND` and its configuration remains unchanged. Enabled live execution is refused until the reviewed phase6 runner and independently verified B+C setup exist. A workflow a robot starts through `launch-workflow` now uses only that robot, so C4 needs a screen-started flow or a redefinition; it stays not passing. See [workflow delegation](./copilot-workflow-delegation.md).
- The ordinary Copilot folder-launch spec requires `SMOKE_RELEASE_MANIFEST` and
  binds that current `explorer-release-bundle` manifest (see "Standard release
  manifest and source inventory") to the running outer Box before and after
  Playwright. For public QA, keep `SMOKE_BASE_URL` on the real public
  application and set `SMOKE_BOX_BASE_URL` to the exact host-loopback Router
  publication used only for local Podman generation inspection. The live Box
  inspector still rejects non-loopback, ambiguous, stale, or mismatched outer
  containers. Its exact semantic-label contract includes the selected
  nested-Podman seccomp profile fingerprint and the selected achillesAgentLib
  mode, source-identity hash and workspace-relative source path, plus the
  content fingerprint and Git commit of a local checkout. The copy a Box image
  supplies (`image` mode) carries no fingerprint or commit label: its source
  identity must equal the hash of the exact outer image ID and the library
  name. The ordinary Copilot gate
  requires the live AgentLib commit to equal the verified release-manifest
  commit before and after Chromium: the commit label of a local checkout, or,
  for an `image`-mode Box, the commit the verified outer image records in
  `/usr/local/share/ploinky/agentlib/runtime-contract.json`, read from that
  exact image ID in a throwaway container with no network and no pull. It
  requires a fresh outer-container
  generation and the manifest's exact immutable image digest/reference; unlike
  the screen and native network gates, it does not require that already-pinned
  release image to have been built within the last four hours. The browser never
  substitutes the loopback URL for public QA.
- `SMOKE_WEBMEET_MEDIA=1` enables fake camera/microphone and asserts WebRTC stats increase.
- `npm run test:webmeet-headless` is the automated WebMeet acceptance profile. It runs in headless Chromium with deterministic synthetic camera and microphone sources, requires two distinct configured accounts, proves room create/join and bidirectional chat, exercises settings/privacy and ordinary tagged-research chat, and requires separate growing outbound audio, outbound video, inbound audio, and inbound video RTP stats in both browsers. It forbids headed execution and screen sharing.
- `npm run test:webmeet-chat` (`SMOKE_WEBMEET_CHAT=1`, `specs/38-webmeet-discord-chat.spec.mjs`) is the opt-in WebMeet chat gate; ordinary runs skip it. With two distinct configured accounts, of which the primary is an administrator, it checks dd/mm/yyyy timestamps, a file dropped on the participant stage and sent with a caption, edit, delete, reactions, replies, markdown, a viewer that has not joined the call receiving changes by polling, pinning, and a guest who joins through the invitation link and reacts, sends and edits without a denied MCP call. Deleting its room must succeed and report that the shared file was kept in the room's `/WebMeet` folder; when `SMOKE_WORKSPACE_ROOT` names the target's local workspace, the spec also checks that folder and then removes it.
- `npm run test:webmeet-screen` remains a separate explicit, headed, opt-in gate for physical-display ScreenShare capture. It is not part of `test:full` or automated headless acceptance. Both distinct accounts must authenticate and exchange real LiveKit screen tracks in both directions. The probe removes TURN servers, and each direction requires active non-relay selected pairs using a globally routable IPv4 and UDP 7882 in both browsers alongside exact ScreenShare publication identities and source-specific RTP packet/frame growth. When Chromium redacts a peer-reflexive remote address or port, every observable field must still be correct and the missing field is replaced only by a proof bound to the exact LiveKit container generation and its real UDP 7882 listener. An observable wrong address, port, protocol, relay candidate, changed generation, or invalid server proof fails. The gate never stubs `getDisplayMedia` or skips a missing secondary account. This local gate does not claim the address equals the configured public IPv4; that stricter assertion belongs to the native external-network matrix below.
- `SMOKE_WEBMEET_REFRESH=1` adds the real join-material lifecycle gate. Both browsers must receive a scheduled material rotation before the original TURN expiry, remain joined with growing RTP after that original expiry, then survive a real Playwright offline/online transition with another broker call, disconnect/recreate/rejoin, and renewed RTP. This gate requires `SMOKE_WEBMEET_MEDIA=1` and a test box started with a short supported credential lifetime (recommended `PLOINKY_TURN_CREDENTIAL_TTL_SECONDS=60`); it fails rather than mocking time or join responses when the original expiry exceeds `SMOKE_WEBMEET_REFRESH_MAX_WAIT_MS` (default 180000).
  Only non-secret SHA-256 fingerprints are attached, and both the participant
  token and credential-bearing RTC configuration must rotate independently.

On macOS, keep the automated headless profile running when physical monitors
are off by holding system-sleep assertions for the lifetime of the command:

```sh
caffeinate -dimsu npm run test:webmeet-headless
```

Run the separate headed screen-share gate against a fresh host-local deployment with:

```sh
SMOKE_DEPLOYMENT_MODE=local SMOKE_BASE_URL=http://127.0.0.1:8080 SMOKE_WEBMEET_MEDIA=1 SMOKE_WEBMEET_SCREEN=1 SMOKE_TEST_TIMEOUT_MS=240000 npm test -- --headed --project=chromium specs/30-webmeet-room-chat.spec.mjs
```

In local mode the wrapper requires exactly one freshly started, managed
`liveKitServerAgent` container using host networking and no container port
publications. It also rejects any concurrently running outer Ploinky Box. The
wrapper runs `ss` inside that exact network namespace to prove the UDP 7882
listener before and after the browser run. The real browser assertions then
prove bidirectional non-relay UDP/7882 traffic.

Run the same gate against a fresh Ploinky Box deployment with:

```sh
SMOKE_DEPLOYMENT_MODE=box SMOKE_BASE_URL=http://127.0.0.1:8080 SMOKE_WEBMEET_MEDIA=1 SMOKE_WEBMEET_SCREEN=1 SMOKE_TEST_TIMEOUT_MS=240000 npm test -- --headed --project=chromium specs/30-webmeet-room-chat.spec.mjs
```

Shared local Box discovery, including the headless acceptance gates, supports
isolated deployments such as Router TCP `28080` and media UDP `27882` alongside
another Box. Exactly one running Box must match the selected loopback Router
port; its only other publication must be
`0.0.0.0:<media-host-port label>:<media-host-port label>/udp` (`7882:7882/udp`
by default, `N:N` otherwise; a legacy `N:7882` publication fails). The expected
port comes from the single Box's media-host-port label, never from whichever
UDP mapping appears. Both host ports must match the immutable Box labels, and
missing, malformed, mismatched, or additional publications fail. When the label
is not `7882`, the headless media gate also requires, per connected peer
connection, a selected remote on that port of type `host` or `prflx` (never
`relay` or `srflx`) alongside a signaled `host` remote candidate on that port
for the same connection, and the set of all remote-candidate ports on the page
to equal the label. This does not change the fixed UDP `7882` scanner and ICE
requirements of the screen-share and external-network gates below; those gates
reject an alternate media host port.

For a local fixture explicitly exposed with `ploinky bind`, set
`SMOKE_BOX_ROUTER_BIND_ADDRESS=0.0.0.0` for a wildcard publication, or its exact
assigned host IPv4 address for a specific binding. The default remains
`127.0.0.1`. Shared Box evidence and OnlyOffice DPU discovery require that exact
address in both the Router publication and the Box binding label; they never
infer the expectation from the running container. Additional mappings and the
private Router port remain forbidden. Keep `SMOKE_BOX_BASE_URL` on
`http://127.0.0.1:<port>` for such a binding (a `localhost` origin requires the
default `127.0.0.1` publication); use the wildcard publication when testing LAN
login and loopback WebMeet media on the same Box. The separate screen-share and external-network gates retain
their existing loopback-publication requirements.

When the Box has GPU wiring (an installed agent declares
`containerSecurity.gpu: true`, the operator ran `ploinky gpu grant`, or the
operator revoked such access), Ploinky adds the `io.assistos.ploinky-box.gpu-grant`
label with the grant fingerprint and a read-only bind of the grant marker
(`/etc/ploinky-box-gpu-grant.json`) from that fingerprint's grant directory.
Active wiring, on a host with an NVIDIA GPU, also binds the CDI spec
(`/etc/cdi/ploinky-gpu.json`) from the same directory and the driver files under
`/usr/local/nvidia`; stale or revoked wiring binds only the marker. Set
`SMOKE_BOX_GPU_GRANT` to that exact 64-hex fingerprint for such a Box. Without
it, shared Box evidence (including the screen-share and network-matrix gates)
rejects the label, and it rejects marker, CDI spec, or driver mounts when the
label is absent; it never infers the expectation from the running container.

For the screen-share gate in Box mode, exactly one outer container must publish
`127.0.0.1:<SMOKE_BASE_URL port>:8080/tcp` and
`0.0.0.0:7882:7882/udp`, carry the exact semantic Box ownership labels, and use a freshly built
image. Those labels include the exact AgentLib selection identity; missing,
extra, malformed, or changed selection labels fail the gate. No additional
outer-container port publication is accepted. By default
the running generation must be at most 30 minutes
old and the image at most four hours old. The wrapper binds the test to that
container ID, start time, image ID/reference, and normalized two-publication
boundary, re-inspects it after Playwright exits, and fails if any value changed.
It also inspects nested Podman through that exact outer container, binds the
nested LiveKit container ID and start time, requires host networking with zero
inner bindings, and proves UDP 7882 with `ss` in the nested LiveKit namespace.
`SMOKE_PLOINKY_BOX_CONTAINER`, `SMOKE_EXPECT_BOX_IMAGE_ID`, and
`SMOKE_EXPECT_BOX_IMAGE_REF` can pin expected values more narrowly. The command
does not accept a pre-authored evidence file or a bypass for this live check.

The native external-network release matrix is separate from the local screen-share gate. Run it once on native Linux amd64 (`SMOKE_EXPECT_ARCH=x64`) and once on native Linux arm64 (`SMOKE_EXPECT_ARCH=arm64`) against a freshly built Box. It requires two dedicated Chromium CDP endpoints on distinct external networks, their independently verified egress IPv4 addresses, a CORS-enabled test echo endpoint, the configured LiveKit public IPv4, two distinct accounts, external TURN test credentials, and lane-specific test topology. The command runs `direct-udp`, `turn-udp`, and `turn-tls` in sequence and hard-fails on missing prerequisites:

```bash
SMOKE_EXPECT_ARCH=x64 \
SMOKE_BASE_URL=https://explorer.test.example \
SMOKE_WEBMEET_PUBLIC_IPV4=203.0.113.10 \
SMOKE_PLOINKY_BOX_CONTAINER=ploinky-box-explorer-0123456789ab \
SMOKE_EXPECT_BOX_IMAGE_REF=docker.io/assistos/ploinky-box:runtime \
SMOKE_EXPECT_BOX_IMAGE_ID=sha256:<exact-64-hex-image-id> \
SMOKE_EXTERNAL_TCP_PROBE_RUN_ID=<fresh-nonce> \
SMOKE_EXTERNAL_SCANNER_A_SSH_TARGET=scanner-a \
SMOKE_EXTERNAL_SCANNER_B_SSH_TARGET=scanner-b \
SMOKE_EXTERNAL_SCANNER_A_HOST_FINGERPRINT_SHA256='SHA256:<pinned-openssh-fingerprint-a>' \
SMOKE_EXTERNAL_SCANNER_B_HOST_FINGERPRINT_SHA256='SHA256:<pinned-openssh-fingerprint-b>' \
SMOKE_EXTERNAL_TURN_UDP_URL='turn:turn-udp.test.example:3478?transport=udp' \
SMOKE_EXTERNAL_TURN_TLS_URL='turns:turn-tls.test.example:5349?transport=tcp' \
SMOKE_BROWSER_A_CDP_URL=wss://browser-a.test/devtools/browser/id-a \
SMOKE_BROWSER_B_CDP_URL=wss://browser-b.test/devtools/browser/id-b \
SMOKE_BROWSER_A_NETWORK_ID=external-net-a \
SMOKE_BROWSER_B_NETWORK_ID=external-net-b \
SMOKE_BROWSER_A_EXPECTED_EGRESS_IPV4=198.51.100.21 \
SMOKE_BROWSER_B_EXPECTED_EGRESS_IPV4=198.51.100.22 \
SMOKE_NETWORK_ECHO_URL=https://echo.test.example/ip \
SMOKE_USERNAME='<account-a>' SMOKE_LOGIN_EMAIL='<account-a-email>' \
SMOKE_SECONDARY_USERNAME='<account-b>' SMOKE_SECONDARY_LOGIN_EMAIL='<account-b-email>' \
SMOKE_EMAIL_CODE_COMMAND='<command printing the newest code for $SMOKE_EMAIL>' \
npm run test:webmeet-network-matrix
```

Replace the documentation-only IPv4 values above with globally routable
literals; the runner rejects RFC 1918, loopback, link-local, benchmark, and
documentation ranges. The two TURN URLs are non-secret endpoint selectors.
Short-lived usernames and credentials must arrive in each browser's real join
material and are never accepted in these environment variables or artifacts.

For the direct lane, the browser probe removes relay servers and every active
selected pair must use the configured public IPv4 and UDP 7882; UDP 7881 and
private/discovered alternatives fail. The TURN/UDP lane retains only explicit
`turn:` UDP URLs matching the configured external host and port and sets the
real peer connection to relay-only. The TURN/TLS lane retains only the exact
`turns:` TLS-over-TCP endpoint and also sets relay-only. Each browser must show
separate growing outbound audio, outbound video, inbound audio, and inbound
video RTP rows. This forces real transport selection without mocking LiveKit
signaling, peer connections, or media. The remote egress check proves the
browsers are on distinct external networks instead of trusting labels alone.
CDP endpoints and echo/TURN resources must be dedicated test resources. CDP
endpoints must use credential-free, query-free HTTPS or WSS URLs; the echo URL
must likewise be credential-free, query-free HTTPS. The runner redacts complete
CDP URL values from diagnostics as a second defense for opaque endpoint paths.

Before each lane starts, the wrapper connects non-interactively to one dedicated
scanner on each named external browser network and sends the repository-owned
scanner program directly to `python3` over stdin. The two SSH targets must be
distinct aliases (or `user@host` values) with pinned host keys already present
in the runner's `known_hosts`; the expected OpenSSH `SHA256:...` host-key
fingerprints are also required explicitly. `BatchMode=yes`,
`StrictHostKeyChecking=yes`, and a non-multiplexed SSH connection are mandatory,
and the negotiated key must equal the configured fingerprint. No scanner
credential is accepted in an environment variable. Each executed scanner verifies its HTTPS echo egress,
scans the configured public IPv4 across the complete TCP range 1..65535, and
sends an unauthenticated STUN Binding request without MESSAGE-INTEGRITY to UDP
7882. The lane requires `openPorts:[]` and requires that invalid ICE request to
time out or receive a STUN error—never a success response.

The wrapper records schema-version-2 evidence bound to the fresh probe nonce,
exact outer container ID/start/image, target IPv4, scanner source SHA-256,
SSH target SHA-256, negotiated host-key fingerprint, exact returned-byte
SHA-256, unique scan ID, and scan
timestamps. It passes only those non-secret fingerprints to the browser spec,
which independently revalidates them. Both scans must start after the current
box generation and finish no more than 15 minutes before validation. A stale or
partial scan, source/egress/fingerprint mismatch, invalid-ICE success, or any
open TCP port fails before either browser opens.

The matrix wrapper also requires a native rootless Podman server using Netavark. It
captures Podman client/server versions, native server OS/architecture,
Netavark version, and Aardvark DNS version. It also inspects the exact named
running outer container and exact expected image ID/reference, requires the exact
semantic Box labels and an unlabeled image, and normalizes `HostConfig.PortBindings` to exactly loopback Router
TCP plus wildcard UDP 7882. The image creation and container start times must
also satisfy the same bounded fresh-build/fresh-generation contract as the
local screen gate (`SMOKE_BOX_MAX_IMAGE_AGE_MS` and
`SMOKE_BOX_MAX_GENERATION_AGE_MS` may only tighten those hard maximum bounds).
Those records and the bound two-network TCP-negative
scan are attached to each lane's `container-engine-evidence.json`; missing or
mismatched evidence fails before either browser is opened. The wrapper
re-inspects the box after every lane, including a failed browser lane, and
aggregates a lane failure with any post-lane evidence failure. It fails if the
exact container generation changes while that lane runs. The TURN/TLS lane automatically
enables the real credential-expiry/network-transition gate.

On headed Linux without `DISPLAY`, the npm runner starts a deterministic 1920×1080 Xvfb display. It fails with an actionable error if Xvfb is unavailable; it does not downgrade to headless capture.
- `SMOKE_UMAMI=1` enables the real Umami Router gate. It authenticates first at
  Ploinky and then at Umami, proves dashboard HTML, assets, heartbeat API, and
  in-app navigation stay under
  `/base-agent-additional-server/umamiAgent/3000/`. Browser-canceled RSC requests
  require independent proof that the original application reader consumed the
  complete response. Repeated URLs require equal request/consumer counts and
  complete, error-free EOF with the same positive byte count for every member;
  partial or ambiguous siblings fail the gate. Raw browser failures remain in
  the diagnostic ledger.
- `SMOKE_WEBASSIST=1` enables spec 15, the WebAssist guest gate: embedded chat and
  an unauthenticated MCP initialize through the Router. The default Explorer graph
  no longer includes webAssist, so first install the repository with
  `ploinky install repo https://github.com/AssistOS-AI/legacy-agents.git` and run
  `ploinky enable agent legacy-agents/webAssist`. Without the flag the spec is
  skipped. It is a separate profile, not a required acceptance case.
- `SMOKE_GPT_RESEARCHER=1` enables the real GPTResearcher Router gate for HTML,
  assets, reports API, same-origin redirect rewriting, and a browser WebSocket
  ping/pong under `/base-agent-additional-server/GPTResearcher/8000/`. Root-relative and private-origin
  requests fail the gate.
- `SMOKE_ONLYOFFICE=1` enables the real spec 50 editor gate. It creates an
  encrypted DPU document, types through the pinned OnlyOffice UI, clicks the
  actual `#btn-save`, proves the callback replaced the encrypted blob, then
  prepares authenticated CSRF-bound restart proof before typing a second
  distinct edit without clicking save. It proves DPU state is still unchanged,
  invokes the targeted restart without another authentication request, proves
  drain produced another callback acknowledgement, and reopens both markers.
  The gate requires zero console and page errors for the whole run, including
  both targeted restarts and the cleanup, with exactly one bounded exception
  described under "OnlyOffice recovered browser CSRF refresh" below.
- `SMOKE_GITHUB=1` enables GitHub plugin authentication checks.
- `SMOKE_HARDWARE_LIMITS=1` enables the hardware-limits executors: spec 90
  (administrator panel and API probes, 6 tests), spec 92 (owned fixture graph,
  4 tests) and spec 91 (local-llm Playground under budgets, 3 tests), run with
  `npm run test:hardware-limits`. They need a gate-on Box deployment
  (`SMOKE_DEPLOYMENT_MODE=box`, `SMOKE_BASE_URL`, `SMOKE_PLOINKY_BOX_CONTAINER`)
  and fail, never skip, when a prerequisite is missing. Specs 91 and 92 also
  read the deployed Ploinky clone's `tests/hardware-limits/liveLlmCommands.mjs`
  (spec 91) and `SMOKE_PLOINKY_BIN` plus `SMOKE_WORKSPACE_ROOT` (spec 92).
- `SMOKE_AGENT_LOGS=1` enables spec 98, the Workspace Monitor Agent Logs tab (2 tests), run with
  `npm run test:agent-logs`. It needs a local or QA Explorer deployment with the workspace monitor agent
  enabled, `SMOKE_BASE_URL`, an administrator account, `SMOKE_SECONDARY_LOGIN_EMAIL` with its sign-in method
  for an ordinary non-administrator account, and `SMOKE_WORKSPACE_ROOT` (the deployed workspace, whose
  `.ploinky/agents.json` it reads to count the picker options). It fails, never skips, when
  `SMOKE_WORKSPACE_ROOT` is unset. Its two identities are in `acceptance-ledger.json` as the separate
  `dedicated-agent-logs-98` cohort and are not part of the standard Box selection.
- `SMOKE_SECURITY_MONITOR=1` enables spec 99, the Security Monitor admin page (4 tests), run with
  `npm run test:security-monitor`. It needs the dedicated acceptance Box of
  `securityMonitorAgent/tests/acceptance/README.md`, `SMOKE_BASE_URL`, an administrator account, the `SMOKE_SECONDARY_*`
  account of an ordinary user, and `SMOKE_SECURITY_MONITOR_SETUP`, the `browser-setup.json` that step B0 wrote. It
  fails, never skips, when a prerequisite or a fixture finding is missing, and it really disables the fixture agent
  `plainAgent` (step B1 checks that and enables it again). Its four identities are in `acceptance-ledger.json` as the
  separate `dedicated-security-monitor-99` cohort and are not part of the standard Box selection.

Run the Umami publication gate against a fresh Box Explorer stack:

```bash
SMOKE_BASE_URL=http://127.0.0.1:8080 \
SMOKE_UMAMI=1 \
SMOKE_UMAMI_USERNAME=admin \
SMOKE_UMAMI_PASSWORD='<dedicated-test-password>' \
npm test -- --project=chromium specs/33-umami-routing.spec.mjs
```

Run the GPTResearcher publication gate:

```bash
SMOKE_BASE_URL=http://127.0.0.1:8080 \
SMOKE_GPT_RESEARCHER=1 \
npm test -- --project=chromium specs/34-gpt-researcher-routing.spec.mjs
```

Run the OnlyOffice DPU/save/drain/reopen gate with paths from the same fresh
workspace used by the box:

```bash
SMOKE_BASE_URL=http://127.0.0.1:8080 \
SMOKE_ONLYOFFICE=1 \
SMOKE_WORKSPACE_ROOT='<fresh-workspace>' \
SMOKE_TEST_TIMEOUT_MS=240000 \
npm test -- --project=chromium specs/50-onlyoffice-dpu.spec.mjs
```

### OnlyOffice recovered browser CSRF refresh

A targeted OnlyOffice restart changes the workspace-wide edge generation, and
the browser mutation proof (`GET /auth/token?mutationRoute=<route>`, bound to
that generation) is only valid for the generation it was minted in. The first
MCP mutation after a restart therefore answers `403 {"error":"browser_csrf_invalid"}`;
the page's MCP client (`Agent/client/MCPBrowserClient.js` `sendMutationRequest`)
refreshes its proof once and retries the identical POST, which succeeds.
Chromium still logs the rejected attempt as `Failed to load resource: the server
responded with a status of 403 (Forbidden)`. This is existing, self-healing
router behaviour, observed in the `reopen` and `cleanup-document-deletion`
phases, and it is not a functional failure.

`lib/onlyoffice-recovered-csrf.mjs` acknowledges that console error, and only
that console error, when every condition holds for the operation (same page, URL,
method and request body hash):

1. a `POST /<route>/mcp` answered 403 with the response body exactly
   `{"error":"browser_csrf_invalid"}`;
2. the proof presented by that request was observed in an earlier 200
   `/auth/token` response for the same route, and the refresh that followed
   (`GET /auth/token?mutationRoute=<route>`, 200, matching `routeKey` and origin)
   reports a different `generation`;
3. there was exactly one such 403 for the operation, followed by the refresh and
   then a 2xx retry that presented the refreshed proof, with no other 403 for
   that operation immediately before or after. The retry is the immediate
   same-operation successor: a failed or aborted attempt is that successor and
   ends the recovery;
4. the 403, the refresh and the retry belong to the same page, frame and
   document epoch. The epoch advances on every document navigation request of
   that frame, and is stamped when each request starts, so a reload (or a
   navigation of the page's main frame) between the 403 and the retry never
   counts as recovery, and a new document's identical request with the same
   refreshed proof cannot stand in for the aborted retry. A failed or aborted
   same-route `/auth/token` request between them also rejects the recovery;
5. the console error is the single exact-text 403 console event whose location is
   that URL, between 100 ms before the 403 response and the retry response, and
   no other recovery claims it. For that URL the number of exact-text console
   errors must also equal the number of 403 responses seen at it, so a recovery
   whose own console error is missing can never account for another event.

Everything else still fails the gate: repeated 403s, any other 403 body, an
unchanged generation, a missing or failed refresh, a missing or non-2xx retry,
an unobserved rejected proof, a recovery that crosses a document navigation or
frame, a per-URL console/403 count mismatch, a console error on another URL or with other
text, and every page error. Proof values, request bodies and response bodies are
never stored, and neither is any digest of a proof; only statuses, generation
identifiers, a short request-body hash, JSON-RPC method and id, and timings.

`onlyoffice-browser-diagnostics.json` keeps the raw `consoleErrors` and adds
`acknowledgedRecoveredCsrf` (phase, URL, rejected and refreshed generation,
statuses, timings, console event), `rejectedForbiddenMutations` (the reason each
other 403 was not acknowledged), `unacknowledgedConsoleErrors` (what fails the
gate), `mutationProofTraffic`, and `ignoredBrowserErrors` set to the number of
acknowledged errors. `lib/onlyoffice-recovered-csrf.test.mjs` covers the
accepted sequence, each violation, a replay of the live diagnostics shapes, and a
real Chromium check.

These opt-in gates skip only while their flag is off. Once a flag is `1`,
missing credentials, topology, services, browser behavior, or sanitation
evidence is a hard failure.

## GitHub DPU Token Ownership

The GitHub smoke lane verifies the DPU-backed token ownership path used by
`gitAgent`. It stores a synthetic manual GitHub token through the router MCP
surface, confirms the DPU secret is owned by the signed-in user, checks that the
encrypted secret value is not stored in plaintext, verifies the secret appears
under Explorer `/Confidential/Secrets`, and confirms disconnect removes both the
state record and per-secret ACL entry.

Run it against a local deployment with:

```bash
SMOKE_BASE_URL=http://127.0.0.1:8080 \
SMOKE_GITHUB=1 \
npm test -- --grep "GitHub token DPU ownership"
```

The same lane also fabricates a foreign agent-owned token record and requires
an exact missing-write denial. The owner, per-secret ACL and encrypted secret
map must remain unchanged. Fixture cleanup restores only the selected key's
prior state and permission records, preserving unrelated data.

## Useful Commands

Run only the default non-external suite:

```bash
npm run test:quick
```

Run against another deployed Explorer (for QA, use the `test:qa` gate above):

```bash
SMOKE_BASE_URL=https://explorer.example.test npm test
```

Run long relay and media checks:

```bash
SMOKE_OPEN_INTERPRETER=1 SMOKE_WEBMEET_MEDIA=1 npm test
```

Allow known browser noise temporarily while triaging:

```bash
SMOKE_ALLOW_BROWSER_ERRORS=1 npm test
```

## Sibling checkouts for the Explorer graph helper

`lib/explorer-graph.mjs` walks every manifest reachable from
`explorer/manifest.json`. Qualified enable refs (`repo/agent`) resolve to
checkouts placed **next to** this repository, except `AchillesIDE/...`, which
names this repository itself. The known siblings are `legacy-agents`, `webmeet`,
`UmamiAgent` (installed, not enabled, so the walk does not reach it) and `local-llms` (`KNOWN_SIBLINGS` in the helper), expected in the Explorer
repository's parent directory. The default graph does not cross into `legacy-agents`,
which Explorer no longer installs; it stays a known sibling so that a reintroduced
legacy edge resolves and fails the explicit legacy-agents guards instead of being
reported as an unknown repository. `lib/explorer-graph.test.mjs` and
`explorer/tests/unit/retiredLocalModelGraph.test.js` (which runs under
`cd explorer && npm test`) both use the helper.

Tests that read the sources of moved agents (`direct-router-consumer-safety.test.mjs`, and the
Explorer unit tests listed in the root `AGENTS.md`) locate the `legacy-agents`, `webmeet` and
`ploinky` checkouts through `tests/helpers/sibling-roots.mjs`. It honors `LEGACY_AGENTS_ROOT`,
`WEBMEET_ROOT` and `PLOINKY_ROOT`, defaults to the sibling directories, and throws when a checkout
is missing instead of skipping, so `legacy-agents` remains a required sibling checkout for these
source-reading tests even though no deployment installs it. No `MINIMUM_REVISIONS` entry is
recorded for the `webmeet` agents yet: add them with the final merge commit of that repository.

Minimum revisions are recorded per enabled agent ref (`MINIMUM_REVISIONS` in
the helper). One is recorded: `local-llms/local-llm` needs a local-llms
checkout that contains `1990959` (the first local-llms revision with the
agent; local-llms `main` contains it). The controls in `explorer/tests/unit/retiredLocalModelGraph.test.js`
pass a synthetic entry through the helper's `minimumRevisions` option to
exercise the rule.

The helper always walks the whole graph and sorts every finding into one of
three groups:

| Finding | Group |
| --- | --- |
| A qualified ref whose repository is not a known sibling (and not `AchillesIDE`), for example the typo `webmee/webmeetAgent` | defect |
| A known sibling absent from the parent directory | environment gap |
| A present sibling lacking the manifest of an agent whose recorded minimum revision the checkout provably does not contain: the checkout is not shallow (`git -C <sibling> rev-parse --is-shallow-repository` prints `false`), and `git -C <sibling> merge-base --is-ancestor <revision> HEAD` exits 1 or the checkout does not have the revision object | environment gap |
| A present sibling lacking the manifest in any other case: no minimum recorded for that ref (for example the typo `webmeet/webmeetAgnt`, or an agent renamed or removed in its sibling), the checkout contains the recorded revision, or containment cannot be determined (the sibling is not the top level of a git checkout, the checkout is shallow or `--is-shallow-repository` fails, or git fails). A shallow checkout cannot prove that a revision is absent: a missing object or a failed ancestry check may only mean the revision lies beyond the shallow boundary | defect |
| A manifest missing inside the Explorer repository, an unsupported ref, an empty enable entry or an unreadable manifest | defect |
| An enable edge to a retired runtime (for the retired-runtime test, `proxies/default-local-llm`) | retired-runtime violation |

The git check removes inherited location variables (`GIT_DIR`, `GIT_WORK_TREE`
and similar) before it runs, so running the tests from a git hook cannot make
another repository answer for a sibling. A shallow clone (for example
`git clone --depth 1`) of a sibling that lacks a recorded agent is therefore a
defect; unshallow it (`git -C <sibling> fetch --unshallow`) to let the helper
tell an outdated checkout from a removed agent.

A gap stops only the branch below it, never the rest of the walk. A retired
edge is recorded and not followed, and the walk finds it before the branch
below it would be resolved, so violations are known even when gaps hide part
of the graph. At the end, any defect, or any retired-runtime violation together
with any gap, makes the helper throw a plain `Error` (no `code`) listing every
defect, every violation and, for context, every gap; `defects`, `violations`
and `gaps` are attached to it. Otherwise any gap makes it throw an `Error`
whose `code` is `EXPLORER_GRAPH_SIBLING_MISSING` and whose single-line message
names each gap: the repository and expected path, or the agent ref, its path
and the minimum revision. Otherwise the helper returns `{ runtimes, violations }`,
and the retired-runtime test asserts that `violations` is empty. Both test
files call the helper through `resolveExplorerGraphOrSkip(t)`, which turns only
the gap code into a `t.skip(...)` carrying the same message: a checkout
without the siblings, or with a sibling that provably predates a recorded
minimum, reports a skipped test explaining what to check out, not a stack trace. A defect or a retired-runtime
violation is never skipped, even when gaps were found too.

When the graph gains an edge to a new sibling repository, add the repository to
`KNOWN_SIBLINGS`. When it gains an edge to an agent that older sibling
checkouts do not have, record the agent ref and the first revision that has it
in `MINIMUM_REVISIONS`. Update this section in the same change.

## Maintenance Rules

- Prefer stable IDs and data attributes already present in the UI.
- Add a helper under `lib/` before duplicating a flow across specs.
- Keep secret values out of screenshots, traces, console logs, and test annotations.
  Trace attachment must preserve JSON/NDJSON parseability and pass the dynamic
  credential-residue post-scan; environment-secret replacement alone is not
  sufficient.
- External provider checks must stay opt-in unless the repository owns all required credentials and runtime configuration.
- Tests that create rooms, uploads, users, branches, or files must use `SMOKE_RUN_ID` in names and clean up when the UI exposes cleanup.
- Native Codex credentials move only through `lib/codex-test-auth*.mjs`, never through environment variables, argv, artifacts, traces or browser state. Route A reads the owner's Codex login read-only through `lib/codex-test-auth-owner.mjs`; it never writes the owner directory, never copies the file whole and never copies its refresh token.

## Composed Copilot live skills gate

The C5 fixture and seven-phase callers use a run-owned uncommitted Git source, an explicit new Codex-only robot, absent-policy whole-source defaults and a separate execution folder. Current source hashes, actual Ploinky symlinks, native final text, helper receipts and policy isolation are described in [copilot-live-skills.md](./copilot-live-skills.md). Live execution remains blocked on SET-2 phase6 credential preflight, independently verified B+C and its reviewed integration; opting in cannot bypass the refusal. The disable/re-enable steps use RoboTeam's Conversation skills page (WebChat menu). The earlier rewrite was unexecuted until the deployment gate (D1/D2); Copilot-family flows are excluded from the 2026-10-02 post-merge acceptance. That historical status does not waive current gates. Offline fixture checks and one-test discovery do not claim deployed native execution passed.

## Codex-authenticated Copilot gate

Run `npm run test:copilot-codex` on apparatus (Ubuntu) only. The gate makes the Copilot checks that need a real Codex backend run without a manual sign-in per run. It performs one bounded native turn in a run-owned, codex-only RoboTeam robot named `codex-auth-test-<SMOKE_RUN_ID>`, so the `default` robot keeps its OpenCode coding agent and ordinary chat is unchanged. Codex identity is proven from the session file and from ALA's own transcript, never from the browser alone. Missing or rejected auth fails through exit codes; there is no interactive login, no mock and no provider substitution. The credential comes from one of two routes. The route is never automatic: when the selected route fails, the run fails, and it never falls back to the other route.

| Route | Selected by | Credential |
| --- | --- | --- |
| A, `owner` (the default for `preflight`, `run` and `scan-leaks`) | `CODEX_TEST_AUTH_SOURCE` unset, empty or `owner` | An access-only credential derived in memory from the machine owner's existing Codex login, which is read read-only. See "Route A" below. |
| B, `stream` | `CODEX_TEST_AUTH_SOURCE=stream` | The owned login stream. The tests own exactly one Codex login cache, the stream, seeded once from a separate device login, so it never shares a token family with an interactive login. Each run takes an exclusive host lock, copies the stream into the test robot over the stdin of the existing Box exec chain, runs one turn, copies the possibly refreshed state back with a monotonic in-memory compare-and-swap, removes every runtime copy and deletes the robot. Route B never copies, links or mounts any other Codex login. |

| Command (from `tests/smoke`) | Purpose |
| --- | --- |
| `node ./scripts/codex-test-auth.mjs preflight` | Read-only readiness check. Exit 0 means ready. It writes nothing under `CODEX_TEST_AUTH_ROOT`, the artifact directory, the owner's Codex directory or the Box. Under route A it also reads the owner login and qualifies the client build, and it never creates `CODEX_TEST_AUTH_ROOT`. |
| `SMOKE_ARTIFACT_DIR=<abs dir> npm run test:copilot-codex` | The run. It drives `specs/07-copilot-codex-native.spec.mjs` through `scripts/run-playwright.mjs` and prints one JSON line. The Playwright output goes to `$SMOKE_ARTIFACT_DIR/codex-auth/playwright.log`, and the summary to `$SMOKE_ARTIFACT_DIR/codex-auth/result.json`. npm may print a banner first, so read the last line. |
| `node ./scripts/codex-test-auth.mjs scan-leaks "$SMOKE_ARTIFACT_DIR"` | Scans an artifact directory for credential values. Under route A these are the owner login as it is now and the credential derived from it, plus whatever `CODEX_TEST_AUTH_ROOT` holds. Under route B they are the current stream, pending quarantine files and every retired stream. Exit 27 means a leak. It refuses with exit 14 (`scan-reference-missing`) when none of those loads, because a scan with nothing to look for would pass vacuously. Under route A the scan inside `run` is the authoritative one, because this one sees only the owner login of the moment. |
| `node ./scripts/codex-test-auth.mjs seed` (route B only) | One-time import of a separate login (see below). |
| `node ./scripts/codex-test-auth.mjs retire` (route B only) | Renames the stream to `retired/<stream>-<UTC>` under the lock. The first step of a reseed. |
| `node ./scripts/codex-test-auth.mjs adopt <runId>` (route B only) | Installs a validated quarantined artifact as the stream. |
| `node ./scripts/codex-client-qualify.mjs <abs binary> [--expect-sha256 <hex>] [--expect-version <semver>] [--relative-path <path>] [--label <name>]` | Route A qualification harness. It runs one copied Codex binary against a loopback mock with fabricated tokens, prints one line per case and a receipt, and exits 0 only for a PASS verdict. It is never a gate and never contacts a provider. |

| Variable | Needed by | Contract |
| --- | --- | --- |
| `CODEX_TEST_AUTH_SOURCE` | `preflight`, `run`, `scan-leaks` | `owner` (route A, the default when unset or empty) or `stream` (route B). Case-sensitive; anything else is exit 2 (`bad-variable`). `seed`, `retire` and `adopt` are stream-only: they default to `stream` and refuse `owner` with exit 2 (`route-mismatch`). Every output line names the route. |
| `CODEX_TEST_AUTH_OWNER_AUTH` | route A | Optional absolute path of the owner's login file. Default `$HOME/.codex/auth.json`, taken from the environment of the command, never from the passwd database. The located directory of the file must not overlap `CODEX_TEST_AUTH_ROOT`, `SMOKE_ARTIFACT_DIR`, `SMOKE_WORKSPACE_ROOT`, the smoke checkout or the repository (exit 2, `owner-location`). |
| `CODEX_TEST_AUTH_ROOT` | all | Absolute. Default `${XDG_STATE_HOME:-$HOME/.local/state}/assistos-codex-test-auth`. Its realpath must lie outside any git work tree, the smoke checkout, `SMOKE_WORKSPACE_ROOT`, `SMOKE_ARTIFACT_DIR` and, under route A, the owner's Codex directory. Directories are 0700 and files 0600. Under route A only the spec worker creates it, and it holds only `run.lock` and `inflight-owner.json`. |
| `CODEX_TEST_AUTH_STREAM` | route B | `^[a-z0-9][a-z0-9-]{2,40}$`, default `apparatus-copilot`. One stream per serialized workflow. |
| `CODEX_TEST_AUTH_SEED_BIN` (route B only) | `seed` | Absolute path of the Codex CLI the operator uses for the one-time login. Required, no default. It is never executed by this code. `seed` prints it inside the login command and records its realpath and the version read from a `releases/<semver>-` path segment, or `unknown`. |
| `CODEX_TEST_EXPECT_CODEX_VERSION` | optional | If set, the tool-cache `@openai/codex` version must equal it (exit 20, `version-pin`). |
| `SMOKE_BASE_URL`, `SMOKE_BOX_BASE_URL`, `SMOKE_DEPLOYMENT_MODE=box`, `SMOKE_WORKSPACE_ROOT`, `SMOKE_PLOINKY_BOX_CONTAINER` | `preflight`, `run` | The existing smoke contract. |
| `SMOKE_ARTIFACT_DIR` | `run`, `scan-leaks` | Absolute, existing, outside source trees, the workspace and `CODEX_TEST_AUTH_ROOT`; otherwise exit 2 (`artifact-dir-location`). |
| `SMOKE_RUN_ID` | `run` | At most 64 characters of letters, digits, underscore and hyphen. Used in the robot and folder names. |
| `SMOKE_USERNAME`, `SMOKE_PASSWORD` and the sign-in variables | `run` | A RoboTeam administrator, otherwise exit 20 (`not-admin`). |

Every subcommand prints exactly one sanitized JSON line on stdout with the fixed keys `command`, `result`, `code`, `reason`, `exitCode`, `stream`, `refreshedDuringRun`, `authRejectionSuspected`, `cleanup` and `artifactDirectory`, then `route` (`owner`, `stream`, or `null` when the route could not be resolved) and per-command additions. Under route A, `stream` is `null` and `refreshedDuringRun` is always `false`. Prompts and diagnostics go to stderr as fixed sentences. Token values, account identifiers and credential hashes never appear in stdout, stderr, the log, `result.json` or any artifact.

| Exit | Code | Reasons | Operator action |
| --- | --- | --- | --- |
| 0 | `OK` | none | none |
| 1 | `INTERNAL` | `exception`, `no-result-file` | inspect `codex-auth/playwright.log`. Under route A, a step-3b (owner read and derivation) budget overrun reports 1 `exception`; it is practically unreachable, because the reads are synchronous |
| 2 | `USAGE` | `bad-subcommand`, `bad-variable`, `relative-path`, `artifact-dir-location` (also an artifact directory overlapping the owner directory), `route-mismatch`, `owner-location` | fix the invocation |
| 10 | `NOT_SEEDED` | `no-stream` (route B), `owner-login-missing` (route A) | route A: the owner signs in with their own Codex, outside the tests, or select route B explicitly. A pending `inflight-owner.json` has already been recovered by the same run. Route B: seed |
| 11 | `ALREADY_SEEDED` | `stream-exists` | none; reseed only after `retire` |
| 13 | `LOCK_HELD` | `live-owner`, `ambiguous-owner` | wait |
| 14 | `STREAM_UNSAFE` | `location` (also a ROOT overlapping the owner directory), `owner-or-mode`, `seed-source-missing`, `seed-source-symlink`, `seed-already-present`, `seed-equals-live-cache`, `main-login-changed`, `auth-invalid:<reason>` (route A adds `token-unparseable` and `account-claim`), `owner-unsafe:<symlink, not-regular, uid, mode, hardlink, unstable>`, `access-near-expiry`, `inflight-other-route`, `derived-not-access-only`, `quarantine-pending`, `quarantine-missing`, `inflight-present`, `scan-reference-missing` (under route A also "coverage unproven") | follow the reason. `access-near-expiry`: the owner's own Codex use renews the login; rerun afterwards. `inflight-other-route`: rerun with the marker's route; a route-A marker is recovered by a route-A run even when the owner login is unusable. `owner-unsafe:unstable`: rerun. `scan-reference-missing` under route A: the owner login changed during the run, or `result.json` is missing; rerun. The run's artifact directory was scanned without proof that the worker's credential was among the references. Keep it private, never publish or attach it, and delete it once the rerun passes. For `seed-already-present` delete `ROOT/seed` and never import it |
| 20 | `RUNTIME_PREREQ_FAILED` | `binding`, `not-admin`, `selection-count`, `unowned-leftover-robot`, `version-pin`, `cli-start-budget`, `codex-client-missing`, `target-exists`, `client-unqualified` (`result.json` holds `codexClient.qualification.status`: `no-entry`, `platform-mismatch`, `digest-mismatch`, `shape-mismatch` or `digest-unreadable`) | fix the prerequisite; delete an unowned `codex-auth-test-*` robot in the RoboTeam UI. `client-unqualified`: qualify the build (slots A and Q) through a reviewed commit; never bypass it |
| 22 | `NATIVE_TURN_FAILED` | `failed`, `timeout`, plus `authRejectionSuspected` | if suspected, route A: the token was rejected (revoked, or invalidated by the server), so the owner signs in again and the same token is never retried; route B: `retire` and reseed |
| 23 | `IDENTITY_MISMATCH` | `backend`, `robot`, `provider-env`, `config-toml`, `binary`, `transcript-missing`, `transcript-mismatch`, `binding-changed` (under route A also a tool-cache generation after the turn that differs from the one qualified before it) | investigate; requalify if the client moved |
| 24 | `COPYBACK_REFUSED` | `invalid`, `other-account`, `stale-last-refresh`, `stream-changed`, `runtime-auth-missing`, `runtime-copy-changed` (route A) | route B: `adopt <runId>` or `retire`. `runtime-auth-missing` writes no quarantine and changes nothing, so there is nothing to adopt: rerun, and if that run reports `authRejectionSuspected`, `retire` and reseed. Route A, `runtime-copy-changed`: the client rewrote an access-only file, or a recovered copy was not access-only, so its behaviour is no longer the qualified one; remove its allowlist entry in a reviewed commit, and treat the artifact directory as suspect when `runtimeCopy.newTokenValues` is `true` or `null`. Route A, `runtime-auth-missing`: the client deleted the file, for example through a forced-login policy; investigate |
| 26 | `CLEANUP_INCOMPLETE` | `credential-not-persisted`, `credential-not-removed`, `robot-not-deleted`, `folder-not-deleted`, `recovery-incomplete` | the next `run` recovers through `inflight.json` (route B) or `inflight-owner.json` (route A, even when the owner login is unusable). Under route A, `credential-not-persisted` means the robot copy was not accounted for |
| 27 | `LEAK_DETECTED` | `artifact-contains-token` | quarantine the artifact directory and tell the owner. Under route A the owner's `codex logout` asks the authority to revoke the refresh token, and the owner then signs in again; whether that also invalidates outstanding access tokens is not known |

When several apply, 27 wins, then 14 `scan-reference-missing` (route A, unproven leak-scan coverage), then 26, then the first failure in sequence order. The first failure is kept in `result.json` as `primaryFailure`.

### Route A: owner-derived access-only credential (default)

Route A lets the gate run on apparatus with no sign-in at all. Each run reads the machine owner's existing Codex ChatGPT login (`$HOME/.codex/auth.json`) read-only, through `O_NOFOLLOW`, and requires the file to be a regular, single-link file of at most 64 KiB, owned by the caller, with no group or other permission bits. Only three fields are read from it: the access token, the account id and `last_refresh`. From them the run builds, in memory, the access-only shape that Codex itself builds for host-supplied tokens, and delivers it through the same stdin copy-in as route B to a run-owned, codex-only robot for one bounded turn. The owner keeps sole refresh ownership: the derived credential carries no refresh token, so the robot can never become a second holder of the owner's refresh-token family.

| Key of the derived `auth.json` | Value |
| --- | --- |
| `auth_mode` | `chatgptAuthTokens` |
| `OPENAI_API_KEY` | `null` |
| `tokens.id_token` and `tokens.access_token` | the owner's access token (Codex reads the identity claims from the access token) |
| `tokens.refresh_token` | the empty string |
| `tokens.account_id` | the owner's account id, which must equal the account claim inside the access token |
| `last_refresh` | the owner's value, verbatim |

What never happens: the owner's refresh token or id token is copied, exported or logged; the owner directory or the owner file is written; a refresh, revoke or token-endpoint call is made from test code; the file is hard-linked, shared or mounted; the route falls back to the stream or the other way round.

Using the `chatgptAuthTokens` shape from a file is **undocumented**: Codex keeps that shape only in its in-memory store. Route A therefore relies on it only for Codex client builds that passed qualification, and it refuses every other build with exit 20 (`client-unqualified`) before anything is written into a robot. This makes no claim about future Codex versions, and it does not claim that the derived file is harmless: it is a **bearer access token** for the owner's account until it expires, and it is handled as a secret (mode 0600, delivered on stdin only, verified, removed by hash, never persisted, scanned for in every artifact).

A client build is qualified by exact package, version, platform, native binary SHA-256 and size, and by the derived-shape id. The allowlist is the frozen `QUALIFIED_CODEX_CLIENTS` list in `lib/codex-client-qualification.mjs`. It is committed code with no override, and it is empty until the first qualification, so route A refuses everything until then. To qualify a build:

1. Slot A, read-only on apparatus: read the tool-cache descriptor and the container platform, find the native binary inside the generation, hash it in the container, and copy it out read-only, hash-bound.
2. Slot Q, in a CPU-only window: run `node ./scripts/codex-client-qualify.mjs <copy> --expect-sha256 <in-container hash> --expect-version <version> --relative-path <path>`. It must exit 0 with verdict PASS.
3. A reviewed commit adds the allowlist entry with the SHA-256 of the receipt file.

The synthetic Mac receipts never create entries. The harness runs the binary on the host rather than in the container, against 401 responses only, so it cannot prove every behaviour. On the success path any write to the access-only file is caught at runtime (exit 24, `runtime-copy-changed`).

Each run requires the owner's access token to outlive the whole run plus 5 minutes (40 minutes at the start of a run). Unattended operation depends on the owner keeping their login current. The owner's Codex refreshes the access token only within 5 minutes of its expiry and only while it is being used, so route A refuses from 40 minutes before expiry (exit 14, `access-near-expiry`) until the owner's next use renews the login, about every 10 days. Token age alone does not rule out a 401: a revoked or invalidated token can only be detected when the turn is rejected (exit 22 with `authRejectionSuspected`).

A pending route-A marker (`inflight-owner.json`) is **recovered first** by the next route-A run, even when the owner login is missing or near expiry. The leftover credential copy is discarded inside the container, so its bytes never reach a host process, and the run then exits with the owner reason. Route B refuses that marker (exit 14, `inflight-other-route`) until then, and route A refuses a route-B marker the same way.

The leak scan of a run uses the owner login as read before and after the run. Byte-identical reads prove that every credential the worker could have read is among the references; any difference makes the coverage unproven and fails the run with exit 14 (`scan-reference-missing`). On a leak (exit 27), quarantine the artifact directory and tell the owner, who revokes with `codex logout` and signs in again.

To use the owned login stream instead, select it explicitly with `CODEX_TEST_AUTH_SOURCE=stream`; the route is never automatic.

Run `HOME=$(mktemp -d) npm run test:unit`: the route-A and qualification test files refuse to start under your own home directory, and the route-A test file blocks every access to its `.codex` directory.

### Seed, reseed and quarantine (route B only)

| Step | Who | Action |
| --- | --- | --- |
| S1 | Operator on apparatus | `CODEX_TEST_AUTH_SEED_BIN=<abs path> node ./scripts/codex-test-auth.mjs seed`. It takes the lock, refuses while a stream exists (11), a marker exists or `ROOT/seed/codex/auth.json` exists (14), snapshots the main login in memory, creates `ROOT/seed/{home,codex}` and prints the exact login command on stderr (or `/dev/tty`), then waits for Enter. |
| S2 | The person who owns the login, in a second terminal on apparatus | Run the printed command: `HOME="<ROOT>/seed/home" CODEX_HOME="<ROOT>/seed/codex" <seed bin> -c cli_auth_credentials_store=file login --device-auth`. Press Enter in the first terminal only after this command has exited. |
| S3 | Operator | `seed` validates the artifact (ChatGPT login only; no API key, access token, cloud-provider key or login equal to the main login), re-checks the main login, imports with `O_EXCL`, and removes `ROOT/seed` on every exit path. `mainLoginUnchanged` is `true`, or `"inconclusive"` when the main login refreshed for the same account in the meantime. Any other change refuses with `main-login-changed`. |
| S4 | Operator | `node ./scripts/codex-test-auth.mjs preflight` exits 0. |
| Reseed | Operator and login owner | `retire`, then S1 to S4. Retired streams keep a credential at rest and are never imported again; the operator deletes them. |
| Quarantine | Operator | A refused copy-back (exit 24) writes `quarantine-<runId>.json` (0600) beside the stream and removes the runtime copy. `preflight` then shows `quarantineCount >= 1` and runs refuse with `quarantine-pending`. Either `adopt <runId>` (validated atomic install; the quarantine file is removed) or `retire` followed by a reseed. |

`retire`, `adopt` and `seed` refuse while `inflight.json` exists; the next `run` recovers the named robot and folder first. A lock whose owner is provably dead is recovered by the next lock holder under one fixed claim file (`run.lock.recovery`), and `preflight` reports it as `stale` without blocking. A second recoverer fails closed. A leftover claim from a recoverer that died makes the lock read as held (`ambiguous-owner`); after confirming that no run is active, delete that file by hand.

### Refresh path (route B only)

The refresh path is not live-verified until the deferred criterion passes. Codex 0.160.0 refreshes proactively only within 5 minutes of access-token expiry, which is about 10 days after login, so ordinary runs normally report `refreshedDuringRun: false`. The first run at or after `exp - 5 min` (`preflight` shows `auth.accessValidHours` at or below 0.083) must report `refreshedDuringRun`, `lastRefreshAdvanced` and `sameAccount` all true, followed by a passing second run and a `preflight` with `accessValidHours` above 1. Until then this section keeps the words "not live-verified".

### Copilot gate inventory

| Gate | Command | Provider | Status |
| --- | --- | --- | --- |
| C1 Ordinary Copilot folder launch | `SMOKE_ROBOWORK_MODEL_SETUP=1 npm test -- --project=chromium --workers=1 --retries=0 specs/05-copilot-folder-launch.spec.mjs` | `default` robot, OpenCode, exact free Nemotron route | Needs the release manifest and sibling verifier; not run on the retained deployment |
| C2 Codex-authenticated native turn | `npm run test:copilot-codex` | run-owned robot, qualified Codex build from the tool cache, ChatGPT access token derived from the owner login (route A) or the stream (route B) | Route A needs a qualified build, the owner's current login and a RoboTeam administrator; route B needs a seeded stream, and its refresh path is not live-verified |
| C3 Conversation skills settings | `node <ploinky>/tests/integration/local-skills/deployed-settings.mjs` | none | After Marketplace activation |
| C4 Copilot Codex delegation (`specs/06-copilot-codex-delegation.spec.mjs`) | `SMOKE_CODEX_DELEGATION=1` | targets the removed `codexAgent` | NOT PASSING: stale target, a product decision; a workflow a robot starts through `launch-workflow` now uses only that robot, so C4 also needs a screen-started flow or a redefinition |
| C5 Composed live skills | `npm run test:copilot-live-skills` | requires `default` to resolve to Codex | NOT PASSING: preexisting SET-2 prerequisite and `default` resolving to Codex are missing; no Codex credential is seeded under the free-route rule. Neither passed nor skipped |
| H1 Host-level native propagation | ploinky `run.mjs --native` | Codex through a donor home | Never uses the stream or the owner login, and never an interactive login |

### Slot plan

| Slot | Content |
| --- | --- |
| A, read-only | Codex CLI flags, tool-cache client version, deployed ALA transcript layout, administrator status. No writes. For route A also the native client's path, in-container digest and platform, a read-only hash-bound copy of the binary, and whether a managed Codex configuration exists. |
| Q, qualification (route A) | In a CPU-only window: `codex-client-qualify.mjs` on the copied binary, then removal of the copy. A reviewed commit adds the allowlist entry from the receipt. |
| Seed (route B) | S1 to S4 by the operator and the login owner. Writes only `CODEX_TEST_AUTH_ROOT`. |
| B, bounded validation | Route A: `preflight`, one baseline read of the owner file's metadata, two consecutive runs (no sign-in between them), leak scans and a final owner check, on the retained deployment. Route B: `preflight`, then two consecutive runs and leak scans. No other browser gate runs concurrently. |
| C, probes | Crash recovery (also with the owner login missing), rejected auth with synthetic tokens, a near-expiry owner file, cross-route markers, concurrent runs. Scratch roots and run-owned robots only. |
| Deferred (route B) | The first run at or after access-token expiry minus 5 minutes. |

The C2 run is a bounded auth validation with a run-owned robot, so it does not depend on Marketplace activation. Its first CLI start runs RoboTeam's normal `npm view @openai/codex@latest` and installs a newer client if one exists; the client version is recorded on every run.
