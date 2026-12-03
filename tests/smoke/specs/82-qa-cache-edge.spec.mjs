import { createHash, randomUUID } from 'node:crypto';
import { expect, test } from '../lib/fixtures.mjs';
import { smokeConfig } from '../lib/config.mjs';
import { openExplorer } from '../lib/explorer.mjs';

const QA_ORIGIN = 'https://explorer-qa.axiologic.dev';
const publicPage = '/base-agent-additional-server/bizanso/8787/how-it-works/';
const unmarkedPage = '/base-agent-additional-server/bizanso/8787/docs/';

async function readEdge(pathname, headers) {
    const response = await fetch(new URL(pathname, QA_ORIGIN), {
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(smokeConfig.timeouts.action),
    });
    if (response.status !== 200 || !/^text\/html(?:;|$)/i.test(response.headers.get('content-type') || '')) {
        await response.body?.cancel();
        throw new Error('Expected HTML from the selected QA product route.');
    }
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 8 * 1024 * 1024) throw new Error('QA page exceeded the cache probe body limit.');
        hash.update(chunk);
    }
    expect(bytes, 'the cache probe must fetch actual HTML').toBeGreaterThan(0);
    return { status: response.headers.get('cf-cache-status'), body: hash.digest('hex') };
}

test('QA Cache settings match anonymous hits and credentialed bypass', async ({ page }) => {
    test.skip(process.env.SMOKE_CACHE_EDGE !== '1', 'Set SMOKE_CACHE_EDGE=1 for the QA cache probe.');
    expect(process.env.SMOKE_BASE_URL, 'select the exact QA origin').toBe(QA_ORIGIN);
    await openExplorer(page);
    await page.locator('#accountMenuButton').click();
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
    const settings = page.locator('dialog.expanded-modal-dialog:has(settings-modal)');
    await settings.getByRole('tab', { name: 'Cache', exact: true }).click();
    const app = settings.locator('cache-panel article').filter({
        has: page.getByRole('heading', { name: 'bizanso/bizanso', exact: true }),
    });
    await expect(app.getByRole('switch', { name: 'Caching for bizanso/bizanso', exact: true })).toHaveAttribute(
        'aria-checked', 'true', { timeout: smokeConfig.timeouts.navigation },
    );

    const cacheKey = new URL(publicPage, QA_ORIGIN);
    cacheKey.searchParams.set('smoke-cache', randomUUID());
    const cold = await readEdge(cacheKey);
    expect(cold.status, 'the run-owned cache key starts cold').toBe('MISS');
    await expect.poll(async () => (await readEdge(cacheKey)), {
        timeout: smokeConfig.timeouts.navigation,
        message: 'the same public response must be served from the edge cache',
    }).toEqual({ status: 'HIT', body: cold.body });

    for (const headers of [{ Cookie: 'smoke-cache-probe=present' }, { Authorization: 'CacheProbe' }]) {
        expect((await readEdge(cacheKey, headers)).status).toMatch(/^(?:BYPASS|DYNAMIC)$/);
    }
    expect((await readEdge(unmarkedPage)).status).toMatch(/^(?:BYPASS|DYNAMIC)$/);
});
