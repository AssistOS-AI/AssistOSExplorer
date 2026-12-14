// The context every step receives: the validated environment, the per-run evidence folder and the result recorder.
// A step ends in one of these states for each named check:
//   PASS      the assertion held
//   FAIL      the assertion did not hold, or the step threw
//   RESERVED  not run by design: the owner decides (for example /dev/fuse), or QA only
//   DEFERRED  not run by the owner's decision (e-mail alerts, 2026-12-11); never a pass, never reported as one
//   NOT_RUN   a prerequisite is missing or an operator gate was not acknowledged; never a pass
//   INFO      a measurement or a note
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertGuard } from './guard.mjs';
import { assertNoSecrets, nowIso, sleep } from './util.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ACCEPTANCE_DIR = path.resolve(HERE, '..');
export const EXPLORER_ROOT = path.resolve(HERE, '../../../..');
export const SMOKE_DIR = path.join(EXPLORER_ROOT, 'tests', 'smoke');
export const MARKER = 'SECMON_TEST_MARKER_5b1c0e7a9d2f4f3a8c612e4b7a9d0c13';

const EVIDENCE_NAME = /^[A-Za-z0-9._-]{1,80}\.(?:json|txt)$/;

export function loadConfig(env = process.env) {
    const verdict = assertGuard(env);
    // The guard compares strings. The workspace must also be its own real path: a link that points elsewhere is refused.
    let real = '';
    try { real = fs.realpathSync(verdict.workspace); } catch { real = ''; }
    if (real !== verdict.workspace) throw new Error(`REFUSED: ${verdict.workspace} does not exist or is not its own real path (${real || 'no real path'})`);
    const evidenceRoot = String(env.SECMON_EVIDENCE_ROOT || '');
    if (!path.isAbsolute(evidenceRoot) || evidenceRoot.includes('..')) throw new Error('REFUSED: SECMON_EVIDENCE_ROOT must be an absolute path');
    if (`${evidenceRoot}/`.startsWith(`${EXPLORER_ROOT}/`) || `${evidenceRoot}/`.startsWith(`${verdict.workspace}/`)) {
        throw new Error('REFUSED: SECMON_EVIDENCE_ROOT must lie outside the Explorer checkout and outside the test workspace');
    }
    const runId = String(env.SECMON_RUN_ID || '').replace(/[^A-Za-z0-9_-]/g, '-') || new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
    const ploinkyBin = String(env.SECMON_PLOINKY_BIN || '');
    if (ploinkyBin && !path.isAbsolute(ploinkyBin)) throw new Error('REFUSED: SECMON_PLOINKY_BIN must be an absolute path');
    return Object.freeze({
        box: String(env.SECMON_BOX_NAME),
        workspace: verdict.workspace,
        baseUrl: String(env.SECMON_BASE_URL),
        port: verdict.port,
        evidenceRoot,
        runId,
        runDir: path.join(evidenceRoot, runId),
        fixtureOwnerRunId: String(env.SECMON_FIXTURE_OWNER_RUN_ID || ''),
        ploinkyBin,
        fixtureRepo: String(env.SECMON_FIXTURE_REPO || 'secmonFixture'),
        // `published` means the manifest names the published scanner image digest; anything else is a local image and the
        // scanner results are not a release result.
        scannerImage: String(env.SECMON_SCANNER_IMAGE || 'unset'),
        allowHeavy: env.SECMON_ALLOW_HEAVY === '1',
        gateWaitMs: Number(env.SECMON_GATE_WAIT_MS || 30 * 60_000),
        smokeDir: SMOKE_DIR,
    });
}

