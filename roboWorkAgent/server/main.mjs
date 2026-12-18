import { SecurityOpinions } from './security-opinion.mjs';
import path from 'node:path';
import { createWorkerControl } from './worker-control.mjs';
import { RobotPaths } from './robot-paths.mjs';
import { ToolCache, toolCacheInternals } from './tool-cache.mjs';
import { RuntimeBundle } from './runtime-bundle.mjs';
import { RobotManager } from './robot-manager.mjs';
import { RunManager } from './run-manager.mjs';
import { EnvironmentManager } from './environment.mjs';
import { createHomeOperations } from './home-op.mjs';
import { createSoulGatewayService } from './soul-gateway-service.mjs';
import { createRoboWorkServer } from './http-server.mjs';
import { GitCredentialStore } from './git-credentials.mjs';
import { createGitCredentialSockets } from './git-credential-socket.mjs';
import { listenCsvMailGit } from './csv-mail-git.mjs';
import { resolveAlaCommand } from './ala-command.mjs';
import { DATA_DIR, PUBLIC_BASE_PATH } from './constants.mjs';
import { GuiManager, proxySessionHttp, proxySessionWebSocket } from './gui-manager.mjs';
import { ProxyAgentClient } from './proxy-pool/proxy-client.mjs';
import { createTerminalProfiles } from './terminal-profiles.mjs';
import { createCodingReadiness, prepareCodingEnvironment } from './coding-readiness.mjs';
import { refreshImages } from './image-refresh.mjs';
import { createOpenCodeMigration } from './opencode-migration.mjs';
import { MIGRATION_ID } from './opencode-home-migration.mjs';
import { retainV1OpenCode } from './opencode-v1-tools.mjs';

const internalToken = process.env.ROBOWORK_INTERNAL_TOKEN;
if (!internalToken) throw new Error('ROBOWORK_INTERNAL_TOKEN is required');
const paths = new RobotPaths();
const alaEntry = resolveAlaCommand();
const toolCache = new ToolCache();
const soulGateway = createSoulGatewayService();
const rawHomeOperation = createHomeOperations({ paths, alaEntry, toolCache });
const migration = createOpenCodeMigration({ paths, alaEntry, toolCache, homeOperation: rawHomeOperation });
const homeOperation = (id, operation, input) => {
    migration.guard(id);
    return rawHomeOperation(id, operation, input);
};
const gitStore = new GitCredentialStore({ robotsDir: paths.robotsDir });
if (!gitStore.available) console.error('[git-credentials] ROBOWORK_CREDENTIALS_KEY is not configured; robot git credentials are unavailable');
const gitCredentials = { store: gitStore, sockets: createGitCredentialSockets({ store: gitStore }) };
const csvMailGit = await listenCsvMailGit('/csv-mail-git/git.sock', () => gitStore.readWorkspaceToken()).catch(error => {
    console.error(`[csv-mail-git] socket unavailable: ${error.code || 'FAILED'}`);
    return null;
});
const robots = new RobotManager({ paths, toolCache, homeOperation, soulGateway, alaEntry, gitCredentials });
await robots.initialize();
await robots.restoreGitCredentials().catch(error => console.error(`[git-credentials] startup restore failed: ${error.code || 'FAILED'}`));
const environment = new EnvironmentManager();
const runtimeBundle = new RuntimeBundle({ toolCache, workspaceRoot: paths.workspaceRoot, alaEntry });
const runs = new RunManager({ paths, robots, toolCache, environment, runtimeBundle, alaEntry });
robots.runs = runs;
await runs.initialize();
const gui = new GuiManager({ dataDir: paths.dataDir, robotsDir: paths.robotsDir, workspaceRoot: paths.workspaceRoot, publicBasePath: PUBLIC_BASE_PATH,
    toolCache, homeOps: homeOperation, proxyPool: new ProxyAgentClient(), getRobot: id => robots.require(id),
    prepareRobot: async id => { await robots.require(id); await soulGateway.prepare(paths.soul(id)); },
    hasActiveRun: id => runs.list({ robotId: id }).some(run => ['starting', 'running', 'stopping'].includes(run.state)),
});
robots.gui = gui; runs.gui = gui;
await gui.initialize();
robots.migrationGuard = id => migration.guard(id);
robots.migrationStatus = id => migration.status(id);
// Superseded tool generations are collected here without looking at processes: leftover runs are already killed
// (runs.initialize) and Browser and Desktop containers are already removed (gui.initialize), and the container, with its
// terminals, ends when this service exits, so nothing can still use a generation. Only the renames are awaited; deleting the
// trash happens after listen. Later updates are collected beside live sessions, by toolCache.startCollection below.
// The OpenCode 1 generation is the migration's rollback target, so it moves into the migration backup first. When that fails,
// collection keeps every OpenCode generation, because it could otherwise delete the only copy.
let keepBundles = [];
try {
    const retained = await retainV1OpenCode({ cacheRoot: toolCache.root, cacheSchema: toolCacheInternals.CACHE_SCHEMA,
        root: path.join(paths.dataDir, 'server-state', 'migrations', MIGRATION_ID) });
    if (retained.generation) console.log(`[opencode-v1-tools] ${retained.action} generation ${retained.generation.slice(0, 12)}`);
} catch (error) {
    keepBundles = ['opencode'];
    console.error(`[opencode-v1-tools] retention failed (${error.consecutiveFailures ?? 1} consecutive starts): ${error?.code || error?.message}; `
        + 'every OpenCode generation stays in the tool cache until it succeeds');
}
const collectionRules = { terminalStateDir: path.join(paths.dataDir, 'server-state', 'terminal'), ...(keepBundles.length ? { keepBundles } : {}) };
const collection = await toolCache.collectGarbage({ ...collectionRules, legacyNpmCache: path.join(DATA_DIR, '.npm') }).catch(error => {
    console.error(`[tool-cache] garbage collection failed: ${error?.code || 'FAILED'}`);
    return { cleanup: async () => {} };
});
const workerControl = createWorkerControl({ root: path.join(paths.dataDir, 'server-state', 'worker-control') });
let migrating = true;
const migrationReady = migration.start().finally(() => { migrating = false; });
const codingReadiness = createCodingReadiness({ prepare: () => prepareCodingEnvironment({
    migrationReady, migration, robots, toolCache, runtimeBundle,
}) });
const terminal = createTerminalProfiles({ workerControl, paths, robots, toolCache, homeOperation, environment, runtimeBundle, codingReadiness });
const opinions = new SecurityOpinions(robots);
const server = createRoboWorkServer({ robots, opinions, runs, environment, gui, terminal, internalToken, publicBasePath: PUBLIC_BASE_PATH,
    proxyHttp: proxySessionHttp, proxyWebSocket: proxySessionWebSocket });
