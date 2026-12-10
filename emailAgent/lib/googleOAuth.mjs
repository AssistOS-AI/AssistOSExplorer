import { createHash, randomBytes } from 'node:crypto';
import { GOOGLE_ADDRESS } from './delivery.mjs';
import { beginGoogleAuthorization, claimGoogleAuthorization, saveGoogleConnection } from './settings.mjs';

const CALLBACK_PATH = '/emailAgent/IDE-plugins/email-agent-settings/google-callback.html';
const SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const STATE_VALUE = /^[A-Za-z0-9_-]{43}$/;

function randomValue() {
    return randomBytes(32).toString('base64url');
}

function hash(value) {
    return createHash('sha256').update(value).digest('base64url');
}

function callbackUri(value) {
    const url = URL.canParse(value) ? new URL(value) : null;
    if (!url || url.username || url.password || url.href !== url.origin + CALLBACK_PATH
        || (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname)))) {
        throw new Error('Open EmailAgent on HTTPS or localhost to connect Google.');
    }
    return url.href;
}

export async function startGoogleOAuth({ redirectUri, clientId, clientSecret, fromName }, actor) {
    if (!actor) throw new Error('An administrator session is required.');
    const callback = callbackUri(redirectUri);
    const browserProof = randomValue();
    const flow = await beginGoogleAuthorization((saved) => {
        const id = clientId?.trim() || saved.clientId;
        const secret = clientSecret?.trim() || (id === saved.clientId ? saved.clientSecret : '');
        if (!id || !secret) throw new Error('Enter the Google OAuth client ID and client secret.');
        return {
            id: randomValue(),
            verifier: randomValue(),
            proofHash: hash(browserProof),
            actor,
            expires: Date.now() + 10 * 60 * 1000,
            redirectUri: callback,
            clientId: id,
            clientSecret: secret,
            fromName: fromName?.trim() || '',
        };
    });

    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search = new URLSearchParams({
        client_id: flow.clientId,
        redirect_uri: flow.redirectUri,
        response_type: 'code',
        scope: `openid email ${SEND_SCOPE}`,
        access_type: 'offline',
        prompt: 'consent select_account',
        state: flow.id,
        code_challenge: hash(flow.verifier),
        code_challenge_method: 'S256',
    });
    return { authorizationUrl: url.href, state: flow.id, browserProof };
}

export async function completeGoogleOAuth({ state, browserProof, code, denied }, actor) {
    if (!actor || !STATE_VALUE.test(state) || !STATE_VALUE.test(browserProof)) {
        throw new Error('Invalid Google connection. Start again in Settings.');
    }
    const flow = await claimGoogleAuthorization({ id: state, actor, proofHash: hash(browserProof) });
    if (denied || !code) throw new Error('Google authorization was cancelled or denied.');

    const signal = AbortSignal.timeout(20000);
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        redirect: 'error',
        body: new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            client_id: flow.clientId,
            client_secret: flow.clientSecret,
            redirect_uri: flow.redirectUri,
            code_verifier: flow.verifier,
        }),
        signal,
    });
    const tokens = await tokenResponse.json().catch(() => null);
    if (!tokenResponse.ok || !tokens?.access_token || !tokens?.refresh_token) {
        throw new Error('Google did not grant offline access. Check the OAuth client settings and reconnect.');
    }
    if (!String(tokens.scope || '').split(/\s+/).includes(SEND_SCOPE)) {
        throw new Error('Google did not grant permission to send Gmail messages. Reconnect and allow Gmail sending.');
    }

    const profileResponse = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
        redirect: 'error',
        headers: { Authorization: `Bearer ${tokens.access_token}` },
        signal,
    });
    const profile = await profileResponse.json().catch(() => null);
    if (!profileResponse.ok || profile?.email_verified !== true || !GOOGLE_ADDRESS.test(profile.email || '')) {
        throw new Error('Google did not return a verified account email.');
    }
    return saveGoogleConnection(flow.id, {
        EMAIL_PROVIDER: 'google',
        GOOGLE_CLIENT_ID: flow.clientId,
        GOOGLE_CLIENT_SECRET: flow.clientSecret,
        GOOGLE_REFRESH_TOKEN: tokens.refresh_token,
        GOOGLE_FROM_EMAIL: profile.email,
        ...(flow.fromName ? { GOOGLE_FROM_NAME: flow.fromName } : {}),
    });
}
