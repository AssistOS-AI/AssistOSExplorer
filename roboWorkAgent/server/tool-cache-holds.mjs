import fs from 'node:fs/promises';
import path from 'node:path';

// Which tool-cache generations running processes may still use, read from /proc. Terminals are separate processes that the
// service does not track, so the kernel's view is the only complete one. The environment of a robot process can hold secrets:
// its text is only matched against cache paths and never kept, returned or logged.
//
// Rules, by default counting:
//  - Every process holds the exact generations it names or mounts.
//  - A process in another mount namespace than the service ("foreign": a terminal, a run, a container) that is not a wrapper and can
//    see the cache beyond exact generations, or has a foreign ancestor that can, may load even a previously superseded version
//    by a saved path. A process can replace its command line and clear its environment, so it holds every generation.
//  - A process in the service's namespace that names the view counts from its own start.
//  - Wrappers (below) do not count: whatever they start is examined as its own process.

const EXACT = /(shell-generations|[a-z0-9-]+\/generations)\/([0-9a-f]{64})(?![0-9a-f])/gu;
const GONE = new Set(['ENOENT', 'ESRCH']);
const REFUSED = new Set(['EACCES', 'EPERM']);
// Linux reports process start times in ticks of 1/100 s on every architecture RoboWork supports, counted from boot like the uptime.
const TICKS_PER_SECOND = 100;
// Start times and the pass's reading of the uptime are the same monotonic clock, so only rounding needs a margin: a tick is 10 ms.
const START_MARGIN_MS = 1000;
// A terminal's wrapper processes carry the view for as long as the terminal is open; what they start resolves the view then and is
// examined as its own process, so they never decide which versions a terminal may use. They are recognised by their executable.
const BUBBLEWRAP = new Set(['bwrap', 'robowork-bwrap']);
const LAUNCHER_SCRIPT = '/scripts/robot-shell.mjs';
// Terminals are character devices of these majors: 4 (tty), 5 (tty and console), 136 to 143 (unix98 pty slaves).
const TERMINAL_MAJORS = new Set([4, 5, 136, 137, 138, 139, 140, 141, 142, 143]);
const GENERATION_PATH = /^(?:shell-generations\/[0-9a-f]{64}|[a-z0-9-]+\/generations\/[0-9a-f]{64})(?:\/|$)/u;
const MAX_LISTINGS = 20;
// A process that refuses to be read is usually starting or exiting (an exiting process refuses environ, crun refuses everything while
// it starts a container), and that lasts milliseconds. It is looked at again a few times before the pass gives up.
const READ_ATTEMPTS = 5;
const READ_RETRY_MS = 200;

const escape = value => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

function exactGenerations(text) {
    return [...text.matchAll(EXACT)].map(([, bundle, generation]) => `${bundle.replace(/\/generations$/u, '')}/${generation}`);
}

// The text of one /proc entry: null when the process is gone, undefined when the kernel refuses it.
async function read(operation) {
    try { return await operation(); } catch (error) {
        if (GONE.has(error?.code)) return null;
        if (REFUSED.has(error?.code)) return undefined;
        throw error;
    }
}

// The kernel refuses to show a few entries of a process that is exiting (mountinfo of a zombie is EINVAL).
const INVALID = 'EINVAL';
const EXITED_STATES = new Set(['Z', 'X']);

const within = (directory, target) => directory === '/' || target === directory || target.startsWith(directory + '/');

// Mount points and roots write space, tab, newline and backslash as octal escapes.
function parseMounts(text) {
    return text.split('\n').filter(Boolean).map(line => {
        const fields = line.split(' ');
        const [root, point] = [fields[3] || '', fields[4] || ''].map(value => value.replace(/\\([0-7]{3})/gu, (_, octal) => String.fromCharCode(parseInt(octal, 8))));
        return { device: fields[2], root, point };
    });
}