server.listen(Number(process.env.ROBOWORK_SERVICE_PORT || 3001), process.env.ROBOWORK_SERVICE_HOST || '0.0.0.0', () => {
    console.log('RoboWork service ready');
    void collection.cleanup().catch(error => console.error(`[tool-cache] trash cleanup failed: ${error?.code || 'FAILED'}`));
    // Downloads must not delay service readiness; requests share pending cache preparations.
    console.log('[runtime-bundle] startup preparation starting');
    void runtimeBundle.warmup().then(() => console.log('[runtime-bundle] startup preparation ready'), error => {
        console.error(`[runtime-bundle] startup preparation failed; will retry on demand: ${error.code || 'BUILD_FAILED'}`);
    });
    // Tagged images are pulled again in the background, so a build published under the same tag reaches robots.
    // GUI images are always refreshed; agent environment images only when already present.
    void (async () => {
        await refreshImages(Object.values(gui.images), { podmanCommand: gui.podmanCommand });
        await environment.refreshImages();
    })().catch(error => console.error(`[image-refresh] startup refresh failed: ${error.code || 'FAILED'}`));
    void codingReadiness.start();
    // GUI downloads are independent of coding-session readiness.
    for (const mode of ['desktop', 'browser']) {
        void toolCache.prepareMode(mode).then(() => console.log(`[tool-cache] startup ${mode} tools ready`),
            () => console.error(`[tool-cache] startup ${mode} preparation failed; will retry on demand`));
    }
});
// A starting run or GUI session has its tools but no process that shows it, for as long as its own preparation takes.
const stopCollection = toolCache.startCollection({ ...collectionRules, busy: () => {
    if (migrating) return 'robot homes are being migrated';
    if (runs.list().some(run => run.state === 'starting')) return 'a run is starting';
    if ([...gui.sessions.values()].some(session => session.state === 'starting')) return 'a GUI session is starting';
    return null;
} });
let closing;
async function close() {
    if (closing) return closing;
    closing = (async () => {
        codingReadiness.close();
        stopCollection();
        csvMailGit?.close();
        csvMailGit?.closeAllConnections();
        server.close(); await opinions.close(); await workerControl.close(); await runs.close(); await gui.shutdown(); await runtimeBundle.close(); await soulGateway.close(); await gitCredentials.sockets.close(); server.closeAllConnections();
    })();
    return closing;
}
process.on('SIGTERM', () => { void close().then(() => process.exit(0), () => process.exit(1)); });
process.on('SIGINT', () => { void close().then(() => process.exit(0), () => process.exit(1)); });
