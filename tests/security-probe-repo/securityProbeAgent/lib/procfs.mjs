import fs from 'node:fs';

const GONE_CODES = new Set(['ENOENT', 'ESRCH', 'ENOTDIR']);
const UNREADABLE_IO_CODES = new Set(['ENOENT', 'ESRCH', 'EACCES', 'EPERM', 'ENOTDIR']);

function isPidName(name) {
    return /^[1-9]\d*$/.test(name);
}

/**
 * Parse one `/proc/<pid>/stat` line.
 * Fields after `(comm)` are indexed from the LAST closing parenthesis so command names
 * containing spaces and parentheses (e.g. `node (worker 1)`) parse accurately.
 */
export function parseStatLine(text) {
    const source = String(text ?? '');
    const open = source.indexOf('(');
    const close = source.lastIndexOf(')');
    if (open < 1 || close < open) return null;

    const pid = Number(source.slice(0, open).trim());
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;

    const comm = source.slice(open + 1, close);
    const rest = source.slice(close + 1).trim();
    if (!rest) return null;

    const tokens = rest.split(/\s+/);
    // Token index 0 is field #3 (`state`), so field #N is at tokens[N - 3].
    if (tokens.length < 22) return null; // Needs at least through field #24 (rss).

    const field = (num) => tokens[num - 3];
    const intField = (num) => {
        const raw = field(num);
        if (raw === undefined || !/^-?\d+$/.test(raw)) return null;
        const val = Number(raw);
        return Number.isSafeInteger(val) ? val : null;
    };

    const state = field(3) || '';
    const ppid = intField(4);
    const pgrp = intField(5);
    const session = intField(6);
    const utime = intField(14);
    const stime = intField(15);
    const numThreads = intField(20);
    const startTime = intField(22);
    const rssPages = intField(24);
    const startStackRaw = field(28);
    const startStack = startStackRaw && /^\d+$/.test(startStackRaw) ? startStackRaw : null;

    if (
        ppid === null || pgrp === null || session === null
        || utime === null || stime === null || startTime === null || rssPages === null
    ) {
        return null;
    }

    return {
        pid,
        comm,
        state,
        ppid,
        pgrp,
        session,
        utime,
        stime,
        numThreads,
        startTime,
        start: startTime,
        rssPages,
        startStack,
    };
}

export function parseStatusFields(statusText) {
    const text = String(statusText || '');
    const threadsMatch = /^Threads:\s*(\d+)/m.exec(text);
    const vmRssMatch = /^VmRSS:\s*(\d+)\s*kB/m.exec(text);
    const uidMatch = /^Uid:\s*(\d+)/m.exec(text);
    const nspidMatch = /^NSpid:\s*(.+)$/m.exec(text);
    return {
        threads: threadsMatch ? Number(threadsMatch[1]) : null,
        vmRssKb: vmRssMatch ? Number(vmRssMatch[1]) : null,
        uid: uidMatch ? Number(uidMatch[1]) : null,
        nspid: nspidMatch ? nspidMatch[1].trim().split(/\s+/).filter((t) => /^\d+$/.test(t)).map(Number) : null,
    };
}

export function parseIoFields(ioText) {
    const text = String(ioText || '');
    const num = (key) => {
        const match = new RegExp(`^${key}:\\s*(\\d+)`, 'm').exec(text);
        return match ? Number(match[1]) : null;
    };
    const readBytes = num('read_bytes');
    const writeBytes = num('write_bytes');
    const rchar = num('rchar');
    const wchar = num('wchar');
    if (readBytes === null && writeBytes === null && rchar === null && wchar === null) {
        return null;
    }
    return {
        readable: true,
        readBytes: readBytes ?? 0,
        writeBytes: writeBytes ?? 0,
        rchar: rchar ?? 0,
        wchar: wchar ?? 0,
    };
}

/**
 * Sample `/proc/<pid>/{stat,status,io}` for a process.
 */
