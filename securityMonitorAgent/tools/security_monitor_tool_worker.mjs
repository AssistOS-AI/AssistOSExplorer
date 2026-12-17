#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { fail } from '../lib/errors.mjs';
import { dispatchSecurityMonitorTool, failureOf, isToolEntrypoint } from './security_monitor_tool.mjs';

const readTools = new Set([
    'security_monitor_status_get',
    'security_monitor_findings_list',
    'security_monitor_finding_get',
    'security_monitor_agents_list',
    'security_monitor_programs_list',
    'security_monitor_settings_get',
    'security_monitor_audit_list',
    'security_monitor_behavior_profile_get',
]);

export function createReadHandler(env = process.env) {
    return async ({ toolName, toolEnv, envelope, stdout }) => {
        try {
            if (!readTools.has(toolName) || toolEnv?.TOOL_NAME !== toolName || envelope?.tool !== toolName) {
                throw fail('access_denied', 'The read worker requires a matching Security Monitor read tool.');
            }
            const result = await dispatchSecurityMonitorTool(toolName, envelope, env);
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
    if (!workerModule || !path.isAbsolute(workerModule)) throw new Error('The Security Monitor read worker needs its Ploinky runtime.');
    const { serveToolWorker } = await import(pathToFileURL(workerModule).href);
    await serveToolWorker(createReadHandler());
}
