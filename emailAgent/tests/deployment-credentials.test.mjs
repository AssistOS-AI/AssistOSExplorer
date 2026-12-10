import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const folder = mkdtempSync(join(tmpdir(), 'emailagent-deployment-'));
process.env.EMAILAGENT_SETTINGS_KEY = 'deployment-credentials-unit-key';
process.env.EMAILAGENT_SETTINGS_FILE = join(folder, 'settings.enc.json');
const DEPLOYMENT = ['EMAILAGENT_MAILJET_API_KEY', 'EMAILAGENT_MAILJET_API_SECRET', 'EMAILAGENT_MAILJET_FROM_EMAIL'];
for (const name of DEPLOYMENT) delete process.env[name];

const { saveSettings } = await import('../lib/settings.mjs');
const { sendText, providerStatus } = await import('../lib/delivery.mjs');

function resetSettings(patch) {
    rmSync(process.env.EMAILAGENT_SETTINGS_FILE, { force: true });
    return saveSettings(patch);
}

async function withDeployment(values, run) {
    for (const name of DEPLOYMENT) delete process.env[name];
    Object.assign(process.env, values);
    try {
        return await run();
    } finally {
        for (const name of DEPLOYMENT) delete process.env[name];
    }
}

// Returns the Basic credential and sender Mailjet received, or the error when nothing was sent.
async function sent() {
    const original = globalThis.fetch;
    let request = null;
    globalThis.fetch = async (url, options) => {
        assert.equal(url, 'https://api.mailjet.com/v3.1/send');
        request = {
            credential: Buffer.from(options.headers.Authorization.replace(/^Basic /, ''), 'base64').toString('utf8'),
            from: JSON.parse(options.body).Messages[0].From.Email,
        };
        return { ok: true, status: 200, json: async () => ({ Messages: [{ To: [{ MessageID: 9 }] }] }) };
    };
    try {
        await sendText({ to: 'owner@example.test', subject: 'Hi', text: 'Hi.' });
        return request;
    } catch (error) {
        return { error: error.message, request };
    } finally {
        globalThis.fetch = original;
    }
}

test('without deployment variables, only saved settings count, as before', async () => {
    await resetSettings({});
    assert.deepEqual(await providerStatus(), { provider: 'mailjet', configured: false, fromEmail: '' });
    assert.match((await sent()).error, /Missing EmailAgent settings: .*MAILJET_FROM_EMAIL/);

    await resetSettings({ MAILJET_API_KEY: 'saved-key', MAILJET_API_SECRET: 'saved-secret', MAILJET_FROM_EMAIL: 'saved@example.test' });
    assert.deepEqual(await providerStatus(), { provider: 'mailjet', configured: true, fromEmail: 'saved@example.test' });
    assert.deepEqual(await sent(), { credential: 'saved-key:saved-secret', from: 'saved@example.test' });
});

test('a deployment pair and sender are used when nothing is saved', async () => {
    await resetSettings({});
    await withDeployment({ EMAILAGENT_MAILJET_API_KEY: ' deploy-key ', EMAILAGENT_MAILJET_API_SECRET: 'deploy-secret', EMAILAGENT_MAILJET_FROM_EMAIL: 'deploy@example.test' }, async () => {
        assert.deepEqual(await providerStatus(), { provider: 'mailjet', configured: true, fromEmail: 'deploy@example.test' });
        assert.deepEqual(await sent(), { credential: 'deploy-key:deploy-secret', from: 'deploy@example.test' });
    });
});

test('a saved pair and a saved sender win over the deployment', async () => {
    await resetSettings({ MAILJET_API_KEY: 'saved-key', MAILJET_API_SECRET: 'saved-secret', MAILJET_FROM_EMAIL: 'saved@example.test' });
    await withDeployment({ EMAILAGENT_MAILJET_API_KEY: 'deploy-key', EMAILAGENT_MAILJET_API_SECRET: 'deploy-secret', EMAILAGENT_MAILJET_FROM_EMAIL: 'deploy@example.test' }, async () => {
        assert.deepEqual(await sent(), { credential: 'saved-key:saved-secret', from: 'saved@example.test' });
    });
});

test('a saved and a deployment value are never mixed into one pair', async () => {
    // Half a saved pair: the complete deployment pair is used whole.
    await resetSettings({ MAILJET_API_KEY: 'saved-key', MAILJET_FROM_EMAIL: 'saved@example.test' });
    await withDeployment({ EMAILAGENT_MAILJET_API_KEY: 'deploy-key', EMAILAGENT_MAILJET_API_SECRET: 'deploy-secret' }, async () => {
        assert.deepEqual(await sent(), { credential: 'deploy-key:deploy-secret', from: 'saved@example.test' });
    });
    // Half a deployment pair is ignored: the saved half alone stays incomplete.
    await withDeployment({ EMAILAGENT_MAILJET_API_SECRET: 'deploy-secret' }, async () => {
        assert.deepEqual(await providerStatus(), { provider: 'mailjet', configured: false, fromEmail: 'saved@example.test' });
        const outcome = await sent();
        assert.match(outcome.error, /Missing EmailAgent settings: MAILJET_API_SECRET\./);
        assert.equal(outcome.request, null);
    });
});
