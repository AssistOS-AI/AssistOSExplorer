import nodemailer from 'nodemailer';

const composer = nodemailer.createTransport({
    streamTransport: true,
    buffer: true,
    newline: 'windows',
    disableFileAccess: true,
    disableUrlAccess: true,
});

export async function sendGmail({ from, to, subject, text, html }, settings) {
    const { message } = await composer.sendMail({
        from,
        to: { address: to },
        subject,
        ...(text ? { text } : {}),
        ...(html ? { html } : {}),
    });

    const signal = AbortSignal.timeout(20000);
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        redirect: 'error',
        body: new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: settings.GOOGLE_CLIENT_ID,
            client_secret: settings.GOOGLE_CLIENT_SECRET,
            refresh_token: settings.GOOGLE_REFRESH_TOKEN,
        }),
        signal,
    });
    const tokens = await tokenResponse.json().catch(() => ({}));
    if (tokens?.error === 'invalid_grant') {
        throw new Error('Google authorization expired or was revoked. Authorize the sender again and update the refresh token.');
    }
    if (!tokenResponse.ok || !tokens?.access_token) {
        throw new Error(`Google OAuth token request failed (HTTP ${tokenResponse.status}). Check the OAuth client and refresh token.`);
    }

    const response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
        method: 'POST',
        redirect: 'error',
        headers: {
            Authorization: `Bearer ${tokens.access_token}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ raw: message.toString('base64url') }),
        signal,
    }).catch(() => null);
    // Gmail may have accepted the send before an interruption or server
    // error. The caller must keep any code or reset link usable.
    if (!response || response.status >= 500) return { delivery: 'unknown' };
    if (!response.ok) {
        throw new Error(`Gmail could not send the message (HTTP ${response.status}). Check Gmail API access and the sending permission.`);
    }
    const result = await response.json().catch(() => ({}));
    if (typeof result?.id !== 'string' || !result.id) {
        return { delivery: 'unknown' };
    }
    return { providerMessageId: result.id };
}
