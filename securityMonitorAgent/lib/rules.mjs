// Fixed rules of the Security Monitor (plan 4.3). Pure functions: no I/O, no clock, no environment, no database.
// Input is a stream Program object exactly as published; everything else arrives in `ctx`.
// ctx = { mode, ownerKind, exceptions: Set<ruleId>, knownByName(name) -> learned rows for this agent, knownBad: Set<sha256>, r6Enabled }
// Hit = { rule, severity, title, facts }. Names and command lines are attacker-chosen text: a match raises a hit, and no
// rule treats a familiar name as proof of innocence.

import { programKey } from './baseline.mjs';

export const SEVERITY = Object.freeze({ HIGH: 'high', MEDIUM: 'medium', LOW: 'low' });

// Directories that count as temporary for R2.
export const TEMP_DIRECTORIES = Object.freeze(['/tmp', '/var/tmp', '/dev/shm']);

// R7(b): the executable of a program claiming one of these names must lie in one of these directories (or below the
// library directories, where distributions put service binaries such as /usr/lib/postgresql/16/bin/postgres).
export const SYSTEM_PROGRAM_NAMES = Object.freeze([
    'mysql', 'mysqld', 'mariadbd', 'postgres', 'redis-server', 'sshd', 'ssh', 'nginx', 'apache2', 'httpd',
    'node', 'nodejs', 'sh', 'bash', 'dash', 'zsh', 'python', 'python3', 'perl', 'php',
    'podman', 'docker', 'dockerd', 'containerd', 'cron', 'crond', 'systemd', 'init', 'rsyslogd', 'sudo', 'su',
]);
const PYTHON_VERSIONED = /^python\d+(\.\d+)*$/;
export const SYSTEM_DIRECTORIES = Object.freeze([
    '/usr/bin', '/usr/sbin', '/bin', '/sbin', '/usr/local/bin', '/usr/local/sbin', '/usr/lib', '/usr/libexec',
]);

// R3 names (matched case-insensitively against the base name; `xmrig*` and `cpuminer*` also match as prefixes).
export const MINER_NAMES = Object.freeze([
    'xmrig', 'xmr-stak', 'xmr-stak-cpu', 'xmr-stak-rx', 'minerd', 'cpuminer', 'cpuminer-multi', 'ccminer', 'cgminer', 'bfgminer',
    'ethminer', 'nbminer', 'phoenixminer', 'lolminer', 'teamredminer', 'nanominer', 'srbminer', 'srbminer-multi',
    'kdevtmpfsi', 'kinsing', 'kthreaddi',
]);
const MINER_PREFIXES = Object.freeze(['xmrig', 'cpuminer']);
// R3 schemes: the subset of the stream's fixed scheme list (commandLine.mjs KNOWN_URI_SCHEMES) that is used for mining pools.
export const MINING_SCHEMES = Object.freeze(['stratum', 'stratum+tcp', 'stratum+ssl', 'stratum+tls', 'stratum1+tcp', 'stratum2+tcp', 'daemon+tcp']);

// The rules that judge the command a program was given and not its files: the same program can run a harmless command and a
// harmful one, so their findings follow the command (lib/store.mjs upsertFinding `byCommand`).
export const COMMAND_RULES = Object.freeze(['R3', 'R4', 'R10']);

const R6_WINDOW_MS = 300000;
const R6_THRESHOLD_SECONDS = 240;
const ARGUMENT_REWRITE_LIMIT = 10;

function hit(rule, severity, title, facts) {
    return { rule, severity, title, facts };
}

function enabled(ctx, rule) {
    const exceptions = ctx?.exceptions;
    return !(exceptions && typeof exceptions.has === 'function' && exceptions.has(rule));
}

function relaxed(ctx) {
    return ctx?.mode === 'relaxed';
}

function textOf(value) {
    return typeof value === 'string' ? value : '';
}

