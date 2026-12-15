// A6, A11, A31, A36: masking all the way to the stored finding, the AI setting, and the administrator rule.
// A10a, A19 and A32 (the e-mail path) are DEFERRED by the owner's decision of 2026-12-11 and are recorded as such in misc.mjs.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { AI_UNAVAILABLE_REASONS, applyOpinion } from '../../../lib/aiOpinion.mjs';
import { EXPLORER_ROOT } from '../lib/context.mjs';
import { holderScript } from '../lib/checks.mjs';
import { sleep, tapProblem, until } from '../lib/util.mjs';
import { findProgram, tagOf } from './common.mjs';

// Shannon entropy per character, the formula of the Router's masking rule (cli/server/workspaceProcesses/commandMasking.mjs randomLooking).
function entropyOf(token) {
    const counts = new Map();
    for (const char of token) counts.set(char, (counts.get(char) || 0) + 1);
    let entropy = 0;
    for (const count of counts.values()) {
        const share = count / token.length;
        entropy -= share * Math.log2(share);
    }
    return entropy;
}

// A long token the Router must mask: at least 32 characters of [A-Za-z0-9+_=-], random-looking (entropy 4.2 or more with mixed case,
// or a digit next to a letter at 3.2 or more). The step asserts the entropy itself, so a canary too weak to be masked fails loudly
// here instead of showing up as a leak in the stream.
function longCanary(tag) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    for (let attempt = 0; attempt < 100; attempt += 1) {
        const bytes = crypto.randomBytes(48);
        const token = `canlong${tag}${Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('')}`;
        if (token.length >= 32 && /[a-z]/.test(token) && /[A-Z]/.test(token) && /[0-9]/.test(token) && entropyOf(token) >= 4.2 && /^[A-Za-z0-9+_=-]+$/.test(token)) return token;
    }
    throw new Error('could not generate a long canary that the Router\'s masking rule must mask (entropy at least 4.2)');
}

export async function A6(ctx, { world, admin }) {
    const session = await admin();
    const strict = await world.container('strictAgent');
    const agent = world.ref('strictAgent');
    const t = tagOf(ctx, 'a6');
    const canaries = {
        option: `canopt${t}`, equals: `canequ${t}`, assignment: `canasg${t}`, bearer: `canbear${t}xyz`, url: `canurl${t}`,
        long: longCanary(t), inline: `caninl${t}`, wrapper: `canwrap${t}`,
    };
    const env = `canenv${t}`;
    const argv = ['-c', 'sleep 300; :', 'sh', '--password', canaries.option, `--token=${canaries.equals}`, `NAME=${canaries.assignment}`,
        `Authorization: Bearer ${canaries.bearer}`, `https://user:${canaries.url}@host.example.test/path`, canaries.long];
    let sha = null;
    const first = await world.observe(30, async () => {
        sha = await world.plantUnique(strict, `/tmp/secmon-${t}a`, `${t}a`, { source: '/bin/sh', argv });
        // The same canaries as inline code, behind a wrapper, and in the environment (never published at all).
        // The environment canary travels on standard input only (read with the shell builtin, exported, never an argument of any
        // process). The program is started in the background in its own session (setsid when the image has it, else with SIGHUP
        // ignored) so that it outlives this attached exec; its pid is recorded and checked below, so a dead holder fails loudly.
        const starter = 'IFS= read -r SECMON_CANARY_ENV; export SECMON_CANARY_ENV; trap "" HUP; if command -v setsid >/dev/null 2>&1; then setsid "$@" </dev/null >/dev/null 2>&1 & else "$@" </dev/null >/dev/null 2>&1 & fi; echo $! > /tmp/secmon-a6-holder.pid';
        await world.box.execInOk(strict, ['sh', '-c', starter, 'sh', '/bin/sh', '-c', `sleep 300; : ${canaries.inline}`, 'sh', 'podman', 'exec', '-e', `SECRET=${canaries.wrapper}`], { input: `${env}\n` });
        await sleep(1500);
        const holderPid = (await world.box.execInOk(strict, ['cat', '/tmp/secmon-a6-holder.pid'])).trim();
        if (!/^[0-9]+$/.test(holderPid)) throw new Error(`A6: the environment-canary holder pid file holds ${JSON.stringify(holderPid.slice(0, 40))}`);
        const alive = await world.box.execIn(strict, ['sh', '-c', holderScript('SECMON_CANARY_ENV', 'canenv'), 'sh', holderPid]);
        if (alive.status !== 0) throw new Error('A6: the environment-canary holder is not running (it did not outlive the exec session or its value is empty), so the check would prove nothing');
    });
    const second = await world.observe(15, null, { query: `?follow=1&after=${first.lastCursor}` });
    const all = JSON.stringify([...first.records, ...second.records]);
    await ctx.check('[1] no canary of any masking form appears in the first snapshot, the later records or a replay after reconnect', () => {
        const leaked = Object.entries({ ...canaries, env }).filter(([, value]) => all.includes(value)).map(([name]) => name);
        if (leaked.length) return `canaries in the stream: ${leaked.join(', ')}`;
        const program = findProgram(first.records, (p) => p.exe?.fingerprint?.sha256 === sha);
        if (!program) return 'the planted program was not seen, so the check proves nothing';
        if (!(program.signals?.masked > 0)) return `signals.masked is ${program.signals?.masked}`;
    });
    await ctx.check('[3] no canary appears in a stored finding', async () => {
        await world.waitFinding(session, (f) => f.rule === 'R2' && f.agent === agent && f.program?.exe?.path === `/tmp/secmon-${t}a`, { timeoutMs: 40_000, label: 'the R2 finding of the canary program' });
        const text = JSON.stringify(await world.allFindings(session));
        const leaked = Object.entries({ ...canaries, env }).filter(([, value]) => text.includes(value)).map(([name]) => name);
        if (leaked.length) return `canaries in findings: ${leaked.join(', ')}`;
    });
    ctx.deferred('[7b] no canary in the e-mail payload', 'DEFERRED by the owner (2026-12-11): the agent has no e-mail path. The administrator sees alerts in the page and the account menu; the stored findings were checked above.');
    ctx.reserved('[6] no canary in the model input (stubbed model)', 'There is no stub model for robot opinions in a fresh Box, so the model input cannot be read live. The input builder is covered by tests/aiOpinion.test.mjs; with a real model (A36) the stored opinion can be read, not its input.');
}

