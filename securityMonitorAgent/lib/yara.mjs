// The YARA-X runner (plan 4.3 "YARA", 4.6 "Image"). It starts the pinned scanner binary `yr` once per file, against the
// rule package that the image compiled, and turns its newline-delimited JSON output into matches that carry the author and
// the licence of each rule (the Detection Rule License asks for the author to be credited).
//
// What the image provides (container-image-builds, images/security-monitor/):
//   /usr/local/bin/yr                       yara-x-cli, read-only
//   /opt/security-monitor/rules.yarc        the compiled rules
//   /opt/security-monitor/rule-index.json   one entry per rule: namespace, name, author, license (the source repository's),
//                                           ruleLicense (the licence named inside the rule), set, licenseFile, private
//   /opt/security-monitor/version.json      versions and digests, among them `compiledRulesSha256`
//
// Facts about `yr scan` that the runner depends on (observed in the image, Phase 2a and Phase 4):
//   - a scan without a match prints nothing and exits 0;
//   - a target that cannot be opened exits 0 with `error: can't open ...` on stderr, and a directory target exits 0 with no
//     output, so an exit code of 0 proves nothing: the target is checked to be a regular file first and any `error` line on
//     stderr is a failure;
//   - a file that is not compiled rules exits 1;
//   - the ndjson `meta` of a rule is a list of [key, value] pairs, and a key can repeat.
// A scan that failed for any reason (killed, non-zero exit, error text, unreadable output, output over the cap) is a failure
// and never a clean result.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';

export const YARA_PATHS = Object.freeze({
    binary: '/usr/local/bin/yr',
    rules: '/opt/security-monitor/rules.yarc',
    index: '/opt/security-monitor/rule-index.json',
    version: '/opt/security-monitor/version.json',
});

export const MARKER_STRING = 'SECMON_TEST_MARKER_5b1c0e7a9d2f4f3a8c612e4b7a9d0c13';
export const MARKER_NAMESPACE = 'secmon_test';
export const MARKER_RULE = 'secmon_test_marker';

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const MAX_FIELD = 300;
const MAX_TAGS = 10;
export const MAX_MATCHES = 200;

export class YaraError extends Error {
    constructor(code, message) {
        super(message || code);
        this.name = 'YaraError';
        this.code = code;
    }
}

function cut(value, limit = MAX_FIELD) {
    return typeof value === 'string' ? value.slice(0, limit) : null;
}

// ndjson `meta`: [[key, value], ...] with repeated keys. Returns the first value of each key as `first` and everything as `all`.
export function readMeta(meta) {
    const first = {};
    const all = {};
    const pairs = Array.isArray(meta) ? meta : [];
    for (const pair of pairs) {
        if (!Array.isArray(pair) || typeof pair[0] !== 'string') continue;
        const key = pair[0];
        if (!Object.hasOwn(first, key)) first[key] = pair[1];
        (all[key] ??= []).push(pair[1]);
    }
    return { first, all };
}

// The output of one `yr scan -o ndjson --print-namespace --print-meta --print-tags` run: one JSON object per scanned file,
// each with a `rules` list. An empty text is a scan without a match. A line that is not that shape means the output cannot be
// trusted, so the scan is not clean.
export function parseScanOutput(text) {
    const matches = [];
    for (const raw of String(text ?? '').split('\n')) {
        const line = raw.trim();
        if (line === '') continue;
        let record;
        try { record = JSON.parse(line); } catch { throw new YaraError('bad_output', 'The scanner printed a line that is not JSON.'); }
        if (!record || typeof record !== 'object' || !Array.isArray(record.rules)) throw new YaraError('bad_output', 'The scanner printed a line without a rules list.');
        for (const rule of record.rules) {
            if (!rule || typeof rule !== 'object' || typeof rule.identifier !== 'string' || rule.identifier === '') {
                throw new YaraError('bad_output', 'The scanner printed a rule without a name.');
            }
            const { first } = readMeta(rule.meta);
            matches.push({
                namespace: typeof rule.namespace === 'string' && rule.namespace !== '' ? rule.namespace : 'default',
                rule: rule.identifier,
                tags: (Array.isArray(rule.tags) ? rule.tags : []).filter((tag) => typeof tag === 'string').slice(0, MAX_TAGS).map((tag) => tag.slice(0, 64)),
                metaAuthor: cut(first.author),
                metaLicense: cut(first.license),
            });
        }
    }
    return matches;
}

