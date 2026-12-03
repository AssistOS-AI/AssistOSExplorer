import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from '@playwright/test';

const execFileAsync = promisify(execFile);
const driver = fileURLToPath(new URL('../lib/google-wizard-driver.mjs', import.meta.url));

test.describe('Deployed Google sign-in', () => {
    test.skip(process.env.SMOKE_GOOGLE_WIZARD !== '1', 'Set SMOKE_GOOGLE_WIZARD=1 for the operator-assisted Google check.');

    test('Google popup cancellation, email navigation and retry return to Explorer', async ({}, testInfo) => {
        test.setTimeout(420_000);
        if (testInfo.project.use.headless !== false) throw new Error('Google sign-in requires --headed.');
        try {
            // The child has no Playwright Test instrumentation, so its actions
            // and redirect URLs are never recorded as reporter steps or artifacts.
            await execFileAsync(process.execPath, [driver], { timeout: 400_000, maxBuffer: 8 * 1024 });
        } catch (error) {
            const phase = String(error.stdout || '').trim();
            const knownPhase = /^(?:configuration|open-explorer|cancel-popup|email-navigation|complete-google|verify-account|browser-close)$/;
            throw new Error(knownPhase.test(phase)
                ? 'Google wizard check failed during ' + phase + '.'
                : 'Google wizard driver failed or exceeded its time limit.');
        }
    });
});
