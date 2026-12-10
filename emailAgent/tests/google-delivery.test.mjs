import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authCodeMessage } from '../lib/authCodeMessage.mjs';
import { passwordResetMessage } from '../lib/passwordResetMessage.mjs';
import { authCodeStatus, providerStatus, sendAuthCode, sendTemplate, sendTest, sendText } from '../lib/delivery.mjs';
import { getSettings, saveSettings } from '../lib/settings.mjs';

const credentials = {
    GOOGLE_CLIENT_ID: 'test-client-id',
    GOOGLE_CLIENT_SECRET: 'test-google-client-secret',
    GOOGLE_REFRESH_TOKEN: 'test-google-refresh-token',
    GOOGLE_FROM_EMAIL: 'sender@example.test',
};

async function configureGoogle(t, settings = {}) {
    const root = await mkdtemp(join(tmpdir(), 'emailagent-google-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    process.env.EMAILAGENT_SETTINGS_KEY = 'google-fixture-settings-key';
    process.env.EMAILAGENT_SETTINGS_FILE = join(root, 'settings.enc.json');
    await saveSettings({ EMAIL_PROVIDER: 'google', EMAIL_AUTH_CODE_TEMPLATE_ID: 'invalid-template', ...credentials, ...settings });
}

test('Google provider sends codes and text/HTML through Gmail with refreshed OAuth credentials', async (t) => {
    await configureGoogle(t);
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        requests.push({ url, options });
        if (url === 'https://oauth2.googleapis.com/token') {
            assert.deepEqual(Object.fromEntries(options.body), {
                grant_type: 'refresh_token',
                client_id: credentials.GOOGLE_CLIENT_ID,
                client_secret: credentials.GOOGLE_CLIENT_SECRET,
                refresh_token: credentials.GOOGLE_REFRESH_TOKEN,
            });
            return Response.json({ access_token: 'oauth-access-fixture' });
        }
        assert.equal(url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
        assert.equal(options.headers.Authorization, 'Bearer oauth-access-fixture');
        return Response.json({ id: 'gmail-message-fixture' });
    });

    assert.deepEqual(await providerStatus(), { provider: 'google', configured: true, fromEmail: 'sender@example.test' });
    assert.deepEqual(await authCodeStatus(), { available: true });
    await assert.rejects(sendTemplate({ to: 'recipient@example.test', templateId: '12' }), /Hosted templates require Mailjet/);
    await assert.rejects(sendText({ to: 'recipient@example.test,other@example.test', subject: 'Test', text: 'Body' }), /to must be a valid/);
    assert.equal(requests.length, 0);

    const code = authCodeMessage({ code: '123456', purpose: 'signup-verification' });
    assert.deepEqual(await sendAuthCode('recipient@example.test', code), { providerMessageId: 'gmail-message-fixture' });
    const verification = Buffer.from(JSON.parse(requests[1].options.body).raw, 'base64url').toString();
    assert.match(verification, /From: Ploinky <sender@example.test>\r\n/);
    assert.match(verification, /To: recipient@example.test\r\n/);
    assert.match(verification, /Subject: Verify your email to finish creating your account\r\n/);
    assert.match(verification, /123456/);

    const resetUrl = 'https://account.example.test/reset#token=example';
    const reset = passwordResetMessage({ resetUrl });
    await sendText({ to: 'recipient@example.test', ...reset, trackClicks: 'disabled', trackOpens: 'disabled' });
    const resetMime = Buffer.from(JSON.parse(requests[3].options.body).raw, 'base64url').toString();
    assert.match(resetMime, /Content-Type: multipart\/alternative/);
    assert.match(resetMime, /Content-Type: text\/plain/);
    assert.match(resetMime, /Content-Type: text\/html/);
    assert.ok(resetMime.replace(/=\r\n/g, '').replaceAll('=3D', '=').includes(resetUrl));
    assert.equal(requests.length, 4);
});

test('Google credentials remain encrypted and rejected OAuth does not send or disclose secrets', async (t) => {
    await configureGoogle(t);
    await saveSettings({ GOOGLE_REFRESH_TOKEN: '' });
    const disk = await readFile(process.env.EMAILAGENT_SETTINGS_FILE, 'utf8');
    const view = await getSettings();
    for (const name of ['GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN']) {
        assert.equal(view[name], '********');
        assert.ok(!disk.includes(credentials[name]));
    }

    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
        error: 'invalid_grant',
        error_description: credentials.GOOGLE_REFRESH_TOKEN,
    }, { status: 400 }));
    await assert.rejects(sendText({ to: 'recipient@example.test', subject: 'Test', text: 'Body' }), {
        message: 'Google authorization expired or was revoked. Authorize the sender again and update the refresh token.',
    });
    assert.equal(fetch.mock.callCount(), 1);
    await saveSettings({ remove: ['GOOGLE_REFRESH_TOKEN'] });
    assert.equal((await providerStatus()).configured, false);
    assert.deepEqual(await authCodeStatus(), { available: false });
});

test('a draft test can send via Google while Mailjet remains active and saved settings stay intact', async (t) => {
    await configureGoogle(t, {
        EMAIL_PROVIDER: 'mailjet', MAILJET_API_KEY: 'test-key', MAILJET_API_SECRET: 'test-secret',
        MAILJET_FROM_EMAIL: 'mailjet@example.test',
    });
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'fixture-access' });
        assert.equal(url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
        const message = Buffer.from(JSON.parse(options.body).raw, 'base64url').toString();
        assert.match(message, /From: Draft <sender@example.test>/);
        return Response.json({ id: 'test-gmail-id' });
    });
    assert.deepEqual(await sendTest('recipient@example.test', { EMAIL_PROVIDER: 'google', GOOGLE_FROM_NAME: 'Draft' }), {
        providerMessageId: 'test-gmail-id',
    });
    assert.deepEqual(await providerStatus(), { provider: 'mailjet', configured: true, fromEmail: 'mailjet@example.test' });
    assert.equal((await getSettings()).GOOGLE_FROM_NAME, '');
});

test('an interrupted Gmail send acknowledgment stays unknown while a clear rejection fails', async (t) => {
    await configureGoogle(t);
    const message = { to: 'recipient@example.test', subject: 'Reset', text: 'Reset password' };
    const fetch = t.mock.method(globalThis, 'fetch', async (url) => {
        if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'fixture-access' });
        return { ok: true, status: 200, json: async () => { throw new Error('incomplete response'); } };
    });
    assert.deepEqual(await sendText(message), { delivery: 'unknown' });
    fetch.mock.mockImplementation(async (url) => {
        if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'fixture-access' });
        throw new Error('connection dropped while sending');
    });
    assert.deepEqual(await sendText(message), { delivery: 'unknown' });
    fetch.mock.mockImplementation(async (url) => {
        if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'fixture-access' });
        return Response.json({}, { status: 403 });
    });
    await assert.rejects(sendText(message), /HTTP 403/);
});
