import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRoboTeamServer } from '../server/http-server.mjs';
import { RobotStore } from '../server/robot-store.mjs';
import { robotStatus } from '../../roboWorkAgent/server/home-op.mjs';
import { nativeEnvironment } from '../../roboWorkAgent/server/native-environment.mjs';
import * as listingAccess from '../server/listing-access.mjs';

const { authorizeWorkspaceRequest } = listingAccess;
const liveSessionsAccess = (access) => listingAccess.liveSessionsAccess(access);

// Robot listing is authorized only from the Router-signed request. Every
// signed fixture is minted by the sibling Ploinky checkout's real HTTP-route
// minter and verified by its real Agent helper; this file fails to load if that
// checkout is missing.
const PLOINKY_ROOT = fileURLToPath(new URL('../../../ploinky/', import.meta.url));
const MASTER_KEY = '3'.repeat(64);
process.env.PLOINKY_MASTER_KEY = MASTER_KEY;
// Ploinky's signer resolves AchillesAgentLib only from an explicit source.
process.env.PLOINKY_AGENTLIB_DIR ||= path.join(PLOINKY_ROOT, 'node_modules', 'achillesAgentLib');
const { buildHttpRouteAuthInfoHeader, buildPlainAuthInfoHeader } = await import(new URL('cli/server/routerHandlers.js', `file://${PLOINKY_ROOT}`).href);
const { deriveAgentRequestSecret } = await import(new URL('cli/utils/security/masterKey.js', `file://${PLOINKY_ROOT}`).href);

const AGENT_ID = 'agent:AchillesIDE/roboTeamAgent';
const DEFINITION = { includeAuthInfo: true, issueInvocation: true, routeKey: 'roboTeamAgent', route: { repo: 'AchillesIDE', agent: 'roboTeamAgent' } };
const EXTERNAL_PREFIX = '/base-agent-additional-server/roboTeamAgent/3001';
const ENV_KEYS = ['PLOINKY_AGENT_RUNTIME_ROOT', 'PLOINKY_AGENT_ID', 'PLOINKY_AGENT_SECRET'];

function configureAgentEnv(overrides = {}) {
    const previous = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    const next = {
        PLOINKY_AGENT_RUNTIME_ROOT: path.join(PLOINKY_ROOT, 'Agent'),
        PLOINKY_AGENT_ID: AGENT_ID,
        PLOINKY_AGENT_SECRET: deriveAgentRequestSecret(AGENT_ID),
        ...overrides,
    };
    for (const key of ENV_KEYS) {
        if (next[key] === undefined) delete process.env[key];
        else process.env[key] = next[key];
    }
    return () => {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    };
}

const PRINCIPALS = {
    selfRegistered: { id: 'self-1', username: 'self', email: 'self@example.test', roles: ['selfRegistered'], capabilities: ['selfregistered.dashboard.access'] },
    explorerUser: { id: 'member-1', username: 'member', email: 'member@example.test', roles: ['user'], capabilities: ['explorer.access'] },
    adminNotNamedAdmin: { id: 'owner-1', username: 'owner', email: 'owner@example.test', roles: ['admin'], capabilities: [] },
    adminRoleSpacing: { id: 'owner-2', username: 'owner2', email: 'owner2@example.test', roles: [' Admin '], capabilities: [] },
    namedAdmin: { id: 'member-2', username: 'admin', email: 'admin@example.test', roles: ['user'], capabilities: [] },
    localAdminAlias: { id: 'local:admin', username: 'admin', email: '', roles: ['user'], capabilities: [] },
    adminGuest: { id: 'owner-3', username: 'owner3', email: '', roles: ['admin', 'guest'], capabilities: ['explorer.access'] },
    upperGuest: { id: 'guest-1', username: 'guest', email: '', roles: ['GUEST'], capabilities: ['explorer.access'] },
};