// The mount a path is served from: the deepest mount point above it, and the last one mounted there.
function mountOf(mounts, target) {
    let found = null;
    for (const mount of mounts) if (within(mount.point, target) && (!found || mount.point.length >= found.point.length)) found = mount;
    return found;
}

// Where the cache lies on its filesystem, which is the same for every mount namespace.
function locate(mounts, root) {
    const mount = mountOf(mounts, root);
    if (!mount?.device) throw new Error('the tool cache has no mount');
    return { device: mount.device, directory: path.join(mount.root, path.relative(mount.point, root)) };
}

// Whether a process with these mounts can reach the cache as a whole: some mount shows it or a parent of it, and no other mount
// covers it there (the workspace is shown to robots with `.data` covered). Mounts of single generations are exact holds.
function reachesCache(mounts, cache) {
    return mounts.some(mount => {
        if (mount.device !== cache.device || !within(mount.root, cache.directory)) return false;
        return mountOf(mounts, path.join(mount.point, path.relative(mount.root, cache.directory))) === mount;
    });
}

// The fields of /proc/<pid>/stat after the command name, which may itself contain spaces and parentheses, so they are counted from
// the last parenthesis: state at 0, parent at 1, num_threads at 17, start time in ticks at 19. null when the process is gone,
// undefined when the kernel refuses it.
async function statFields(directory) {
    const stat = await read(() => fs.readFile(path.join(directory, 'stat'), 'utf8'));
    return stat ? stat.slice(stat.lastIndexOf(')') + 2).split(' ') : stat;
}

const startOf = fields => Number(fields[19]) * 1000 / TICKS_PER_SECOND - START_MARGIN_MS;

// Whether a process whose entry the kernel rejected is certainly gone. A zombie with its threads reaped is; a process whose main
// thread ended while other threads run also shows state Z but is alive, so it is not. Anything unclear keeps the pass skipped.
async function hasExited(directory) {
    const fields = await statFields(directory);
    if (!fields) return fields === null;
    const threads = Number(fields[17]);
    return EXITED_STATES.has(fields[0]) && Number.isInteger(threads) && threads <= 1;
}

const basename = target => (typeof target === 'string' ? path.posix.basename(target) : null);

// The managed Bash prompt opens its own fdinfo/0. PS0 advances its offset before the command
// starts, even for a subshell. Read kernel metadata only. The link's PID is local to the sandbox.
async function atManagedPrompt(directory) {
    try {
        const fds = path.join(directory, 'fd');
        const stat = await fs.stat(path.join(fds, '0'));
        if (!stat.isCharacterDevice() || !TERMINAL_MAJORS.has((Number(stat.rdev) >> 8) & 0xfff)) return false;
        // A command substitution can inherit a prompt descriptor. Only the shell that
        // opened it can be idle. Its private /proc uses the innermost namespace PID.
        const status = await fs.readFile(path.join(directory, 'status'), 'utf8');
        const localPid = status.match(/^NSpid:[ \t]+([\d \t]+)$/mu)?.[1].trim().split(/\s+/u).at(-1);
        if (!localPid) return false;
        for (const fd of await fs.readdir(fds)) {
            if (Number(fd) < 10) continue;
            if (await fs.readlink(path.join(fds, fd)) !== `/proc/${localPid}/fdinfo/0`) continue;
            const metadata = await fs.readFile(path.join(directory, 'fdinfo', fd), 'utf8');
            if (/^pos:\s+0$/mu.test(metadata)) return true;
        }
        return false;
    } catch { return false; }
}

// Whether this is one of the known processes that carry a terminal's view without loading files from it. They are recognised by
// their executable, never by their command name, which a robot's program can set; a refused or missing executable is none of them.
// Only a managed interactive Bash at its prompt qualifies. A tty and options alone also
// describe a shell executing a sourced script, even one waiting in a builtin with no child.
async function isWrapper({ exe, cmdline, environ, foreign, directory }) {
    const program = basename(exe);
    if (!program) return false;
    if (BUBBLEWRAP.has(program)) return true;
    if (program === 'podman') return !foreign;
    const argv = cmdline.split('\0');
    if (program === 'node') return Boolean(argv[1]?.endsWith(LAUNCHER_SCRIPT)) && argv[2] === '--inner';
    if (program !== 'bash' || !environ?.split('\0').includes('ROBOWORK_MANAGED_PROMPT=1')) return false;
    if (argv[1] !== '--login' || argv[2] !== '-i' || argv.slice(3).some(Boolean)) return false;
    return atManagedPrompt(directory);
}

