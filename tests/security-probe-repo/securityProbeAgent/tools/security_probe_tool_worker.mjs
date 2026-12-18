#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { fail } from '../lib/errors.mjs';
import { READ_ONLY_ALLOWED_TOOLS } from '../lib/mode.mjs';
import { dispatchSecurityProbeTool, failureOf, isToolEntrypoint } from './security_probe_tool.mjs';

const READ_TOOLS = new Set(READ_ONLY_ALLOWED_TOOLS);

/**
 * Create a per-call read worker handler restricted to status, catalog, and history.
 * Every invocation re-verifies administrator identity and workspace mode independently.
 */
export function createReadHandler(env = process.env, options = {}) {
    return async ({ toolName, toolEnv, envelope, stdout }) => {
        try {
            if (!READ_TOOLS.has(toolName) || toolEnv?.TOOL_NAME !== toolName || envelope?.tool !== toolName) {
                throw fail('access_denied', 'The read worker requires a matching Security Probe read tool.');
            }
            const result = await dispatchSecurityProbeTool(toolName, envelope, env, options);
            stdout.write(JSON.stringify(result));
            return { exitCode: 0 };
        } catch (error) {
            stdout.write(JSON.stringify(failureOf(error)));
            return { exitCode: 1 };
        }
    };
}

if (isToolEntrypoint(import.meta.url)) {
    const workerModule = process.env.PLOINKY_TOOL_WORKER_MODULE;
    if (!workerModule || !path.isAbsolute(workerModule)) {
        throw new Error('The Security Probe read worker needs its Ploinky runtime.');
    }
    const { serveToolWorker } = await import(pathToFileURL(workerModule).href);
    await serveToolWorker(createReadHandler());
}