function signedHeaders(user, { pathname = '/api/robots', search = '' } = {}) {
    const external = `${EXTERNAL_PREFIX}${pathname}${search}`;
    const req = { method: 'GET', url: external, headers: {}, user };
    return buildHttpRouteAuthInfoHeader(req, new URL(`http://127.0.0.1:8080${external}`), DEFINITION, { routePath: pathname });
}

async function startFixture(loginApi) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roboteam-listing-test-'));
    const home = path.join(root, 'home');
    const statusRequests = [];
    const roboWork = { async call(tool, input) {
        if (tool === 'robot_ensure') return fs.mkdir(home, { mode: 0o700 });
        if (tool === 'robot_git_credentials_status') return { configured: false };
        assert.equal(tool, 'robot_status');
        statusRequests.push(input);
        const status = await robotStatus(home, input, { env: nativeEnvironment({}, home), api: loginApi, unavailable: !loginApi });
        return { robots: input.robotIds.map(id => ({ id, ...status })) };
    } };
    const robotStore = new RobotStore({ dataDir: path.join(root, 'private'), roboWork });
    await robotStore.initialize();
    const workspaceRoot = path.join(root, 'workspace');
    await fs.mkdir(workspaceRoot);
    const robot = await robotStore.create({ name: 'Listed Robot' });
    const runtimeManager = { workspaceRoot, roboWork, status: () => ({ state: 'stopped' }), activePort: () => null, hasUnfinishedTasks: () => false };
    const server = createRoboTeamServer({ robotStore, runtimeManager, internalToken: 'listing-token', publicBasePath: '/rt/', mcpPort: 65534 });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    return {
        robot, statusRequests,
        get: (pathname, headers = {}) => fetch(`${baseUrl}${pathname}`, { headers }),
        close: async () => {
            await new Promise((resolve) => server.close(resolve));
            await fs.rm(root, { recursive: true, force: true });
        },
    };
}

async function expectStatus(response, status, label) {
    const body = await response.json().catch(() => null);
    assert.equal(response.status, status, `${label}: ${JSON.stringify(body)}`);
    return body;
}

test('signed robot listing follows the verified listing entitlement matrix', async (t) => {
    t.after(configureAgentEnv());
    const fixture = await startFixture();
    t.after(fixture.close);
    // Positive controls prove the fixture signs correctly and the store is not empty.
    for (const [name, canAdmin] of [['explorerUser', false], ['adminNotNamedAdmin', true], ['adminRoleSpacing', true]]) {
        const body = await expectStatus(await fixture.get('/api/robots', signedHeaders(PRINCIPALS[name])), 200, name);
        assert.equal(body.ok, true);
        assert.equal(body.canAdmin, canAdmin, `${name} canAdmin`);
        assert.deepEqual(body.robots.map((robot) => robot.id), [fixture.robot.id], `${name} sees the task-owned robot`);
    }
    for (const name of ['selfRegistered', 'namedAdmin', 'localAdminAlias', 'adminGuest', 'upperGuest']) {
        const body = await expectStatus(await fixture.get('/api/robots', signedHeaders(PRINCIPALS[name])), 403, name);
        assert.equal(body.robots, undefined, `${name} receives no robots`);
    }
});

test('a provider missing from ALA leaves the signed administrator listing usable', async t => {
    t.after(configureAgentEnv());
    const fixture = await startFixture({
        loadConfig: async () => ({ codingAgent: 'opencode' }),
        codingAgentLoginFiles(name, { env }) {
            if (name === 'kiro') throw new TypeError('Unknown coding agent: kiro');
            return [path.join(env.HOME, name, 'auth.json')];
        },
        detectCodingAgentLogin: async name => ({ loggedIn: name === 'opencode' }),
    });
    t.after(fixture.close);
    const body = await expectStatus(await fixture.get('/api/robots', signedHeaders(PRINCIPALS.adminNotNamedAdmin)), 200, 'admin');
    assert.equal(body.canAdmin, true);
    assert.equal(body.robots[0].codingAgent, 'opencode');
    assert.equal(body.robots[0].codingAgentLogins.opencode, true);
    assert.equal(body.robots[0].codingAgentLogins.kiro, false);
    const member = await expectStatus(await fixture.get('/api/robots', signedHeaders(PRINCIPALS.explorerUser)), 200, 'member');
    assert.equal('codingAgentLogins' in member.robots[0], false);
    assert.deepEqual(fixture.statusRequests.map(input => input.includeLogins), [true, false]);
});