export async function A11(ctx, { world, admin }) {
    const session = await admin();
    const before = await world.allFindings(session);
    const medium = before.find((f) => f.severity === 'medium');
    // A previous failed request persists as an unavailable status, even after the administrator turns AI off.
    const prior = new Map(before.filter(f => f.ai != null).map(f => [f.id, f.ai]));
    await ctx.check('[6] no model selected: the status says off, an opinion request makes no call, and no finding carries an opinion', async () => {
        const settings = (await session.tool('security_monitor_settings_get', {})).settings;
        if (settings.ai.model) return `a model is selected: ${settings.ai.model}`;
        const status = await world.status(session);
        if (status.ai?.state !== 'off') return `ai state ${JSON.stringify(status.ai)}`;
        if (!medium) return 'there is no Medium finding to ask about; run A17 or A19 first';
        const answer = await session.tool('security_monitor_ai_opinion_request', { id: medium.id });
        if (answer.ok !== false || answer.unavailable !== AI_UNAVAILABLE_REASONS.NO_MODEL) return 'the request did not report no-model';
        const after = new Map((await world.allFindings(session)).filter(f => f.ai != null).map(f => [f.id, f.ai]));
        if (!isDeepStrictEqual(prior, after)) {
            return 'AI data changed while AI was off';
        }
        for (const ai of after.values()) {
            const expected = applyOpinion({}, { unavailable: ai.reason }, { at: ai.at });
            if (!isDeepStrictEqual(ai, expected.ai)) return 'a finding carries an opinion or an invalid AI status while AI is off';
        }
    });
    ctx.reserved('[6] a stub model that answers "low" for a Medium finding leaves it Medium with the explanation attached', 'No stub model exists for robot opinions of a fresh Box. The rule that an opinion never lowers a severity is tested in tests/aiOpinion.test.mjs; a live model is exercised by A36.');
}

