#!/usr/bin/env node
// E-mail alerts are deferred (owner decision 2026-12-11): this process is not started. server/children.mjs does not list it,
// the core registers none of its operations (lib/ops/notify.mjs is not imported by lib/ops/index.mjs), and the Security
// Monitor shows alerts on the Explorer page only. The module stays, with its tests, for a later re-enable.
// The notifier process (plan 4.3 "Core process", 4.5). It never opens the database: it asks core over the local socket.
// When enabled again it is listed in server/children.mjs as { name: 'notifier', script: 'notifier.mjs', ipc: 'internal' }.
import { createIpcClient } from '../lib/ipc.mjs';
import { createNotifierProcess } from '../lib/notifier/process.mjs';

const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => controller.abort());

const log = (message) => console.error(`[security-monitor] notifier: ${message}`);

try {
    // The socket and the secret come from the environment the supervisor gives every child; the first call reaches core.
    const ipc = createIpcClient({ actor: { kind: 'internal', name: 'notifier' } });
    const notifier = createNotifierProcess({ ipc, log });
    await notifier.run({ signal: controller.signal });
    await ipc.close?.();
} catch (error) {
    log(`stopped: ${error?.message || error}`);
    process.exitCode = 1;
}
