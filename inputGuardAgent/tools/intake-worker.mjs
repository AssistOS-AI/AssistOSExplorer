import { reclaimSnapshots } from '../lib/sealed-intake.mjs';
import { setTimeout } from 'node:timers/promises';
import { removeExpiredSessions } from './intake-storage.mjs';
import { cleanupScans, dispatchScans } from './submission-scans.mjs';
import { dispatchObjectives } from './intake.mjs';
import { warnOnImageMismatch } from './image-source.mjs';

// In the background, so that scanning starts at once.
void warnOnImageMismatch();
await reclaimSnapshots().catch(() => console.error('Snapshot cleanup unavailable'));
let nextCleanup = 0;
for (;;) {
    try {
        await dispatchScans();
        await dispatchObjectives();
        if (Date.now() >= nextCleanup) {
            await removeExpiredSessions();
            await cleanupScans();
            nextCleanup = Date.now() + 5 * 60_000;
        }
    } catch { console.error('Could not maintain Input Guard intake'); }
    await setTimeout(1000);
}
