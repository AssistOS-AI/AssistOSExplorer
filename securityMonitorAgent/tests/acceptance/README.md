# Security Monitor: Phase 9 acceptance runbook

This folder holds the material for the Phase 9 acceptance run of the Security Monitor: a fresh local Box with the exact candidate revisions and a run of every check of section 7 of `SECURITY_MONITOR_PLAN_2026-12-10_claude.md` that is not QA only. Phase 10 (QA, A10b and A25) is deferred, see `QA-phase10.md`.

**E-mail alerts are deferred.** On 2026-12-11 the owner decided: "leave the csvMail part off the implementation for now; for now the admin should see the alerts in the UI." The agent has no e-mail path now, so A10a, A10b, A19, A25 and A32 are recorded as `DEFERRED`, and the e-mail parts of A4 ([7b]) and A6 ([7b]) are `DEFERRED`. A deferred check is never reported as passed, and a run that holds one ends with exit status 3. The alert surface that is checked instead is the page and the account-menu entry, which shows "N High" (the open High findings, refreshed at most once a minute while the page is visible).

**Running any of this is reserved for the owner.** It was written and checked statically; nothing here has been run against a Box, a Router or a network. Every first run will find things that need adjusting, and the places where that is most likely are listed under "Assumptions to confirm on the first run".

