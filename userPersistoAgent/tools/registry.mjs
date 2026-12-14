import { getProfile, authorizeCapability, requireActiveActor } from '../lib/authorization.mjs';
import { updateUser, listUsers, listRoles, setUserRoles } from '../lib/users.mjs';
import * as passkey from '../lib/auth/passkey.mjs';
import * as totp from '../lib/auth/totp.mjs';
import { consumeOperationGrant } from '../lib/auth/operationGrants.mjs';
import * as credits from '../lib/credits.mjs';
import * as billing from '../lib/billing.mjs';
import { getSettings as getAgentSettings, saveSettings as saveAgentSettings } from '../lib/settings.mjs';
import { getStore } from '../lib/store.mjs';
import { describeOriginPolicy, environmentPolicyOverrides, getAuthPolicy, isAuthMethodEnabled, updateAuthPolicy } from '../lib/policy.mjs';
import * as oidcClients from '../lib/oidc/clients.mjs';
import { getGoogleStatus } from '../lib/auth/google.mjs';
import { getEmailAuthCodeStatus } from '../lib/email-agent-client.mjs';
import { getSignInReadiness } from '../lib/auth/signinReadiness.mjs';
import * as roles from '../lib/roles.mjs';

async function requireAdmin(context, capability = 'admin.users.manage') {
    const actor = requireActor(context);
    await requireActiveActor(actor, capability);
    return actor;
}

function requireDelegatedUser(context) {
    if (!context.delegatedUser) {
        throw Object.assign(new Error('User delegation is required.'), {
            code: 'delegation_required',
            statusCode: 403,
        });
    }
}

async function requireAuthMethod(method) {
    if (!(await isAuthMethodEnabled(method))) {
        throw Object.assign(new Error(`${method} authentication is not enabled.`), {
            code: 'auth_method_disabled',
            statusCode: 404,
        });
    }
}

function requireActor(context) {
    if (!context.actorUserId) {
        throw Object.assign(new Error('Authenticated user is required.'), {
            code: 'authentication_required',
            statusCode: 401,
        });
    }
    return context.actorUserId;
}

async function requireOwnedUser(args, context, capability = 'admin.billing.manage') {
    const actor = requireActor(context);
    await requireActiveActor(actor);
    const target = String(args.userId || '').trim();
    if (!target) throw Object.assign(new Error('userId is required.'), { code: 'user_id_required', statusCode: 400 });
    if (target !== actor) await requireAdmin(context, capability);
    return target;
}