export function sampleProcess(pid, {
    fsApi = fs,
    procRoot = '/proc',
    clockTicksPerSec = 100,
    pageSize = 4096,
} = {}) {
    const numericPid = Number(pid);
    if (!Number.isSafeInteger(numericPid) || numericPid <= 0) {
        return { ok: false, gone: true, reason: 'invalid_pid' };
    }
    let statText;
    try {
        statText = String(fsApi.readFileSync(`${procRoot}/${numericPid}/stat`, 'utf8'));
    } catch (error) {
        if (GONE_CODES.has(error?.code)) {
            return { ok: false, gone: true, reason: error.code };
        }
        return { ok: false, gone: false, reason: error?.code || error?.message || 'stat_read_failed' };
    }
    const stat = parseStatLine(statText);
    if (!stat) {
        return { ok: false, gone: false, reason: 'stat_parse_failed' };
    }

    let status = { threads: stat.numThreads, vmRssKb: null, uid: null, nspid: null };
    try {
        const statusText = String(fsApi.readFileSync(`${procRoot}/${numericPid}/status`, 'utf8'));
        const parsed = parseStatusFields(statusText);
        status = {
            threads: parsed.threads ?? stat.numThreads,
            vmRssKb: parsed.vmRssKb,
            uid: parsed.uid,
            nspid: parsed.nspid,
        };
    } catch (error) {
        if (!GONE_CODES.has(error?.code)) {
            status.error = error?.code || 'status_unreadable';
        }
    }

    let io = { readable: false, readBytes: null, writeBytes: null };
    try {
        const ioText = String(fsApi.readFileSync(`${procRoot}/${numericPid}/io`, 'utf8'));
        const parsedIo = parseIoFields(ioText);
        if (parsedIo) io = parsedIo;
    } catch (error) {
        if (!UNREADABLE_IO_CODES.has(error?.code)) {
            io.error = error?.code || 'io_unreadable';
        }
    }

    const cpuTicks = stat.utime + stat.stime;
    return {
        ok: true,
        gone: false,
        pid: stat.pid,
        comm: stat.comm,
        state: stat.state,
        ppid: stat.ppid,
        pgrp: stat.pgrp,
        startTime: stat.startTime,
        cpuTicks,
        cpuSeconds: cpuTicks / clockTicksPerSec,
        utime: stat.utime,
        stime: stat.stime,
        rssPages: stat.rssPages,
        rssBytes: stat.rssPages * pageSize,
        threads: status.threads,
        status,
        io,
    };
}

function normalizeKnownHandles(knownHandles) {
    const out = new Map();
    if (!knownHandles) return out;
    const entries = knownHandles instanceof Map
        ? knownHandles.entries()
        : Array.isArray(knownHandles)
            ? knownHandles.map((item) => [item.pid, item])
            : Object.entries(knownHandles);
    for (const [key, value] of entries) {
        const pid = Number(value?.pid ?? key);
        const startTime = Number(value?.startTime ?? value?.start);
        if (Number.isSafeInteger(pid) && pid > 0 && Number.isFinite(startTime)) {
            out.set(pid, { pid, startTime, ...value });
        }
    }
    return out;
}

/**
 * Walk `/proc` to identify verified owned processes and detect PID/PGID reuse.
 * Never claims ownership of a PID or PGID whose start time or lineage indicates reuse.
 */