function normalizePath(path) {
    const parts = [];
    for (const part of path.split('/')) {
        if (part === '' || part === '.') continue;
        if (part === '..') parts.pop(); else parts.push(part);
    }
    return `/${parts.join('/')}`;
}

function baseName(path) {
    const text = textOf(path);
    const cut = text.replace(/\/+$/, '');
    return cut.slice(cut.lastIndexOf('/') + 1);
}

// True when `path` (an absolute, published path) is `directory` or lies below it.
function isUnder(path, directory) {
    return path === directory || path.startsWith(`${directory}/`);
}

// A withheld or missing path (`path: null`) never satisfies a path test.
function publishedPath(file) {
    const path = file?.path;
    if (typeof path !== 'string' || !path.startsWith('/')) return null;
    return normalizePath(path);
}

function sha256Of(file) {
    const fingerprint = file?.fingerprint;
    const value = typeof fingerprint === 'string' ? fingerprint : fingerprint?.sha256;
    return typeof value === 'string' && value !== '' ? value : null;
}

// Names the program claims: the base name of the first word of its command line and of its executable.
function claimedNames(program) {
    const names = new Set();
    const add = (value) => {
        const name = textOf(value);
        if (name !== '' && name !== '***') names.add(name);
    };
    add(baseName(textOf(program?.cmd?.text).split(' ')[0]));
    add(baseName(publishedPath(program?.exe) || ''));
    return [...names];
}

function systemName(name) {
    const normal = name.replace(/^-/, '').toLowerCase();
    return SYSTEM_PROGRAM_NAMES.includes(normal) || PYTHON_VERSIONED.test(normal);
}

function inSystemDirectory(path) {
    return SYSTEM_DIRECTORIES.some((directory) => isUnder(path, directory));
}

function minerName(name) {
    const normal = name.replace(/^-/, '').toLowerCase();
    return MINER_NAMES.includes(normal) || MINER_PREFIXES.some((prefix) => normal.startsWith(prefix));
}

function whereFacts(file) {
    return { path: publishedPath(file), location: file?.location ?? null, dirWorldWritable: file?.dirWorldWritable === true };
}

function fileInUnsafeDirectory(file) {
    if (!file) return false;
    if (file.dirWorldWritable === true || file.location === 'temp') return true;
    const path = publishedPath(file);
    return path !== null && TEMP_DIRECTORIES.some((directory) => isUnder(path, directory));
}

function ruleR1(program) {
    if (program?.exe?.deleted !== true) return [];
    return [hit('R1', SEVERITY.HIGH, 'Running program was deleted from disk', { name: program.name ?? null, path: publishedPath(program.exe) })];
}

function ruleR2(program, ctx) {
    if (fileInUnsafeDirectory(program?.exe)) {
        return [hit('R2', SEVERITY.HIGH, 'Program runs from a world-writable or temporary directory', { which: 'exe', ...whereFacts(program.exe) })];
    }
    const script = program?.script;
    if (script?.status === 'found' && fileInUnsafeDirectory(script)) {
        return [hit('R2', relaxed(ctx) ? SEVERITY.LOW : SEVERITY.MEDIUM, 'Script runs from a world-writable or temporary directory', { which: 'script', ...whereFacts(script) })];
    }
    return [];
}

function ruleR3(program) {
    const names = new Set();
    for (const name of [program?.name, baseName(publishedPath(program?.exe) || ''), baseName(textOf(program?.cmd?.text).split(' ')[0])]) {
        if (typeof name === 'string' && name !== '' && name !== '***' && minerName(name)) names.add(name);
    }
    const schemes = (Array.isArray(program?.signals?.uriSchemes) ? program.signals.uriSchemes : []).filter((scheme) => MINING_SCHEMES.includes(scheme));
    if (names.size === 0 && schemes.length === 0) return [];
    return [hit('R3', SEVERITY.HIGH, 'Known miner or malware name, or a mining address', { names: [...names].sort(), uriSchemes: [...schemes].sort() })];
}

