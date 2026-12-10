import { getDeliverySettings } from './settings.mjs';
import { sendMailjetTemplate, sendMailjetText, withMailjetDeploymentSettings } from './mailjet.mjs';

const EMAIL_ADDRESS = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
export const GOOGLE_ADDRESS = /^[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+@(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+$/u;
const REQUIRED_KEYS = {
    mailjet: ['MAILJET_API_KEY', 'MAILJET_API_SECRET', 'MAILJET_FROM_EMAIL'],
    google: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN', 'GOOGLE_FROM_EMAIL'],
};

async function getConfig(draft) {
    const { provider, settings: saved } = await getDeliverySettings(draft);
    const settings = provider === 'mailjet' ? withMailjetDeploymentSettings(saved) : saved;
    const prefix = provider === 'google' ? 'GOOGLE' : 'MAILJET';
    const from = {
        address: settings[`${prefix}_FROM_EMAIL`].trim(),
        name: settings[`${prefix}_FROM_NAME`] || 'Ploinky',
    };
    const missing = REQUIRED_KEYS[provider].filter((name) => !settings[name].trim());
    const emailPattern = provider === 'google' ? GOOGLE_ADDRESS : EMAIL_ADDRESS;
    return { provider, settings, from, missing, emailPattern };
}

function normalizeEmail(value, field, pattern) {
    const address = String(value || '').trim();
    if (!pattern.test(address)) throw new Error(`${field} must be a valid email address.`);
    return address;
}

function messageAddresses(config, to) {
    if (config.missing.length) throw new Error(`Missing EmailAgent settings: ${config.missing.join(', ')}.`);
    normalizeEmail(config.from.address, 'fromEmail', config.emailPattern);
    return { from: config.from, to: normalizeEmail(to, 'to', config.emailPattern) };
}

function validTemplateId(value) {
    return Number.isFinite(Number(value)) && Number(value) > 0;
}

export async function providerStatus(draft) {
    const config = await getConfig(draft);
    return {
        provider: config.provider,
        configured: !config.missing.length && config.emailPattern.test(config.from.address),
        fromEmail: config.from.address,
    };
}

export async function authCodeStatus() {
    const config = await getConfig();
    const templateId = config.settings.EMAIL_AUTH_CODE_TEMPLATE_ID;
    return { available: !config.missing.length && config.emailPattern.test(config.from.address)
        && (!templateId || validTemplateId(templateId)) };
}

async function deliverText(config, input) {
    const subject = String(input.subject || '').trim();
    const text = String(input.text || '');
    const html = String(input.html ?? '');
    if (!subject) throw new Error('subject is required.');
    if (!text && !html) throw new Error('text or html is required.');
    const message = {
        ...messageAddresses(config, input.to), subject, text, html,
        trackClicks: input.trackClicks, trackOpens: input.trackOpens,
    };
    if (config.provider === 'google') {
        const { sendGmail } = await import('./gmail.mjs');
        return sendGmail(message, config.settings);
    }
    return sendMailjetText(message, config.settings);
}

function deliverTemplate(config, input) {
    if (config.provider !== 'mailjet') throw new Error('Hosted templates require Mailjet. Use email_send_text with Google.');
    if (!validTemplateId(input.templateId)) throw new Error('templateId is required.');
    return sendMailjetTemplate({
        ...messageAddresses(config, input.to),
        templateId: Number(input.templateId),
        variables: input.variables && typeof input.variables === 'object' ? input.variables : {},
    }, config.settings);
}

export async function sendText(input) {
    return deliverText(await getConfig(), input);
}

export async function sendTest(to, draft) {
    return deliverText(await getConfig(draft), { to, subject: 'EmailAgent test', text: 'EmailAgent test email.' });
}

export async function sendTemplate(input) {
    return deliverTemplate(await getConfig(), input);
}

export async function sendAuthCode(to, message) {
    const config = await getConfig();
    const templateId = config.settings.EMAIL_AUTH_CODE_TEMPLATE_ID;
    return templateId
        ? deliverTemplate(config, { to, templateId, variables: message.variables })
        : deliverText(config, { to, subject: message.subject, text: message.text });
}
