import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { importFromSibling } from '../../tests/helpers/sibling-roots.mjs';
import { ensureExplorerSeedData } from './helpers/product-permissions.mjs';
import { resetAuthLimitsForTests, signUpWithPassword } from './helpers/setup.mjs';
import { flush, getStore, resetStoreForTests } from '../lib/store.mjs';
import { issueAuthCode } from '../lib/sso.mjs';
import { createProvider } from '../runtime/index.mjs';
import { startService } from '../service/index.mjs';

const PROVIDER = 'AssistOSExplorer/userPersistoAgent';
const WEEK = 7 * 24 * 60 * 60 * 1000;

test('UserPersisto sessions survive idle Router store reopening and stay removed after logout', async () => {
    const { createSessionStore } = await importFromSibling('ploinky', 'cli/server/auth/sessionStore.js');
    const root = await mkdtemp(join(tmpdir(), 'userpersisto-router-session-'));
    const previous = Object.fromEntries(['PERSISTENCE_FOLDER', 'USERPERSISTO_SETTINGS_KEY', 'USERPERSISTO_RUNTIME_SECRET']
        .map(name => [name, process.env[name]]));
    process.env.PERSISTENCE_FOLDER = join(root, 'userpersisto');
    process.env.USERPERSISTO_SETTINGS_KEY = randomBytes(32).toString('hex');
    process.env.USERPERSISTO_RUNTIME_SECRET = randomBytes(32).toString('hex');
    const key = randomBytes(32);
    let now = Date.now();
    let server;
    const stores = [];

    function openStore() {
        const store = createSessionStore({
            now: () => now,
            persistence: { directory: join(root, 'router'), deriveKey: () => Buffer.from(key) },
        });
        stores.push(store);
        return { store, result: store.open({ providerAgent: PROVIDER }) };
    }

    try {
        resetAuthLimitsForTests();
        await ensureExplorerSeedData();
        const account = await signUpWithPassword('session-owner@example.test');
        server = startService({ port: 0, host: '127.0.0.1' });
        if (!server.listening) await once(server, 'listening');
        const provider = createProvider({ getConfig: async () => ({
            routerBaseUrl: `http://127.0.0.1:${server.address().port}`,
            loginPath: '/service/auth/', runtimePath: '/service/runtime',
            runtimeSecret: process.env.USERPERSISTO_RUNTIME_SECRET,
        }) });

        async function login(supportsSessionLifetimeV1) {
            const pending = await provider.sso_begin_login({ redirectUri: 'http://127.0.0.1:8080/auth/callback' });
            const { code } = await issueAuthCode({ providerState: pending.providerState, userId: account.user.id });
            return provider.sso_handle_callback({
                providerState: pending.providerState, query: { code }, supportsSessionLifetimeV1,
            });
        }

        const legacy = await login(false);
        const durable = await login(true);
        assert.ok(legacy.providerSession.expiresAt > now);
        assert.equal(Object.hasOwn(legacy, 'sessionLifetime'), false);
        assert.equal(durable.sessionLifetime, 'until-revoked-v1');
        assert.equal(durable.providerSession.expiresAt, null);
        assert.equal(legacy.user.id, account.user.id);
        assert.equal(durable.user.id, account.user.id);

        const first = openStore();
        assert.deepEqual(first.result, { restored: 0, dropped: 0, rejected: null });
        const legacySession = first.store.createSession({
            providerAgent: PROVIDER, user: legacy.user, tokens: {}, providerSession: legacy.providerSession,
            expiresAt: legacy.providerSession.expiresAt,
        });
        const durableSession = first.store.createSession({
            providerAgent: PROVIDER, user: durable.user, tokens: {}, providerSession: durable.providerSession,
            sessionLifetime: durable.sessionLifetime, expiresAt: durable.providerSession.expiresAt,
        });
        assert.notEqual(legacySession.id, durableSession.id);
        first.store.close();

        now += WEEK;
        const second = openStore();
        assert.deepEqual(second.result, { restored: 1, dropped: 1, rejected: null });
        assert.equal(second.store.getSession(legacySession.id), null, 'the legacy four-hour control must expire');
        const restored = second.store.getSession(durableSession.id);
        assert.equal(restored.user.id, account.user.id);
        assert.equal(restored.expiresAt, null);
        assert.equal(restored.sessionLifetime, 'until-revoked-v1');
        const refreshed = await provider.sso_refresh_session({
            providerSession: restored.providerSession, supportsSessionLifetimeV1: true,
        });
        assert.equal(refreshed.user.id, account.user.id);
        assert.equal(refreshed.sessionLifetime, 'until-revoked-v1');
        assert.equal(refreshed.providerSession.expiresAt, null);
        assert.equal(second.store.updateSession(durableSession.id, refreshed).user.id, account.user.id);

        const logout = await provider.sso_logout({ providerSession: refreshed.providerSession, postLogoutRedirectUri: '/signed-out' });
        assert.equal(logout.redirectUrl, '/signed-out');
        assert.deepEqual(second.store.deleteSession(durableSession.id), { existed: true, persisted: true });
        second.store.close();
        const third = openStore();
        assert.deepEqual(third.result, { restored: 0, dropped: 0, rejected: null });
        assert.equal(third.store.getSession(durableSession.id), null);
        assert.deepEqual(third.store.deleteSession(durableSession.id), { existed: false, persisted: true });

        // Account generation revocation is independent of deleting the Router's session.
        await (await getStore()).updateUser(account.user.id, { authGeneration: 1 });
        await flush();
        await assert.rejects(provider.sso_refresh_session({
            providerSession: refreshed.providerSession, supportsSessionLifetimeV1: true,
        }), { code: 'session_revoked', statusCode: 401 });
    } finally {
        for (const store of stores) store.close();
        if (server?.listening) await new Promise(resolve => server.close(resolve));
        await resetStoreForTests();
        for (const [name, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
        key.fill(0);
        await rm(root, { recursive: true, force: true });
    }
});
