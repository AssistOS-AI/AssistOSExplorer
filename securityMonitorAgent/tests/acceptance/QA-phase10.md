# Security Monitor: Phase 10 on QA (A10b and A25) - DEFERRED

**Status: deferred by the owner, 2026-12-11.** The owner decided: "leave the csvMail part off the implementation for now; for now the admin should see the alerts in the UI." Both Phase 10 checks exist only for the e-mail path:

| Check | Plan text | State |
| --- | --- | --- |
| A10b | QA only. Raise the A1 finding. One real alert e-mail arrives; CSV Mail's mailbox check does not list it as a campaign conversation. | DEFERRED. Not run, never reported as passed. The driver's step `A10b` only records `DEFERRED`. |
| A25 | QA only. After updating a deployment that already runs CSV Mail, the monitor's `csvmail_alert_status` call returns a real result, not "Access denied". | DEFERRED, for the same reason. The agent no longer calls CSV Mail, and the CSV Mail alert tools are not part of this implementation. Step `A25` only records `DEFERRED`. |

The procedures that used to follow here (the Gmail connection by a person, the CSV Mail source on the default branch, the Router policy entry for the two alert tools, the single A1 plant on QA and the mailbox check) described an e-mail notifier that the agent no longer has, and are removed. They come back with a new plan if the e-mail path is reinstated; the Router-policy lesson (a targeted restart leaves new tools "Access denied"; only a real tool call proves a tool is callable) applies to any new tool of the monitor on QA.

Nothing here has been run. A QA rollout of the monitor itself (the page, the account-menu "N High" indicator, the stream) is a separate request by the owner; the parts of this file that still apply to it follow. No part targets production.

## 1. Preconditions for a QA rollout of the monitor

| Item | Requirement |
| --- | --- |
| Phase 9 | A local acceptance result for the exact candidate exists, with its open and deferred parts named (`README.md` section 5: a run with exit status 3 is not complete). |
| Source on the default branches | The QA deploy takes the default branches: `ploinky update repo` moves every installed repository (AssistOSExplorer, which holds `securityMonitorAgent`, among them) and the Ploinky checkout on the host is fast-forwarded by the bootstrap. The Security Monitor and the Ploinky changes must be merged and pushed first. |
| Image | The Security Monitor image is published by digest (Phase 2b, the owner's workflow) and `securityMonitorAgent/manifest.json` names that digest. Otherwise the scanner is unavailable on QA. |
| Router policy | The monitor's 16 admin tools need Router policy entries before they can be called; make a real tool call after the deploy and do not trust the restart alone. |
| QA disk | The deploy needs 5 GiB free and the QA disk is tight. The monitor's limits (512 MiB database, 1 GiB evidence) and the new image add up to more than 1.5 GiB; decide beforehand whether QA runs with lower limits (code constants in `lib/settings.mjs` and `lib/evidence.mjs`). |
| Resources | One more always-on agent adds memory and CPU. Record the Box's memory before and after. |

## 2. The deploy workflow

`.github/workflows/deploy-explorer-qa-ploinky.yml`, dispatched from `main` (a workflow's own file is taken from the ref it is dispatched on, so `main` must already hold the Phase 8 edits: `securityMonitorAgent` in `GRAPH_RUNTIMES`, the prune list with `docker.io/assistos/security-monitor`).

| Input | Value | Why |
| --- | --- | --- |
| `expected_existing_tunnel_id` | The UUID of the existing dedicated `explorer-qa` tunnel, read from Cloudflare or the last deploy summary. **Not empty.** | An empty value allows the bootstrap, which may create a tunnel and DNS. The workflow then checks the tunnel's account, its ingress rules and the proxied CNAME before it changes anything. |
| `recreate_box` | `false` | A new Box image is not needed; recreating destroys the Box. |
| `reset_explorer_checkout` | `false` | It is refused when a Box exists, and nothing here needs it. |
| `force_cache_probe_failure` | `false` | A negative control for the cache probe. |
| `create_cache_rules` | `false` | The first creation of the cache rules needs the owner's explicit approval for the zone (D19); the rules already exist. |

An example of the command (the owner runs it; this is not a request to run it):

```sh
gh workflow run deploy-explorer-qa-ploinky.yml --repo AssistOS-AI/AssistOSExplorer --ref main \
  -f expected_existing_tunnel_id=<observed uuid> -f recreate_box=false -f reset_explorer_checkout=false \
  -f force_cache_probe_failure=false -f create_cache_rules=false
```

Read the workflow at the dispatched revision before dispatching, and check these guards against the file, not against this list:

| Guard | What to confirm |
| --- | --- |
| Target | The fixed `SSH_HOST` (`45.136.70.141`), `WORKSPACE` (`explorerQaWorkspace`), `ROUTER_PORT` (`8097`), `PUBLIC_HOST` (`explorer-qa.axiologic.dev`) and the pinned SSH host key fingerprint. Nothing about production (`bizanso.com`, the skills host) is selected. |
| Lock and concurrency | The group `deploy-explorer-qa` and the host lock: no other QA workflow is running; `/home/admin/.qa-deployment-state` is empty (the workflow refuses otherwise). |
| Unpublished work | The "Check for unpublished QA sources" report (host Ploinky checkout, the workspace repositories, the Bizanso and CSV Mail copies, which this rollout does not touch). A blocked run lists what to publish; do not work around it. |
| Runtimes | `GRAPH_RUNTIMES` contains `securityMonitorAgent`, and the awaited runtime count in the readiness step includes it (the run waits for "14 of 14"-style readiness three times in a row; the number grows by the monitor). |
| Images | The prune lists include `docker.io/assistos/security-monitor` before `deep-proof-agent`. |
| Disk | The 5 GiB gate. |
| Cache rules | With `create_cache_rules=false` the workflow maintains only the two existing fixed rule refs and purges only its own hostname. |

Record before the dispatch: the Ploinky commit on the host (`~/.qa-deployment-tools/ploinky`), the Explorer commit of the kept checkout, the digests of the images that run, and the Box's memory. Keep them in a `.txt` file with the run id.

## 3. What must never happen

| Never |
| --- |
| A production target, the skills host, `bizanso.com` as a deploy target, or any host other than the QA host named in the workflow. |
| `recreate_box`, `reset_explorer_checkout`, `create_cache_rules`, `delete_data`, a destroy, or a bootstrap with an empty `expected_existing_tunnel_id`. |
| Any Cloudflare or DNS change other than what the deploy workflow itself maintains under D19. |
| Pressing "Disable agent" on QA, stopping or restarting an agent by hand, or editing the Router's policy file or the QA workspace by hand. |
| A secret, token, session proof or mailbox content in the evidence. |

## 4. Evidence to keep

A `.txt` or `.json` file per item, outside the repositories: the candidate commit map (Explorer, Ploinky on the host, the image digests), the workflow run id and summary, the Box memory and QA disk free before and after, and the page's status answer. The Phase 9 result is referenced by its run id.
