import { EPISODE_MIGRATIONS } from './episodes.mjs';

// The same store transaction that writes a scanner verdict also records contamination, even if the core
// dies before the scanner's post-commit notification. A later clean result cannot undo it.
function scanTrigger(action) {
    return `CREATE TRIGGER behavior_bad_scan_${action} AFTER ${action} ON scan_results
        WHEN NEW.matches <> '[]'
        BEGIN
            UPDATE behavior_revisions SET tainted = 1 WHERE id IN
                (SELECT revision FROM behavior_contributors WHERE hash = NEW.sha256);
        END;`;
}

export const BEHAVIOR_MIGRATIONS = Object.freeze([
    ...EPISODE_MIGRATIONS,
    { name: 'behavior-profiles-v1', sql: `
CREATE TABLE behavior_agents (
    agent TEXT PRIMARY KEY, revision INTEGER NOT NULL, mode TEXT NOT NULL, data TEXT NOT NULL
);
CREATE TABLE behavior_revisions (
    id TEXT PRIMARY KEY, agent TEXT NOT NULL, tainted INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL
);
CREATE INDEX behavior_by_agent ON behavior_revisions(agent);
CREATE TABLE behavior_contributors (
    revision TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (revision,hash)
) WITHOUT ROWID;
CREATE INDEX behavior_by_hash ON behavior_contributors(hash,revision);
CREATE TABLE behavior_pairs (
    revision TEXT NOT NULL, parent TEXT NOT NULL, child TEXT NOT NULL, seen INTEGER NOT NULL,
    PRIMARY KEY (revision,parent,child)
) WITHOUT ROWID;
CREATE TABLE behavior_hours (
    agent TEXT NOT NULL, hour INTEGER NOT NULL, samples BLOB NOT NULL, PRIMARY KEY(agent,hour)
);
${scanTrigger('INSERT')}
${scanTrigger('UPDATE')}
` },
]);
