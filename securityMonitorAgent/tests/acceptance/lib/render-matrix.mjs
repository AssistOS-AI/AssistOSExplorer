// Writes CHECK-MATRIX.md from lib/matrix.mjs. Pure: it reads the matrix and writes one file next to the runbook.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MATRIX, ORDER } from './matrix.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FLAG_TEXT = {
    'QA-only': 'QA only: never run by this driver (QA-phase10.md)',
    reserved: 'a part is reserved for the owner (named in the assertions)',
    deferred: 'DEFERRED by the owner (2026-12-11, e-mail alerts): not run, never reported as passed',
    'deferred:part': 'a part is DEFERRED by the owner (2026-12-11, e-mail alerts)',
    gate: 'operator gate: waits for an action on something this run did not create',
    heavy: 'heavy: needs SECMON_ALLOW_HEAVY=1 and a disk or memory precheck',
    reduced: 'REDUCED live run (the full size is covered elsewhere)',
    'reduced:optional': 'time can be reduced with an environment variable; a reduced run is labelled',
    scanner: 'the [4] parts need the scanner image in the monitor\'s manifest, otherwise NOT_RUN',
    browser: 'runs in the Playwright spec 99-security-monitor-admin.spec.mjs',
    fuse: 'the /dev/fuse stall fixture is reserved; its opt-in step is described in README.md',
    'out-of-scope': 'OUT OF SCOPE by the owner (2026-12-11, agent canary parked indefinitely): not in `all`, never run, retried or waited for, not a gate and never a pass',
    'scanner:no': '',
    'gate:none': '',
};
const flagCell = (flags) => flags.map((flag) => FLAG_TEXT[flag]).filter(Boolean).join('; ') || '-';
const stepCell = (entry) => (entry.spec ? `step \`${entry.id === 'A26' ? 'A26' : entry.step}\` and spec 99` : `step \`${entry.step}\``);

const lines = [
    '# Check-to-step matrix',
    '',
    'Generated from `lib/matrix.mjs` by `lib/render-matrix.mjs`; `lib/matrix-selftest.mjs` compares it with the plan\'s section 7, the step registry and the run order. Brackets are the plan\'s phases: [1] Ploinky inventory, [1b] disable precondition, [2a] image, [3] agent core, [4] scanner, [5] page, [6] AI, [7a] CSV Mail, [7b] notifier, [10] QA.',
    '',
    'Result vocabulary of a run: PASS, FAIL, RESERVED (not run by design), DEFERRED (not run by the owner\'s decision of 2026-12-11 to leave the CSV Mail e-mail path out; the administrator sees alerts in the UI), NOT_RUN (a prerequisite or an operator gate is missing) and INFO. Only PASS counts as a pass. The exit status of the driver is 0 only when nothing failed and nothing is RESERVED, DEFERRED or NOT_RUN. A check marked OUT OF SCOPE (A39, the owner\'s decision of 2026-12-11: the agent canary branch is parked indefinitely) is not run at all, so it adds no result and does not hold a run open.',
    '',
    '| ID | Parts and how they are run | Step | What it asserts | Flags |',
    '| --- | --- | --- | --- | --- |',
    ...MATRIX.map((entry) => `| ${entry.id} | ${entry.parts.join('; ')} | ${stepCell(entry)} | ${entry.asserts} | ${flagCell(entry.flags)} |`),
    '',
    'Preparation steps: `P0` (settings: five-minute window for new agents, AI off), `P1` (while the fixture agents still learn: the first version of the A22 script, a quick tool and the A14 sleep loops), `P2` (shortens every learning window to 15 minutes, `SECMON_P2_MINUTES`, with "learn again" and waits, so that periodic programs of the Box are seen while learning; restores the administrator\'s relearn setting).',
    '',
    `Order of \`all\`: ${ORDER.join(', ')}.`,
    '',
];
fs.writeFileSync(path.join(HERE, '..', 'CHECK-MATRIX.md'), `${lines.join('\n')}`);
console.log(`wrote CHECK-MATRIX.md with ${MATRIX.length} rows`);
