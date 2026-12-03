import { expect, test } from '../lib/fixtures.mjs';
import { smokeConfig } from '../lib/config.mjs';
import { openExplorer } from '../lib/explorer.mjs';
import { openExplorerToolFrame } from '../lib/explorer-tool-frame.mjs';

test('DPU Research opens from Explorer Tools with an online editable composer', async ({ page }) => {
    await openExplorer(page);
    const { dialog, frame } = await openExplorerToolFrame(page, {
        pluginKey: 'dpuAgent/dpu-research-launcher',
        title: 'DPU Research',
        pathname: '/webchat',
    });
    const target = new URL(frame.url());
    expect(target.searchParams.get('agent')).toBe('dpuAgent');
    expect(target.searchParams.get('forward-envelope')).toBe('1');
    await expect(frame.locator('#statusText')).toHaveText('online', { timeout: smokeConfig.timeouts.navigation });
    await expect(frame.locator('#cmd')).toBeEditable();
    await dialog.locator('#expandedModalClose').click();
    await expect(dialog).toHaveCount(0);
});