test('unsigned, forged and tampered listing requests are rejected before any listing', async (t) => {
    t.after(configureAgentEnv());
    const fixture = await startFixture();
    t.after(fixture.close);
    assert.equal((await fixture.get('/api/robots')).status, 401);
    // A plain header is ignored even when it claims every privilege.
    const forged = { 'x-ploinky-auth-info': JSON.stringify({ user: { id: 'self-1', username: 'admin', roles: [' Admin '], capabilities: ['explorer.access'] } }) };
    await expectStatus(await fixture.get('/api/robots', forged), 401, 'forged plain header');
    await expectStatus(await fixture.get('/api/robots', buildPlainAuthInfoHeader({ user: PRINCIPALS.explorerUser })), 401, 'plain Router header');
    // A valid lesser-user token cannot borrow privileges from its unsigned body.
    const lesser = JSON.parse(signedHeaders(PRINCIPALS.selfRegistered)['x-ploinky-auth-info']);
    lesser.user = { ...lesser.user, roles: ['admin'], capabilities: ['explorer.access'] };
    await expectStatus(await fixture.get('/api/robots', { 'x-ploinky-auth-info': JSON.stringify(lesser) }), 403, 'unsigned privilege widening');

    const valid = JSON.parse(signedHeaders(PRINCIPALS.explorerUser)['x-ploinky-auth-info']);
    const [h, p, s] = valid.invocationToken.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url')), actor: { kind: 'user', id: 'user:self-1', roles: ['admin'], capabilities: ['explorer.access'] } })).toString('base64url');
    const variants = {
        signature: { ...valid, invocationToken: `${h}.${p}.${s.slice(0, -2)}AA` },
        payload: { ...valid, invocationToken: `${h}.${forgedPayload}.${s}` },
        method: { ...valid, invocationBody: { ...valid.invocationBody, method: 'POST' } },
        path: { ...valid, invocationBody: { ...valid.invocationBody, path: '/api/robots/other' } },
        query: { ...valid, invocationBody: { ...valid.invocationBody, search: '?all=1' } },
        body: { ...valid, invocationBody: { ...valid.invocationBody, bodyHash: 'A'.repeat(43) } },
    };
    for (const [name, authInfo] of Object.entries(variants)) {
        await expectStatus(await fixture.get('/api/robots', { 'x-ploinky-auth-info': JSON.stringify(authInfo) }), 401, name);
    }
    await expectStatus(await fixture.get('/api/robots?all=1', signedHeaders(PRINCIPALS.explorerUser)), 401, 'query not signed');
    await expectStatus(await fixture.get('/api/robots?all=1', signedHeaders(PRINCIPALS.explorerUser, { search: '?all=1' })), 200, 'signed query');
    // Audience: a token minted for another agent fails here.
    const otherAgent = buildHttpRouteAuthInfoHeader({ method: 'GET', url: `${EXTERNAL_PREFIX}/api/robots`, headers: {}, user: PRINCIPALS.explorerUser },
        new URL(`http://127.0.0.1:8080${EXTERNAL_PREFIX}/api/robots`), { ...DEFINITION, route: { repo: 'AchillesIDE', agent: 'otherAgent' } }, { routePath: '/api/robots' });
    await expectStatus(await fixture.get('/api/robots', otherAgent), 401, 'audience');
    const once = signedHeaders(PRINCIPALS.explorerUser);
    await expectStatus(await fixture.get('/api/robots', once), 200, 'first use');
    await expectStatus(await fixture.get('/api/robots', once), 401, 'replay');
});

