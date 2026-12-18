# Running Security Probe in a local test Box

The operator starts and owns a fresh local fixture. T6 ends by disabling the tested probe. Never point it at a shared deployment. The driver does not create a workspace, modify the Monitor's settings, add an inventory grant, sign in as a synthetic administrator, or tear down a Box.

## Prepare the fixture

1. Select an unused canonical `secmon-acceptance-<label>` directory and two unused ports. Keep the basename within Ploinky's 20-character slug limit. Record the workspace, immutable image and exact repository revisions. Run the existing acceptance guard, including the port protection, and start Explorer with hardware limits enabled. Keep the operator directory outside the workspace.
2. Provision independent capped filesystems at `probe-volumes/meta` (64 MiB), `probe-volumes/home` and `probe-volumes/tmp` (192 MiB each). Before starting the runner, verify capacity and exhaustion from the Box using only dedicated files. Delete test files and verify free space returned. Retain one observation per volume with `id`, `limitBytes`, `fsBytes`, `written`, `runnerDown` and the observed `ENOSPC` or `EDQUOT` reason. Write the measured receipt to each volume's `.secprobe-quota.json` only after verification. Include the volume, Box ID, measured capacity, limit, and true enforcement and runner-down checks. Markers cannot establish enforcement by themselves.
3. Generate an Ed25519 driver key outside the workspace. Place only the public PEM at `probe-trust/driver-public.pem`. Supply the SHA-256 of the normalized PEM as the Ploinky variable `SECURITY_PROBE_VERIFY_KEY_SHA256`. The probe sees `probe-trust` at `/etc/security-probe` read-only. Preserve this directory mount so atomic binding updates become visible.
4. Copy this checkout’s `tests/security-probe-repo/securityProbeAgent` to `security-probe-repo/securityProbeAgent` in the dedicated test workspace. Run the operator driver from the original checkout. The Ploinky profile merge in the tested revision preserves environment and hardware controls but drops role-specific volume entries. For this disposable artifact only, serialize `dedicatedManifest(sourceManifest, env)` from `lib/fixturePackage.mjs` as its manifest. This promotes only the four allowlisted mounts. Never copy this rendered manifest into the source or a shared installation. Keep the source and artifact digests returned by `treeDigest` and compare every other file.
5. Use an isolated test-only manifest dependency with `{"agent":"security-probe-repo/securityProbeAgent","profile":"disposable-limited"}` in its `enable` list. Activate that fixture through the authenticated Marketplace. Check the actual role, all mounts, UID, image, CPU, memory, PID controller and instance generation. Preserve the earlier probe incarnation's exact instance ID and generation for the stale-target test. Verify the default role refuses a workload and leaves no reservation. Before signing, the disposable probe must report launch disabled.
6. Verify that only this fixture is selected. Use `SECMON_ACCEPTANCE_AUTHORIZED=1`, `SECPROBE_LIVE_AUTHORIZED=1`, `SECMON_ENVIRONMENT=disposable-test`, `SECURITY_PROBE_WORKSPACE_MODE=disposable-test`, `SECMON_WORKSPACE`, `SECMON_BOX_NAME` and `SECMON_BASE_URL` in the operator process only. Keep automatic model review off.

## Invoke from the authenticated operator

Use a fresh administrator browser session with the existing Explorer smoke Router helper. The session must supply `identity()`, `page.url()`, `tool(name, args, agent)` and `marketplace(body)`. Keep the credentials and browser proof inside the session. From the driver directory the entry point is

```js
import { runLiveHarness } from './lib/liveHarness.mjs';

const result = await runLiveHarness({
    env: process.env, admin, expected, probeSource, observations, previous, keyPair,
});
if (!result.pass) process.exitCode = 1;
```

`expected` contains the independently pinned workspace path, Box name and container ID, Box image ID, UDP port, loopback origin, owner ID and dedicated ownership verification, probe instance and enable generation, probe and Monitor container IDs, immutable image digests, source revisions and installed digest. See `inspectLiveFixture` for field names and checks. `probeSource` is the canonical source directory. `observations` holds the measured quota checks. `previous` holds the retired probe's `expectedInstanceId` and `expectedEnableGeneration`. Load `keyPair` using `loadDriverKeyPair` from `lib/signer.mjs`.

The driver signs the exact boot and cgroup mapping after inspection. On a namespaced host the agent can see `0::/` while the Box sees the full leaf. The agent checks the namespace, directory inode and effective read-only cgroup2 mount. With stacked crun mounts it resolves the visible mount through the opened directory's kernel mount ID.

## Interpret results

All six mandatory cases must pass. The independent stream must cover the measured interval through the Monitor's committed cursor. Preserve the redacted case results and audit IDs. A recorded Stop may settle from the Monitor stream before Marketplace replies. In that case the matching internal observation, browser report, persisted outcome and exact container disappearance must all agree. An unknown response or unresolved cleanup cannot count as success.

A5 remains separate. It requires its own reviewed three-list policy recovery fixture. After collecting evidence, retire only the selected disposable resources and remove the operator session and private key.
