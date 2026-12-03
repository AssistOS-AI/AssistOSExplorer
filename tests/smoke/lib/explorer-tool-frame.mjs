import { expect } from './fixtures.mjs';
import { smokeConfig } from './config.mjs';

export async function openExplorerToolFrame(page, { pluginKey, title, pathname }) {
    const launcher = page.locator('#fileExpToolbarPluginsDropdown').locator(
        '[data-app-plugin-key]').filter({ has: page.getByText(title, { exact: true }) });
    await page.locator('#pluginsMenuButton').click();
    await expect(launcher).toHaveAttribute('data-app-plugin-key', pluginKey);
    await launcher.getByRole('menuitem').click();

    const dialog = page.locator('dialog.expanded-modal-dialog').filter({
        has: page.locator('iframe.expanded-modal-frame').and(page.getByTitle(title, { exact: true })),
    });
    const iframe = dialog.locator('iframe.expanded-modal-frame');
    await expect(iframe).toBeVisible({ timeout: smokeConfig.timeouts.navigation });
    const handle = await iframe.elementHandle();
    try {
        const frame = await handle.contentFrame();
        expect(frame, 'Explorer must open the tool in its own frame').not.toBeNull();
        await frame.waitForURL(url => url.origin === new URL(smokeConfig.baseURL).origin
            && url.pathname === pathname, { timeout: smokeConfig.timeouts.navigation });
        return { dialog, frame };
    } finally {
        await handle.dispose();
    }
}
