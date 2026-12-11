// Helpers for the step modules.
import fs from 'node:fs';
import path from 'node:path';

import { ACCEPTANCE_DIR } from '../lib/context.mjs';
import { fingerprintOf, idOf, programsOf, sameId } from '../lib/world.mjs';

export { fingerprintOf, idOf, programsOf, sameId };

// A short tag that is unique to this run and step, safe in a file name.
export const tagOf = (ctx, label) => `${label}${ctx.config.runId.replace(/[^A-Za-z0-9]/g, '').slice(-8)}`;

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
