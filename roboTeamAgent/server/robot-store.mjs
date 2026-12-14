import { RobotExecutionHistory } from './robot-execution-history.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DATA_DIR } from './constants.mjs';
import { RoboWorkClient } from './run-client.mjs';
import { normalizeCodingAgents } from './coding-agents.mjs';

const ROBOT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{2,63}$/;
export const DEFAULT_ROBOT_NAME = 'default';

export function defaultRobotProtectedError() {
    return Object.assign(new Error('the default robot cannot be deleted'), { code: 'ROBOT_PROTECTED', statusCode: 409 });
}

// A robot is identified by its id everywhere; its name is a display label that can change. The default robot is the
// exception that proves it: it is the one robot found by its name, so that name never changes and no other robot
// can take it.
function renameRefused(message, code) {
    return Object.assign(new Error(message), { code, statusCode: 409 });
}

function normalizeName(value) {
    const name = String(value || '').trim();
    if (!name) throw new Error('robot name is required');
    if (name.length > 80) throw new Error('robot name must be at most 80 characters');
    return name;
}

function slugify(value) {
    const slug = String(value || '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48);
    return slug || 'robot';
}

async function processStart(pid) {
    const value = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    return value.slice(value.lastIndexOf(')') + 2).split(' ')[19];
}

async function readRegistryOwner(file) {
    const handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
        const stat = await handle.stat();
        if (!stat.isFile()) throw new Error('robot registry lock must be a regular file');
        const owner = JSON.parse(await handle.readFile('utf8'));
        if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !/^\d+$/.test(owner.start)
            || typeof owner.boot !== 'string' || !owner.boot || typeof owner.token !== 'string' || !owner.token) {
            throw new Error('robot registry lock owner is invalid');
        }
        return { owner, stat };
    } finally {
        await handle.close();
    }
}

