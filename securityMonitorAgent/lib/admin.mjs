// The administrator check of every tool (plan 4.3 "Admin tools"). It works on the normalized authentication info that
// `authInfoFromInvocation` builds from the verified invocation grant (Agent/lib/invocation-auth.mjs), never on anything
// the caller declared. It does not copy Workspace Monitor's helper: a user name, a user id or a principal id never
// stands in for the role.
//
// A caller is an administrator only when all of these hold:
//   - there is a verified invocation and its actor is a user (not a guest, not an agent);
//   - the roles of the user include `admin`;
//   - neither the roles of the user nor the roles of the actor include `guest`.
import { fail } from './errors.mjs';

function roles(value) {
    return Array.isArray(value) ? value.map((role) => String(role || '').trim().toLowerCase()).filter(Boolean) : [];
}

// The Router puts an `actor` in every invocation it mints (cli/server/security/tokens/RouterRequestTokenService.js,
// `actor: normalizeActor(actor)`), so a grant without one is not a user session. A user-shaped subject never stands in for it.
function actorKindOf(authInfo) {
    const kind = authInfo?.invocation?.actor?.kind;
    return typeof kind === 'string' ? kind.trim().toLowerCase() : '';
}

export function isAdministrator(authInfo) {
    if (!authInfo || typeof authInfo !== 'object' || !authInfo.invocation || typeof authInfo.invocation !== 'object') return false;
    const user = authInfo.user;
    if (!user || typeof user !== 'object' || String(user.id || '').trim() === '') return false;
    if (actorKindOf(authInfo) !== 'user') return false;
    const userRoles = roles(user.roles);
    const actorRoles = roles(authInfo.invocation.actor?.roles);
    if (userRoles.includes('guest') || actorRoles.includes('guest')) return false;
    return userRoles.includes('admin');
}

export function assertAdministrator(authInfo) {
    if (!isAdministrator(authInfo)) throw fail('access_denied', 'Access denied: the Security Monitor requires an administrator.');
}

// What the monitor records about an administrator: the verified identity only, never display text the user chose.
export function identityOf(authInfo) {
    const user = authInfo?.user || {};
    return { id: String(user.id || '').slice(0, 256), name: String(user.username || user.id || '').slice(0, 256) };
}

// The actor that travels over the local socket: the administrator's verified identity and roles, nothing else.
export function actorForIpc(authInfo) {
    const user = authInfo?.user || {};
    return {
        kind: 'user',
        user: { id: String(user.id || ''), username: String(user.username || ''), roles: roles(user.roles) },
        invocation: {
            subject: String(authInfo?.invocation?.subject || ''),
            tool: String(authInfo?.invocation?.tool || ''),
            actor: { kind: String(authInfo?.invocation?.actor?.kind || ''), roles: roles(authInfo?.invocation?.actor?.roles) },
        },
    };
}
