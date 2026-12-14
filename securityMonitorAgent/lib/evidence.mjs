// Scratch files and evidence copies (plan 4.3 "Storage", "Size limits", "Which files become evidence").
//
// Two areas under the private home, on one file system so that a kept file is moved with a rename and never copied:
//   scratch/    where the scanner worker writes a handed-over file while it hashes it. Bounded. A file that scanned clean is
//               deleted at once, and the whole area is emptied when the worker starts.
//   evidence/   one file per fingerprint, named by its SHA-256, mode 0600, never executable. 1 GiB by default, 90 days.
//
// The scratch area is the worker's (`createScratch`). The evidence area belongs to the core process (`createEvidenceStore`),
// because "tied to an open finding" lives in the database: core decides, in one transaction, whether a copy is kept and which
// unprotected copies are evicted for it. The only thing that crosses the process boundary is the name of a scratch file.
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { MonitorError } from './errors.mjs';
import { MS_DAY } from './settings.mjs';

export const EVIDENCE_LIMIT_BYTES = 1024 * 1024 * 1024;
export const SCRATCH_LIMIT_BYTES = 512 * 1024 * 1024;
export const EVIDENCE_DIR = 'security-monitor-evidence';
export const SCRATCH_DIR = 'security-monitor-scratch';
// Open findings keep their evidence; change this one list to protect more states.
export const PROTECTING_STATUSES = Object.freeze(['open']);

export const SHA256_PATTERN = /^[0-9a-f]{64}$/;
// What the worker names a scratch file. The core refuses any other name, so a report can never point outside the area.
export const SCRATCH_NAME = /^scan-[0-9a-f]{32}\.tmp$/;

export function evidenceDirectory(dataRoot) {
    return path.join(dataRoot, EVIDENCE_DIR);
}

export function scratchDirectory(dataRoot) {
    return path.join(dataRoot, SCRATCH_DIR);
}

// ----- scratch (the scanner worker) -----

export function createScratch({ dir, limitBytes = SCRATCH_LIMIT_BYTES, fsImpl = fsp, random = () => crypto.randomBytes(16).toString('hex') } = {}) {
    if (!dir) throw new Error('createScratch needs a directory.');

    async function ensure() {
        await fsImpl.mkdir(dir, { recursive: true, mode: 0o700 });
        await fsImpl.chmod(dir, 0o700);
    }

    async function usage() {
        let bytes = 0;
        let files = 0;
        let names = [];
        try { names = await fsImpl.readdir(dir); } catch { return { bytes, files }; }
        for (const name of names) {
            try {
                const stat = await fsImpl.lstat(path.join(dir, name));
                if (stat.isFile()) { bytes += stat.size; files += 1; }
            } catch { /* removed meanwhile */ }
        }
        return { bytes, files };
    }

    return {
        dir,
        ensure,
        usage,
        // Empties the area. Run when the worker starts: it takes one job at a time, so nothing in it is in use.
        async purge() {
            await ensure();
            let removed = 0;
            for (const name of await fsImpl.readdir(dir)) {
                try { await fsImpl.rm(path.join(dir, name), { recursive: true, force: true }); removed += 1; } catch { /* left for the next start */ }
            }
            return removed;
        },
        // Reserves room for one file of `bytes` and names it. Throws `scratch_full` when the area cannot hold it.
        async allocate(bytes) {
            await ensure();
            const used = await usage();
            if (used.bytes + Math.max(0, bytes) > limitBytes) throw new MonitorError('scratch_full', 'The scratch area has no room for this file.');
            const name = `scan-${random()}.tmp`;
            return { name, path: path.join(dir, name) };
        },
        pathOf(name) {
            if (!SCRATCH_NAME.test(String(name))) throw new MonitorError('bad_request', 'Not a scratch file name.');
            return path.join(dir, name);
        },
        async remove(name) {
            if (!SCRATCH_NAME.test(String(name))) return false;
            try { await fsImpl.rm(path.join(dir, name), { force: true }); return true; } catch { return false; }
        },
    };
}

// ----- evidence (the core process) -----

function json(value) {
    return value === undefined || value === null ? null : JSON.stringify(value);
}

function parse(text, fallback = null) {
    if (text === null || text === undefined) return fallback;
    try { return JSON.parse(text); } catch { return fallback; }
}

function rowFrom(row) {
    if (!row) return null;
    return {
        sha256: row.sha256, bytes: Number(row.bytes), storedAt: row.stored_at, touchedAt: row.touched_at,
        rulesVersion: row.rules_version, which: row.which, context: parse(row.context),
    };
}