| File or folder | What it is |
| --- | --- |
| `run.sh` | The driver (bash, `set -euo pipefail`): guard, fixtures, named steps, `full`. |
| `lib/` | Guard (`guard.sh`, `guard.mjs`, `guard-selftest.sh`), the one door to podman (`box.mjs`), the Ploinky command allow-list (`ploinky.mjs`), the administrator session (`session.mjs`), the shared helpers (`world.mjs`), the runner, and the check matrix (`matrix.mjs`). |
| `steps/` | One function per check id, plus the preparation steps `P0`, `P1`, `P2` and the browser data steps `B0`, `B1`. |
| `probes/` | `private-call.mjs` (one signed call to the Router's private endpoint, made from inside a container) and `proc-sample.mjs` (CPU and memory of a process tree, read inside the Box). |
| `fixtures/secmonFixture/`, `fixtures/cases.json` | The test agents and the declared path cases: `strictAgent`, `plainAgent`, and `grantAgent`. |
| `guard/lsof` | The `lsof` guard that goes first on `PATH` for every Ploinky command. |
| `CHECK-MATRIX.md` | Every section 7 id, its phase brackets, the step that runs it, what it asserts, and what is reserved, gated, heavy or QA only. |
| `SMOKE-REGISTRATION.md` | The exact text to add to existing smoke files so that the browser spec runs through the harness. |

## 1. Preconditions

| Item | Requirement |
| --- | --- |
| Candidate | Every participating repository is committed and pushed, and its branch and exact commit are recorded, as the cross-repository gate in `ploinky/AGENTS.md` asks: Ploinky, `AssistOSExplorer` (this folder is in it), `container-image-builds` (the image). Nothing uncommitted is tested. Keep the commit map in the evidence folder. |
| Workspace | Either of two, and nothing else. (1) The release gate's own fixture, `/Users/danielsava/work/testExplorerFresh`, written exactly like that (an exact string match: no trailing slash, no dot segment, no other case, no subfolder), which must also be its own real path (a link is refused by `run.sh` and the runner). (2) A fresh, dedicated workspace folder named `secmon-acceptance-<label>`, for example `~/work/secmon-acceptance-1`. The driver always refuses the live workspace `~/work/file-parser`, `~/work/deep-proof`, `~/work` and anything that contains or lies inside them, and every other folder name. |
| Box | A new Box created for that workspace. For `testExplorerFresh` its name must match `^ploinky-box-testexplorerfresh-[0-9a-f]{12}$` exactly (that name is accepted for no other workspace). For a `secmon-acceptance-<label>` workspace its name is `ploinky-box-<folder>-<hash>` and must contain the folder name, and the Router must be on a dedicated port. The driver always refuses `ploinky-box-file-parser-ccefd59995ab`, `ploinky-box-dp-e2e-20261209-c8e1bd31083d` and every name in their families, on any port. The Router's default ports 8080 and 7882 are accepted **only** for the `testExplorerFresh` workspace with its Box name; 8081 and 7000 are refused always, and 8080 and 7882 for every other workspace. Before every run it inspects the Box and requires that it runs and mounts the workspace at the same absolute path inside and outside. |
| Starting the Box | Not scripted: it is the owner's step. For the gate fixture the literal command applies: `cd ~/work/testExplorerFresh && ploinky start explorer --branch <candidate-branch>` on the default ports, once the live deployment has been destroyed by the owner (the decision of 2026-12-11; this material never destroys or starts anything). A `secmon-acceptance-<label>` Box beside another running Box needs `--port` and `--udp-port` (`ploinky --port <tcp> --udp-port <udp> start explorer [--branch <candidate-branch>]`). The Box must run the Explorer graph including `securityMonitorAgent` and `workspaceMonitorAgent`. Memory: a full Explorer graph is large; with another Box running, check that the VM has room before starting. |
| `ploinky` | `SECMON_PLOINKY_BIN`, the absolute path of the executable that belongs to this Box. The driver runs it from the test workspace with `guard/lsof` first on `PATH`: a host-side stop path SIGTERMs whatever listens on `:8080` found by `lsof -t`, which on the Mac is the live Box's network proxy. |
| Smoke harness | `cd tests/smoke && npm ci && npm run install:browsers` in the checkout under test. The owner does this; the driver installs nothing. The sign-in variables of the other gates apply: `SMOKE_LOGIN_EMAIL`, `SMOKE_SIGN_IN_METHOD`, its password, TOTP or `SMOKE_EMAIL_CODE_COMMAND`, and the same `SMOKE_SECONDARY_*` set for an ordinary user. |
| Evidence | `SECMON_EVIDENCE_ROOT`, an absolute folder outside the Explorer checkout and outside the test workspace. Do not reuse a run folder. |
| Scanner image | See section 3. Without the scanner every `[4]` part is NOT_RUN, never a pass. |
| Disk and memory | The heavy steps (A12 at 1,000 processes, A24, A30, A38) need `SECMON_ALLOW_HEAVY=1`, about 4 GiB free disk in the agents and 3 GiB available memory in the Box. Each checks again and stops with NOT_RUN if the Box is short. |

## 2. Environment

| Variable | Meaning |
| --- | --- |
| `SECMON_ACCEPTANCE_AUTHORIZED=1` | The owner says this run may start. Anything else is refused. |
| `SECMON_BOX_NAME`, `SECMON_WORKSPACE`, `SECMON_BASE_URL` | The dedicated Box, its workspace (absolute, normalized) and its Router origin, `http://localhost:<port>`. |
| `SECMON_EVIDENCE_ROOT`, `SECMON_RUN_ID` | Where evidence goes; the run folder is `<root>/<run id>` (the driver sets a UTC time stamp when the id is not given). Several steps derive file names from the id. |
| `SECMON_FIXTURE_OWNER_RUN_ID` | Optional original preparation run id for a later step in the same deployment. The owner receipt must be in the same evidence root and match the current Box container ID, workspace, repository, source path and fixture commit. |
| `SECMON_PLOINKY_BIN` | The `ploinky` executable (lifecycle of the test agents only). |
| `SECMON_FIXTURE_REPO` | The name of the fixture repository, default `secmonFixture`. Letters and digits only. |
| `SECMON_SCANNER_IMAGE` | `published` when the monitor's manifest names the published image digest, `local` for a locally built image. A `local` run is labelled and is not a release result. |
| `SECMON_ALLOW_HEAVY=1` | Allows A12 at 1,000 processes, A24, A30 and A38. |
| `SECMON_NO_GATES=1`, `SECMON_GATE_WAIT_MS` | Operator gates are not waited for (NOT_RUN at once), or are waited for this many milliseconds (default 30 minutes). A12 without its idle baseline (gate not completed) records NOT_RUN with that reason and takes no loaded measurement. |
| `SECMON_P2_MINUTES` | Length of the learning window P2 gives the selected running fleet (integer, default 5, maximum 1,440). Values above 5 are labelled extended, not the standard five-minute run. |
| `SECMON_A3_MINUTES`, `SECMON_A12_SECONDS`, `SECMON_A14_SECONDS` | Shorten the long measurements for a dry run. A shortened run says so in the name of its check; it is not the acceptance run. |
| `SECMON_AI_ROBOT_ID` | Robot registry id for A36. |
| `SECMON_AI_CODING_AGENT` | `claude` or `pi` for A36. |
| `SECMON_AI_MODEL` | Native model id for A36. No target is chosen for you. |
| `SMOKE_SECURITY_MONITOR=1`, `SMOKE_SECURITY_MONITOR_SETUP` | For the browser spec only (section 6). |

## 3. The test agents and the scanner image

`fixtures/secmonFixture` is a small Ploinky repository of four test agents. They are test equipment, installed only into the test workspace by `run.sh fixtures-prepare` and `fixtures-install`, and removed by `fixtures-teardown` (before any disable or uninstall it verifies the creation receipt, current Box ID, registered local source, commit and clean source tree; it then inventories registry and physical fixture targets, refuses ambiguous or unowned records, disables only correlated exact targets through the Ploinky CLI, runs `ploinky uninstall repo <fixture repo>`, and removes `<workspace>/secmonFixture` only when the recorded fixture commit and clean source tree, including ignored files, still match).

| Agent | Purpose |
| --- | --- |
| `strictAgent` | Strict mode, no Router grant. Its start program runs Ploinky's AgentServer and polls `/root/secmon-trigger` for one-file orders from the driver (each may carry `delaySeconds`, so the program starts after a delay), so that never-seen programs, scripts through links, a program that swaps itself, one that rewrites its arguments, sleep loops and sleepers start **in the agent's own process tree**, which an exec session cannot reproduce. Its two tools `fixture_quick` and `fixture_slow` are scripts on the read-only code mount (A34), and `tools/marker.js` is a static script with the test marker on that mount (A2). `fixtures/cases.json` declares the symlink, pipe and path cases of A7, A21, A23 and A28, which the steps read. |
| `plainAgent` | Idle. The agent the driver switches off, restarts, disables and reinstalls (A4, A9, A16, A18, A29, browser spec). |
| `grantAgent` | Holds `routerAccess.workspaceProcesses` on purpose. Enabled by A5 only, to prove that a second holder raises a High finding, and disabled again. |

Only benign programs are ever started: copies of `sleep` (with a tag appended so each has its own SHA-256), a Node keep-alive, shells that exit, the fixed marker string `SECMON_TEST_MARKER_5b1c0e7a9d2f4f3a8c612e4b7a9d0c13` in a comment, and strings that look suspicious but are only ever arguments (never executed). Nothing reads `/dev/zero` or any endless device (such a program once consumed about 3 GB of a Box). Large executables are sparse files made with `truncate`.

**The scanner image.** At the time of writing the monitor's manifest still pins the plain `ploinky-node` image, so the scanner reports itself unavailable and every `[4]` step ends NOT_RUN with that reason. The published image needs the owner's publication workflow (Phase 2b) and the manifest has to name its digest. For development an explicitly local image (`localhost/security-monitor:dev`) can be loaded into the Box and named in the workspace copy of the manifest; set `SECMON_SCANNER_IMAGE=local`. A local image result is never a release result. Do not invent a digest.

## 4. Sequence

```sh
cd securityMonitorAgent/tests/acceptance
export SECMON_ACCEPTANCE_AUTHORIZED=1 SECMON_BOX_NAME=... SECMON_WORKSPACE=... SECMON_BASE_URL=http://localhost:<port>
export SECMON_EVIDENCE_ROOT=... SECMON_RUN_ID=run1 SECMON_PLOINKY_BIN=... SECMON_SCANNER_IMAGE=published
bash run.sh guard-selftest      # 71 cases, touches nothing (also: node lib/matrix-selftest.mjs; node --test lib/allowlist-selftest.mjs lib/checks-selftest.mjs, which show with synthetic data that the rewritten checks can fail)
bash run.sh preflight           # read-only checks of the Box, the tools and the sign-in variables
bash run.sh full                # or the steps below, one at a time
```

`full` is: `preflight`; `fixtures-prepare` (copies the fixture into `<workspace>/secmonFixture` and commits it in a throwaway git repository there, with a neutral identity); `fixtures-install` (`ploinky install repo file://<workspace>/secmonFixture secmonFixture`: the address first, then the name); step `P0`; `fixtures-enable` (`ploinky enable agent` for `strictAgent`, `plainAgent`); steps `P1` and `P2`; then every other step in the order of `lib/matrix.mjs` (`ORDER`). Single steps: `bash run.sh run A1 A2 ...`; the step ids are `bash run.sh list`.

Why the order matters:

| Step | Reason |
| --- | --- |
| `P0` before the agents are enabled | New agents get a learning window of five minutes (setting `learningWindowHours = 5/60`). The real agents of the graph were first seen when the monitor started and still have the 24-hour default. |
| `P1` right after the enable | It plants what must be on the normal list before learning ends (the first version of the A22 script, a quick tool, the A14 sleep loops). It only works when the fixture agents are first seen in this run: use a fresh Box (or one where `secmonFixture` was never enabled). On a Box that already knows them their learning window is over, and P1 is NOT_RUN. |
| `P2` | Select current running Marketplace refs and Ploinky only when each has a real, enabled monitor row and a program in a complete unscoped Router snapshot. Open exactly one five-minute "learn again" window for each, including rows already normal, and wait for the same set. `p2-learning.json` records prior deadlines, modes and known counts, renewed deadlines, any shortened future deadline and final counts. The previous `relearnMinutes` is restored unless another administrator changed it concurrently. The operator must capture original service deadlines before P0 and restore shortened future deadlines through supported tools after the checks. |
| `A3` first among the checks | Thirty minutes with nothing started. |
| A5 late | A5 enables a second grant holder and raises High findings (a foreign holder and a foreign switch list). Its [1] part edits the fixture manifest to name the grant and calls the Marketplace `restart_agent` as an administrator (the path an agent can trigger: it always runs targeted), and asserts `409 edge_targeted_publication_refused` naming process inventory access, the same container id and a still-403 stream; the manifest is always restored. The CLI `ploinky restart` is not used for this: it is the operator's whole-workspace path and republishes manifest grants by design. |
| Heavy steps last | A24, A30, A38 and A12 at 1,000 processes. |

Time budget, with no operator gate waiting: P2 about 6 minutes with the standard five-minute window (periodic programs that occur later may cause A3 to fail; longer preparation is explicitly labelled extended), A3 30, A12 about 25 (two measurements of 10 minutes plus the baseline), A5 about 10, A18 about 20, A27 about 4, A29 about 6, A24 about 4, A30 about 10, the rest a few minutes each. Plan for four to five hours, plus the gates.

### Operator gates

A step that requires an operator action prints the path to `<run>/gates/<name>-<attempt>/instructions.txt`. After performing the action, create `done` in that directory. The step then verifies the effect. If the operation is unavailable, write the reason to `not-run.txt` in the same directory. The step records NOT_RUN on the next poll. Each invocation gets its own directory so previous instructions and decisions remain available for review.

| Gate | Check | What the owner does |
| --- | --- | --- |
| `a12-monitor-off`, `a12-monitor-on` | A12 | Disable the Security Monitor so that no subscriber remains (the idle baseline), then enable it again. |
| `a29-all-subscribers-away` | A29 case 2 | Disable the monitor for two minutes and enable it again. |
| `a18-manifest-image`, `a18-image-replaced`, `a18-agent-reinstall` | A18 | Name another image in the fixture manifest; tag another image under the same reference; run Reinstall from an agent that holds the lifecycle capability. |
| `a36-start-order` | A36 | Prepare the selected robot and its native login for a restricted opinion. |

A39 (a canary container's programs) is OUT OF SCOPE by the owner's decision of 2026-12-11: the agent canary branch is parked indefinitely. It is not in `all` or `full`, has no gate, is never retried and is not a pass, a failure or a pending part. Run by name it only records an INFO line. The NOT_RUN of the earlier runs stays in their evidence as it was.

## 5. Evidence

Under `<SECMON_EVIDENCE_ROOT>/<run id>/`: `environment.json` (run id, Box, workspace, origin, the Explorer checkout's revision and whether it is dirty), `fixture-commit.txt`, `fixture-created.txt` and `fixture-provenance.json` (including the inspected Box ID), one folder per step with `log.txt` and the step's `.json` and `.txt` files, `summary-<step or multi>.json` and `.txt`, `gates/`, `browser-setup.json`, and `smoke-artifacts/` (what the smoke library writes while signing in, and the browser spec's screenshots if it is given the same `SMOKE_ARTIFACT_DIR`). Evidence files are `.txt` or `.json` only; a value that looks like a credential stops the write. Session proofs, tokens and passwords are never put in a result. Keep the candidate commit map next to them.

Results: `PASS`, `FAIL`, `RESERVED` (not run by design), `DEFERRED` (not run by the owner's decision above), `NOT_RUN` (a prerequisite or an operator gate is missing), `INFO`. Only `PASS` is a pass. Exit status: `0` when nothing failed and nothing is RESERVED, DEFERRED or NOT_RUN; `1` when something failed; `2` when the guard refused; `3` when nothing failed but a part is pending. A run with status `3` is not a complete acceptance run.

## 6. The browser spec

`tests/smoke/specs/99-security-monitor-admin.spec.mjs` covers the browser parts: the admin menu entry with its "N High" count (and its absence for a non-administrator), the settings defaults (AI off until chosen, the five-minute learning window set through the page), A26 (plain-text rendering, a real-flow half and an injected half), A9 [5] (audit order, stale message, running instance untouched, protected rows without a button) and the non-administrator refusals. It never runs in the default smoke set: it is listed but skipped unless `SMOKE_SECURITY_MONITOR=1`, like spec 98.

```sh
bash run.sh run B0                                   # plants the findings the tests press buttons on; writes browser-setup.json
cd tests/smoke
SMOKE_BASE_URL=http://localhost:<port> SMOKE_BOX_BASE_URL=http://localhost:<port> \
SMOKE_SECURITY_MONITOR=1 SMOKE_SECURITY_MONITOR_SETUP=<run folder>/browser-setup.json SECMON_FIXTURE_REPO=secmonFixture \
SMOKE_ARTIFACT_DIR=<run folder>/smoke-artifacts \
npx playwright test --project=chromium --workers=1 --retries=0 specs/99-security-monitor-admin.spec.mjs [--grep 'A9']
cd ../../securityMonitorAgent/tests/acceptance && bash run.sh run B1   # the agent the stop test disabled is gone; it is enabled again
```

Through `npm run test:security-monitor` (`tests/smoke/package.json`, which sets `SMOKE_SECURITY_MONITOR=1` itself) the harness refuses to start unless these variables are set, checked in this order by `selectAcceptanceCases` and `validateAcceptanceProfile` in `tests/smoke/lib/acceptance-profile.mjs` (each of the four ledger identities of spec 99 lists them under `privateInputNamesOrCategories`): `SMOKE_BASE_URL`, `SMOKE_WORKSPACE_ROOT` (absolute), `SMOKE_SECURITY_MONITOR_SETUP` (the `browser-setup.json` of step B0), `SMOKE_LOGIN_EMAIL`, `SMOKE_SIGN_IN_METHOD`, `SMOKE_SECONDARY_LOGIN_EMAIL`, `SMOKE_SECONDARY_SIGN_IN_METHOD`. The preflight only checks that they are non-empty; the sign-in library then needs the secret of each chosen method (password, TOTP secret or `SMOKE_EMAIL_CODE_COMMAND`, for both accounts). The spec is classed as a separate profile, so none of the full Box acceptance variables (`SMOKE_PLOINKY_BOX_CONTAINER`, `SMOKE_EXPECT_BOX_IMAGE_*`, release manifest) are asked for unless `SMOKE_ACCEPTANCE` or `SMOKE_DEPLOYMENT_MODE=box` is also set. The ledger registration exists: `tests/smoke/acceptance-ledger.json` holds the four identities (cohort `dedicated-security-monitor-99`, `securityMonitorIdentities: 4`, `currentIdentityCount: 58`), committed in `39ec0046`, and `package.json` has the `test:security-monitor` script; `SMOKE-REGISTRATION.md` keeps the text for reference. **Use a new, empty `SMOKE_ARTIFACT_DIR` for every invocation.** The harness's reporter (`tests/smoke/lib/acceptance-reporter.mjs`) writes `ledger-outcomes_codex.json` (and `ledger-discovery_codex.json` for a listing) into that folder with the exclusive flag `wx`; when the file exists from an earlier run, or the variable is unset, it prints "Smoke ledger artifact write failed; acceptance is refused." and the run is refused. Reusing the run folder's `smoke-artifacts` for a second invocation therefore fails: give each invocation its own, for example `<run folder>/smoke-artifacts-2`. (This was read from the reporter's code; the failing rehearsal command itself was not re-run to confirm the cause.)

Example, from `tests/smoke`:

```sh
SMOKE_BASE_URL=http://localhost:<port> SMOKE_WORKSPACE_ROOT=<SMOKE workspace, absolute> SMOKE_SECURITY_MONITOR_SETUP=<run folder>/browser-setup.json \
SMOKE_LOGIN_EMAIL=... SMOKE_SIGN_IN_METHOD=... SMOKE_SECONDARY_LOGIN_EMAIL=... SMOKE_SECONDARY_SIGN_IN_METHOD=... (plus the secrets of those methods) \
SMOKE_ARTIFACT_DIR=<run folder>/smoke-artifacts SECMON_FIXTURE_REPO=secmonFixture npm run test:security-monitor
```

The spec fails, and does not skip, when the setup file or a fixture finding is missing. The Disable button is only ever pressed on a fixture agent: the spec refuses any other agent reference before it clicks, and the non-administrator probes use bogus expected ids, so nothing could be disabled if authorization were broken.

## 7. What this material never does

It never stops, restarts, disables or removes anything it did not create. The Ploinky command allow-list (`lib/ploinky.mjs`) accepts only `enable agent`, `restart` and `disable agent` for the fixture repository's own agents, `install repo file://<workspace>/<fixture repo> <fixture repo>` and `uninstall repo <fixture repo>` for the fixture repository itself, and `status`; `lib/box.mjs` knows no podman verb that stops, removes or creates a container, and enters only the fixture containers, the monitor and RoboWork (and Explorer and UserPersisto for the browser data), all by `exec`. It never touches either protected Box or any QA or production target, never starts a workflow and never sends live traffic. No programs are planted except the benign ones above; planted programs expire on their own. Evidence and canary files outside the agents are removed by exact name. It starts a throwaway git repository only inside the test workspace and uses no global git configuration.

## 8. Reserved: the /dev/fuse stall fixture

The plan's last limit says the handling of a read that really stalls has no test on Linux: it needs a FUSE server that never answers, and the test containers are deliberately not given `/dev/fuse`. Giving one `/dev/fuse` is the owner's decision. The opt-in step is `A23stall`: it is not part of `full`, and without `SECMON_FUSE_STALL_AUTHORIZED=1` it only records RESERVED. With it, the step writes a gate that asks the owner to build the fixture (an agent container with a FUSE server whose read never answers, and a `node -r /tmp/secmon-keep.js <script on that mount> secmonstall` started in that agent), then checks that the script is refused within 10 seconds, the stream's `usage` records keep coming, and the Router never runs more than two reader children. Two Linux branches of the reader and a Linux-hosted run stay open for the same reason (Phase 1 acceptance gaps).

## 9. Assumptions to confirm on the first run

| Assumption | Where it matters |
| --- | --- |
| `ploinky install repo file://<path inside the workspace> <name>` accepts a local git repository and the fixture folder in the workspace root is preferred to the clone. The code reads `file://` as a repository address (`cli/utils/repos.js`); it was not run. | `fixtures-install`, A5, A18 edit the manifest and code of the fixture in `<workspace>/secmonFixture`. |
| Fixture container names use the workspace-derived stable name or its canonical replacement suffix. Registry and physical identity are correlated before CLI disable; the CLI performs its own locked ownership check. | Fixture lifecycle and teardown. |
| The Router's pid is in `<workspace>/.ploinky/running/router.pid`, readable in the Box. `preflight` reads it. | A12, A38. |
| `getconf CLK_TCK` is 100 on the Box (the sampler assumes it and says so in its result). | A12. |
| A `Marketplace` `enable_agent`, `restart_agent`, `reinstall_agent` call without `Prefer: respond-async` runs to the end before it answers. | A16, A18, the browser data. |
| The page and the tools keep the field names this material read on 2026-12-11 (`security_monitor_*` answers, the `data-role` attributes of the page, the audit action names `finding.stop_requested` and `finding.stop_outcome`). | Everything that reads findings, status, audit; spec 99. |
| The monitor's scanner health is `status.scanner.state === 'ok'` and the evidence copies are files named by SHA-256 in `/root/security-monitor-evidence`. | Every `[4]` step. |

## 10. Open questions for the owner

| Question | State |
| --- | --- |
| Fixture workspace and deploy command: `ploinky/AGENTS.md` says to use only `~/work/testExplorerFresh` with a literal command that takes no port; the brief for this material says a dedicated workspace on a non-default port. | Settled by the owner on 2026-12-11: the gate fixture `~/work/testExplorerFresh` with the Box name `ploinky-box-testexplorerfresh-<12 hex>` is accepted on the default ports 8080 and 7882; a dedicated `secmon-acceptance-<label>` workspace is still accepted on any other port. Everything else about the protected Boxes, workspaces and ports is unchanged. |
| A12 target at about 1,000 processes. | The step asserts 2% as the plan says. The Phase 1 measurement was 3.31%, so that check is expected to fail until the target or the cost changes. |
| The 512 MiB database limit (A30). | A code constant with no test override; filling it live is not possible. The step is NOT_RUN with that reason. A test-only limit is the owner's decision. |
| A stub robot opinion backend (A6 model input, A11, A36). | None exists in a fresh Box; those parts are RESERVED, and A36 needs a real robot, coding agent and native model in the three `SECMON_AI_*` variables. |
| A user named `admin` without the admin role and a guest with the admin role (A31 live). | Reserved: creating such accounts is the owner's decision. The dispatcher tests cover both. |
| Whether A29 case 2, the A12 baseline and A36 may stop and start the Security Monitor in this fresh Box without a gate. | They are gates because the monitor is not created by this driver. |