export function createContext({ stepId, config, results }) {
    const stepDir = path.join(config.runDir, stepId);
    fs.mkdirSync(stepDir, { recursive: true, mode: 0o700 });
    const log = [];
    const record = (status, name, detail = '') => {
        const entry = { step: stepId, status, name, detail: String(detail).slice(0, 1500), at: nowIso() };
        results.push(entry);
        log.push(`${status} ${name}${detail ? `: ${String(detail).slice(0, 400)}` : ''}`);
        process.stdout.write(`${status} ${stepId} ${name}${detail ? `: ${String(detail).slice(0, 400)}` : ''}\n`);
        return entry;
    };
    const ctx = {
        config,
        stepId,
        results,
        stepDir,
        record,
        info: (name, detail) => record('INFO', name, detail),
        reserved: (name, reason) => record('RESERVED', name, reason),
        deferred: (name, reason) => record('DEFERRED', name, reason),
        notRun: (name, reason) => record('NOT_RUN', name, reason),
        // The assertion function returns undefined or true to pass, or a string that says why it failed. A throw fails too.
        async check(name, fn) {
            try {
                const outcome = await fn();
                if (outcome === undefined || outcome === true) return record('PASS', name);
                return record('FAIL', name, typeof outcome === 'string' ? outcome : JSON.stringify(outcome));
            } catch (error) {
                return record('FAIL', name, `threw: ${error?.message || error}`);
            }
        },
        writeJson(name, value) {
            const file = `${name}.json`;
            if (!EVIDENCE_NAME.test(file)) throw new Error(`invalid evidence name ${name}`);
            const text = `${JSON.stringify(value, null, 2)}\n`;
            assertNoSecrets(text, `evidence ${file}`);
            fs.writeFileSync(path.join(stepDir, file), text, { mode: 0o600 });
            return path.join(stepDir, file);
        },
        writeText(name, value) {
            const file = `${name}.txt`;
            if (!EVIDENCE_NAME.test(file)) throw new Error(`invalid evidence name ${name}`);
            const text = String(value).endsWith('\n') ? String(value) : `${value}\n`;
            assertNoSecrets(text, `evidence ${file}`);
            fs.writeFileSync(path.join(stepDir, file), text, { mode: 0o600 });
            return path.join(stepDir, file);
        },
        // An action only the owner may take (for example stopping the Security Monitor, which this run did not create).
        // Each request gets a fresh directory, even if the same step runs twice in one evidence folder.
        async gate(name, instructions) {
            const dir = path.join(config.runDir, 'gates');
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
            const attempt = fs.mkdtempSync(path.join(dir, `${name}-`));
            const instructionFile = path.join(attempt, 'instructions.txt');
            const doneFile = path.join(attempt, 'done');
            const unavailableFile = path.join(attempt, 'not-run.txt');
            fs.writeFileSync(instructionFile, `${instructions}\n\nAfter completing the action, create ${doneFile}.\nIf unavailable, write the reason to ${unavailableFile}.\n`, { mode: 0o600 });
            process.stdout.write(`GATE ${stepId} ${name}: see ${instructionFile}\n`);
            if (process.env.SECMON_NO_GATES === '1') {
                record('NOT_RUN', `gate ${name}`, 'SECMON_NO_GATES=1: the operator action was not attempted');
                return false;
            }
            const end = Date.now() + config.gateWaitMs;
            for (;;) {
                if (fs.existsSync(unavailableFile)) {
                    const reason = fs.readFileSync(unavailableFile, 'utf8').trim();
                    assertNoSecrets(reason, 'operator reason');
                    record('NOT_RUN', `gate ${name}`, reason || 'operator marked the action unavailable without giving a reason');
                    return false;
                }
                if (fs.existsSync(doneFile)) return true;
                const remaining = end - Date.now();
                if (!(remaining > 0)) break;
                await sleep(Math.min(remaining, 1000));
            }
            record('NOT_RUN', `gate ${name}`, `the operator action was not confirmed within ${Math.round(config.gateWaitMs / 1000)} s`);
            return false;
        },
        finish() {
            fs.writeFileSync(path.join(stepDir, 'log.txt'), `${log.join('\n')}\n`, { mode: 0o600 });
        },
    };
    return ctx;
}
