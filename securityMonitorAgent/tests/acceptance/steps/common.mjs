// Helpers for the step modules.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { ACCEPTANCE_DIR } from '../lib/context.mjs';
import { fingerprintOf, idOf, programsOf, sameId } from '../lib/world.mjs';

export { fingerprintOf, idOf, programsOf, sameId };

// A short tag that is unique to this run and step, safe in a file name.
export const tagOf = (ctx, label) => `${label}${crypto.createHash('sha256').update(String(ctx.config.runId)).digest('hex').slice(0, 8)}`;

// The newest sighting of a program that satisfies `test`, from stream records.
export function findProgram(records, test) {
    const all = programsOf(records).filter(test);
    return all.length ? all[all.length - 1] : null;
}

export const startedAt = (records, program) => {
    const record = records.find((entry) => (entry.t === 'started' || entry.t === 'changed') && entry.program && sameId(entry.program, program));
    return record ? record.at : (records.find((entry) => entry.t === 'snapshot' && (entry.programs || []).some((p) => sameId(p, program)))?.at ?? null);
};

// A finding about a program, matched by executable fingerprint (or path) and rule, for one agent reference.
export const aboutExe = (rule, agent, sha) => (finding) => finding.rule === rule && finding.agent === agent
    && (finding.program?.exe?.sha256 === sha || finding.program?.exe?.fingerprint?.sha256 === sha);
export const aboutPath = (rule, agent, file) => (finding) => finding.rule === rule && finding.agent === agent && finding.program?.exe?.path === file;

// `expectHand` asks the Router for the bytes of one file of a running program, from the monitor's own identity, and returns
// { status, sha256, bytes, code }.
export async function handOver(world, program, which, sha256) {
    const container = await world.monitorContainer();
    const answer = await world.probe(container, { method: 'POST', body: { action: 'file', id: idOf(program), which, sha256 }, mode: 'file', maxSeconds: 60 });
    const first = answer.first || {};
    return { ok: answer.ok, status: first.status ?? null, code: first.code || '', sha256: first.sha256 || null, bytes: first.bytes ?? null, error: answer.error || first.error || '' };
}

export async function requireScanner(ctx, world, admin) {
    const status = await world.status(admin);
    const state = status.scanner?.state;
    if (state !== 'ok') return `the scanner is not available (state ${JSON.stringify(state)}: ${status.scanner?.reason || 'no reason'}); every [4] step needs a scanner image (SECMON_SCANNER_IMAGE is ${ctx.config.scannerImage})`;
    return null;
}

// The declared path cases of fixtures/cases.json, and the filling of their {placeholders}.
export const CASES = JSON.parse(fs.readFileSync(path.join(ACCEPTANCE_DIR, 'fixtures', 'cases.json'), 'utf8'));
export const fill = (template, values) => String(template).replace(/\{([A-Za-z-]+)\}/g, (_, key) => {
    if (!(key in values)) throw new Error(`no value for {${key}} in ${template}`);
    return values[key];
});

// The Router masks a run of 32 or more characters of [A-Za-z0-9+_=-] in a command line when it looks random (entropy 3.2 or more and
// a digit next to a letter, or mixed case at 4.2 or more: cli/server/workspaceProcesses/commandMasking.mjs). A path that the driver
// looks up by name must survive that. Returns the paths (or path pieces) that would be masked; an empty list is the pass.
export function wouldBeMasked(paths) {
    const bad = [];
    for (const file of paths) {
        for (const token of String(file).match(/[A-Za-z0-9+_=-]{32,}/g) || []) {
            const counts = new Map();
            for (const char of token) counts.set(char, (counts.get(char) || 0) + 1);
            let entropy = 0;
            for (const count of counts.values()) { const share = count / token.length; entropy -= share * Math.log2(share); }
            const random = entropy >= 3.2 && (/^[0-9a-f]+$/i.test(token) || (/[0-9]/.test(token) && /[A-Za-z]/.test(token)) || (/[a-z]/.test(token) && /[A-Z]/.test(token) && entropy >= 4.2));
            if (random) bad.push(`${file} (${token.length} characters, entropy ${entropy.toFixed(2)})`);
        }
    }
    return bad;
}

// A finding this step caused, though it may have been raised earlier: findings are keyed, so a program that matches an earlier finding
// updates it (a later `lastAt`, a higher `count`) instead of making a new row. `prior` is a Map of finding id to count taken before the step
// started the programs, `since` the time (ms) it started them. Matching by "a new finding exists" alone is not enough on a Box that
// has run the step before.
export const touchedSince = (since, prior) => (finding) => finding.firstAt >= since || (finding.lastAt >= since && finding.count > (prior.get(finding.id) ?? 0));
export const countsOf = (findings) => new Map(findings.map((finding) => [finding.id, finding.count]));
