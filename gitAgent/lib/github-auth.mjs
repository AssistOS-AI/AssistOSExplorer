import { robotContext, readRobotCredentials, updateRobotCredentials, deleteRobotCredentials } from './robot-credentials.mjs';
import { stateFile, readJsonFile, writeJsonFile } from './robot-state.mjs';
const GITHUB_DEVICE_CODE_URL = 'https://github.com/login/device/code';
const GITHUB_ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const GITHUB_USER_URL = 'https://api.github.com/user';
const GITHUB_EMAILS_URL = 'https://api.github.com/user/emails';
const DEFAULT_CLIENT_ID = 'Ov23liRKJjJHqo3zOOI6';
const DEFAULT_SCOPE = 'repo workflow read:user user:email';
function sanitizeUser(user = {}) {
  return {
    id: Number.isFinite(Number(user.id)) ? Number(user.id) : null,
    login: isNonEmptyString(user.login) ? user.login.trim() : '',
    name: isNonEmptyString(user.name) ? user.name.trim() : '',
    email: isNonEmptyString(user.email) ? user.email.trim() : '',
    avatarUrl: isNonEmptyString(user.avatarUrl) ? user.avatarUrl.trim() : '',
    profileUrl: isNonEmptyString(user.profileUrl) ? user.profileUrl.trim() : ''
  };
}

const isNonEmptyString = value => typeof value === 'string' && Boolean(value.trim());
async function postGitHubForm(url, body) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(20000),
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams(body)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = payload?.error_description || payload?.error || `GitHub request failed (${response.status})`;
    throw new Error(String(detail));
  }
  return payload;
}

async function fetchGitHubJson(url, token) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(20000),
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'ploinky-git-agent'
    }
  });
  if (!response.ok) {
    throw new Error(`GitHub API request failed (${response.status}). Check the token and its permissions.`);
  }
  return response.json();
}

export async function fetchGithubUserProfile(accessToken) {
  const [userPayload, emailsPayload] = await Promise.all([
    fetchGitHubJson(GITHUB_USER_URL, accessToken),
    fetchGitHubJson(GITHUB_EMAILS_URL, accessToken).catch(() => [])
  ]);
  const primaryEmail = Array.isArray(emailsPayload)
    ? emailsPayload.find((entry) => entry?.primary && entry?.verified)?.email
        || emailsPayload.find((entry) => entry?.verified)?.email
        || emailsPayload.find((entry) => entry?.email)?.email
        || ''
    : '';
  return sanitizeUser({
    id: userPayload?.id,
    login: userPayload?.login,
    name: userPayload?.name || userPayload?.login || '',
    email: userPayload?.email || primaryEmail || '',
    avatarUrl: userPayload?.avatar_url || '',
    profileUrl: userPayload?.html_url || ''
  });
}


export async function getGithubAuthStatus(options = {}) {
    const context = await robotContext(options);
    const credentials = context.robot.credentials || {};
    const file = stateFile(options.workspaceRoot, options.authInfo, 'pending', context.robot.id);
    let pending = await readJsonFile(options.workspaceRoot, file, null);
    if (pending?.expiresAt <= Date.now()) pending = null;
    const methods = credentials.methods || {};
    const tokenStored = Boolean(credentials.readable !== false && (methods.github || methods.token));
    return { ok: true, configured: true, connected: tokenStored, tokenStored,
        robot: context.robot, robots: context.robots, activeRobotId: context.activeRobotId, selectionReset: context.selectionReset,
        connection: tokenStored ? { source: credentials.activeMethod || 'token', user: { ...credentials.githubUser, name: credentials.name, email: credentials.email }, scope: '' } : null,
        pending: pending ? { userCode: pending.userCode, verificationUri: pending.verificationUri, interval: pending.interval, expiresAt: pending.expiresAt } : null };
}

export async function beginGithubDeviceFlow(options = {}) {
    const context = await robotContext(options);
    const scoped = { ...options, robotId: context.robot.id };
    const payload = await postGitHubForm(GITHUB_DEVICE_CODE_URL, { client_id: DEFAULT_CLIENT_ID, scope: DEFAULT_SCOPE });
    if (!isNonEmptyString(payload.device_code) || !isNonEmptyString(payload.user_code)) throw new Error('GitHub did not provide a device code. Try connecting again.');
    await writeJsonFile(options.workspaceRoot, stateFile(options.workspaceRoot, options.authInfo, 'pending', context.robot.id), {
        deviceCode: payload.device_code, userCode: payload.user_code,
        verificationUri: 'https://github.com/login/device', interval: Math.max(5, Number(payload.interval) || 5),
        expiresAt: Date.now() + (Number(payload.expires_in) || 900) * 1000,
    });
    return getGithubAuthStatus(scoped);
}

export async function pollGithubDeviceFlow(options = {}) {
    const context = await robotContext(options);
    const scoped = { ...options, robotId: context.robot.id };
    const file = stateFile(options.workspaceRoot, options.authInfo, 'pending', context.robot.id);
    const pending = await readJsonFile(options.workspaceRoot, file, null);
    if (!pending || pending.expiresAt <= Date.now()) return getGithubAuthStatus(scoped);
    const payload = await postGitHubForm(GITHUB_ACCESS_TOKEN_URL, { client_id: DEFAULT_CLIENT_ID, device_code: pending.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
    if (payload.error === 'slow_down') {
        await writeJsonFile(options.workspaceRoot, file, { ...pending, interval: pending.interval + 5 });
    } else if (payload.error && payload.error !== 'authorization_pending') {
        await writeJsonFile(options.workspaceRoot, file, null);
        throw new Error('GitHub authorization ended. Connect again.');
    } else if (payload.access_token) {
        const user = await fetchGithubUserProfile(payload.access_token);
        await updateRobotCredentials({ ...scoped, token: payload.access_token, method: 'github', activeMethod: 'github', githubLogin: user.login, githubUser: user,
            name: context.robot.credentials?.name || user.name, email: context.robot.credentials?.email || user.email });
        await writeJsonFile(options.workspaceRoot, file, null);
    }
    return getGithubAuthStatus(scoped);
}

export async function disconnectGithubAuth(options = {}) {
    const context = await robotContext(options);
    const scoped = { ...options, robotId: context.robot.id };
    if (options.method) await updateRobotCredentials({ ...scoped, removeMethod: true });
    else await deleteRobotCredentials(scoped);
    await writeJsonFile(options.workspaceRoot, stateFile(options.workspaceRoot, options.authInfo, 'pending', context.robot.id), null);
    return getGithubAuthStatus(scoped);
}

export async function getGithubAuthAccessToken(options = {}) {
    return (await readRobotCredentials(options)).token || '';
}

export async function storeManualGitAuthToken(options = {}) {
    const context = await robotContext(options);
    const user = await fetchGithubUserProfile(options.token);
    await updateRobotCredentials({ ...options, robotId: context.robot.id, method: 'token', activeMethod: 'token', githubLogin: user.login,
        name: options.name || context.robot.credentials?.name || user.name, email: options.email || context.robot.credentials?.email || user.email });
    return getGithubAuthStatus({ ...options, robotId: context.robot.id });
}
