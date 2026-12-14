// E-mail alerts are deferred (owner decision 2026-12-11): these modules are kept, with their unit tests, and are not started
// or imported by the running agent. A later re-enable wires them again (server/children.mjs, lib/ops/index.mjs, server/core.mjs).
export * from './constants.mjs';
export { createCsvMailClient, classifyError, loadCreateAgentClient, validateSendInput } from './csvMailClient.mjs';
export { buildAlert, buildSummary, makeDeliveryId, publishedFields } from './format.mjs';
export { computeHealth } from './health.mjs';
export { createIpcFindingsSource, SOURCE_OPS } from './ipcSource.mjs';
export { applyNotifierMigrations, NOTIFIER_MIGRATION_SQL, NOTIFIER_MIGRATIONS } from './migrations.mjs';
export { createNotifier } from './notifier.mjs';
export { emailStateOf, emailStatusOf, newEntry } from './outbox.mjs';
export { createNotifierProcess, SETTINGS_OP } from './process.mjs';
export { createIpcRepo, createMemoryRepo, createSqlRepo, REPO_OPS } from './repos.mjs';
export { normalizeRecipients, normalizeSettings, validateEmailSettingsPatch } from './util.mjs';
