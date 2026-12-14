import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { actorForIpc, assertAdministrator, identityOf, isAdministrator } from '../lib/admin.mjs';
import { grant, sharedInvocationAuth } from './helpers.mjs';

const { authInfoFromInvocation } = await import(pathToFileURL(sharedInvocationAuth).href);
const TOOL = 'security_monitor_status_get';
const info = (options) => authInfoFromInvocation(grant({ tool: TOOL, ...options }));

test('a signed-in user named admin without the admin role is refused', () => {
    const authInfo = info({ sub: 'user:local:admin', actor: { kind: 'user', id: 'user:local:admin', roles: ['user'] } });
    assert.equal(authInfo.user.username, 'admin');
    assert.equal(isAdministrator(authInfo), false);
    assert.throws(() => assertAdministrator(authInfo), (error) => error.code === 'access_denied');
});

test('the user id, the principal id and the display name never stand in for the role', () => {
    assert.equal(isAdministrator(info({ sub: 'user:local:admin', actor: { kind: 'user', id: 'user:local:admin', roles: [], displayName: 'admin' } })), false);
    assert.equal(isAdministrator({ user: { id: 'local:admin', username: 'admin', roles: [] }, principalId: 'user:local:admin', invocation: { actor: { kind: 'user' } } }), false);
    assert.equal(isAdministrator({ roles: ['admin'] }), false, 'a bare roles object has no verified invocation');
    assert.equal(isAdministrator(null), false);
});

test('an SSO user with the admin role is accepted', () => {
    const authInfo = info({ sub: 'user:sso:42', actor: { kind: 'user', id: 'user:sso:42', roles: ['admin'] } });
    assert.equal(isAdministrator(authInfo), true);
    assert.doesNotThrow(() => assertAdministrator(authInfo));
    assert.deepEqual(identityOf(authInfo), { id: 'sso:42', name: 'sso:42' });
});

test('delegated user claims decide the roles, case-insensitively', () => {
    const accepted = info({ sub: 'user:sso:7', actor: { kind: 'user', id: 'user:sso:7', roles: ['user'] }, usr: { id: 'sso:7', username: 'ana', roles: ['ADMIN', 'user'] } });
    assert.equal(isAdministrator(accepted), true);
    assert.equal(identityOf(accepted).name, 'ana');
    // Roles of the actor are never merged into delegated claims, so an actor cannot widen them.
    const widened = info({ sub: 'user:sso:7', actor: { kind: 'user', id: 'user:sso:7', roles: ['admin'] }, usr: { id: 'sso:7', username: 'ana', roles: ['user'] } });
    assert.equal(isAdministrator(widened), false);
});

test('a guest with the admin role is refused, by actor kind and by role', () => {
    assert.equal(isAdministrator(info({ sub: 'guest:abc', actor: { kind: 'guest', id: 'guest:abc', roles: ['admin'] } })), false);
    assert.equal(isAdministrator(info({ sub: 'user:sso:9', actor: { kind: 'user', id: 'user:sso:9', roles: ['admin', 'guest'] } })), false);
    assert.equal(isAdministrator(info({ sub: 'user:sso:9', actor: { kind: 'user', id: 'user:sso:9', roles: ['user'] }, usr: { id: 'sso:9', username: 'x', roles: ['admin', 'Guest'] } })), false);
});

test('a guest actor that carries delegated admin claims is refused', () => {
    const authInfo = info({ sub: 'guest:abc', actor: { kind: 'guest', id: 'guest:abc', roles: ['guest'] }, usr: { id: 'sso:1', username: 'root', roles: ['admin'] } });
    assert.equal(authInfo.user.roles.includes('admin'), true, 'the claims did reach the authentication info');
    assert.equal(isAdministrator(authInfo), false);
});

test('an agent actor with delegated admin claims is refused', () => {
    const authInfo = info({ sub: 'agent:AchillesIDE/dpuAgent', actor: { kind: 'agent', id: 'agent:AchillesIDE/dpuAgent', roles: [] }, usr: { id: 'sso:1', username: 'root', roles: ['admin'] } });
    assert.equal(isAdministrator(authInfo), false);
});

test('the actor sent over the socket keeps the verified identity and roles and passes the check again', () => {
    const authInfo = info({ sub: 'user:sso:42', actor: { kind: 'user', id: 'user:sso:42', roles: ['admin'] } });
    const actor = actorForIpc(authInfo);
    assert.equal(isAdministrator(actor), true);
    assert.deepEqual(Object.keys(actor.user).sort(), ['id', 'roles', 'username']);
    const guest = actorForIpc(info({ sub: 'guest:abc', actor: { kind: 'guest', id: 'guest:abc', roles: ['admin'] } }));
    assert.equal(isAdministrator(guest), false);
});

test('a grant without an actor is not a user session, whatever its subject or delegated claims say', () => {
    const noActor = { iss: 'ploinky-router', sub: 'user:sso:42', tool: TOOL, usr: { id: 'sso:42', username: 'root', roles: ['admin'] } };
    const authInfo = authInfoFromInvocation(noActor);
    assert.equal(authInfo.user.roles.includes('admin'), true);
    assert.equal(isAdministrator(authInfo), false);
    const agentCaller = authInfoFromInvocation({ iss: 'ploinky-router', sub: 'agent:AchillesIDE/dpuAgent', tool: TOOL, caller: { kind: 'agent', id: 'agent:AchillesIDE/dpuAgent', roles: ['agent'] }, usr: { id: 'sso:42', username: 'root', roles: ['admin'] } });
    assert.equal(agentCaller.agent.name, 'AchillesIDE/dpuAgent');
    assert.equal(isAdministrator(agentCaller), false);
});