test('missing verifier helper, secret or agent id is a setup failure, never an anonymous fallback', async (t) => {
    const fixture = await startFixture();
    t.after(fixture.close);
    for (const overrides of [
        { PLOINKY_AGENT_RUNTIME_ROOT: path.join(os.tmpdir(), 'roboteam-no-agent-runtime') },
        { PLOINKY_AGENT_SECRET: undefined },
        { PLOINKY_AGENT_ID: undefined },
    ]) {
        const restore = configureAgentEnv(overrides);
        try {
            await expectStatus(await fixture.get('/api/robots', signedHeaders(PRINCIPALS.explorerUser)), 503, JSON.stringify(Object.keys(overrides)));
        } finally { restore(); }
    }
});

test('internal robot listing requires the agent origin proof without forwarded user headers', async (t) => {
    t.after(configureAgentEnv());
    const fixture = await startFixture();
    t.after(fixture.close);
    const internal = { 'x-roboteam-internal-token': 'listing-token' };
    const own = await expectStatus(await fixture.get('/api/robots', { ...internal, 'x-roboteam-listing-origin': 'agent' }), 200, 'own-behalf agent');
    assert.equal(own.canAdmin, false);
    assert.deepEqual(own.robots.map((robot) => robot.id), [fixture.robot.id]);
    await expectStatus(await fixture.get('/api/robots', internal), 403, 'no origin proof');
    await expectStatus(await fixture.get('/api/robots', { ...internal, 'x-roboteam-listing-origin': 'user' }), 403, 'other origin');
    await expectStatus(await fixture.get('/api/robots', { ...internal, 'x-roboteam-listing-origin': 'agent', 'x-roboteam-user-id': 'member-1' }), 403, 'forwarded user id');
    await expectStatus(await fixture.get('/api/robots', { ...internal, 'x-roboteam-listing-origin': 'agent', 'x-roboteam-user-roles': '["admin"]' }), 403, 'forwarded user roles');
    await expectStatus(await fixture.get('/api/robots', { 'x-roboteam-internal-token': 'wrong-token', 'x-roboteam-listing-origin': 'agent' }), 401, 'wrong internal token');
});

test('only the exact GET /api/robots path uses the listing gate; every other route needs a signed entitled user', async (t) => {
    t.after(configureAgentEnv());
    const fixture = await startFixture();
    t.after(fixture.close);
    const plain = { 'x-ploinky-auth-info': JSON.stringify({ user: { id: 'self-1', username: 'self', roles: ['selfRegistered'] } }) };
    // Other routes are gated on the signed request: the plain header is unauthenticated.
    const sessionPath = `/api/robots/${fixture.robot.id}/session/`;
    const session = await fixture.get(sessionPath, plain);
    assert.equal(session.status, 401);
    assert.equal((await fixture.get('/api/robots/', plain)).status, 401);
    await expectStatus(await fixture.get(sessionPath, signedHeaders(PRINCIPALS.explorerUser, { pathname: sessionPath })), 409, 'signed explorer session');
    await expectStatus(await fixture.get('/api/robots/', signedHeaders(PRINCIPALS.explorerUser, { pathname: '/api/robots/' })), 404, 'signed explorer /api/robots/');
    const refused = await expectStatus(await fixture.get(sessionPath, signedHeaders(PRINCIPALS.selfRegistered, { pathname: sessionPath })), 403, 'signed selfRegistered session');
    assert.equal(refused.error, 'Explorer access permission is required to use RoboTeam');
});

// Live Sessions take the owner principal only from the verified signed payload.
// These cases call the workspace gate directly, so they need no robot store.
function gateRequest(headers, pathname = '/api/live-sessions') {
    return { req: { method: 'GET', url: pathname, headers }, url: new URL(`http://127.0.0.1${pathname}`) };
}

