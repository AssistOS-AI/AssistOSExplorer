import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
const STATE_DIR = process.env.GIT_AGENT_DATA_ROOT ? 'git-robots' : path.join('.data', 'agents', 'gitAgent', 'git-robots');
const resolveWorkspaceRoot = value => path.resolve(value || process.cwd());
function statePathPolicyError(message) {
  const error = new Error(`GitHub auth data policy violation: ${message}`);
  error.code = 'PLOINKY_AGENT_DATA_POLICY_VIOLATION';
  error.statusCode = 422;
  return error;
}

async function resolveStateFile(workspaceRoot, filePath, { createParent = false } = {}) {
  const root = process.env.GIT_AGENT_DATA_ROOT || resolveWorkspaceRoot(workspaceRoot);
  if (path.dirname(filePath) !== path.join(root, STATE_DIR)) {
    throw statePathPolicyError('state files must stay inside the managed auth directory.');
  }
  if (!(await fs.stat(root)).isDirectory()) {
    throw statePathPolicyError('the workspace root must be a directory.');
  }
  let canonicalParent = await fs.realpath(root);
  let currentPath = root;
  for (const segment of STATE_DIR.split(path.sep)) {
    currentPath = path.join(currentPath, segment);
    let stats;
    try {
      stats = await fs.lstat(currentPath);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      if (!createParent) return filePath;
      await fs.mkdir(currentPath, { mode: 0o700 }).catch((mkdirError) => {
        if (mkdirError?.code !== 'EEXIST') throw mkdirError;
      });
      stats = await fs.lstat(currentPath);
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw statePathPolicyError('managed directories must be non-symlink directories.');
    }
    const canonicalPath = await fs.realpath(currentPath);
    if (canonicalPath !== path.join(canonicalParent, segment)) {
      throw statePathPolicyError('a managed directory escapes its workspace boundary.');
    }
    canonicalParent = canonicalPath;
  }
  let stats;
  try {
    stats = await fs.lstat(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return filePath;
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw statePathPolicyError('state and temporary files must be non-symlink regular files.');
  }
  if (await fs.realpath(filePath) !== path.join(canonicalParent, path.basename(filePath))) {
    throw statePathPolicyError('a state file escapes its workspace boundary.');
  }
  return filePath;
}

export async function readJsonFile(workspaceRoot, filePath, fallback) {
  await resolveStateFile(workspaceRoot, filePath);
  try {
    const raw = await fs.readFile(filePath, {
      encoding: 'utf8',
      flag: fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
    });
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch (error) {
    if (error?.code === 'ELOOP') throw statePathPolicyError('state files must not be symbolic links.');
    if (error?.code === 'ENOENT' || error instanceof SyntaxError) return fallback;
    throw error;
  }
}

export async function writeJsonFile(workspaceRoot, filePath, value) {
  await resolveStateFile(workspaceRoot, filePath, { createParent: true });
  const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await resolveStateFile(workspaceRoot, tempPath);
  try {
    await fs.writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: 'utf8',
      flag: fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      mode: 0o600
    });
  } catch (error) {
    if (error?.code === 'ELOOP' || error?.code === 'EEXIST') {
      throw statePathPolicyError('temporary files must be newly created, non-symlink files.');
    }
    throw error;
  }
  await resolveStateFile(workspaceRoot, filePath);
  await resolveStateFile(workspaceRoot, tempPath);
  await fs.rename(tempPath, filePath);
}


export function stateFile(workspaceRoot, authInfo, kind, robotId = '') {
    const user = authInfo?.user;
    if (!user?.id || user.roles?.some(role => String(role).toLowerCase() === 'guest')) throw new Error('Sign in to choose or configure a Git robot.');
    const suffix = crypto.createHash('sha256').update(JSON.stringify([user.id, robotId])).digest('hex');
    return path.join(process.env.GIT_AGENT_DATA_ROOT || resolveWorkspaceRoot(workspaceRoot), STATE_DIR, `${kind}-${suffix}.json`);
}
