#!/usr/bin/env node
// Runs named acceptance steps against the test Box. Usage (through run.sh, which checks the guard first):
//   node lib/runner.mjs list
//   node lib/runner.mjs preflight        read-only checks of the Box, the tools and the sign-in variables
//   node lib/runner.mjs A1 A2 ...        named steps, in the order given
//   node lib/runner.mjs all              every step in the order of lib/matrix.mjs ORDER
//   node lib/runner.mjs rest             every step of ORDER except the preparation steps P0, P1 and P2
// Exit status: 0 only if every result is PASS or INFO; 1 if any FAIL; 3 if nothing failed but a part is RESERVED, DEFERRED or NOT_RUN.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { createBox } from './box.mjs';
import { EXPLORER_ROOT, createContext, loadConfig } from './context.mjs';
import { MATRIX_IDS, ORDER } from './matrix.mjs';
import { createPloinky } from './ploinky.mjs';
import { openSession } from './session.mjs';
import { createWorld } from './world.mjs';
import { REGISTRY } from '../steps/index.mjs';

function git(args) {
    const out = spawnSync('git', ['-C', EXPLORER_ROOT, ...args], { encoding: 'utf8' });
    return out.status === 0 ? out.stdout.trim() : 'unknown';
}

async function preflight() {
    const config = loadConfig(process.env);
    fs.mkdirSync(config.runDir, { recursive: true, mode: 0o700 });
    const box = createBox(config);
    const results = [];
    const ctx = createContext({ stepId: 'preflight', config, results });
    await ctx.check('the named Box runs and mounts the named workspace at the same path', () => box.assertBoxMountsWorkspace().then(() => undefined));
    await ctx.check('the Box has exactly one Security Monitor container', async () => { const name = await box.findContainer('AchillesIDE', 'securityMonitorAgent'); ctx.info('monitor container', name); });
    await ctx.check('the Router pid file is readable', async () => { ctx.info('router pid', String(await box.boxReadRouterPid())); });
    await ctx.check('the Box has 3 GiB of memory available for the heavy steps (information only: heavy steps check again)', async () => {
        const text = await box.boxReadProc('meminfo');
        const available = Number(/^MemAvailable:\s+(\d+) kB/m.exec(text)?.[1] ?? NaN);
        ctx.info('MemAvailable', `${Math.round(available / 1024)} MiB`);
    });
    await ctx.check('the Ploinky command is executable (needed by the lifecycle steps)', () => {
        if (!config.ploinkyBin) return 'SECMON_PLOINKY_BIN is not set';
        fs.accessSync(config.ploinkyBin, fs.constants.X_OK);
    });
    await ctx.check('Playwright is installed in tests/smoke', async () => {
        const { createRequire } = await import('node:module');
        createRequire(path.join(config.smokeDir, 'package.json')).resolve('playwright');
    });
    await ctx.check('the sign-in variables of the smoke harness are set for both accounts (names only are checked)', () => {
        const missing = ['SMOKE_LOGIN_EMAIL', 'SMOKE_SIGN_IN_METHOD', 'SMOKE_SECONDARY_LOGIN_EMAIL', 'SMOKE_SECONDARY_SIGN_IN_METHOD'].filter((name) => !process.env[name]);
        if (missing.length) return `not set: ${missing.join(', ')}`;
    });
    ctx.finish();
    const failed = results.some((entry) => entry.status === 'FAIL');
    return failed ? 1 : 0;
}

async function main(argv) {
    const wanted = argv.length ? argv : ['list'];
    if (wanted[0] === 'list') {
        process.stdout.write(`${Object.keys(REGISTRY).join('\n')}\n`);
        return 0;
    }
    const names = wanted[0] === 'all' ? ORDER : wanted[0] === 'rest' ? ORDER.filter((name) => !['P0', 'P1', 'P2'].includes(name)) : wanted;
    if (wanted[0] === 'preflight') return preflight();
    for (const name of names) if (!Object.hasOwn(REGISTRY, name)) throw new Error(`unknown step ${name}; known: ${Object.keys(REGISTRY).join(' ')}`);
    const unplanned = MATRIX_IDS.filter((id) => !Object.hasOwn(REGISTRY, id));
    if (unplanned.length) throw new Error(`the matrix names steps that do not exist: ${unplanned.join(', ')}`);

    const config = loadConfig(process.env);
    fs.mkdirSync(config.runDir, { recursive: true, mode: 0o700 });
    const box = createBox(config);
    await box.assertBoxMountsWorkspace();
    const ploinky = createPloinky(config);
    const world = createWorld({ config, box, ploinky });
    const sessions = new Map();
    const env = {
        config, box, ploinky, world,
        admin: async () => { if (!sessions.has('admin')) sessions.set('admin', await openSession(config, { role: 'admin' })); return sessions.get('admin'); },
        user: async () => { if (!sessions.has('user')) sessions.set('user', await openSession(config, { role: 'user' })); return sessions.get('user'); },
    };
    fs.writeFileSync(path.join(config.runDir, 'environment.json'), `${JSON.stringify({
        runId: config.runId, box: config.box, workspace: config.workspace, baseUrl: config.baseUrl, fixtureRepo: config.fixtureRepo,
        scannerImage: config.scannerImage, allowHeavy: config.allowHeavy, node: process.version,
        explorerCheckout: { revision: git(['rev-parse', 'HEAD']), branch: git(['rev-parse', '--abbrev-ref', 'HEAD']), dirty: git(['status', '--short']) !== '' },
        startedAt: new Date().toISOString(),
    }, null, 2)}\n`, { mode: 0o600 });

    const results = [];
    try {
        for (const name of names) {
            const ctx = createContext({ stepId: name, config, results });
            world.beginStep(ctx);
            try {
                await REGISTRY[name](ctx, env);
            } catch (error) {
                ctx.record('FAIL', 'step', `threw: ${error?.stack || error}`);
            }
            ctx.finish();
        }
    } finally {
        for (const session of sessions.values()) await session.close().catch(() => {});
    }
    const count = (status) => results.filter((entry) => entry.status === status).length;
    const summary = { runId: config.runId, steps: names, pass: count('PASS'), fail: count('FAIL'), reserved: count('RESERVED'), deferred: count('DEFERRED'), notRun: count('NOT_RUN'), info: count('INFO'), finishedAt: new Date().toISOString() };
    fs.writeFileSync(path.join(config.runDir, `summary-${names.length === 1 ? names[0] : 'multi'}.json`), `${JSON.stringify({ summary, results }, null, 2)}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(config.runDir, `summary-${names.length === 1 ? names[0] : 'multi'}.txt`), `${results.map((r) => `${r.status} ${r.step} ${r.name}${r.detail ? `: ${r.detail}` : ''}`).join('\n')}\n\n${JSON.stringify(summary)}\n`, { mode: 0o600 });
    process.stdout.write(`SUMMARY ${JSON.stringify(summary)}\n`);
    if (summary.fail) return 1;
    return summary.reserved || summary.deferred || summary.notRun ? 3 : 0;
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`${error?.message || error}\n`);
    process.exitCode = String(error?.message || '').startsWith('REFUSED') ? 2 : 1;
});