test('workspace gate returns the signed actor id as principal and the signed admin decision', async (t) => {
    t.after(configureAgentEnv());
    for (const [name, principal, canAdmin] of [['explorerUser', 'user:member-1', false], ['adminNotNamedAdmin', 'user:owner-1', true]]) {
        const { req, url } = gateRequest(signedHeaders(PRINCIPALS[name], { pathname: '/api/live-sessions' }));
        const access = await authorizeWorkspaceRequest(req, url, { internalToken: 'listing-token' });
        assert.deepEqual(access, { ok: true, internal: false, canAdmin, principal }, name);
        assert.deepEqual(liveSessionsAccess(access), { ok: true, principal, canAdmin }, `${name} live sessions access`);
    }
});

test('workspace gate principal ignores unsigned identity fields in the auth-info header', async (t) => {
    t.after(configureAgentEnv());
    const authInfo = JSON.parse(signedHeaders(PRINCIPALS.explorerUser, { pathname: '/api/live-sessions' })['x-ploinky-auth-info']);
    authInfo.user = { id: 'owner-1', username: 'owner', roles: ['admin'] };
    authInfo.principal = 'user:owner-1';
    const { req, url } = gateRequest({ 'x-ploinky-auth-info': JSON.stringify(authInfo) });
    const access = await authorizeWorkspaceRequest(req, url, { internalToken: 'listing-token' });
    assert.equal(access.ok, true);
    assert.equal(access.principal, 'user:member-1');
    assert.equal(access.canAdmin, false);
});

test('internal-token callers carry no principal and are refused by Live Sessions even with forwarded or signed users', async (t) => {
    t.after(configureAgentEnv());
    const internal = { 'x-roboteam-internal-token': 'listing-token' };
    const cases = {
        bare: internal,
        forwardedAdmin: { ...internal, 'x-roboteam-user-id': 'owner-1', 'x-roboteam-user-roles': '["admin"]' },
        signedUser: { ...internal, ...signedHeaders(PRINCIPALS.adminNotNamedAdmin, { pathname: '/api/live-sessions' }) },
    };
    for (const [name, headers] of Object.entries(cases)) {
        const { req, url } = gateRequest(headers);
        const access = await authorizeWorkspaceRequest(req, url, { internalToken: 'listing-token' });
        assert.deepEqual(access, { ok: true, internal: true, canAdmin: false, principal: null }, name);
        assert.deepEqual(liveSessionsAccess(access), { ok: false, status: 403, error: 'Live Sessions require a signed-in user' }, name);
    }
    // A wrong internal token is not internal: the signed request decides.
    const { req, url } = gateRequest({ 'x-roboteam-internal-token': 'wrong-token', ...signedHeaders(PRINCIPALS.explorerUser, { pathname: '/api/live-sessions' }) });
    const access = await authorizeWorkspaceRequest(req, url, { internalToken: 'listing-token' });
    assert.deepEqual(access, { ok: true, internal: false, canAdmin: false, principal: 'user:member-1' });
    // A refused gate decision passes through unchanged.
    assert.deepEqual(liveSessionsAccess({ ok: false, status: 401, error: 'x' }), { ok: false, status: 401, error: 'x' });
    assert.deepEqual(liveSessionsAccess({ ok: true, internal: false, canAdmin: true, principal: 'not-a-user' }).status, 403);
});

test('the access view answers whether the viewer administers robots without asking RoboWork for any status', async (t) => {
    t.after(configureAgentEnv());
    const fixture = await startFixture();
    t.after(fixture.close);
    for (const [name, canAdmin] of [['explorerUser', false], ['adminNotNamedAdmin', true]]) {
        const body = await expectStatus(await fixture.get('/api/robots?view=access', signedHeaders(PRINCIPALS[name], { search: '?view=access' })), 200, name);
        assert.deepEqual(body, { ok: true, canAdmin });
    }
    await expectStatus(await fixture.get('/api/robots?view=access', signedHeaders(PRINCIPALS.selfRegistered, { search: '?view=access' })), 403, 'selfRegistered');
    assert.equal((await fixture.get('/api/robots?view=access')).status, 401);
    assert.deepEqual(fixture.statusRequests, []);
});