// `db` is the store's DatabaseSync and `transaction` its transaction function (nesting is allowed).
export function createEvidenceStore({
    db,
    transaction,
    dir,
    scratchDir,
    limitBytes = EVIDENCE_LIMIT_BYTES,
    now = () => Date.now(),
    fsImpl = fsp,
} = {}) {
    if (!db || !transaction || !dir || !scratchDir) throw new Error('createEvidenceStore needs db, transaction, dir and scratchDir.');
    const protectingList = PROTECTING_STATUSES.map((status) => `'${status}'`).join(', ');
    const PROTECTED = `EXISTS (SELECT 1 FROM evidence_findings l JOIN findings f ON f.id = l.finding_id WHERE l.sha256 = e.sha256 AND f.status IN (${protectingList}))`;
    const statements = new Map();
    const stmt = (sql) => {
        let prepared = statements.get(sql);
        if (!prepared) { prepared = db.prepare(sql); statements.set(sql, prepared); }
        return prepared;
    };

    function checkSha(sha256) {
        if (typeof sha256 !== 'string' || !SHA256_PATTERN.test(sha256)) throw new MonitorError('bad_request', 'The fingerprint must be 64 lowercase hexadecimal characters.');
        return sha256;
    }

    const pathOf = (sha256) => path.join(dir, checkSha(sha256));

    async function ensure() {
        await fsImpl.mkdir(dir, { recursive: true, mode: 0o700 });
        await fsImpl.chmod(dir, 0o700);
    }

    function totalBytes() {
        return Number(stmt('SELECT COALESCE(SUM(bytes), 0) AS n FROM evidence').get().n);
    }

    function protectedBytes() {
        return Number(stmt(`SELECT COALESCE(SUM(bytes), 0) AS n FROM evidence e WHERE ${PROTECTED}`).get().n);
    }

    const reserved = new Set();
    let pending = Promise.resolve();
    function exclusive(fn) {
        const result = pending.then(fn);
        pending = result.catch(() => {});
        return result;
    }

    function link(sha256, findingIds) {
        if (reserved.has(sha256)) return 0;
        let linked = 0;
        for (const id of findingIds || []) {
            const number = Number(id);
            if (!Number.isSafeInteger(number) || number < 1) continue;
            linked += Number(stmt('INSERT OR IGNORE INTO evidence_findings (finding_id, sha256) VALUES (?, ?)').run(number, sha256).changes);
        }
        return linked;
    }

    async function unlinkFiles(shas) {
        for (const sha256 of shas) {
            try { await fsImpl.rm(pathOf(sha256), { force: true }); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
        }
    }

    async function adoptLocked({ scratchName, sha256, bytes, which = null, context = null, rulesVersion = null, findingIds = [] }) {
        checkSha(sha256);
        if (!SCRATCH_NAME.test(String(scratchName))) throw new MonitorError('bad_request', 'Not a scratch file name.');
        const source = path.join(scratchDir, scratchName);
        const drop = async () => { try { await fsImpl.rm(source, { force: true }); } catch { /* the worker purges at start */ } };
        let stat;
        try { stat = await fsImpl.lstat(source); } catch { return { state: 'invalid', evicted: [], reason: 'missing' }; }
        if (!stat.isFile() || stat.nlink !== 1 || stat.size !== Number(bytes) || !Number.isSafeInteger(stat.size)) {
            await drop();
            return { state: 'invalid', evicted: [], reason: 'not-a-plain-file-of-the-reported-size' };
        }
        await ensure();
        const at = now();
        let outcome;
        transaction(() => {
            const existing = stmt('SELECT * FROM evidence WHERE sha256 = ?').get(sha256);
            if (existing) {
                stmt('UPDATE evidence SET touched_at = ?, rules_version = COALESCE(?, rules_version) WHERE sha256 = ?').run(at, rulesVersion, sha256);
                link(sha256, findingIds);
                outcome = { state: 'exists', evicted: [] };
                return;
            }
            const used = totalBytes();
            const need = stat.size;
            let free = limitBytes - used;
            const evicted = [];
            if (need > limitBytes) {
                outcome = { state: 'storage-full', evicted: [], reason: 'larger-than-the-limit' };
                return;
            }
            if (free < need) {
                // Oldest first, never a copy tied to an open finding. The candidates are chosen before anything is deleted,
                // so a refusal evicts nothing.
                const candidates = stmt(`SELECT sha256, bytes FROM evidence e WHERE NOT ${PROTECTED} ORDER BY touched_at, stored_at, sha256`).all();
                for (const candidate of candidates) {
                    if (free >= need) break;
                    evicted.push(candidate.sha256);
                    free += Number(candidate.bytes);
                }
                if (free < need) {
                    outcome = { state: 'storage-full', evicted: [], reason: 'protected-copies-fill-the-limit' };
                    return;
                }
            }
            outcome = { state: 'stored', evicted };
        });
        if (outcome.state === 'storage-full') { await drop(); return outcome; }
        if (outcome.state === 'exists') { await drop(); return outcome; }
        for (const oldSha of outcome.evicted) {
            // Recheck protection after every await, then reserve before yielding to the filesystem.
            const candidate = stmt(`SELECT sha256 FROM evidence e WHERE sha256 = ? AND NOT ${PROTECTED}`).get(oldSha);
            if (!candidate) { await drop(); return { state: 'storage-full', evicted: [], reason: 'protected-copies-fill-the-limit' }; }
            await removeLocked(oldSha);
        }
        reserved.add(sha256);
        try {
            transaction(() => {
                stmt('INSERT INTO evidence (sha256, bytes, stored_at, touched_at, rules_version, which, context) VALUES (?, ?, ?, ?, ?, ?, ?)')
                    .run(sha256, stat.size, at, at, rulesVersion, which, json(context));
                reserved.delete(sha256);
                link(sha256, findingIds);
                reserved.add(sha256);
            });
            // Mode first, then the move: the file never exists in the evidence area with other rights.
            await fsImpl.chmod(source, 0o600);
            await fsImpl.rename(source, pathOf(sha256));
        } catch (error) {
            transaction(() => {
                stmt('DELETE FROM evidence WHERE sha256 = ?').run(sha256);
                stmt('DELETE FROM evidence_findings WHERE sha256 = ?').run(sha256);
            });
            await drop();
            return { state: 'invalid', evicted: outcome.evicted, reason: `move-failed:${error?.code || 'error'}` };
        } finally { reserved.delete(sha256); }
        return outcome;
        }



    async function removeLocked(sha256) {
        checkSha(sha256);
        reserved.add(sha256);
        try {
            await unlinkFiles([sha256]);
            let removed = false;
            transaction(() => {
                removed = Number(stmt('DELETE FROM evidence WHERE sha256 = ?').run(sha256).changes) > 0;
                stmt('DELETE FROM evidence_findings WHERE sha256 = ?').run(sha256);
            });
            return removed;
        } finally { reserved.delete(sha256); }
    }

    const api = {
        dir,
        pathOf,
        ensure,
        has: (sha256) => !reserved.has(checkSha(sha256)) && Boolean(stmt('SELECT 1 AS found FROM evidence WHERE sha256 = ?').get(sha256)),
        get: (sha256) => rowFrom(stmt('SELECT * FROM evidence WHERE sha256 = ?').get(checkSha(sha256))),
        list: ({ limit = 500 } = {}) => stmt('SELECT * FROM evidence ORDER BY stored_at, sha256 LIMIT ?').all(limit).map(rowFrom),
        // Copies whose last scan used another rule-set version (or none).
        staleFor: (version, limit = 1000) => stmt('SELECT * FROM evidence WHERE rules_version IS NOT ? ORDER BY stored_at LIMIT ?').all(version, limit).map(rowFrom),
        setRulesVersion(sha256, version) {
            stmt('UPDATE evidence SET rules_version = ? WHERE sha256 = ?').run(version, checkSha(sha256));
        },
        link,
        linkedFindings: (sha256) => stmt('SELECT finding_id FROM evidence_findings WHERE sha256 = ? ORDER BY finding_id').all(checkSha(sha256)).map((row) => Number(row.finding_id)),
        evidenceOfFinding: (findingId) => stmt('SELECT sha256 FROM evidence_findings WHERE finding_id = ? ORDER BY sha256').all(Number(findingId)).map((row) => row.sha256),
        usage() {
            const count = Number(stmt('SELECT COUNT(*) AS n FROM evidence').get().n);
            return { count, bytes: totalBytes(), protectedBytes: protectedBytes(), limitBytes };
        },

        // Moves the scratch file `scratchName` into the evidence area, or says why it cannot be kept. `findingIds` are the
        // findings the copy is tied to. Returns { state: 'stored' | 'exists' | 'storage-full' | 'invalid', evicted: [sha256] }.
        // A scratch file is removed in every case, so nothing is left behind by a refusal.
        async adopt(args) { return exclusive(() => adoptLocked(args)); },

        async remove(sha256) { return exclusive(() => removeLocked(sha256)); },


        // Copies older than the retention, whatever their findings say (D14: deleted after 90 days).
        async purgeExpired(retentionDays, at = now(), onRemoved = null) {
            const cutoff = at - retentionDays * MS_DAY;
            const expired = stmt('SELECT sha256 FROM evidence WHERE stored_at < ?').all(cutoff).map((row) => row.sha256);
            for (const sha256 of expired) {
                const linked = api.linkedFindings(sha256);
                await api.remove(sha256);
                try { onRemoved?.(sha256, linked); } catch { /* a callback never stops the purge */ }
            }
            return expired;
        },

        // Start-up: a row without a file is dropped, and a file of the evidence area that no row names is deleted.
        async reconcile() {
            await ensure();
            const names = await fsImpl.readdir(dir);
            const present = new Set(names.filter((name) => SHA256_PATTERN.test(name)));
            const missing = [];
            for (const row of stmt('SELECT sha256 FROM evidence').all()) {
                if (!present.has(row.sha256)) missing.push(row.sha256);
                else present.delete(row.sha256);
            }
            transaction(() => {
                for (const sha256 of missing) {
                    stmt('DELETE FROM evidence WHERE sha256 = ?').run(sha256);
                    stmt('DELETE FROM evidence_findings WHERE sha256 = ?').run(sha256);
                }
            });
            for (const orphan of present) { try { await fsImpl.rm(path.join(dir, orphan), { force: true }); } catch { /* next start */ } }
            return { missing: missing.length, orphans: present.size };
        },
    };
    return api;
}
