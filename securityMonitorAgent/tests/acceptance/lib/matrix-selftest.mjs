// Offline consistency check of the matrix. It reads the plan (when its path is given or found), lib/matrix.mjs, the step registry
// and CHECK-MATRIX.md, and fails when they disagree:
//   node lib/matrix-selftest.mjs [path of SECURITY_MONITOR_PLAN_2026-12-10_claude.md]
// It runs no step, opens no container and touches no network.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MATRIX, MATRIX_IDS, ORDER, OUT_OF_SCOPE } from './matrix.mjs';
import { REGISTRY } from '../steps/index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const planPath = process.argv[2] || '/Users/danielsava/work/file-parser/SECURITY_MONITOR_PLAN_2026-12-10_claude.md';
const problems = [];
const note = (text) => problems.push(text);

const bracketNumbers = (text) => {
    const found = new Set();
    for (const match of String(text).matchAll(/\[([0-9][0-9a-z, ]*)\]/g)) for (const part of match[1].split(',')) found.add(part.trim());
    return found;
};

// 1. The plan's section 7 table.
let planIds = [];
const planRows = new Map();
if (fs.existsSync(planPath)) {
    const text = fs.readFileSync(planPath, 'utf8');
    const section = text.slice(text.indexOf('## 7. Acceptance checks'), text.indexOf('## 8. Review and verification'));
    for (const line of section.split('\n')) {
        const match = /^\| (A\d+[ab]?) \|/.exec(line);
        if (match) { planIds.push(match[1]); planRows.set(match[1], line); }
    }
} else {
    note(`the plan was not found at ${planPath}; pass its path as the first argument`);
}
console.log(`plan rows: ${planIds.length}; matrix rows: ${MATRIX_IDS.length}`);
if (planIds.length && JSON.stringify([...planIds].sort()) !== JSON.stringify([...MATRIX_IDS].sort())) {
    note(`ids differ: only in the plan ${planIds.filter((id) => !MATRIX_IDS.includes(id)).join(',') || '-'}; only in the matrix ${MATRIX_IDS.filter((id) => !planIds.includes(id)).join(',') || '-'}`);
}
if (new Set(MATRIX_IDS).size !== MATRIX_IDS.length) note('the matrix repeats an id');
if (MATRIX_IDS.length !== 40) note(`expected 40 ids (A1 to A9, A10a, A10b, A11 to A39), found ${MATRIX_IDS.length}`);

// 2. Every bracket the plan names for a check is named by the matrix row.
for (const entry of MATRIX) {
    const row = planRows.get(entry.id);
    if (!row) continue;
    const cells = row.split('|');
    const planBrackets = bracketNumbers(cells.slice(3).join('|'));
    const mine = bracketNumbers(entry.parts.join(' '));
    for (const bracket of planBrackets) if (!mine.has(bracket)) note(`${entry.id}: the plan names [${bracket}] and the matrix row does not`);
}

// 3. Registry, order and the rendered document.
for (const id of MATRIX_IDS) if (!Object.hasOwn(REGISTRY, id)) note(`${id} has no step in the registry`);
const preparation = ['P0', 'P1', 'P2', 'B0', 'B1', 'A23stall'];
for (const key of Object.keys(REGISTRY)) if (!MATRIX_IDS.includes(key) && !preparation.includes(key)) note(`registry step ${key} is not in the matrix`);
// B1 runs by hand after the browser spec and A23stall only on the owner's opt-in: `all` includes neither. Out-of-scope steps are never in it.
const manual = ['B1', 'A23stall', ...OUT_OF_SCOPE];
if (JSON.stringify(OUT_OF_SCOPE) !== JSON.stringify(['A39'])) note(`expected exactly A39 out of scope (owner, 2026-12-11), found ${OUT_OF_SCOPE.join(',') || 'none'}`);
for (const id of OUT_OF_SCOPE) if (ORDER.includes(id)) note(`${id} is out of scope and must not be in ORDER`);
if (JSON.stringify([...ORDER].sort()) !== JSON.stringify(Object.keys(REGISTRY).filter((key) => !manual.includes(key)).sort())) note('ORDER does not list every registry step (except B1, A23stall and the out-of-scope steps) exactly once');
if (new Set(ORDER).size !== ORDER.length) note('ORDER repeats a step');
const document = path.join(HERE, '..', 'CHECK-MATRIX.md');
if (fs.existsSync(document)) {
    const text = fs.readFileSync(document, 'utf8');
    for (const id of MATRIX_IDS) if (!new RegExp(`^\\| ${id} \\|`, 'm').test(text)) note(`CHECK-MATRIX.md has no row for ${id}`);
} else {
    note('CHECK-MATRIX.md does not exist (run lib/render-matrix.mjs)');
}

if (problems.length) {
    for (const problem of problems) console.log(`FAIL ${problem}`);
    process.exitCode = 1;
} else {
    console.log(`PASS ${MATRIX_IDS.length} ids match the plan, the registry, the order and CHECK-MATRIX.md`);
}