const HANDLERS = {
    userpersisto_profile_get: async (_args, context) => {
        const actor = requireActor(context);
        await requireActiveActor(actor);
        return getProfile(actor);
    },
    userpersisto_profile_update: async (args, context) => {
        const actor = requireActor(context);
        await requireActiveActor(actor);
        await updateUser(actor, {
            ...(Object.prototype.hasOwnProperty.call(args, 'username') ? { username: args.username } : {}),
            ...(Object.prototype.hasOwnProperty.call(args, 'displayName') ? { displayName: args.displayName } : {}),
        }, { actorId: actor });
        return getProfile(actor);
    },
    userpersisto_authorize_capability: async (args) => authorizeCapability({
        userId: args.userId,
        capability: args.capability,
        resource: args.resource || ''
    }),
    userpersisto_active_admin_ids: async (_args, context) => {
        if (!context.agentId || context.agentDependency !== true || context.delegatedUser) {
            throw Object.assign(new Error('A declared agent dependency is required.'), { statusCode: 403 });
        }
        return { userIds: await roles.activeAdministratorIds() };
    },
    userpersisto_user_list: async (args, context) => {
        await requireAdmin(context);
        const result = await listUsers({
            start: args.start ?? 0,
            pageSize: args.pageSize ?? 50,
            search: args.search ?? '',
            excludeOnlyRole: args.excludeOnlyRole ?? '',
            includeRoleCounts: args.includeRoleCounts ?? false,
        });
        return { ...result, availableRoles: (await listRoles()).map((role) => role.name) };
    },
    userpersisto_delegated_user_list: (args, context) => {
        requireDelegatedUser(context);
        return HANDLERS.userpersisto_user_list(args, context);
    },
    userpersisto_user_update: async (args, context) => {
        const actorId = await requireAdmin(context);
        return updateUser(args.userId, {
            email: args.email,
            username: args.username,
            displayName: args.displayName,
            status: args.status,
            roles: args.roles,
        }, { actorId });
    },
    userpersisto_user_roles_update: async (args, context) => {
        await requireAdmin(context);
        return setUserRoles(args.userId, args.roles, { actorId: context.actorUserId });
    },
    userpersisto_roles_list: async (_args, context) => roles.listRoleCatalog({ actorId: requireActor(context) }),
    userpersisto_role_create: async (args, context) => roles.createRole(args, { actorId: requireActor(context) }),
    userpersisto_role_update: async (args, context) => roles.updateRole(args, { actorId: requireActor(context) }),
    userpersisto_role_delete: async (args, context) => roles.deleteRole(args, { actorId: requireActor(context) }),
    // Enrollment starts only with a single-use grant from fresh My Account
    // re-authentication, bound to this actor, operation and account generation.
    userpersisto_passkey_registration_options: async (args, context) => {
        await requireAuthMethod('passkey');
        const actor = requireActor(context);
        await requireActiveActor(actor);
        const { generation } = await consumeOperationGrant({ userId: actor, operation: 'passkey.register', grant: args.grant });
        return passkey.registrationOptions({ userId: actor, origin: args.origin, rpId: args.rpId, generation });
    },
    userpersisto_passkey_registration_verify: async (args, context) => {
        await requireAuthMethod('passkey');
        const actor = requireActor(context);
        await requireActiveActor(actor);
        return passkey.registrationVerify({
            userId: actor,
            attestation: args.attestation,
            challengeKey: args.challengeKey,
            origin: args.origin,
        });
    },
    userpersisto_totp_setup_start: async (args, context) => {
        await requireAuthMethod('totp');
        const actor = requireActor(context);
        await requireActiveActor(actor);
        const { generation } = await consumeOperationGrant({ userId: actor, operation: 'totp.enroll', grant: args.grant });
        return totp.setupStart({ userId: actor, generation });
    },
    userpersisto_totp_setup_verify: async (args, context) => {
        await requireAuthMethod('totp');
        const actor = requireActor(context);
        await requireActiveActor(actor);
        return totp.setupVerify({ userId: actor, token: args.token, setupId: args.setupId });
    },
    credits_apply: async (args, context) => {
        const { agentId } = context;
        if (!agentId || context.agentDependency !== true) {
            throw Object.assign(new Error('The calling agent must declare a dependency on this service.'), { statusCode: 403 });
        }
        const { userId, operation, referenceId: operationId, reason, amount } = args;
        if (typeof operationId !== 'string' || !operationId.trim() || operationId !== operationId.trim()) {
            throw Object.assign(new Error('A stable credit operation reference is required.'), { statusCode: 400 });
        }
        const referenceId = `${agentId}:${operationId}`;
        if (operation === 'inspect-expiry') return credits.inspectCreditExpiry(userId, referenceId);
        if (!Number.isSafeInteger(amount) || amount < 1 || amount > 1000000 || typeof reason !== 'string' || !reason.trim() || reason.length > 256) {
            throw Object.assign(new Error('Invalid credit operation amount or reason.'), { statusCode: 400 });
        }
        const input = { userId, amount, reason, referenceId, actorId: agentId };
        if (operation === 'grant') return credits.grant({ ...input, expiresAt: args.expiresAt || '' });
        if (operation === 'refund') return credits.refundSpend(input);
        if (operation !== 'debit') throw Object.assign(new Error('Invalid credit operation.'), { statusCode: 400 });
        try {
            await credits.reserve(input);
        } catch (error) {
            if (error.code !== 'insufficient_credits') throw error;
            return { insufficient: true, missing: amount - error.available };
        }
        return credits.commit(input);
    },
    userpersisto_credits_balance: async (args, context) => {
        const actor = requireActor(context);
        await requireActiveActor(actor);
        const target = args.userId && args.userId !== actor
            ? (await requireAdmin(context), args.userId)
            : actor;
        return credits.getBalance(target, { includeExpiring: args.includeExpiring === true });
    },
    userpersisto_credits_grant: async (args, context) => {
        await requireAdmin(context, 'admin.billing.manage');
        return credits.grant({
            userId: args.userId,
            amount: args.amount,
            reason: args.reason || '',
            referenceId: args.referenceId || '',
            actorId: context.actorUserId
        });
    },
    userpersisto_delegated_credits_grant: (args, context) => {
        requireDelegatedUser(context);
        return HANDLERS.userpersisto_credits_grant(args, context);
    },
    userpersisto_credits_reserve: async (args, context) => credits.reserve({
        userId: await requireOwnedUser(args, context),
        amount: args.amount,
        reason: args.reason || '',
        referenceId: args.referenceId || ''
    }),
    userpersisto_credits_commit: async (args, context) => credits.commit({
        userId: await requireOwnedUser(args, context),
        amount: args.amount,
        referenceId: args.referenceId || ''
    }),
    userpersisto_credits_release: async (args, context) => credits.release({
        userId: await requireOwnedUser(args, context),
        amount: args.amount,
        referenceId: args.referenceId || ''
    }),
    userpersisto_credits_refund: async (args, context) => {
        await requireAdmin(context, 'admin.billing.manage');
        return credits.refund({
            userId: args.userId,
            amount: args.amount,
            reason: args.reason || '',
            referenceId: args.referenceId || '',
            actorId: context.actorUserId
        });
    },
    userpersisto_credits_ledger: async (args, context) => {
        const actor = requireActor(context);
        await requireActiveActor(actor);
        const target = args.userId && args.userId !== actor
            ? (await requireAdmin(context), args.userId)
            : actor;
        return credits.ledger({ userId: target, start: args.start || 0, pageSize: args.pageSize || 100 });
    },
    userpersisto_billing_credits_offer: async (_args, context) => {
        await requireActiveActor(requireActor(context));
        return billing.getCreditOffer();
    },
    userpersisto_billing_credit_price_get: async (_args, context) => {
        await requireAdmin(context, 'admin.billing.manage');
        return billing.getCreditOfferSettings();
    },
    userpersisto_billing_credit_price_set: async (args, context) => {
        const actor = await requireAdmin(context, 'admin.billing.manage');
        return billing.setCreditOfferSettings(args, actor);
    },
    userpersisto_billing_checkout_create: async (args, context) => {
        const actor = requireActor(context);
        await requireActiveActor(actor);
        return billing.createCheckout({
            userId: actor,
            kind: args.kind,
            uiMode: args.uiMode || 'hosted',
            returnUrl: args.returnUrl,
            quantity: args.quantity ?? 1,
            idempotencyKey: args.idempotencyKey || '',
        });
    },
    userpersisto_billing_checkout_verify: async (args, context) => {
        const userId = requireActor(context);
        await requireActiveActor(userId);
        return billing.verifyCheckout({ userId, sessionId: args.sessionId });
    },
    userpersisto_billing_stripe_webhook_process: async (args) => billing.processStripeWebhook({
        rawBody: args.rawBody,
        signatureHeader: args.signatureHeader
    }),
    userpersisto_billing_subscription_get: async (args, context) => {
        const actor = requireActor(context);
        await requireActiveActor(actor);
        const target = args.userId && args.userId !== actor
            ? (await requireAdmin(context), args.userId)
            : actor;
        return billing.getSubscription(target);
    },
    userpersisto_billing_checkout_reconcile: async (args, context) => {
        const actorId = await requireAdmin(context, 'admin.billing.manage');
        return billing.reconcileCheckoutEvent({ eventId: args.eventId, actorId });
    },
    userpersisto_billing_events_list: async (args, context) => {
        await requireAdmin(context, 'admin.billing.manage');
        return billing.listBillingEvents({ start: args.start || 0, pageSize: args.pageSize || 100 });
    },
    userpersisto_config_get: async (_args, context) => {
        await requireAdmin(context, 'admin.agentSettings.manage');
        return getAgentSettings();
    },
    userpersisto_config_set: async (args, context) => {
        await requireAdmin(context, 'admin.agentSettings.manage');
        await saveAgentSettings(args);
        return getAgentSettings();
    },
    userpersisto_auth_policy_get: async (_args, context) => {
        await requireAdmin(context, 'admin.agentSettings.manage');
        const policy = await getAuthPolicy();
        // `allowedRedirectOrigins` stays the writable explicit list; managed and
        // effective origins and email delivery availability are separate
        // read-only provenance.
        return {
            ...policy,
            registrationRole: 'selfRegistered',
            environmentOverrides: environmentPolicyOverrides(),
            emailDeliveryAvailable: (await getEmailAuthCodeStatus()).available === true,
            ...await describeOriginPolicy(policy),
        };
    },
    userpersisto_auth_policy_set: async (args, context) => {
        const actorId = await requireAdmin(context, 'admin.agentSettings.manage');
        return updateAuthPolicy(args, { actorId });
    },
    userpersisto_google_status: async (_args, context) => {
        await requireAdmin(context, 'admin.agentSettings.manage');
        return getGoogleStatus();
    },
    // Read-only account inventory plus provider readiness: both administrator
    // capabilities are required, and the result carries counts and IDs only.
    userpersisto_signin_readiness: async (args, context) => {
        await requireAdmin(context);
        await requireAdmin(context, 'admin.agentSettings.manage');
        return getSignInReadiness({ origin: args.origin });
    },
    userpersisto_oidc_clients_list: async (args, context) => oidcClients.listOidcClients(args, { actorId: requireActor(context) }),
    userpersisto_oidc_client_create: async (args, context) => oidcClients.createOidcClient(args, { actorId: requireActor(context) }),
    userpersisto_oidc_client_update: async (args, context) => oidcClients.updateOidcClient(args.client_id, args, { actorId: requireActor(context) }),
    userpersisto_oidc_client_delete: async (args, context) => oidcClients.deleteOidcClient(args.client_id, { actorId: requireActor(context) }),
    userpersisto_oidc_client_rotate_secret: async (args, context) => oidcClients.rotateOidcClientSecret(args.client_id, { actorId: requireActor(context) }),
    userpersisto_oidc_status: async (_args, context) => oidcClients.getOidcStatus({ actorId: requireActor(context) }),
    userpersisto_audit_events_list: async (args, context) => {
        await requireAdmin(context);
        const store = await getStore();
        return store.select('auditEvent', args.actorId ? { actorId: args.actorId } : {}, {
            sortBy: 'timestamp',
            descending: true,
            start: args.start || 0,
            pageSize: args.pageSize || 100
        });
    }
};

export function registerTools(map) {
    for (const [name, handler] of Object.entries(map || {})) {
        HANDLERS[name] = handler;
    }
}

export function hasTool(name) {
    return typeof HANDLERS[name] === 'function';
}

export async function runTool(name, args = {}, context = {}) {
    const handler = HANDLERS[name];
    if (!handler) {
        throw new Error(`Unknown tool: ${name}`);
    }
    return handler(args, context);
}