function ruleR4(program) {
    const signals = program?.signals;
    if (!signals || signals.pipeToShell !== true || (signals.downloadTool !== true && signals.base64Decode !== true)) return [];
    return [hit('R4', SEVERITY.MEDIUM, 'Download or decode piped into a shell', { downloadTool: signals.downloadTool === true, base64Decode: signals.base64Decode === true, pipeToShell: true })];
}

// A distribution may install the same binary at two system paths. The learned path,
// executable digest and script-free identity must all come from the same observation.
function identicalSystemBinary(program, name, path, known, ctx) {
    const { exe, script, owner } = program;
    if (owner?.kind !== 'agent' || !owner.agent || exe.location !== 'agent-root' || exe.dirWorldWritable !== false
        || exe.deleted !== false || exe.memory || exe.pathWithheld || exe.path !== path
        || !inSystemDirectory(path) || baseName(path) !== name) return false;
    if (script?.status !== 'none' || script.path || script.pathWithheld || script.fingerprint) return false;
    const hash = exe.fingerprint?.sha256;
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash) || exe.fingerprint.unavailable != null
        || ctx.knownBad?.has?.(hash) !== false) return false;
    const key = programKey(program);
    return known.some((entry) => entry.agent === owner.agent && entry.name === name && entry.key === key
        && entry.exeSha256 === hash && !entry.exeUnavailable && !entry.scriptPath && !entry.scriptSha256 && !entry.scriptUnavailable
        && normalizePath(entry.exePath) === entry.exePath && inSystemDirectory(entry.exePath) && baseName(entry.exePath) === name);
}

// (b) needs the executable path; (a), path part, needs the agent's known programs.
function ruleR7(program, ctx) {
    const names = claimedNames(program);
    const exePath = publishedPath(program?.exe);
    const reasons = [];
    const claimed = new Set();
    const comparisons = [];
    // Inference from the masking rule (Phase 0 results 5.2): an absolute path made of plain letters, digits and `. _ + , ~ -`
    // is always published, so every executable in a system directory with a system name is published. A withheld path
    // (`path: null, pathWithheld: true`) therefore cannot lie in one of them, and a claimed system name fires (b).
    const withheld = exePath === null && program?.exe?.pathWithheld === true;
    if (exePath !== null || withheld) {
        for (const name of names) {
            if (systemName(name) && (withheld || !inSystemDirectory(exePath))) {
                reasons.push('system-name-outside-system-directory');
                claimed.add(name);
            }
        }
        if (typeof ctx?.knownByName === 'function' && exePath !== null) {
            for (const name of names) {
                const known = ctx.knownByName(name);
                const withPath = Array.isArray(known)
                    ? known.filter((entry) => typeof entry?.exePath === 'string' && entry.exePath.startsWith('/'))
                    : [];
                if (withPath.length > 0 && !withPath.some((entry) => entry.exePath === exePath)
                    && !identicalSystemBinary(program, name, exePath, withPath, ctx)) {
                    reasons.push('known-name-other-path');
                    claimed.add(name);
                    comparisons.push({ name, knownPath: withPath[0].exePath });
                }
            }
        }
    }
    if (claimed.size === 0) return [];
    return [hit('R7', SEVERITY.HIGH, 'Program claims the name of a system or known program', { names: [...claimed].sort(), reasons: [...new Set(reasons)].sort(), path: exePath, ...(comparisons.length ? { comparisons } : {}) })];
}

function ruleR10(program, ctx) {
    const signals = program?.signals;
    if (!signals || (signals.devTcpRedirect !== true && signals.execListener !== true)) return [];
    return [hit('R10', relaxed(ctx) ? SEVERITY.MEDIUM : SEVERITY.HIGH, 'Remote shell pattern', { devTcpRedirect: signals.devTcpRedirect === true, execListener: signals.execListener === true })];
}

function ruleMemory(program) {
    if (program?.exe?.memory !== true) return [];
    return [hit('memory-executable', SEVERITY.HIGH, 'Program runs from a memory file', { name: program.name ?? null })];
}

