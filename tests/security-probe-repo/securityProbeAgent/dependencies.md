# Dependencies

## Scope and policy

This dependency inventory covers `securityProbeAgent`, the test-only Security Monitor verification agent. All runtime, server, tool, UI, and offline test modules are written as dependency-free Node.js ECMAScript modules (`.mjs` / `.js`) using only Node.js built-in modules (`node:*`) and Web browser APIs.

## Runtime prerequisites

- **Node.js `>=24.20.0`**: Required at runtime and checked at startup by `lib/runtimeCheck.mjs` before any socket or database file is opened. Requires built-in `node:sqlite` (`DatabaseSync`), `node:crypto` (Ed25519 signing/verification, SHA-256, `timingSafeEqual`), `node:net`, `node:fs`, `node:child_process`, and `node:test` / `node:assert/strict` for testing.
- **Container base image**: `docker.io/assistos/ploinky-node@sha256:accd925fcbf460c1f4c7a5cd9e2d46539c615bbfad2e896cabb7556d8050a669` (Node 24.20.0, unprivileged `USER 1000:1000`).

## External dependencies

None for runtime execution inside `securityProbeAgent`. No npm packages, bundlers, transpilers, or external test frameworks are used.

### Source references for offline tests

- **Name and purpose**: `AssistOSExplorer/securityMonitorAgent` and `ploinky/cli/server/workspaceProcesses/commandMasking.mjs` are imported read-only by offline integration tests (`tests/t1-verifier.test.mjs`, `tests/t2-monitor-integration.test.mjs`) to verify real Monitor rules, processor, store, scanner, behavior, and Router masking contracts.
- **Scope and status**: The tests read the Monitor and shared invocation helper from this repository. The repository test helper locates Ploinky through `PLOINKY_ROOT` or the adjacent `ploinky` checkout. No test fixture is imported by runtime `lib/`, `server/`, `tools/`, or `IDE-plugins/`.
- **Version and location**: Verified against `AssistOSExplorer` commit `e54cd0ea98a8126a99d7a8ebec1c6cfc6fe140c1` and `ploinky` commit `14c92ed6992a06b7fc3c7c42cf3b562c78305492`.
- **Acceptance**: Required by Revision 4 T1/T2 offline integration contract so tests exercise pinned Monitor and Router code without copying or modifying those repositories.
- **Startup check**: `lib/runtimeCheck.mjs` checks Node.js version and `node:sqlite` availability at supervisor, runner, and reaper entry points, exiting with status `1` and an explicit diagnostic on stderr if missing or incompatible.

## Verification

Run `npm test` inside `securityProbeAgent/` to execute all T1–T5 offline unit, integration, contract, UI, and recovery tests.