// Stderr text of a scan: only a line that starts with `error` is a failure; warnings are not.
export function stderrFailure(text) {
    for (const raw of String(text ?? '').split('\n')) {
        const line = raw.trim();
        if (/^error\b/i.test(line)) return line.slice(0, 300);
    }
    return null;
}

// Joins the matches with the rule index, so a finding can credit the rule's author. A rule the index does not list is still
// a match, with no author.
export function describeMatches(matches, index) {
    const out = [];
    for (const match of matches.slice(0, MAX_MATCHES)) {
        const entry = index?.get?.(`${match.namespace}:${match.rule}`) || null;
        out.push({
            namespace: match.namespace,
            rule: match.rule,
            tags: match.tags,
            author: cut(entry?.author) ?? match.metaAuthor,
            license: cut(entry?.license),
            ruleLicense: cut(entry?.ruleLicense) ?? match.metaLicense,
            licenseFile: cut(entry?.licenseFile),
            set: cut(entry?.set),
            indexed: Boolean(entry),
        });
    }
    return out;
}

export async function loadRuleIndex(indexPath, fsImpl = fsp) {
    const parsed = JSON.parse(await fsImpl.readFile(indexPath, 'utf8'));
    if (!parsed || !Array.isArray(parsed.rules)) throw new YaraError('bad_index', 'The rule index lists no rules.');
    const map = new Map();
    for (const rule of parsed.rules) {
        if (rule && typeof rule.namespace === 'string' && typeof rule.name === 'string') map.set(`${rule.namespace}:${rule.name}`, rule);
    }
    return { map, schema: parsed.schema ?? null, ruleCount: parsed.ruleCount ?? map.size, forge: parsed.forge ?? null };
}

function sha256File(file) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(file);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.once('error', reject);
        stream.once('end', () => resolve(hash.digest('hex')));
    });
}

// The rule-set version is what a cached result is valid for: the digest of the compiled rules (from the image's
// version file, or computed from the rules file when that file is absent) with the Forge tag for people to read.
export async function readRuleSetVersion({ versionPath, rulesPath, fsImpl = fsp }) {
    try {
        const record = JSON.parse(await fsImpl.readFile(versionPath, 'utf8'));
        const digest = record?.compiledRulesSha256;
        if (typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest)) {
            return { version: `${record?.forge?.tag ? `${String(record.forge.tag).slice(0, 32)}:` : ''}${digest.slice(0, 16)}`, yaraVersion: cut(record?.yaraX?.version, 32) };
        }
    } catch { /* fall back to the rules file */ }
    const digest = await sha256File(rulesPath);
    return { version: `sha256:${digest.slice(0, 16)}`, yaraVersion: null };
}

