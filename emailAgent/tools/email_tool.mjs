import { stdin, stdout, env, exit } from 'node:process';
import { getSettings, saveSettings } from '../lib/settings.mjs';
import { authCodeStatus, sendAuthCode, sendTest, sendText, sendTemplate, providerStatus } from '../lib/delivery.mjs';
import { assertEmailToolAuthorized, authInfoFromEnvelope } from './invocation-context.mjs';
import { authCodeMessage } from '../lib/authCodeMessage.mjs';
import { passwordResetMessage } from '../lib/passwordResetMessage.mjs';
import { completeGoogleOAuth, startGoogleOAuth } from '../lib/googleOAuth.mjs';

const chunks = [];
for await (const chunk of stdin) chunks.push(chunk);
const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
const name = env.TOOL_NAME || payload.name;
const args = payload.input ?? payload.arguments ?? {};

const HANDLERS = {
    email_config_get: () => getSettings(),
    email_config_set: async () => {
        await saveSettings(args);
        return getSettings();
    },
    email_google_oauth_start: (auth) => startGoogleOAuth(args, auth.user?.id),
    email_google_oauth_complete: (auth) => completeGoogleOAuth(args, auth.user?.id),
    email_provider_status: () => providerStatus(args.draft),
    // Internal callers only receive an availability bit. These probes never send mail.
    email_auth_code_status: () => authCodeStatus(),
    email_text_status: async () => {
        const status = await providerStatus();
        return { available: status.configured };
    },
    email_send_text: () => sendText({ to: args.to, subject: args.subject, text: args.text, html: args.html }),
    email_send_template: () => sendTemplate({ to: args.to, templateId: args.templateId, variables: args.variables || {} }),
    email_send_test: () => sendTest(args.to, args.draft),
    email_send_auth_code: async () => {
        const message = authCodeMessage({ code: args.code, purpose: args.purpose });
        const result = await sendAuthCode(args.to, message);
        return { ...result, correlationId: args.correlationId || '' };
    },
    email_send_password_reset: async () => {
        const message = passwordResetMessage({ resetUrl: args.resetUrl, expiresInMinutes: args.expiresInMinutes });
        // A single-use link must reach the recipient unchanged, never through a tracking redirect.
        const result = await sendText({ to: args.to, subject: message.subject, text: message.text, html: message.html,
            trackClicks: 'disabled', trackOpens: 'disabled' });
        return { ...result, correlationId: args.correlationId || '' };
    },
};

try {
    const auth = await authInfoFromEnvelope(payload);
    assertEmailToolAuthorized(name, auth);
    const handler = HANDLERS[name];
    if (!handler) throw new Error(`Unknown tool: ${name}`);
    stdout.write(JSON.stringify(await handler(auth) ?? {}));
} catch (error) {
    stdout.write(JSON.stringify({ error: error.message }));
    exit(1);
}
