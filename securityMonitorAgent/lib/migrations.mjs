// The migrations that later phases add to the core schema (lib/store.mjs CORE_MIGRATIONS). Each entry is
// `{ name, sql }` (or `{ name, up(db) }`) and is applied once, in this order. Phase 7b's notifier tables are here and stay,
// although e-mail alerts are deferred (the tables are unused, and a database stays compatible with a later re-enable);
// Phase 4 (evidence, scans, `lib/scanner/migrations.mjs`) appends its entries after them.
import { BEHAVIOR_MIGRATIONS } from './behavior/migrations.mjs';
import { NOTIFIER_MIGRATIONS } from './notifier/migrations.mjs';
import { SCANNER_MIGRATIONS } from './scanner/migrations.mjs';

export const PHASE_MIGRATIONS = Object.freeze([
    ...NOTIFIER_MIGRATIONS,
    ...SCANNER_MIGRATIONS,
    ...BEHAVIOR_MIGRATIONS,
]);