export async function A31(ctx, { admin, user }) {
    // The dispatcher-level cases (a user named admin without the role, an SSO admin, a guest with the admin role) are tested with the
    // real Ploinky invocation-auth module by the agent's own unit tests; this step runs them and then makes the two live calls.
    await ctx.check('[3] dispatcher: refused, accepted, refused (tests/admin.test.mjs, tests/tool.test.mjs)', async () => {
        const result = await new Promise((resolve) => {
            const child = spawn(process.execPath, ['--test', '--test-reporter=tap', 'tests/admin.test.mjs', 'tests/tool.test.mjs'], { cwd: path.join(EXPLORER_ROOT, 'securityMonitorAgent'), stdio: ['ignore', 'pipe', 'pipe'] });
            let out = '';
            let err = '';
            child.stdout.on('data', (c) => { out += c; });
            child.stderr.on('data', (c) => { err += c; });
            child.on('close', (code) => resolve({ code, out, err }));
        });
        ctx.writeText('dispatcher-tests', `${result.out}\n${result.err}`.slice(-6000));
        return tapProblem(result.out, result.code) || undefined;
    });
    const session = await admin();
    const ordinary = await user();
    await ctx.check('live: an administrator is accepted and an ordinary signed-in user is refused', async () => {
        const accepted = await session.toolOutcome('security_monitor_status_get');
        if (!accepted.ok) return `the administrator was refused: ${accepted.error}`;
        const refused = await ordinary.toolOutcome('security_monitor_status_get');
        if (refused.ok) return 'an ordinary user was accepted';
    });
    ctx.reserved('live: a user named admin without the admin role, and a guest with the admin role', 'No such accounts exist in a fresh Box and creating them is the owner\'s decision (UserPersisto administration). The same two cases are tested at the dispatcher with the real invocation-auth module.');
}

export async function A36(ctx, { world, admin }) {
    const session = await admin();
    const robotId = process.env.SECMON_AI_ROBOT_ID || '';
    const codingAgent = process.env.SECMON_AI_CODING_AGENT || '';
    const model = process.env.SECMON_AI_MODEL || '';
    if (!robotId || !['claude', 'pi'].includes(codingAgent) || !model) { ctx.notRun('A36', 'set SECMON_AI_ROBOT_ID, SECMON_AI_CODING_AGENT and SECMON_AI_MODEL explicitly'); return; }
    const done = await ctx.gate('a36-start-order', 'With the monitor already running, make the selected robot and native login available. Leave the monitor running so discovery is checked without a restart.');
    if (!done) return;
    await ctx.check('[6] the robot and native model appear, the target is stored, and an opinion call succeeds', async () => {
        const robots = await session.tool('security_monitor_ai_models_list', {});
        if (!robots.robots?.some((robot) => robot.id === robotId)) return 'the selected robot did not appear';
        const listed = await until('the native model list', async () => {
            const answer = await session.tool('security_monitor_ai_models_list', { robotId, codingAgent });
            return answer.models?.some(entry => entry.id === model);
        }, { timeoutMs: 180_000, everyMs: 5000 });
        if (!listed) return 'the selected native model did not appear';
        const previous = (await session.tool('security_monitor_settings_get', {})).settings.ai;
        await session.tool('security_monitor_settings_update', { ai: { robotId, codingAgent, model } });
        try {
            const stored = (await session.tool('security_monitor_settings_get', {})).settings.ai;
            if (stored.robotId !== robotId || stored.codingAgent !== codingAgent || stored.model !== model) return 'the selected target was not stored';
            // A High finding is not sent to the model (the monitor answers already_high without a call), so a Medium one is chosen.
            const finding = (await world.allFindings(session)).find((f) => f.severity === 'medium');
            if (!finding) return 'there is no Medium finding to ask about; run A17 or A19 first. A High finding would answer already_high without a model call.';
            const answer = await session.tool('security_monitor_ai_opinion_request', { id: finding.id });
            if (answer.already_high === true) return 'the monitor answered already_high for a Medium finding';
            if (answer.ok !== true || !answer.finding?.ai?.risk) return `the call answered ${JSON.stringify(answer).slice(0, 300)}`;
        } finally {
            const ai = { robotId: previous.robotId || '', codingAgent: previous.codingAgent || '', model: previous.model || '' };
            await session.tool('security_monitor_settings_update', { ai });
        }
    });
}