// Whether these mounts show any part of the cache beyond exact generations: the cache as a whole, or a mount whose root lies in the
// cache on its device and is not inside one exact generation (one bundle, or all shell generations). Exact mounts are holds only.
function seesCache(mounts, cache) {
    if (reachesCache(mounts, cache)) return true;
    return mounts.some(mount => mount.device === cache.device && mount.root !== cache.directory && within(cache.directory, mount.root)
        && !GENERATION_PATH.test(path.relative(cache.directory, mount.root)));
}

// Resolves with { generations, holders, viewUsers, oldestViewUser }: the `<bundle>/<generation>` keys that processes name or mount,
// the process ids behind each, and the start (milliseconds of uptime, with a margin for rounding) of every process that may load
// whatever was selected when it started, with the pid (oldestViewUser is the earliest, Infinity without one). Throws when a
// process that matters cannot be read after a few tries; the error carries its `pid`. `pause` waits between tries. The entries of
// one process are read one after another: they wait for the same kernel lock, and a stuck read holds a thread.
export async function readToolCacheHolds({ root: rawRoot, procRoot = '/proc', pause = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
    const root = path.resolve(rawRoot);
    const view = new RegExp(`${escape(root)}/(?:shell-selections/|shell(?:-(?!generations/|selections/)[a-z-]+)?/)`, 'u');
    const cache = locate(parseMounts(await fs.readFile(path.join(procRoot, 'self', 'mountinfo'), 'utf8')), root);
    const ownNamespace = await read(() => fs.readlink(path.join(procRoot, 'self', 'ns', 'mnt')));
    const holders = new Map();
    const viewUsers = [];
    const records = new Map();
    const hold = (key, pid) => (holders.get(key) || holders.set(key, new Set()).get(key)).add(pid);

    // Records one process and what it holds, and returns null; or returns the error to report when it cannot be read now.
    const examine = async (name, directory) => {
        const pid = Number(name);
        const text = entry => read(() => fs.readFile(path.join(directory, entry), 'utf8'));
        const link = entry => read(() => fs.readlink(path.join(directory, entry)));
        let cmdline, mountinfo, environ, maps, exe, cwd, namespace, stat;
        try {
            cmdline = await text('cmdline'); mountinfo = await text('mountinfo'); environ = await text('environ'); maps = await text('maps');
            exe = await link('exe'); cwd = await link('cwd'); namespace = await link('ns/mnt'); stat = await statFields(directory);
        } catch (error) {
            // The kernel answers EINVAL for a process that is exiting and is not yet a zombie; it is tried again like a refusal.
            if (error?.code === INVALID) return error;
            throw Object.assign(error, { pid });
        }
        if (cmdline === undefined || mountinfo === undefined || stat === undefined) return new Error('a process cannot be read');
        const mounts = parseMounts(mountinfo || '');
        // A namespace that cannot be read, for a process that still exists, is taken as another one.
        const foreign = typeof namespace !== 'string' || namespace !== ownNamespace;
        // The kernel refuses these for another user's process, for a process in a user namespace the service does not own, for
        // pasta, which makes itself undumpable, and briefly for a process that is exiting or that is crun starting a container.
        // A foreign process is counted by its mounts anyway; one in the service's namespace is read again and then skips the pass.
        if (!foreign && [environ, maps, exe, cwd].includes(undefined) && reachesCache(mounts, cache)) return new Error('a process cannot be read');
        const mounted = exactGenerations(mounts.map(mount => mount.root).join('\n'));
        const named = [cmdline, environ, maps, exe, cwd].filter(Boolean).join('\n');
        for (const key of [...mounted, ...exactGenerations(named)]) hold(key, pid);
        if (stat === null) return null;
        const record = { pid, directory, ppid: Number(stat[1]), started: startOf(stat), foreign, sees: seesCache(mounts, cache), counts: false };
        records.set(pid, record);
        if (await isWrapper({ exe, cmdline: cmdline || '', environ, foreign, directory })) return null;
        if (foreign) record.counts = true;
        // With an exact shell generation mounted over the view, the view means that generation.
        else if (view.test(named) && !mounted.some(key => key.startsWith('shell-generations/'))) viewUsers.push({ pid, started: record.started });
        return null;
    };

    const inspect = async (name) => {
        const directory = path.join(procRoot, name);
        for (let attempt = 1; ; attempt += 1) {
            const failure = await examine(name, directory);
            if (!failure || await hasExited(directory)) return;
            if (attempt >= READ_ATTEMPTS) throw Object.assign(failure, { pid: Number(name) });
            await pause(READ_RETRY_MS);
        }
    };

    // The parent of a process, read again when it is missing or younger than its child (an id that was reused), at most as often as
    // a refusal. undefined is the real end of the chain (parent id 0); null says the process being read again is gone or is not the one
    // that was recorded (its id was reused), so what its parent was is unknown.
    const parentOf = async (child) => {
        for (let attempt = 1; child.ppid !== 0; attempt += 1) {
            const parent = records.get(child.ppid);
            if (parent && parent.started <= child.started) return parent;
            if (attempt >= READ_ATTEMPTS) throw Object.assign(new Error('the parent of a process cannot be determined'), { pid: child.pid });
            await pause(READ_RETRY_MS);
            const fields = await statFields(child.directory);
            if (!fields) { if (fields === null) return null; throw Object.assign(new Error('a process cannot be read'), { pid: child.pid }); }
            if (startOf(fields) !== child.started) return null;
            child.ppid = Number(fields[1]);
            if (child.ppid !== 0 && !records.has(child.ppid)) await inspect(String(child.ppid));
        }
        return undefined;
    };

    // The earliest start on the chain of foreign ancestors, the process itself included, and whether one of them sees the cache.
    // Even the original process can fork after the last listing and exit during a parent retry. A missing or replaced record
    // leaves that worker unresolved, so the next pass, where the sandbox has adopted it, decides.
    const chainOf = async (record) => {
        const seen = new Set([record.pid]);
        let started = record.started, ancestorSees = false;
        for (let current = record; ;) {
            const parent = await parentOf(current);
            if (parent === null) throw Object.assign(new Error('the parent of a process cannot be determined'), { pid: record.pid });
            if (!parent || !parent.foreign) return { started, ancestorSees };
            if (seen.has(parent.pid)) throw Object.assign(new Error('the parent chain of a process is a cycle'), { pid: record.pid });
            seen.add(parent.pid);
            started = Math.min(started, parent.started);
            ancestorSees ||= parent.sees;
            current = parent;
        }
    };

    // A process can start a child and exit between the listing and its turn, so /proc is listed until nothing new appears.
    const seen = new Set();
    for (let listing = 0; ; listing += 1) {
        const pids = (await fs.readdir(procRoot)).filter(name => /^[0-9]+$/u.test(name) && !seen.has(name));
        if (!pids.length) break;
        if (listing >= MAX_LISTINGS) throw new Error('processes keep changing');
        for (const pid of pids) { seen.add(pid); await inspect(pid); }
    }
    for (const record of [...records.values()].filter(({ counts }) => counts)) {
        const { started, ancestorSees } = await chainOf(record);
        if (record.sees || ancestorSees) viewUsers.push({ pid: record.pid, started, allGenerations: true });
    }
    return { generations: new Set(holders.keys()), holders, viewUsers, oldestViewUser: Math.min(Infinity, ...viewUsers.map(user => user.started)) };
}
