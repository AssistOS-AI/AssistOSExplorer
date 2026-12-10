import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startGoogleOAuth, completeGoogleOAuth } from '../lib/googleOAuth.mjs';
import { getSecret, getSettings, saveSettings } from '../lib/settings.mjs';

const redirectUri = 'https://explorer.example.test/emailAgent/IDE-plugins/email-agent-settings/google-callback.html';
const clientId = 'test-client-id';
const clientSecret = 'test-client-secret';
const refreshToken = 'test-refresh-token';
const sendScope = 'https://www.googleapis.com/auth/gmail.send';

async function configure(t) {
    const root = await mkdtemp(join(tmpdir(), 'emailagent-oauth-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    process.env.EMAILAGENT_SETTINGS_KEY = 'oauth-test-key';
    process.env.EMAILAGENT_SETTINGS_FILE = join(root, 'settings.enc.json');
    await saveSettings({ MAILJET_FROM_EMAIL: 'mailjet@example.test' });
}

function googleResponses(t, { scope = sendScope, verified = true, onProfile } = {}) {
    return t.mock.method(globalThis, 'fetch', async (url, options) => {
        if (url === 'https://oauth2.googleapis.com/token') {
            return Response.json({ access_token: 'test-access-token', refresh_token: refreshToken, scope });
        }
        assert.equal(url, 'https://openidconnect.googleapis.com/v1/userinfo');
        assert.equal(options.headers.Authorization, 'Bearer test-access-token');
        await onProfile?.();
        return Response.json({ email: 'google@example.test', email_verified: verified });
    });
}

test('Google connection verifies browser, administrator and PKCE, then persists the selected sender', async (t) => {
    await configure(t);
    await assert.rejects(startGoogleOAuth({ redirectUri: redirectUri.replace('https:', 'http:'), clientId, clientSecret }, 'owner'), /HTTPS or localhost/);
    const attempt = await startGoogleOAuth({ redirectUri, clientId, clientSecret, fromName: 'Working account' }, 'owner');
    const url = new URL(attempt.authorizationUrl);
    assert.equal(url.origin, 'https://accounts.google.com');
    assert.equal(url.searchParams.get('state'), attempt.state);
    assert.equal(url.searchParams.get('redirect_uri'), redirectUri);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('access_type'), 'offline');
    assert.ok(url.searchParams.get('scope').includes(sendScope));
    assert.ok(!url.href.includes(clientSecret));
    assert.ok(!JSON.stringify(await getSettings()).includes(attempt.state));
    assert.equal((await getSettings()).EMAIL_PROVIDER, 'mailjet');

    const fetch = googleResponses(t);
    const input = { state: attempt.state, browserProof: attempt.browserProof, code: 'code-from-google' };
    await assert.rejects(completeGoogleOAuth(input, 'other-admin'), /different browser/);
    await assert.rejects(completeGoogleOAuth({ ...input, browserProof: 'a'.repeat(43) }, 'owner'), /different browser/);
    assert.equal(fetch.mock.callCount(), 0);

    const result = await completeGoogleOAuth(input, 'owner');
    const [, options] = fetch.mock.calls[0].arguments;
    assert.equal(options.body.get('code'), input.code);
    assert.equal(options.body.get('client_secret'), clientSecret);
    assert.equal(options.body.get('redirect_uri'), redirectUri);
    const challenge = createHash('sha256').update(options.body.get('code_verifier')).digest('base64url');
    assert.equal(challenge, url.searchParams.get('code_challenge'));
    assert.equal(result.EMAIL_PROVIDER, 'google');
    assert.equal(result.GOOGLE_FROM_EMAIL, 'google@example.test');
    assert.equal(result.GOOGLE_FROM_NAME, 'Working account');
    assert.equal(result.GOOGLE_REFRESH_TOKEN, '********');
    assert.equal(result.MAILJET_FROM_EMAIL, 'mailjet@example.test');
    assert.equal(await getSecret('GOOGLE_REFRESH_TOKEN'), refreshToken);
    const disk = await readFile(process.env.EMAILAGENT_SETTINGS_FILE, 'utf8');
    assert.ok(!disk.includes(refreshToken));
    assert.ok(!disk.includes(clientSecret));
    await assert.rejects(completeGoogleOAuth(input, 'owner'), /expired or belongs/);
    assert.equal(fetch.mock.callCount(), 2);
});

test('denied or superseded Google consent leaves the previous sending account available', async (t) => {
    await configure(t);
    await saveSettings({ EMAIL_PROVIDER: 'google', GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret,
        GOOGLE_FROM_EMAIL: 'existing@example.test', GOOGLE_REFRESH_TOKEN: 'existing-token' });
    const attempt = await startGoogleOAuth({ redirectUri }, 'owner');
    const input = { state: attempt.state, browserProof: attempt.browserProof, code: 'code-from-google' };
    await assert.rejects(completeGoogleOAuth({ ...input, denied: true }, 'owner'), /cancelled or denied/);
    assert.equal(await getSecret('GOOGLE_REFRESH_TOKEN'), 'existing-token');

    const next = await startGoogleOAuth({ redirectUri }, 'owner');
    const fetch = googleResponses(t, { onProfile: () => saveSettings({ EMAIL_PROVIDER: 'mailjet' }) });
    await assert.rejects(completeGoogleOAuth({ ...input, state: next.state, browserProof: next.browserProof }, 'owner'), /connection settings changed/);
    assert.equal(fetch.mock.callCount(), 2);
    assert.equal((await getSettings()).EMAIL_PROVIDER, 'mailjet');
    assert.equal(await getSecret('GOOGLE_REFRESH_TOKEN'), 'existing-token');
});

test('Google must grant Gmail sending and confirm the account email before activation', async (t) => {
    await configure(t);
    const missingScope = await startGoogleOAuth({ redirectUri, clientId, clientSecret }, 'owner');
    const fetch = googleResponses(t, { scope: 'openid email' });
    await assert.rejects(completeGoogleOAuth({ ...missingScope, code: 'authorization-code' }, 'owner'), /did not grant permission/);
    assert.equal(fetch.mock.callCount(), 1);
    fetch.mock.restore();

    const unverified = await startGoogleOAuth({ redirectUri, clientId, clientSecret }, 'owner');
    googleResponses(t, { verified: false });
    await assert.rejects(completeGoogleOAuth({ ...unverified, code: 'authorization-code' }, 'owner'), /verified account email/);
    assert.equal((await getSettings()).EMAIL_PROVIDER, 'mailjet');
    assert.equal(await getSecret('GOOGLE_REFRESH_TOKEN'), '');
});
