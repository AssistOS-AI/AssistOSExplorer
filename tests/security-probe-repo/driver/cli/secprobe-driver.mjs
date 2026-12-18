#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import {
    runReconcile,
    runSetupRecover,
    runT6Acceptance,
    runVerifyGuard,
} from '../lib/acceptanceRunner.mjs';
import { loadDriverKeyPair } from '../lib/signer.mjs';

const USAGE = `Usage: secprobe-driver <command> [options]

Commands:
  verify-guard     Validate protected Box/workspace/port guard, realpath, environment safety, limits, and A5 readiness
  reconcile        Reconcile nonterminal runner leases with a driver-signed reconciliation envelope
  setup-recover    Inspect or recover a pending setup journal safely
  t6-acceptance    Run guarded local acceptance (live execution locked by default)

Mutation commands require a verified administrator session supplied by the fixture harness.

Options:
  --dry-run                  Evaluate prerequisites without performing live mutations or launches
  --json                     Emit structured JSON output
  --workspace <path>         Override SECMON_WORKSPACE
  --box <name>               Override SECMON_BOX_NAME
  --base-url <url>           Override SECMON_BASE_URL
  --journal-path <path>      Path to external driver setup journal
  --lock-path <path>         Path to exclusive operator lock file
  --private-key-path <path>  Path to Ed25519 driver private key PEM (outside workspace/browser)
  --public-key-path <path>   Path to Ed25519 driver public key PEM
  --enable-generation <gen>  Expected container enable generation
  --container-id <id>        Expected probe container id
  --boot-id <id>             Expected supervisor boot id
  --actor-id <id>            Expected actor ID for the authenticated fixture session
  --target-type <type>       Reconciliation target type (run_lease or emergency_stop)
  --target-id <id>           Exact run or emergency stop ID for reconciliation
  --stop-id <id>             Confirm the same emergency stop ID
  --dirs-verified-removed    Attest that nonterminal lease scratch dirs were verified removed
  --preflight-file <path>    Optional JSON file containing hardware limits preflight
  --quotas-file <path>       Optional JSON file containing storage quota attestation
  --fixture-file <path>      Optional JSON file containing fixture identity descriptor
  --help                     Show this help message
`;

function readOptionalJson(filePath) {
    if (!filePath) return null;
    return JSON.parse(fs.readFileSync(path.resolve(filePath), 'utf8'));
}

function formatHumanReport(report) {
    const lines = [
        `Command: ${report.command}${report.dryRun ? ' (dry-run)' : ''}`,
        `Overall: ${report.overallStatus} (pass=${report.pass})`,
        `Counts: executed=${report.counts.executed} passed=${report.counts.passed} failed=${report.counts.failed} skipped=${report.counts.skipped} blocked=${report.counts.blocked} zeroTest=${report.counts.zeroTest}`,
    ];
    for (const entry of report.cases) {
        lines.push(`  [${entry.status}] ${entry.id}${entry.code ? ` (${entry.code})` : ''}: ${entry.detail}`);
    }
    return `${lines.join('\n')}\n`;
}

