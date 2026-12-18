# Security Probe test fixture

Test-only verification fixture for [Security Monitor](../../securityMonitorAgent/). Implements the administrator probe agent (`securityProbeAgent/`), the external operator fixture driver (`driver/`), deterministic offline tests (T1–T5), and the guarded live acceptance harness (T6, locked by default).

## Fixture isolation

| Boundary | Guarantee |
| --- | --- |
| Separate deployment | Source lives under `tests/` outside normal agent discovery. Only the dedicated test workspace receives the `security-probe-repo/securityProbeAgent` installation. |
| No Router inventory grant | `securityProbeAgent/manifest.json` omits `routerAccess.workspaceProcesses`, policy writers, Monitor credentials, and arbitrary command/file/network tools. |
| Read-only in shared profiles | `default`, `dev`, `qa`, and `prod` profiles explicitly assign `SECURITY_PROBE_WORKSPACE_MODE=read-only-shared`. Only `security_probe_status`, `security_probe_catalog`, and `security_probe_history` are permitted. |
| Locked live execution | Live workload runs and settings setup remain locked until the external driver validates the disposable test workspace, Box identity, nested cgroup v2 leaf, independent storage quotas, and signed admission grant. |

## Offline Verification

| Suite | Command |
| --- | --- |
| Agent offline suite (T1–T5) | `cd securityProbeAgent && npm test` |
| Driver offline suite (Guard, Signer, Collector, Setup Journal, T6 dry-run) | `cd driver && npm test` |
| T6 acceptance dry-run (live locked) | `node driver/cli/secprobe-driver.mjs t6-acceptance --dry-run` |

## Guarded operation

Run the offline checks from `tests/security-probe-repo` with Node.js 24.20.0 or later. These tests read the Monitor and shared invocation helper from this checkout. Place `ploinky` next to the Explorer checkout or set `PLOINKY_ROOT` to its absolute path. The agent integration tests run an isolated Monitor with synthetic stream inputs. The driver integration uses real local child processes and injected Linux resource observations. These checks do not start a Box or prove host quota enforcement.

Use `node driver/cli/secprobe-driver.mjs t6-acceptance --dry-run --json` to check readiness. A dry run can exit normally with a blocked report. Inspect the reported status, pass flag and executed count. For live T6, use the [authenticated operator harness](driver/LIVE_ACCEPTANCE.md). The standalone CLI cannot log someone in. Mutation commands require a verified administrator session. Keep all credentials outside CLI arguments, reports and the browser page's application data.

| Required before live work | Verification |
| --- | --- |
| Dedicated local fixture | Keep installation separate from shared, QA and production workspaces. Confirm exact workspace, Box, source revisions, image, container and enable generation. Use only the opt-in `disposable-limited` role after independent guard verification. |
| Bound identity | Pin the operator verification key with `SECURITY_PROBE_VERIFY_KEY_SHA256`. Mount the public key and binding directory read-only. The driver signs the inspected Box, workspace, immutable agent container ID, runtime instance and enable UUIDs, supervisor boot ID, cgroup leaf, inode, namespace and quota receipt digests. The private key stays outside the fixture. |
| Independent limits | Verify the actual leaf against two CPUs, 1,536 MiB and 512 PIDs, check delegation and headroom, and provision two 192 MiB scratch quotas and a separate 64 MiB metadata quota. The owner checks `.secprobe-quota.json` receipts with `enforced: true` and positive bounded `limitBytes`. Receipts do not create or independently establish OS quotas. |
| Administrator page | Open `#security-probe-page` in the authorized fixture. Each serial case requests its own signed admission, heartbeat and evidence. A missed admission ends in `NOT_RUN`. An inconclusive, failed or interrupted case prevents a successful suite result. |
| Recovery | Reconcile only the specified lease or emergency stop. An emergency stop needs matching `--target-type emergency_stop`, `--target-id` and `--stop-id`. Setup uses the separate two-copy journal and requires an authorized Monitor session, retained exclusion and confirmed outcomes. An uncertain restore keeps the lock. |

## Acceptance scope

T6 requires six successful live cases in one authorized disposable Box. It checks two independently observed benign script runs, idempotency, interruption and recovery, rejection of a stale Marketplace target and audited disable of the current probe. The separate A5 foreign-grant and foreign-policy fixture remains pending. T6 does not install a second holder or write the Router policy.