function ruleOverLimit(program) {
    if (program?.signals?.overLimit !== true) return [];
    return [hit('cmdline-over-limit', SEVERITY.MEDIUM, 'Command line is longer than the monitor reads', { rawLength: program?.cmd?.rawLength ?? null })];
}

const RECORD_RULES = [
    ['R1', ruleR1], ['R2', ruleR2], ['R3', ruleR3], ['R4', ruleR4], ['R7', ruleR7], ['R10', ruleR10],
    ['memory-executable', ruleMemory], ['cmdline-over-limit', ruleOverLimit],
];

export function evaluateRecordRules(program, ctx) {
    const hits = [];
    if (!program || typeof program !== 'object') return hits;
    for (const [rule, evaluate] of RECORD_RULES) {
        if (enabled(ctx, rule)) hits.push(...evaluate(program, ctx));
    }
    return hits;
}

// R9 (either file) and R7(a) fingerprint part (executable): a known program of a claimed name whose known fingerprints
// do not include this one. Entries without a fingerprint are ignored.
export function evaluateFingerprintRules(program, which, sha256, ctx) {
    const hits = [];
    if (typeof sha256 !== 'string' || sha256 === '' || (which !== 'exe' && which !== 'script')) return hits;
    if (enabled(ctx, 'R9') && ctx?.knownBad && typeof ctx.knownBad.has === 'function' && ctx.knownBad.has(sha256)) {
        hits.push(hit('R9', SEVERITY.HIGH, 'Fingerprint is on the known-bad list', { which, sha256 }));
    }
    if (which === 'exe' && enabled(ctx, 'R7') && typeof ctx?.knownByName === 'function') {
        const claimed = [];
        const comparisons = [];
        for (const name of claimedNames(program)) {
            const withFingerprint = (ctx.knownByName(name) || []).filter((entry) => typeof entry?.exeSha256 === 'string' && entry.exeSha256 !== '');
            if (withFingerprint.length > 0 && !withFingerprint.some((entry) => entry.exeSha256 === sha256)) {
                claimed.push(name);
                comparisons.push({ name, knownSha256: withFingerprint[0].exeSha256 });
            }
        }
        if (claimed.length > 0) {
            hits.push(hit('R7', SEVERITY.HIGH, 'Program claims the name of a system or known program', { names: claimed.sort(), reasons: ['known-name-other-fingerprint'], sha256, comparisons }));
        }
    }
    return hits;
}

// A `changed` stream record: `{ what: 'executable' | 'arguments', count, program }`. `count` is the running number of
// argument rewrites of that program. Medium in every mode when it is above 10. An executable change is the baseline's business.
export function evaluateChangedRules(changedRecord, ctx) {
    if (!changedRecord || changedRecord.what !== 'arguments' || !enabled(ctx, 'arguments-rewritten')) return [];
    const count = Number(changedRecord.count);
    if (!Number.isFinite(count) || count <= ARGUMENT_REWRITE_LIMIT) return [];
    return [hit('arguments-rewritten', SEVERITY.MEDIUM, 'Program keeps rewriting its own arguments', { count })];
}

// R8: a YARA match on the executable or the script, High, whichever rule matched (the image's test marker rule included).
// `scan` is the scanner's result for one file: { which, sha256, matches: [{ namespace, rule, tags, author, license,
// ruleLicense, set }] }. One hit per scan with a capped list of rules, since a finding is per program. Each rule's author and
// licence travel in the facts so that a finding can credit them (the Detection Rule License asks for it).
const R8_RULES_SHOWN = 20;
export function evaluateScanRules(scan, ctx) {
    if (!enabled(ctx, 'R8') || !scan || typeof scan !== 'object') return [];
    const matches = (Array.isArray(scan.matches) ? scan.matches : []).filter((match) => match && typeof match.rule === 'string' && match.rule !== '');
    if (matches.length === 0) return [];
    const rulesShown = matches.slice(0, R8_RULES_SHOWN).map((match) => ({
        namespace: textOf(match.namespace) || null,
        rule: match.rule.slice(0, 200),
        author: textOf(match.author) || null,
        license: textOf(match.license) || null,
        ruleLicense: textOf(match.ruleLicense) || null,
        set: textOf(match.set) || null,
    }));
    return [hit('R8', SEVERITY.HIGH, 'YARA rule matched the program file', {
        which: scan.which === 'script' ? 'script' : 'exe',
        sha256: typeof scan.sha256 === 'string' ? scan.sha256 : null,
        matchCount: matches.length,
        rules: rulesShown,
    })];
}

