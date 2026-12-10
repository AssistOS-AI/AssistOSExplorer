function deploymentValue(name) {
    return String(process.env[`EMAILAGENT_${name}`] || '').trim();
}

export function withMailjetDeploymentSettings(settings) {
    const apiKey = deploymentValue('MAILJET_API_KEY');
    const apiSecret = deploymentValue('MAILJET_API_SECRET');
    // Keep saved and deployment credentials paired.
    const useDeployment = !(settings.MAILJET_API_KEY && settings.MAILJET_API_SECRET) && apiKey && apiSecret;
    return {
        ...settings,
        ...(useDeployment ? { MAILJET_API_KEY: apiKey, MAILJET_API_SECRET: apiSecret } : {}),
        MAILJET_FROM_EMAIL: settings.MAILJET_FROM_EMAIL || deploymentValue('MAILJET_FROM_EMAIL'),
    };
}

// Send API v3.1 per-message tracking values; omitted, the account setting applies.
const TRACKING = new Set(['account_default', 'disabled', 'enabled', 'anon']);

function trackingValue(value, field) {
    if (value === undefined || value === null) return undefined;
    if (!TRACKING.has(value)) throw new Error(`${field} is invalid.`);
    return value;
}

function providerMessageId(payload) {
    const to = payload?.Messages?.[0]?.To?.[0];
    return String(to?.MessageID || to?.MessageUUID || payload?.Messages?.[0]?.MessageID || '');
}

async function sendMailjetMessage(message, settings) {
    const auth = Buffer.from(`${settings.MAILJET_API_KEY}:${settings.MAILJET_API_SECRET}`).toString('base64');
    const response = await fetch('https://api.mailjet.com/v3.1/send', {
        method: 'POST',
        headers: {
            Authorization: `Basic ${auth}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ Messages: [message] }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
        throw new Error(payload?.ErrorMessage || payload?.Messages?.[0]?.Errors?.[0]?.ErrorMessage || `Mailjet failed with ${response.status}.`);
    }
    return { providerMessageId: providerMessageId(payload) };
}

export function sendMailjetText({ from, to, subject, text, html, trackClicks, trackOpens }, settings) {
    const clicks = trackingValue(trackClicks, 'trackClicks');
    const opens = trackingValue(trackOpens, 'trackOpens');
    return sendMailjetMessage({
        From: { Email: from.address, Name: from.name },
        To: [{ Email: to }],
        Subject: subject,
        ...(text ? { TextPart: text } : {}),
        ...(html ? { HTMLPart: html } : {}),
        ...(clicks ? { TrackClicks: clicks } : {}),
        ...(opens ? { TrackOpens: opens } : {}),
    }, settings);
}

export function sendMailjetTemplate({ from, to, templateId, variables }, settings) {
    return sendMailjetMessage({
        From: { Email: from.address, Name: from.name },
        To: [{ Email: to }],
        TemplateID: templateId,
        TemplateLanguage: true,
        Variables: variables,
    }, settings);
}
