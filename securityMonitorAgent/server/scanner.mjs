#!/usr/bin/env node
// The scanner process (plan 4.3 "Core process", processing step 4). It never opens the database: it asks the core over the
// local socket for one file to scan at a time, fetches it from the Router, verifies it, scans it with YARA-X and reports.
// Listed in server/children.mjs as { name: 'scanner', script: 'scanner.mjs' }.
//
// With the current `ploinky-node` image there is no `yr` and there are no rules: the worker then reports "scanner
// unavailable" to the core and scans nothing, until the agent runs on the Security Monitor image.
import { pathToFileURL } from 'node:url';

import { createScratch, evidenceDirectory, scratchDirectory } from '../lib/evidence.mjs';
import { createIpcClient } from '../lib/ipc.mjs';
import { createRouterFiles } from '../lib/routerFiles.mjs';
import { createScannerWorker } from '../lib/scanner/worker.mjs';
import { dataRoot } from '../lib/settings.mjs';
import { createYara } from '../lib/yara.mjs';

const log = (message) => console.error(`[security-monitor] scanner: ${message}`);

export async function startScanner({ env = process.env, signal } = {}) {
    process.umask(0o077);
    const root = dataRoot(env);
    const worker = createScannerWorker({
        ipc: createIpcClient({ actor: { kind: 'internal', name: 'scanner' }, env }),
        routerFiles: createRouterFiles({ env }),
        yara: createYara(),
        scratch: createScratch({ dir: scratchDirectory(root) }),
        evidenceDir: evidenceDirectory(root),
        log,
    });
    await worker.run({ signal });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const controller = new AbortController();
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => controller.abort());
    startScanner({ signal: controller.signal }).catch((error) => {
        log(`stopped: ${error?.message || error}`);
        process.exitCode = 1;
    });
}