// R6 as a hit, for a processor that found `busy(id)` true for a program outside the normal list.
export function evaluateCpuRule(program, ctx, facts = {}) {
    if (ctx?.r6Enabled === false || !enabled(ctx, 'R6')) return [];
    return [hit('R6', SEVERITY.HIGH, 'Sustained high CPU use', { name: program?.name ?? null, ...facts })];
}

function idKey(id) {
    if (Array.isArray(id)) return `${id[0]}:${id[1]}`;
    if (id && typeof id === 'object') return `${id.pid}:${id.start}`;
    return String(id);
}

// R6 over cumulative CPU seconds. Key is pid and start time: CPU time is cumulative over an exec, so the generation is
// ignored. The first sample of a program only establishes its base. The CPU used inside the window is read from a line
// between the samples around the window start, so a program idle for part of the window does not reach the threshold.
export function createCpuWindow({ windowMs = R6_WINDOW_MS, thresholdSeconds = R6_THRESHOLD_SECONDS } = {}) {
    const series = new Map();
    let latest = 0;
    let undo = null;
    let oldLatest = 0;
    function remember(key) {
        // Points are immutable. Pruning, resets and additions mutate only the list.
        if (undo && !undo.has(key)) undo.set(key, series.get(key)?.slice() ?? null);
    }

    function prune(points) {
        const edge = points[points.length - 1].at - windowMs;
        let keep = 0;
        while (keep + 1 < points.length && points[keep + 1].at <= edge) keep += 1;
        if (keep > 0) points.splice(0, keep);
    }

    return {
        beginTransaction() { undo = new Map(); oldLatest = latest; },
        commitTransaction() { undo = null; },
        rollbackTransaction() {
            for (const [key, points] of undo || []) {
                if (points === null) series.delete(key); else series.set(key, points);
            }
            latest = oldLatest;
            undo = null;
        },
        add(samples, at) {
            if (!Array.isArray(samples) || !Number.isFinite(at)) return;
            latest = Math.max(latest, at);
            for (const sample of samples) {
                if (!Array.isArray(sample)) continue;
                const cpu = Number(sample[3]);
                if (!Number.isFinite(cpu)) continue;
                const key = idKey(sample);
                remember(key);
                let points = series.get(key);
                if (!points) {
                    points = [];
                    series.set(key, points);
                }
                const last = points[points.length - 1];
                if (last && (at <= last.at || cpu < last.cpu)) {
                    if (at <= last.at) continue;
                    points.length = 0;
                }
                points.push({ at, cpu });
                prune(points);
            }
            for (const [key, points] of series) {
                if (latest - points[points.length - 1].at > windowMs) { remember(key); series.delete(key); }
            }
        },
        busy(id) {
            const points = series.get(idKey(id));
            if (!points || points.length < 2) return false;
            const end = points[points.length - 1];
            const start = end.at - windowMs;
            let used;
            if (points[0].at >= start) {
                used = end.cpu - points[0].cpu;
            } else {
                const before = points[0];
                const after = points[1];
                const share = (start - before.at) / (after.at - before.at);
                used = end.cpu - (before.cpu + (after.cpu - before.cpu) * share);
            }
            return used >= thresholdSeconds;
        },
        forget(id) {
            remember(idKey(id));
            series.delete(idKey(id));
        },
    };
}
