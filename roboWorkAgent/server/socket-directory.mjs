import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

// A macOS host shares a robot's run folder with the container through virtiofs. After the Podman machine restarts, a socket
// that an earlier boot created in that folder stays listed by readdir while lstat answers ENOENT, and bind answers ENOTSUP.
// Code that only removes an entry it can lstat then skips the cleanup and fails on bind. This module finds such
// previous-boot entries before a fixed-name socket is bound. On Linux the condition does not occur, so nothing changes there.

const defaultOperations = {
    // Names entries through the directory handle on Linux, as the listeners do, and by path elsewhere.
    async open(directory) {
        const handle = await fs.open(directory, 'r');
        const base = process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : directory;
        return { entry: name => path.join(base, name), close: () => handle.close() };
    },
    readdir: directory => fs.readdir(directory),
    lstat: target => fs.lstat(target),
    unlink: target => fs.unlink(target),
    rename: (from, to) => fs.rename(from, to),
    mkdir: (directory, options) => fs.mkdir(directory, options),
    rm: (target, options) => fs.rm(target, options),
};

const locks = new Map();
const missing = error => error?.code === 'ENOENT';

// Serializes work per directory, because the Soul Gateway and the git credential socket share one folder per robot and
// their preparation is not ordered by the robot manager.
function exclusive(directory, work) {
    const previous = locks.get(directory) || Promise.resolve();
    const pending = previous.catch(() => {}).then(work);
    locks.set(directory, pending);
    void pending.finally(() => { if (locks.get(directory) === pending) locks.delete(directory); }).catch(() => {});
    return pending;
}

// A previous-boot entry is listed but cannot be looked at. Only ENOENT counts; any other lstat error is left to the caller's bind.
async function previousBootEntries(operations, directory, handle) {
    const stale = [], visible = [];
    for (const name of await operations.readdir(directory)) {
        try { await operations.lstat(handle.entry(name)); visible.push(name); }
        catch (error) { if (missing(error)) stale.push(name); else visible.push(name); }
    }
    return { stale, visible };
}

// Looks for previous-boot entries in a folder that RoboWork owns, tries to unlink each, and replaces the folder when an entry
// survives that. A folder without such entries is never changed, and while the lock is held no entry that lstat can see is
// removed or renamed by this step: those may belong to a live listener, and the listener's own EADDRINUSE and unlink
// handling owns them. A listener that is not inside the lock could still unlink and bind between this scan's listing and its
// unlink, which is why every listener binds inside withSocketDirectory.
//
// Replacing is safe because an entry that lstat cannot see only exists from before the machine restarted, and that restart
// ended every container and process that used the folder. Callers run this before they open a handle on the folder or bind
// in it, so no handle of this process points into the folder being replaced. The folder is only replaced when every entry
// still listed is such an entry, so it never carries a visible entry away. Otherwise the call logs one line and leaves
// the folder, so the bind that follows fails or succeeds exactly as it did without this module.
//
// replace: false is for a folder that is itself a mount point and cannot be renamed; only the unlink step runs there.
async function clearLocked(directory, { replace = true, log = message => console.log(message), operations = defaultOperations,
    now = () => Date.now(), random = () => randomBytes(4).toString('hex') } = {}) {
    const result = { stale: [], removed: [], replaced: false };
    let found;
    // Finding leftovers is best effort: a failure here is logged and the bind that follows decides, as it did before.
    try {
        const entry = await operations.lstat(directory).catch(error => { if (missing(error)) return null; throw error; });
        // A missing folder, a link or a file is for the caller's own checks to refuse or create.
        if (!entry || !entry.isDirectory() || entry.isSymbolicLink()) return result;
        const handle = await operations.open(directory);
        try {
            found = await previousBootEntries(operations, directory, handle);
            if (!found.stale.length) return result;
            result.stale = found.stale;
            // Only an unlink that succeeded counts as a removal: a name that vanished by itself is not logged as one.
            for (const name of found.stale) {
                if (await operations.unlink(handle.entry(name)).then(() => true, () => false)) result.removed.push(name);
            }
            if (result.removed.length) log(`[socket-directory] removed previous-boot entries from ${directory}: ${result.removed.join(', ')}`);
            // The decision follows a second look, because a listed name may only have vanished between the listing and the lstat.
            found = await previousBootEntries(operations, directory, handle);
        } finally { await handle.close(); }
    } catch (error) {
        log(`[socket-directory] ${directory} could not be checked for previous-boot entries: ${error.code || 'FAILED'}`);
        return result;
    }
    if (!found.stale.length) return result;
    const names = found.stale.join(', ');
    if (!replace) {
        log(`[socket-directory] ${directory} lists previous-boot entries that cannot be removed and the folder cannot be replaced: ${names}`);
        return result;
    }
    if (found.visible.length) {
        log(`[socket-directory] ${directory} lists previous-boot entries that cannot be removed, and other entries are present, so the folder is kept: ${names}`);
        return result;
    }
    const aside = path.join(path.dirname(directory), `.${path.basename(directory)}-stale-${now()}-${random()}`);
    // A move that fails leaves the folder as it was, so the bind decides. Only a folder that is gone and cannot be put back is an error.
    try { await operations.rename(directory, aside); }
    catch (error) {
        log(`[socket-directory] ${directory} could not be replaced: ${error.code || 'FAILED'}`);
        return result;
    }
    try { await operations.mkdir(directory, { mode: 0o700 }); }
    catch (error) {
        // The robot manager creates these folders outside this lock. One that appeared after the move is the replacement,
        // provided it is a real folder without previous-boot entries; moving the old folder back would cover it.
        if (!(error.code === 'EEXIST' && await freshFolder(operations, directory))) {
            await operations.rename(aside, directory);
            log(`[socket-directory] ${directory} could not be replaced: ${error.code || 'FAILED'}`);
            return result;
        }
    }
    const cleaned = await operations.rm(aside, { recursive: true, force: true }).then(() => true, () => false);
    log(`[socket-directory] replaced ${directory} because it listed previous-boot entries that cannot be removed: ${names}; `
        + (cleaned ? 'the old folder was removed' : `the old folder was left at ${aside}`));
    result.replaced = true;
    return result;
}

async function freshFolder(operations, directory) {
    try {
        const entry = await operations.lstat(directory);
        if (!entry.isDirectory() || entry.isSymbolicLink()) return false;
        const handle = await operations.open(directory);
        try { return (await previousBootEntries(operations, directory, handle)).stale.length === 0; }
        finally { await handle.close(); }
    } catch { return false; }
}

// Clears the folder under its lock and returns what it found.
export function removePreviousBootEntries(directory, options = {}) {
    return exclusive(directory, () => clearLocked(directory, options));
}

// Clears the folder and then runs work, which unlinks an old socket and binds, under one hold of the lock. A cleanup
// that ends before the bind would leave a gap in which another listener on the same folder could unlink and bind, and a
// scan that listed the old socket would then remove the new one. Every listener that binds in a folder this module
// prepares therefore binds inside this call. work must not call back into this module for the same folder.
export function withSocketDirectory(directory, work, options = {}) {
    return exclusive(directory, async () => {
        await clearLocked(directory, options);
        return work();
    });
}
