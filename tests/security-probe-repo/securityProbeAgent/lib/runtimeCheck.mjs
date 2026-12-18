import process from 'node:process';

export const REQUIRED_NODE_VERSION = Object.freeze({ major: 24, minor: 20, patch: 0 });

export function parseNodeVersion(versionString = process.versions?.node || process.version || '0.0.0') {
    const clean = String(versionString).trim().replace(/^v/i, '');
    const match = /^(\d+)\.(\d+)\.(\d+)/.exec(clean);
    if (!match) return null;
    return {
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: Number(match[3]),
        raw: clean,
    };
}

export function satisfiesMinNodeVersion(versionString, minimum = REQUIRED_NODE_VERSION) {
    const parsed = parseNodeVersion(versionString);
    if (!parsed) return false;
    if (parsed.major !== minimum.major) return parsed.major > minimum.major;
    if (parsed.minor !== minimum.minor) return parsed.minor > minimum.minor;
    return parsed.patch >= minimum.patch;
}

export async function checkRuntime({
    component = 'securityProbeAgent',
    version = process.versions?.node || process.version,
    minimum = REQUIRED_NODE_VERSION,
    sqliteImport = () => import('node:sqlite'),
    stderr = process.stderr,
    exitOnFailure = true,
} = {}) {
    const minLabel = `${minimum.major}.${minimum.minor}.${minimum.patch}`;
    if (!satisfiesMinNodeVersion(version, minimum)) {
        const message = `[${component}] Incompatible Node.js runtime (${String(version || 'unknown')}). Node.js >= ${minLabel} (target 24.20.0) with node:sqlite is required.`;
        stderr?.write?.(`${message}\n`);
        if (exitOnFailure) process.exit(1);
        return { ok: false, reason: 'incompatible_node_version', message };
    }
    let sqlite;
    try {
        sqlite = await sqliteImport();
    } catch (error) {
        const message = `[${component}] Built-in node:sqlite failed to load (${error?.code || error?.message || 'error'}). Node.js >= ${minLabel} with SQLite support is required.`;
        stderr?.write?.(`${message}\n`);
        if (exitOnFailure) process.exit(1);
        return { ok: false, reason: 'sqlite_unavailable', message };
    }
    if (typeof sqlite?.DatabaseSync !== 'function') {
        const message = `[${component}] node:sqlite does not export DatabaseSync.`;
        stderr?.write?.(`${message}\n`);
        if (exitOnFailure) process.exit(1);
        return { ok: false, reason: 'sqlite_missing_database_sync', message };
    }
    return { ok: true, nodeVersion: parseNodeVersion(version)?.raw || String(version) };
}
