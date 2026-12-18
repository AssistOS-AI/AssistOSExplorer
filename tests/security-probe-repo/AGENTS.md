# Security Probe Fixture Guide

This fixture holds the test-only Security Monitor verification probe (`securityProbeAgent/`) and the external guarded operator driver (`driver/`).

## Rules

- Read `securityProbeAgent/AGENTS.md` before modifying anything under `securityProbeAgent/`.
- Keep `driver/` strictly outside `securityProbeAgent/` so no driver signing key or acceptance privilege is packaged into the container image.
- Use dependency-free Node.js ECMAScript modules (`.mjs` for Node, `.js` for WebSkel browser modules), `node:` built-in imports, 4-space JS indentation, 2-space JSON indentation, and `node --test` with `node:assert/strict`.
- Keep the fixture under `tests/`. Deploy only the agent copy into a dedicated disposable local workspace. Never enable it in the normal Explorer graph, shared workspaces, QA or production.
