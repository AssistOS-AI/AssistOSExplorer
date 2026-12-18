import { fail } from './errors.mjs';

function roles(value) {
    return Array.isArray(value) ? value.map((role) => String(role || '').trim().toLowerCase()).filter(Boolean) : [];
}

function actorKindOf(authInfo) {
    const kind = authInfo?.invocation?.actor?.kind;
    return typeof kind === 'string' ? kind.trim().toLowerCase() : '';
}

export function isAdministrator(authInfo, expectedTool = null) {
    if (!authInfo || typeof authInfo !== 'object' || !authInfo.invocation || typeof authInfo.invocation !== 'object') return false;
    if (expectedTool !== null && expectedTool !== undefined) {
        const invokedTool = String(authInfo.invocation.tool || '').trim();
        if (invokedTool !== expectedTool) return false;
    }
    const user = authInfo.user;
    if (!user || typeof user !== 'object' || String(user.id || '').trim() === '') return false;
    if (actorKindOf(authInfo) !== 'user') return false;
    const userRoles = roles(user.roles);
    const actorRoles = roles(authInfo.invocation.actor?.roles);
    if (userRoles.includes('guest') || actorRoles.includes('guest')) return false;
    return userRoles.includes('admin');
}

export function assertAdministrator(authInfo, expectedTool = null) {
    if (!isAdministrator(authInfo, expectedTool)) {
        throw fail('access_denied', 'Access denied: the Security Probe requires a verified administrator session.');
    }
}

export function identityOf(authInfo) {
    const user = authInfo?.user || {};
    return {
        id: String(user.id || '').slice(0, 256),
        name: String(user.username || user.id || '').slice(0, 256),
    };
}

export function actorForIpc(authInfo) {
    const user = authInfo?.user || {};
    return {
        kind: 'user',
        user: {
            id: String(user.id || ''),
            username: String(user.username || ''),
            roles: roles(user.roles),
        },
        invocation: {
            subject: String(authInfo?.invocation?.subject || ''),
            tool: String(authInfo?.invocation?.tool || ''),
            workspaceId: String(authInfo?.invocation?.workspaceId || ''),
            actor: {
                kind: String(authInfo?.invocation?.actor?.kind || ''),
                roles: roles(authInfo?.invocation?.actor?.roles),
            },
        },
    };
}
