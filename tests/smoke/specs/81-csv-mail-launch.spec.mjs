import { expect, test } from '../lib/fixtures.mjs';
import { smokeConfig } from '../lib/config.mjs';
import { openExplorer } from '../lib/explorer.mjs';
import { openExplorerToolFrame } from '../lib/explorer-tool-frame.mjs';

test('CSV Mail opens from Explorer Tools and loads projects', async ({ page }) => {
    test.skip(process.env.SMOKE_CSV_MAIL !== '1', 'Set SMOKE_CSV_MAIL=1 for a deployment with CSV Mail enabled.');
    await openExplorer(page);
    const { dialog, frame } = await openExplorerToolFrame(page, {
        pluginKey: 'csvMailAgent/csv-mail',
        title: 'CSV Mail',
        pathname: '/csvMailAgent/public/',
    });
    await expect(frame.getByRole('heading', { name: 'Compose your message' })).toBeVisible();
    const projects = frame.getByRole('combobox', { name: 'Current project' });
    await expect.poll(() => projects.locator('option[value]:not([value=""])').count(), {
        timeout: smokeConfig.timeouts.navigation,
        message: 'CSV Mail must load the routed project list',
    }).toBeGreaterThan(0);
    await dialog.locator('#expandedModalClose').click();
    await expect(dialog).toHaveCount(0);
});