export function findVerifiedDescendants(rootPid, rootStartTime, {
    fsApi = fs,
    procRoot = '/proc',
    knownHandles = null,
    expectedPgrp = null,
} = {}) {
    const numericRoot = Number(rootPid);
    const handles = normalizeKnownHandles(knownHandles);
    if (Number.isSafeInteger(numericRoot) && numericRoot > 0 && Number.isFinite(Number(rootStartTime)) && !handles.has(numericRoot)) {
        handles.set(numericRoot, { pid: numericRoot, startTime: Number(rootStartTime), isRoot: true });
    }

    let entries = [];
    try {
        entries = fsApi.readdirSync(procRoot);
    } catch (error) {
        return {
            ok: false,
            reason: error?.code || error?.message || 'proc_unreadable',
            rootAlive: false,
            rootReused: false,
            ambiguousLineage: true,
            verifiedDescendants: [],
            reusedPids: [],
            pgrpMatches: [],
        };
    }

    const processes = new Map();
    for (const entry of entries) {
        if (!isPidName(entry)) continue;
        const pid = Number(entry);
        try {
            const raw = String(fsApi.readFileSync(`${procRoot}/${pid}/stat`, 'utf8'));
            const parsed = parseStatLine(raw);
            if (parsed) processes.set(pid, parsed);
        } catch {
            // Process disappeared or unreadable during scan.
        }
    }

    let ambiguousLineage = false;
    let rootReused = false;
    let rootAlive = false;
    const reusedPids = [];
    const verifiedMap = new Map();

    // 1. Verify root process and all known handles against observed start times.
    const rootProc = processes.get(numericRoot);
    if (rootProc) {
        if (rootStartTime !== null && rootStartTime !== undefined && rootProc.startTime !== Number(rootStartTime)) {
            rootReused = true;
            ambiguousLineage = true;
            reusedPids.push({ pid: numericRoot, expectedStartTime: Number(rootStartTime), observedStartTime: rootProc.startTime, reason: 'root_pid_reused' });
        } else {
            rootAlive = true;
            verifiedMap.set(numericRoot, { ...rootProc, verifiedBy: 'root' });
        }
    }

    for (const [pid, handle] of handles.entries()) {
        if (pid === numericRoot) continue;
        const proc = processes.get(pid);
        if (!proc) continue;
        if (proc.startTime !== handle.startTime) {
            ambiguousLineage = true;
            reusedPids.push({ pid, expectedStartTime: handle.startTime, observedStartTime: proc.startTime, reason: 'handle_pid_reused' });
        } else {
            verifiedMap.set(pid, { ...proc, verifiedBy: 'handle' });
        }
    }

    // 2. Walk verified parent-child edges ensuring monotonic child startTime >= parent startTime.
    let expanded = true;
    while (expanded) {
        expanded = false;
        for (const [pid, proc] of processes.entries()) {
            if (verifiedMap.has(pid)) continue;
            // Never adopt a reused PID!
            if (reusedPids.some((item) => item.pid === pid)) continue;
            const parent = verifiedMap.get(proc.ppid);
            if (!parent) continue;
            if (proc.startTime < parent.startTime) {
                ambiguousLineage = true;
                reusedPids.push({ pid, expectedMinStartTime: parent.startTime, observedStartTime: proc.startTime, reason: 'child_older_than_parent' });
                continue;
            }
            verifiedMap.set(pid, { ...proc, verifiedBy: 'lineage' });
            expanded = true;
        }
    }

    // 3. Check for PGID matches that lack verified lineage or handle match (e.g. reparented grandchild or PGID reuse).
    const targetPgrp = Number.isSafeInteger(Number(expectedPgrp)) && Number(expectedPgrp) > 0
        ? Number(expectedPgrp)
        : numericRoot;
    const pgrpMatches = [];
    for (const [pid, proc] of processes.entries()) {
        if (verifiedMap.has(pid)) continue;
        if (proc.pgrp !== targetPgrp) continue;
        pgrpMatches.push({
            pid: proc.pid,
            ppid: proc.ppid,
            pgrp: proc.pgrp,
            comm: proc.comm,
            startTime: proc.startTime,
        });
        ambiguousLineage = true;
        if (rootStartTime !== null && rootStartTime !== undefined && proc.startTime < Number(rootStartTime)) {
            reusedPids.push({
                pid: proc.pid,
                expectedMinStartTime: Number(rootStartTime),
                observedStartTime: proc.startTime,
                reason: 'pgid_reused_older_process',
            });
        }
    }

    const verifiedDescendants = Array.from(verifiedMap.values()).filter((proc) => proc.pid !== numericRoot);
    const allVerified = Array.from(verifiedMap.values());

    return {
        ok: true,
        rootAlive,
        rootReused,
        ambiguousLineage,
        verifiedRoot: verifiedMap.get(numericRoot) || null,
        verifiedDescendants,
        allVerified,
        reusedPids,
        pgrpMatches,
    };
}
