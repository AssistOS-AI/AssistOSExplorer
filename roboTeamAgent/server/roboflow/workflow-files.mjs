import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { WORKFLOW_ID_PATTERN } from './constants.mjs';
import { invalid, normalizeWorkflow, workflowDefaultObjective } from './graph.mjs';

export const FLOWS_FOLDER = 'flows';
const PLOINKY_REPOS = path.join('.ploinky', 'repos');
const MAX_FILE_BYTES = 1024 * 1024;
const fail = (message, statusCode = 400) => Object.assign(invalid(message), { statusCode });
const skipped = name => name.startsWith('.') || name === 'node_modules';
const toPosix = value => value.split(path.sep).join('/');

async function ordinaryDirectories(directory) {
    const entries = await fs.readdir(directory, { withFileTypes: true }).catch(error => {
        if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return [];
        throw error;
    });
    return entries.filter(entry => entry.isDirectory() && !skipped(entry.name)).map(entry => entry.name);
}

// Workflow types kept as JSON files in the workspace, in `<repository>/flows/` or
// `<repository>/<folder>/flows/` (repositories include `.ploinky/repos/*`), and in the agent's internal workflows folder (see
// WorkflowRegistry). The file name is the workflow id. A file holds only the
// definition; its revision is the hash of its content, so a change on disk makes
// a stale editor save fail like a concurrent edit. Skill selections inside the
// workspace are stored relative to it, so a file works in any workspace.
export class WorkflowFiles {
    constructor({ workspaceRoot, folders }) {
        this.workspaceRoot = workspaceRoot;
        this.folders = folders;
    }
    rootSync() { return fsSync.realpathSync(this.workspaceRoot); }
    // Repositories are the ordinary folders of the workspace root and the Ploinky-managed
    // checkouts in .ploinky/repos; a managed checkout whose name is also a workspace
    // repository is the same repository, so only the workspace copy is scanned.
    async repositoryDirectories(root) {
        const workspace = await ordinaryDirectories(root);
        const managedRoot = path.join(root, PLOINKY_REPOS);
        const managed = (await ordinaryDirectories(managedRoot)).filter(name => !workspace.includes(name));
        return [...workspace.map(name => path.join(root, name)), ...managed.map(name => path.join(managedRoot, name))];
    }
    async flowsDirectories(root) {
        const directories = [];
        for (const base of await this.repositoryDirectories(root)) {
            for (const folder of await ordinaryDirectories(base)) {
                if (folder === FLOWS_FOLDER) directories.push(path.join(base, folder));
                else if ((await ordinaryDirectories(path.join(base, folder))).includes(FLOWS_FOLDER)) directories.push(path.join(base, folder, FLOWS_FOLDER));
            }
        }
        return directories;
    }
    // Every *.json file found, valid or not; a broken file reports its error instead of a graph.
    async scan() {
        const root = await fs.realpath(this.workspaceRoot);
        const entries = [];
        for (const directory of await this.flowsDirectories(root)) entries.push(...await this.scanFolder(directory, root));
        return entries.sort((a, b) => a.path.localeCompare(b.path));
    }
    async scanFolder(directory, root = this.rootSync()) {
        const files = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
        return files.filter(file => file.isFile() && file.name.endsWith('.json')).map(file => this.readSync(path.join(directory, file.name), root));
    }
    readSync(file, root = this.rootSync()) {
        const entry = { id: path.basename(file, '.json'), file, path: toPosix(path.relative(root, file)) };
        try {
            const stat = fsSync.lstatSync(file);
            if (!stat.isFile()) throw new Error('not an ordinary file');
            if (stat.size > MAX_FILE_BYTES) throw new Error('larger than 1 MB');
            const content = fsSync.readFileSync(file, 'utf8');
            entry.revision = crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
            if (!WORKFLOW_ID_PATTERN.test(entry.id)) throw new Error('file name is not a valid workflow id (3 to 64 lowercase letters, digits or dashes)');
            let data;
            try { data = JSON.parse(content); } catch { throw new Error('invalid JSON'); }
            if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('the file must hold a JSON object');
            if (data.id !== undefined && data.id !== entry.id) throw new Error(`id "${data.id}" does not match the file name`);
            entry.graph = normalizeWorkflow(data, { id: entry.id });
        } catch (error) {
            entry.error = error.message;
        }
        return entry;
    }
    serialize(graph, root) {
        const derived = workflowDefaultObjective({ ...graph, defaultObjective: '' });
        const definition = { schemaVersion: graph.schemaVersion, name: graph.name, description: graph.description, entryTaskId: graph.entryTaskId,
            tasks: graph.tasks,
            edges: graph.edges, layout: graph.layout,
            ...(graph.securityFirewallInput && { securityFirewallInput: graph.securityFirewallInput }),
            ...(graph.defaultObjective && graph.defaultObjective !== derived ? { defaultObjective: graph.defaultObjective } : {}) };
        return `${JSON.stringify(definition, null, 2)}\n`;
    }
    // A location is a workspace folder: a repository, a folder inside one, or a flows
    // folder at either level; the file goes into its flows folder, which scanning reads.
    async flowsDirectory(location) {
        if (typeof location !== 'string' || !location) throw fail('Choose a repository folder for the workflow file');
        let parts = location.split('/');
        if (parts.at(-1) === FLOWS_FOLDER) parts = parts.slice(0, -1);
        if (parts.length < 1 || parts.length > 2) throw fail('Choose a repository folder or a folder directly inside one');
        const parent = await this.folders.directory(parts.join('/'));
        const directory = path.join(parent, FLOWS_FOLDER);
        try { await fs.mkdir(directory); }
        catch (error) {
            if (['EACCES', 'EPERM', 'EROFS'].includes(error.code)) throw fail('The flows folder cannot be created here', 403);
            if (error.code !== 'EEXIST') throw error;
        }
        const stat = await fs.lstat(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw fail('flows must be an ordinary folder');
        return directory;
    }
    async create(location, graph) { return this.createIn(await this.flowsDirectory(location), graph); }
    // Never overwrites: a file with the same id in the folder makes the create fail.
    async createIn(directory, graph) {
        const root = await fs.realpath(this.workspaceRoot);
        const file = path.join(directory, `${graph.id}.json`);
        const temporary = `${file}.${crypto.randomUUID()}.tmp`;
        await fs.writeFile(temporary, this.serialize(graph, root), { flag: 'wx' });
        try { await fs.link(temporary, file); }
        catch (error) {
            if (error.code === 'EEXIST') throw fail('A workflow file with this id already exists in that folder', 409);
            throw error;
        } finally { await fs.rm(temporary, { force: true }); }
        return this.readSync(file, root);
    }
    async write(entry, graph) {
        const root = await fs.realpath(this.workspaceRoot);
        const temporary = `${entry.file}.${crypto.randomUUID()}.tmp`;
        await fs.writeFile(temporary, this.serialize(graph, root), { flag: 'wx' });
        try { await fs.rename(temporary, entry.file); }
        catch (error) { await fs.rm(temporary, { force: true }); throw error; }
        return this.readSync(entry.file, root);
    }
    async remove(entry) {
        try { await fs.unlink(entry.file); return true; }
        catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    }
}
