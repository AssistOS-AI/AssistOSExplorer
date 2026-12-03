import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';

let browser;
let phase = 'configuration';

try {
    const base = new URL(String(process.env.SMOKE_BASE_URL || '').trim());
    const email = String(process.env.SMOKE_GOOGLE_WIZARD_EMAIL || '').trim();
    if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
        throw new Error('Invalid origin');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Invalid account');

    browser = await chromium.launch({ headless: false });
    const context = await browser.newContext();
    context.setDefaultTimeout(15_000);
    const page = await context.newPage();
    const destination = new URL('/explorer/index.html', base.origin);
    destination.searchParams.set('e2e_nonce', randomUUID());
    phase = 'open-explorer';
    await page.goto(destination.href, { waitUntil: 'domcontentloaded' });
    await page.waitForURL(url => url.origin === base.origin
        && url.pathname === '/base-agent-additional-server/userPersistoAgent/7000/service/auth/');
    const start = page.locator('#auth_content form.start-panel');
    await start.waitFor();
    if (await start.getByText('This workspace is not set up yet.', { exact: false }).count() !== 0) {
        throw new Error('Unclaimed workspace');
    }

    const emailInput = start.getByRole('textbox', { name: 'Email', exact: true });
    const googleButton = start.frameLocator('iframe[src^="https://accounts.google.com/gsi/button"]').getByRole('button');
    await googleButton.waitFor();
    const googleUrl = url => url.protocol === 'https:' && url.hostname === 'accounts.google.com';

    phase = 'cancel-popup';
    const parentLocation = page.url();
    const [popup] = await Promise.all([page.waitForEvent('popup'), googleButton.click()]);
    await popup.waitForURL(googleUrl);
    if (page.url() !== parentLocation) throw new Error('Wizard navigated');
    await popup.close();
    if (!await emailInput.isEnabled()) throw new Error('Email unavailable');

    phase = 'email-navigation';
    await emailInput.fill(email);
    await start.getByRole('button', { name: 'Next', exact: true }).click();
    const back = page.locator('#auth_content').getByRole('button', { name: 'Back', exact: true });
    await back.waitFor();
    await back.click();
    await emailInput.waitFor();
    if (await emailInput.inputValue() !== email) throw new Error('Email state lost');
    await googleButton.waitFor();

    phase = 'complete-google';
    const [retryPopup] = await Promise.all([page.waitForEvent('popup'), googleButton.click()]);
    await retryPopup.waitForURL(googleUrl);
    await page.waitForURL(url => url.origin === destination.origin
        && url.pathname === destination.pathname && url.search === destination.search && url.hash === '',
    { timeout: 300_000 });

    phase = 'verify-account';
    await page.locator('#page_content').waitFor();
    const authenticated = await page.evaluate(async (expectedEmail) => {
        const response = await fetch('/auth/token', { credentials: 'same-origin', cache: 'no-store' });
        if (!response.ok) return false;
        const payload = await response.json();
        return typeof payload?.user?.email === 'string'
            && payload.user.email.trim().toLowerCase() === expectedEmail.toLowerCase();
    }, email);
    if (!authenticated) throw new Error('Account mismatch');
} catch {
    // Browser exceptions can contain provider URLs, account text and OAuth state.
    process.stdout.write(phase + '\n');
    process.exitCode = 1;
} finally {
    if (browser) {
        try {
            await browser.close();
        } catch {
            process.stdout.write('browser-close\n');
            process.exitCode = 1;
        }
    }
}
