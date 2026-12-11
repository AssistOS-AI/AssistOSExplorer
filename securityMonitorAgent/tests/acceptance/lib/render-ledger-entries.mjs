// Prints the four acceptance-ledger identities that tests/smoke/specs/99-security-monitor-admin.spec.mjs needs, in the shape of
// the two identities of spec 98, with titles and source lines read from the spec file itself. The ledger is an existing file
// of the smoke harness that this material does not edit; paste the output into `identities` of tests/smoke/acceptance-ledger.json
// (see SMOKE-REGISTRATION.md). Pure: it reads the spec and prints.
import fs from 'node:fs';
import path from 'node:path';

import { EXPLORER_ROOT } from './context.mjs';

const file = path.join(EXPLORER_ROOT, 'tests', 'smoke', 'specs', '99-security-monitor-admin.spec.mjs');
const lines = fs.readFileSync(file, 'utf8').split('\n');
const tests = [];
lines.forEach((line, index) => {
    const match = /^\s+test\('((?:[^'\\]|\\.)*)'/.exec(line);
    if (match) tests.push({ title: match[1].replace(/\\'/g, "'"), sourceLine: index + 1 });
});
const entries = tests.map(({ title, sourceLine }) => ({
    identity: `99-security-monitor-admin.spec.mjs::${title}`,
    file: '99-security-monitor-admin.spec.mjs',
    sourceLine,
    title,
    observedStatus: 'not-run',
    cohort: 'dedicated-security-monitor-99',
    runner: 'npm test -- --project=chromium --workers=1 --retries=0',
    selection: {
        spec: 'specs/99-security-monitor-admin.spec.mjs',
        title,
        note: 'Use full spec filename plus escaped title grep when selecting one identity; never file:line. The npm run test:security-monitor wrapper selects all identities.',
    },
    requiredFlags: { SMOKE_SECURITY_MONITOR: '1' },
    privateInputNamesOrCategories: [
        'SMOKE_BASE_URL', 'SMOKE_WORKSPACE_ROOT', 'SMOKE_SECURITY_MONITOR_SETUP', 'SMOKE_LOGIN_EMAIL', 'SMOKE_SIGN_IN_METHOD',
        'SMOKE_SECONDARY_LOGIN_EMAIL', 'SMOKE_SECONDARY_SIGN_IN_METHOD',
        'Account passwords or other sign-in inputs for the selected methods; no values in the ledger',
    ],
    prerequisite: 'The dedicated acceptance Box of securityMonitorAgent/tests/acceptance (README.md): the Security Monitor and its fixture agent plainAgent running, and browser-setup.json written by step B0. Administrator and ordinary-user accounts.',
    disposition: 'separate-profile',
    expectedExecutionOutcome: 'passed',
    executionAllowedByThisPlan: false,
    acceptanceRule: 'All identities must pass on attempt zero with no skip; a skipped or missing spec is never a pass.',
}));
process.stdout.write(`${JSON.stringify(entries, null, 2)}\n`);
process.stderr.write(`${entries.length} identities\n`);
