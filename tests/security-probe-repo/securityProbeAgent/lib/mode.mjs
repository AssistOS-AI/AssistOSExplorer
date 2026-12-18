import { fail } from './errors.mjs';

export const WORKSPACE_MODE_ENV = 'SECURITY_PROBE_WORKSPACE_MODE';
export const PROFILE_ENV_NAMES = Object.freeze([
    'PLOINKY_PROFILE',
    'PLOINKY_WORKSPACE_PROFILE',
    'PLOINKY_PROFILE_ENV',
    'PLOINKY_ENV',
    'NODE_ENV',
]);
export const WORKSPACE_MODES = Object.freeze(['read-only-shared', 'disposable-test']);
export const READ_ONLY_ALLOWED_TOOLS = Object.freeze([
    'security_probe_status',
    'security_probe_catalog',
    'security_probe_history',
]);
const READ_ONLY_SET = new Set(READ_ONLY_ALLOWED_TOOLS);
const SHARED_PROFILES = new Set(['default', 'dev', 'development', 'qa', 'prod', 'production', 'staging', 'shared']);
const SHARED_TARGET_ENVS = new Set(['qa', 'prod', 'production', 'staging', 'shared']);

export function resolveWorkspaceMode(env = process.env) {
    const raw = env?.[WORKSPACE_MODE_ENV];
    if (typeof raw !== 'string' || raw.trim() === '') {
        return {
            ok: false,
            mode: null,
            code: 'workspace_mode_missing',
            reason: `${WORKSPACE_MODE_ENV} is not set; failing closed.`,
        };
    }
    const mode = raw.trim();
    if (!WORKSPACE_MODES.includes(mode)) {
        return {
            ok: false,
            mode: null,
            code: 'workspace_mode_invalid',
            reason: `${WORKSPACE_MODE_ENV} has unknown value "${mode.slice(0, 64)}"; failing closed.`,
        };
    }
    if (mode === 'disposable-test') {
        const directProfile = String(env?.PLOINKY_PROFILE || '').trim().toLowerCase();
        if (directProfile && SHARED_PROFILES.has(directProfile)) {
            return {
                ok: false,
                mode: null,
                code: 'workspace_mode_conflict',
                reason: `Conflicting configuration: disposable-test cannot run under PLOINKY_PROFILE="${directProfile}".`,
            };
        }
        for (const varName of ['PLOINKY_WORKSPACE_PROFILE', 'PLOINKY_PROFILE_ENV', 'PLOINKY_ENV', 'NODE_ENV']) {
            const val = String(env?.[varName] || '').trim().toLowerCase();
            if (!val) continue;
            // Ploinky sets PLOINKY_PROFILE_ENV='development' for default/dev local boxes; allow that ONLY when PLOINKY_PROFILE is not a shared profile and PROD is false,
            // while rejecting qa/prod/production/staging/shared everywhere and rejecting default/dev in PLOINKY_WORKSPACE_PROFILE.
            const blockedSet = varName === 'PLOINKY_WORKSPACE_PROFILE' ? SHARED_PROFILES : SHARED_TARGET_ENVS;
            if (blockedSet.has(val)) {
                return {
                    ok: false,
                    mode: null,
                    code: 'workspace_mode_conflict',
                    reason: `Conflicting configuration: disposable-test cannot run under ${varName}="${val}".`,
                };
            }
        }
        const prodFlag = String(env?.PLOINKY_PROD || '').trim().toLowerCase();
        const boxProdFlag = String(env?.PROD || '').trim().toLowerCase();
        if (prodFlag === '1' || prodFlag === 'true' || boxProdFlag === '1' || boxProdFlag === 'true') {
            return {
                ok: false,
                mode: null,
                code: 'workspace_mode_conflict',
                reason: 'Conflicting configuration: disposable-test cannot run when PROD/PLOINKY_PROD is active.',
            };
        }
        if (String(env?.SECURITY_PROBE_READ_ONLY_LOCK || '').trim() === '1') {
            return {
                ok: false,
                mode: null,
                code: 'workspace_mode_conflict',
                reason: 'Conflicting configuration: read-only lock is active.',
            };
        }
    }
    return { ok: true, mode, code: null, reason: null };
}

export function isToolAllowedInMode(toolName, env = process.env) {
    const resolved = resolveWorkspaceMode(env);
    if (!resolved.ok) return { allowed: false, ...resolved };
    if (resolved.mode === 'read-only-shared' && !READ_ONLY_SET.has(toolName)) {
        return {
            allowed: false,
            mode: resolved.mode,
            code: 'read_only_shared_mode',
            reason: `Tool "${toolName}" is blocked in read-only-shared mode.`,
        };
    }
    return { allowed: true, mode: resolved.mode, code: null, reason: null };
}

export function assertToolAllowedInMode(toolName, env = process.env) {
    const check = isToolAllowedInMode(toolName, env);
    if (!check.allowed) throw fail(check.code || 'access_denied', check.reason);
    return check.mode;
}