export async function runCli(argv = process.argv.slice(2), env = process.env, recovery = {}) {
    const parsed = parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
            'dry-run': { type: 'boolean', default: false },
            json: { type: 'boolean', default: false },
            workspace: { type: 'string' },
            box: { type: 'string' },
            'base-url': { type: 'string' },
            'journal-path': { type: 'string' },
            'lock-path': { type: 'string' },
            'private-key-path': { type: 'string' },
            'public-key-path': { type: 'string' },
            'enable-generation': { type: 'string' },
            'container-id': { type: 'string' },
            'boot-id': { type: 'string' },
            'actor-id': { type: 'string' },
            'target-type': { type: 'string' },
            'target-id': { type: 'string' },
            'stop-id': { type: 'string', multiple: true },
            'dirs-verified-removed': { type: 'boolean', default: false },
            'preflight-file': { type: 'string' },
            'quotas-file': { type: 'string' },
            'fixture-file': { type: 'string' },
            help: { type: 'boolean', default: false },
        },
    });

    const command = parsed.positionals[0];
    if (parsed.values.help || !command) {
        process.stdout.write(USAGE);
        return command ? 0 : 1;
    }

    const effectiveEnv = {
        ...env,
        ...(parsed.values.workspace ? { SECMON_WORKSPACE: parsed.values.workspace } : {}),
        ...(parsed.values.box ? { SECMON_BOX_NAME: parsed.values.box } : {}),
        ...(parsed.values['base-url'] ? { SECMON_BASE_URL: parsed.values['base-url'] } : {}),
    };

    const dryRun = Boolean(parsed.values['dry-run']);
    const preflight = readOptionalJson(parsed.values['preflight-file']);
    const quotas = readOptionalJson(parsed.values['quotas-file']);
    const fixture = readOptionalJson(parsed.values['fixture-file']);
    const keyPair = parsed.values['private-key-path'] && parsed.values['public-key-path']
        ? loadDriverKeyPair({
            privateKeyPath: parsed.values['private-key-path'],
            publicKeyPath: parsed.values['public-key-path'],
            workspace: effectiveEnv.SECMON_WORKSPACE || '',
        })
        : null;
    const actorId = parsed.values['actor-id'] || effectiveEnv.SECMON_ACTOR_ID || null;
    const enableGeneration = parsed.values['enable-generation'] || fixture?.enableGeneration || null;
    const containerId = parsed.values['container-id'] || fixture?.agentContainerIds?.securityProbeAgent || effectiveEnv.SECURITY_PROBE_CONTAINER_ID || null;
    const bootId = parsed.values['boot-id'] || effectiveEnv.SECURITY_PROBE_BOOT_ID || null;
    const dirsVerifiedRemoved = Boolean(parsed.values['dirs-verified-removed']);
    // The operator harness owns the signed-in session. An actor label is not an invocation grant.
    const probeSession = recovery.probeSession ?? null;

    let report;
    switch (command) {
        case 'verify-guard':
            report = runVerifyGuard({
                env: effectiveEnv,
                fixture,
                preflight,
                quotas,
                dryRun,
            });
            break;
        case 'reconcile':
            report = await runReconcile({
                probeSession,
                actorId,
                workspace: effectiveEnv.SECMON_WORKSPACE,
                box: effectiveEnv.SECMON_BOX_NAME,
                containerId,
                bootId,
                enableGeneration,
                targetType: parsed.values['target-type'] || 'run_lease',
                targetId: parsed.values['target-id'],
                stopIds: parsed.values['stop-id'] || null,
                dirsVerifiedRemoved,
                privateKeyPem: keyPair?.privateKeyPem || null,
                keyId: keyPair?.keyId || null,
                dryRun,
            });
            break;
        case 'setup-recover':
            report = await runSetupRecover({
                ...recovery,
                probeSession,
                journalPath: parsed.values['journal-path'] || '/tmp/secprobe-driver-journal.json',
                lockPath: parsed.values['lock-path'] || '/tmp/secprobe-driver.lock',
                workspace: effectiveEnv.SECMON_WORKSPACE,
                box: effectiveEnv.SECMON_BOX_NAME,
                containerId,
                bootId,
                baseUrl: effectiveEnv.SECMON_BASE_URL,
                enableGeneration,
                actorId,
                privateKeyPem: keyPair?.privateKeyPem || null,
                keyId: keyPair?.keyId || null,
                dryRun,
            });
            break;
        case 't6-acceptance':
            report = await runT6Acceptance({
                env: effectiveEnv,
                dryRun,
                fixture,
                preflight,
                quotas,
            });
            break;
        default:
            process.stderr.write(`Unknown command: ${command}\n\n${USAGE}`);
            return 1;
    }

    if (parsed.values.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
        process.stdout.write(formatHumanReport(report));
    }

    if (report.overallStatus === 'FAILED') return 1;
    if (!dryRun && !report.pass) return 2;
    return 0;
}

const isEntrypoint = process.argv[1] && import.meta.url === `file://${path.resolve(process.argv[1])}`;
if (isEntrypoint) {
    runCli().then(
        (code) => { process.exitCode = code; },
        (error) => {
            process.stderr.write(`${error?.message || error}\n`);
            process.exitCode = 1;
        },
    );
}