async function withRegistryMutation(directory, operation) {
    const metadata = await fs.lstat(directory);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error('robot registry must be a real directory');
    const lock = path.join(directory, '.registry.lock');
    const claim = `${lock}.recovery`;
    const owner = {
        pid: process.pid, start: await processStart(process.pid),
        boot: (await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(),
        token: crypto.randomUUID(),
    };
    const candidate = path.join(directory, `.registry-owner-${owner.token}`);
    await fs.writeFile(candidate, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
    let acquired = false;
    try {
        const deadline = Date.now() + 5000;
        while (!acquired) {
            try {
                await fs.link(candidate, lock);
                acquired = true;
            } catch (error) {
                if (error.code !== 'EEXIST') throw error;
                let previous;
                try { previous = await readRegistryOwner(lock); }
                catch (readError) {
                    if (readError.code === 'ENOENT') continue;
                    throw new Error('robot registry lock cannot be verified', { cause: readError });
                }
                let dead = previous.owner.boot !== owner.boot;
                if (!dead) {
                    try { dead = await processStart(previous.owner.pid) !== previous.owner.start; }
                    catch (probe) {
                        if (probe.code !== 'ENOENT') throw probe;
                        dead = true;
                    }
                }
                if (dead) {
                    try { await fs.link(lock, claim); }
                    catch (recoveryError) {
                        if (recoveryError.code === 'ENOENT') continue;
                        throw new Error('robot registry lock recovery requires reconciliation', { cause: recoveryError });
                    }
                    try {
                        // The per-acquisition token proves which record was claimed. Inode and
                        // device identity are not compared: virtiofs guests (macOS hosts) can
                        // report another inode for a hard link or for an unchanged file.
                        const current = await readRegistryOwner(lock);
                        const claimed = await readRegistryOwner(claim);
                        if (current.owner.token !== previous.owner.token
                            || claimed.owner.token !== previous.owner.token) throw new Error('robot registry lock owner changed');
                        await fs.unlink(lock);
                    } finally {
                        await fs.unlink(claim);
                    }
                } else {
                    if (Date.now() >= deadline) throw new Error('robot registry is busy');
                    await delay(10);
                }
            }
        }
        return await operation();
    } finally {
        try {
            if (acquired) {
                const current = await readRegistryOwner(lock);
                if (current.owner.token !== owner.token) throw new Error('robot registry lock owner changed');
                await fs.unlink(lock);
            }
        } finally {
            await fs.unlink(candidate);
        }
    }
}

export class RobotStore {
    constructor(options = {}) {
        this.dataDir = path.resolve(options.dataDir || DATA_DIR);
        this.robotsDir = path.join(this.dataDir, 'robots');
        this.executionHistory = new RobotExecutionHistory(path.join(this.dataDir, 'robot-executions.sqlite'));
        this.roboWork = options.roboWork || new RoboWorkClient();
    }

    async initialize() {
        await fs.mkdir(this.robotsDir, { recursive: true, mode: 0o700 });
        const entry = await fs.lstat(this.robotsDir);
        if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('robot registry must be a real directory');
        await fs.chmod(this.robotsDir, 0o700);
    }

    robotPath(robotId) {
        if (!ROBOT_ID_PATTERN.test(String(robotId || ''))) throw new Error('invalid robot id');
        const resolved = path.resolve(this.robotsDir, robotId);
        if (path.dirname(resolved) !== this.robotsDir) throw new Error('invalid robot path');
        return resolved;
    }

    async _writeMetadata(robotRoot, metadata) {
        const tempPath = path.join(robotRoot, `.metadata-${process.pid}-${crypto.randomUUID()}.tmp`);
        const metadataPath = path.join(robotRoot, 'metadata.json');
        await fs.writeFile(tempPath, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
        await fs.rename(tempPath, metadataPath);
    }

    async _ensureLayout(robotRoot, codingAgents) {
        for (const directory of ['runtime']) {
            const target = path.join(robotRoot, directory);
            await fs.mkdir(target, { recursive: true, mode: 0o700 });
            await fs.chmod(target, 0o700);
        }
    }

    async _readMetadata(robotId) {
        const handle = await fs.open(path.join(this.robotPath(robotId), 'metadata.json'),
            fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        let metadata;
        try {
            if (!(await handle.stat()).isFile()) throw new Error(`robot metadata is not a file for ${robotId}`);
            metadata = JSON.parse(await handle.readFile('utf8'));
        } finally {
            await handle.close();
        }
        if (metadata?.schema !== 'roboteam-robot-v1' || metadata.id !== robotId) {
            throw new Error(`robot metadata is invalid for ${robotId}`);
        }
        return metadata;
    }

    async _allRobots({ strict = false } = {}) {
        await this.initialize();
        const entries = await fs.readdir(this.robotsDir, { withFileTypes: true });
        const robots = [];
        for (const entry of entries) {
            if (strict && entry.isSymbolicLink() && ROBOT_ID_PATTERN.test(entry.name)) {
                throw new Error(`robot registry entry is a symbolic link: ${entry.name}`);
            }
            if (!entry.isDirectory() || !ROBOT_ID_PATTERN.test(entry.name)) continue;
            try {
                const robot = await this._readMetadata(entry.name);
                if (strict && (typeof robot.name !== 'string' || normalizeName(robot.name) !== robot.name)) {
                    throw new Error('robot metadata name is invalid');
                }
                robots.push(robot);
            } catch (error) {
                if (strict) throw new Error(`robot registry metadata is invalid for ${entry.name}`, { cause: error });
                // Corrupt records remain private and are omitted from normal listings.
            }
        }
        return robots.sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)));
    }

    // Reads return the live repository view when one is attached; withRobot keeps working on the saved record.
    async _view(robots) {
        return this.hydrate ? this.hydrate(robots) : robots;
    }

    async list() {
        return this._view(await this._allRobots());
    }

    async listPage({ offset = 0, limit = 10 } = {}) {
        const robots = await this._allRobots();
        return { robots: await this._view(robots.slice(offset, offset + limit)), total: robots.length,
            nextOffset: offset + limit < robots.length ? offset + limit : null };
    }

    async _saved(robotId) {
        try {
            return await this._readMetadata(robotId);
        } catch (error) {
            if (error?.code === 'ENOENT') return null;
            throw error;
        }
    }

    async get(robotId, { includeSkills = true } = {}) {
        const robot = await this._saved(robotId);
        if (!includeSkills) return robot;
        return robot && (await this._view([robot]))[0];
    }

    // Only for a person who names a robot (the terminal `--robot <name>` option); services pass the id.
    async getByName(name) {
        const normalizedName = normalizeName(name);
        const robot = (await this._allRobots()).find((item) => item.name === normalizedName);
        return robot ? (await this._view([robot]))[0] : null;
    }

    async getDefault() {
        const robot = (await this._allRobots()).find((item) => item.name === DEFAULT_ROBOT_NAME);
        return robot ? (await this._view([robot]))[0] : null;
    }

    async ensureDefaultRobot() {
        await this.initialize();
        return withRegistryMutation(this.robotsDir, async () => {
            const matches = (await this._allRobots({ strict: true })).filter((robot) => robot.name === DEFAULT_ROBOT_NAME);
            if (matches.length > 1) throw new Error('robot registry contains more than one robot named default');
            // RoboWork repeats deferred robot preparation after its OpenCode migration, but it cannot create a robot it
            // was never told about, so this creation waits for the migration; the RoboWork client bounds the wait.
            return matches[0] || this._create({ name: DEFAULT_ROBOT_NAME }, { waitForMigration: true });
        });
    }

    async create({ name, codingAgents }) {
        await this.initialize();
        return withRegistryMutation(this.robotsDir, () => this._create({ name, codingAgents }));
    }

    async _create({ name, codingAgents }, { waitForMigration = false } = {}) {
        const selectedAgents = normalizeCodingAgents(codingAgents);
        const normalizedName = normalizeName(name);
        await this.initialize();
        if ((await this._allRobots({ strict: true })).some((robot) => robot.name === normalizedName)) {
            throw new Error('robot name already exists');
        }
        let robotId;
        let robotRoot;
        for (let attempt = 0; attempt < 20; attempt += 1) {
            robotId = `${slugify(normalizedName)}-${crypto.randomBytes(3).toString('hex')}`;
            robotRoot = this.robotPath(robotId);
            try {
                await fs.mkdir(robotRoot, { mode: 0o700 });
                break;
            } catch (error) {
                if (error?.code !== 'EEXIST') throw error;
                robotRoot = null;
            }
        }
        if (!robotRoot) throw new Error('could not allocate robot id');
        await this._ensureLayout(robotRoot, selectedAgents);
        const now = new Date().toISOString();
        const metadata = {
            schema: 'roboteam-robot-v1',
            id: robotId,
            name: normalizedName,
            codingAgents: selectedAgents,
            createdAt: now,
            updatedAt: now,
        };
        await this._writeMetadata(robotRoot, metadata);
        await this.roboWork.call('robot_ensure', { robotId, name: normalizedName, codingAgents: selectedAgents, seed: false },
            { waitForMigration });
        return metadata;
    }

    async rename(robotId, name) {
        const normalizedName = normalizeName(name);
        return this.withRobot(robotId, async (robot, save) => {
            if (robot.name === DEFAULT_ROBOT_NAME) throw renameRefused('the default robot cannot be renamed', 'ROBOT_PROTECTED');
            if (normalizedName === robot.name) return (await this._view([robot]))[0];
            if (normalizedName === DEFAULT_ROBOT_NAME) throw renameRefused('the name default is reserved for the default robot', 'ROBOT_NAME_RESERVED');
            if ((await this._allRobots({ strict: true })).some((other) => other.id !== robot.id && other.name === normalizedName)) {
                throw renameRefused('robot name already exists', 'ROBOT_NAME_TAKEN');
            }
            const renamed = { ...robot, name: normalizedName };
            await save(renamed);
            return (await this._view([renamed]))[0];
        });
    }

    async setCodingAgents(robotId, codingAgents, { model, effort } = {}) {
        const selected = normalizeCodingAgents(codingAgents);
        return this.withRobot(robotId, async (robot, save) => {
            // ALA reads the robot's agent from its config in the robot home.
            await this.roboWork.call('robot_config_set', { robotId, codingAgents: selected, codingAgent: selected[0],
                ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) });
            await save({ ...robot, codingAgents: selected });
            return { ...robot, codingAgents: selected };
        });
    }

    async delete(robotId) {
        await this.initialize();
        return withRegistryMutation(this.robotsDir, async () => {
            const robot = await this.get(robotId);
            if (!robot) return false;
            await this.assertDeletable(robotId);
            this.executionHistory.deleteRobot(robotId);
            await fs.rm(this.robotPath(robotId), { recursive: true, force: true });
            return true;
        });
    }

    // Checked again before RoboWork removes the home, so the common case is refused early. A CLI user who opens the robot
    // between this check and the removal is not prevented.
    async assertDeletable(robotId) {
        // The default robot is permanent; every deletion path reaches this check before RoboWork removes a home.
        if ((await this.get(robotId))?.name === DEFAULT_ROBOT_NAME) throw defaultRobotProtectedError();
        const root = this.robotPath(robotId);
        const names = await fs.readdir(root).catch((error) => { if (error.code !== 'ENOENT') throw error; return []; });
        for (const name of names) {
            if (!/^\.cli-[a-f0-9-]+\.json$/.test(name)) continue;
            try {
                const { owner } = await readRegistryOwner(path.join(root, name));
                if (owner.boot !== (await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim()) continue;
                if (await processStart(owner.pid) === owner.start) {
                    throw Object.assign(new Error('close the robot chat and stop its CLI tasks before deleting it'), { code: 'ROBOT_BUSY', statusCode: 409 });
                }
            } catch (error) {
                // The owner file of a CLI user who closed meanwhile, or a process that has exited, is gone.
                if (error.code !== 'ENOENT') throw error;
            }
        }
    }

    async acquireCliUsage(robotId) {
        return this.withRobot(robotId, async () => {
            const owner = { pid: process.pid, start: await processStart(process.pid),
                boot: (await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(), token: crypto.randomUUID() };
            const file = path.join(this.robotPath(robotId), `.cli-${owner.token}.json`);
            await fs.writeFile(file, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
            return async () => { await fs.unlink(file).catch((error) => { if (error.code !== 'ENOENT') throw error; }); };
        });
    }

    async withRobot(robotId, operation) {
        await this.initialize();
        return withRegistryMutation(this.robotsDir, async () => {
            const robot = await this._saved(robotId);
            if (!robot) throw new Error('robot not found');
            return operation(robot, async (updated) => {
                await this._writeMetadata(this.robotPath(robotId), { ...updated, updatedAt: new Date().toISOString() });
            });
        });
    }
}

export const robotStoreInternals = { slugify, ROBOT_ID_PATTERN };