export function createYara({
    binary = YARA_PATHS.binary,
    rulesPath = YARA_PATHS.rules,
    indexPath = YARA_PATHS.index,
    versionPath = YARA_PATHS.version,
    spawnImpl = spawn,
    fsImpl = fsp,
    timeoutSeconds = 120,
    killGraceMs = 5000,
    recheckMs = 30_000,
    now = () => Date.now(),
    setTimer = setTimeout,
    clearTimer = clearTimeout,
} = {}) {
    let checked = null;
    let checkedAt = 0;
    let index = null;
    let version = null;

    async function probe() {
        for (const [what, file] of [['scanner', binary], ['rules', rulesPath]]) {
            try {
                const stat = await fsImpl.stat(file);
                if (!stat.isFile()) return { available: false, reason: `The ${what} is not a file.` };
            } catch {
                return { available: false, reason: `The ${what} is not installed (${file}).` };
            }
        }
        try {
            await fsImpl.access(binary, fs.constants.X_OK);
        } catch {
            return { available: false, reason: 'The scanner is not executable.' };
        }
        try {
            index = await loadRuleIndex(indexPath, fsImpl);
        } catch (error) {
            return { available: false, reason: `The rule index cannot be read (${error?.code || error?.message || 'error'}).` };
        }
        try {
            version = await readRuleSetVersion({ versionPath, rulesPath, fsImpl });
        } catch {
            return { available: false, reason: 'The rule-set version cannot be determined.' };
        }
        return { available: true, reason: '', ruleSetVersion: version.version, yaraVersion: version.yaraVersion, ruleCount: index.ruleCount };
    }

    // Available means: the binary, the compiled rules and the index are there. Re-read now and then while unavailable, so an
    // image that gains the scanner is noticed without a restart; an available scanner is not probed again.
    async function check({ force = false } = {}) {
        const at = now();
        if (!force && checked && (checked.available || at - checkedAt < recheckMs)) return checked;
        checked = await probe();
        checkedAt = at;
        return checked;
    }

    function runScanner(target) {
        return new Promise((resolve) => {
            const args = ['scan', '-C', '-o', 'ndjson', '--print-namespace', '--print-meta', '--print-tags',
                '--timeout', String(Math.max(1, Math.floor(timeoutSeconds))), rulesPath, target];
            let child;
            try {
                child = spawnImpl(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], env: {}, cwd: '/', windowsHide: true });
            } catch (error) {
                resolve({ ok: false, reason: 'spawn_failed', detail: String(error?.code || error?.message || error).slice(0, 200) });
                return;
            }
            const out = [];
            const err = [];
            let outBytes = 0;
            let errBytes = 0;
            let failure = null;
            let settled = false;
            const finish = (value) => {
                if (settled) return;
                settled = true;
                clearTimer(timer);
                resolve(value);
            };
            const kill = (reason) => {
                if (!failure) failure = reason;
                try { child.kill('SIGKILL'); } catch { /* already gone */ }
            };
            const timer = setTimer(() => kill('timeout'), timeoutSeconds * 1000 + killGraceMs);
            timer?.unref?.();
            child.stdout.on('data', (chunk) => {
                outBytes += chunk.length;
                if (outBytes > MAX_OUTPUT_BYTES) { kill('output_too_large'); return; }
                out.push(chunk);
            });
            child.stderr.on('data', (chunk) => {
                if (errBytes >= MAX_STDERR_BYTES) return;
                errBytes += chunk.length;
                err.push(chunk);
            });
            child.once('error', (error) => finish({ ok: false, reason: 'spawn_failed', detail: String(error?.code || error?.message || error).slice(0, 200) }));
            // A killed scanner is a failure as soon as it has exited, even when a grandchild still holds its pipes open.
            child.once('exit', () => {
                if (failure) finish({ ok: false, reason: failure, detail: failure === 'timeout' ? `no result after ${timeoutSeconds} s` : 'output cap exceeded' });
            });
            child.once('close', (code, signal) => {
                const stdout = Buffer.concat(out).toString('utf8');
                const stderr = Buffer.concat(err).toString('utf8');
                if (failure) { finish({ ok: false, reason: failure, detail: failure === 'timeout' ? `no result after ${timeoutSeconds} s` : 'output cap exceeded' }); return; }
                if (signal) { finish({ ok: false, reason: 'killed', detail: `signal ${signal}` }); return; }
                const text = stderrFailure(stderr);
                if (text) {
                    finish({ ok: false, reason: /timeout|timed out/i.test(text) ? 'timeout' : 'scanner_error', detail: text });
                    return;
                }
                if (code !== 0) { finish({ ok: false, reason: 'scanner_exit', detail: `exit ${code}` }); return; }
                finish({ ok: true, stdout });
            });
        });
    }

    // Scans one file. `ok: true` means the scanner ran to the end on a regular file and said what it found.
    async function scanFile(target) {
        const state = await check();
        if (!state.available) return { ok: false, reason: 'unavailable', detail: state.reason };
        if (typeof target !== 'string' || !target.startsWith('/')) return { ok: false, reason: 'bad_target', detail: 'The target must be an absolute path.' };
        try {
            const stat = await fsImpl.lstat(target);
            if (!stat.isFile()) return { ok: false, reason: 'not_a_file', detail: 'The target is not a regular file.' };
        } catch {
            return { ok: false, reason: 'missing_target', detail: 'The target does not exist.' };
        }
        const started = now();
        const run = await runScanner(target);
        if (!run.ok) return run;
        let matches;
        try { matches = parseScanOutput(run.stdout); } catch (error) { return { ok: false, reason: error.code || 'bad_output', detail: error.message }; }
        return { ok: true, matches: describeMatches(matches, index.map), ruleSetVersion: state.ruleSetVersion, durationMs: now() - started };
    }

    return { check, scanFile, ruleSetVersion: () => version?.version ?? null };
}
