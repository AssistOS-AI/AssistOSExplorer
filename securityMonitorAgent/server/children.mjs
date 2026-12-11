// The child processes the supervisor starts and restarts, besides Ploinky's AgentServer. `script` is a file of this
// folder. `ipc` says which side of the local socket a child is (server/supervisor.mjs): `core` gets both secrets of the
// socket, `internal` only the internal one in SECURITY_MONITOR_IPC_SECRET (the scanner, which parses hostile files). The
// AgentServer, and so every tool script, gets only the administrator secret. E-mail alerts are deferred (owner decision
// 2026-12-11): the notifier (server/notifier.mjs) is not a child and is not started.
export const CHILDREN = Object.freeze([
    Object.freeze({ name: 'core', script: 'core.mjs', ipc: 'core' }),
    Object.freeze({ name: 'scanner', script: 'scanner.mjs', ipc: 'internal' }),
]);
