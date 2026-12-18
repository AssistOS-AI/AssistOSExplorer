# Driver Dependencies

## Scope and policy

This dependency inventory covers `driver/`, the external operator acceptance and setup-journal driver for `securityProbeAgent`. It stays outside `securityProbeAgent/` so no signing key or Box-level verification credential is ever present inside the agent container.

## Runtime prerequisites

- **Node.js `>=24.20.0`**: Built-in `node:crypto` (Ed25519 key generation and signing), `node:fs`, `node:path`, `node:child_process`, `node:test`, `node:assert/strict`.
- **Optional live acceptance tools (T6 only, locked by default)**: Host `podman` / Ploinky CLI and a separately authorized disposable Box with `PLOINKY_BOX_HARDWARE_LIMITS=on`, delegated cgroup v2 controllers, and independent scratch and database quotas.

## Operator dependencies

The operator driver imports the protected workspace, Box and port lists from the [Security Monitor acceptance guard](../../../securityMonitorAgent/tests/acceptance/lib/guard.mjs). Run it from this checkout and install just the probe agent in the test workspace.

The driver package uses Node built-ins. Live acceptance also needs a working rootless Podman installation, the matching Ploinky CLI, and an operator-provided authenticated Explorer session. The session interface follows the existing Security Monitor acceptance helper in `AssistOSExplorer/securityMonitorAgent/tests/acceptance/lib/session.mjs`, which uses the Explorer smoke harness and its Playwright installation. The driver neither installs a browser nor stores its credentials. See [Live acceptance](LIVE_ACCEPTANCE.md) for admission and recovery requirements.

## Verification

Run `npm test` inside `driver/` to verify guard checks, Ed25519 signing, evidence completeness collection, setup journal exclusivity and crash recovery, and T6 dry-run locking.
