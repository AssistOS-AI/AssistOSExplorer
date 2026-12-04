import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const root = new URL('../../', import.meta.url);

async function readText(relativePath) {
    return fs.readFile(new URL(relativePath, root), 'utf8');
}

async function readJson(relativePath) {
    return JSON.parse(await readText(relativePath));
}

test('expanded-modal is a registered WebSkel modal component', async () => {
    const webskel = await readJson('webskel.json');
    const entry = webskel.components.find((component) => component.name === 'expanded-modal');

    assert.ok(entry, 'expanded-modal must be registered in webskel.json');
    assert.equal(entry.type, 'modals');
    assert.equal(entry.presenterClassName, 'ExpandedModal');

    const html = await readText('web-components/modals/expanded-modal/expanded-modal.html');
    const presenter = await readText('web-components/modals/expanded-modal/expanded-modal.js');
    const css = await readText('web-components/modals/expanded-modal/expanded-modal.css');

    assert.match(html, /expanded-modal-header/);
    assert.match(html, /data-local-action="reloadContent"/);
    assert.match(html, /data-local-action="openInNewTab"/);
    assert.match(html, /open-in-new-tab\.svg/);
    assert.match(html, /data-local-action="toggleFullscreen"/);
    assert.match(html, /data-local-action="closeModal"/);
    assert.match(html, /close\.svg/);
    assert.match(html, /data-resize-dir="se"/);
    assert.match(html, /expandedModalBody/);

    assert.match(css, /dialog\.modal\.expanded-modal-dialog/);
    assert.match(css, /expanded-modal-resize-handle/);
    assert.match(css, /\.is-fullscreen/);
    assert.match(css, /cursor: move/);

    assert.match(presenter, /export class ExpandedModal/);
    assert.match(presenter, /ensureMarketplaceAgentRunning/);
    assert.match(presenter, /mountComponentContent/);
    assert.match(presenter, /mountFrameContent/);
    assert.match(presenter, /waitForAgentRuntimeAvailability/);
    assert.match(presenter, /probeAgentRuntimeTarget/);
    assert.match(presenter, /setFullscreen/);
    assert.match(presenter, /startResize/);
    assert.match(presenter, /bindHeaderDrag/);
    assert.match(presenter, /startDrag/);
    assert.match(presenter, /openInNewTab\(\)/);
    assert.match(presenter, /closeModal/);
    assert.match(presenter, /notifyFrameUserClose/);
    assert.match(presenter, /__onExpandedModalClose/);
});

test('Explorer exposes an open-in-new-tab action for the current path', async () => {
    const html = await readText('web-components/pages/file-exp/file-exp.html');
    const source = await readText('web-components/pages/file-exp/file-exp.js');

    assert.match(html, /path-info-actions[\s\S]*data-local-action="openInNewTab"/);
    assert.match(html, /open-in-new-tab\.svg/);
    assert.match(source, /openInNewTab\(\)/);
    assert.match(source, /buildFileExpHash\(path\)/);
});

test('an embedded page header folds its breadcrumbs into the modal header', async () => {
    const html = await readText('web-components/modals/expanded-modal/expanded-modal.html');
    const presenter = await readText('web-components/modals/expanded-modal/expanded-modal.js');
    const css = await readText('web-components/modals/expanded-modal/expanded-modal.css');

    assert.match(html, /id="expandedModalBreadcrumbs"/);
    assert.match(presenter, /syncFrameHeader/);
    assert.match(presenter, /\[data-embed-header\]/);
    assert.match(presenter, /\[data-embed-breadcrumbs\]/);
    assert.match(presenter, /new MutationObserver/);
    assert.match(presenter, /contentWindow\.location\.href/);
    assert.match(presenter, /contentDocument\?\.baseURI/);
    assert.match(presenter, /link\.hasAttribute\("data-return-control"\)/);
    assert.match(presenter, /original\?\.hasAttribute\("data-return-control"\)/);
    assert.match(presenter, /original\.click\(\);[\s\S]*return;/);
    assert.match(presenter, /event\.ctrlKey \|\| event\.metaKey \|\| event\.shiftKey \|\| event\.altKey/);
    assert.match(presenter, /relayBreadcrumbFieldEvent/);
    assert.match(presenter, /hasFocusedBreadcrumbField\(this\.breadcrumbsNode\)/);
    assert.match(css, /input\[data-embed-field\]/);
    assert.match(css, /\[data-embed-edit-icon\]/);
    assert.match(css, /border: 1px solid var\(--border-strong, #cbd5e1\);/);
    assert.match(css, /:has\(input:is\(:disabled, \[readonly\]\)\) \[data-embed-edit-icon\]/);
    assert.match(css, /\.expanded-modal-breadcrumbs/);
});

test('a marked select in folded breadcrumbs changes the embedded page and keeps its current choice', async () => {
    const { relayBreadcrumbSelectEvent, syncBreadcrumbSelects } = await import('../../web-components/modals/expanded-modal/breadcrumbFields.js');
    const dispatched = [];
    const view = { Event: class { constructor(type, init) { this.type = type; this.bubbles = init?.bubbles; } } };
    const original = { value: 'system', disabled: false, getAttribute: () => 'theme', ownerDocument: { defaultView: view },
        dispatchEvent: event => dispatched.push([event.type, original.value]) };
    const source = { isConnected: true, querySelectorAll: () => [original] };
    const field = { value: 'dark', getAttribute: () => 'theme' };
    field.closest = selector => selector === 'select[data-embed-field]' ? field : null;
    assert.equal(relayBreadcrumbSelectEvent({ type: 'change', target: field }, source), true);
    assert.deepEqual(dispatched, [['change', 'dark']]);
    assert.equal(relayBreadcrumbSelectEvent({ type: 'input', target: field }, source), false);
    const clone = { value: 'system', getAttribute: () => 'theme' };
    syncBreadcrumbSelects({ querySelectorAll: () => [clone] }, source);
    assert.equal(clone.value, 'dark');
    const presenter = await readText('web-components/modals/expanded-modal/expanded-modal.js');
    const css = await readText('web-components/modals/expanded-modal/expanded-modal.css');
    assert.match(presenter, /syncBreadcrumbSelects\(this\.breadcrumbsNode, source\)/);
    assert.match(presenter, /"data-embed-status"/);
    assert.match(css, /\[data-embed-status="on"\]/);
    assert.match(css, /select\[data-embed-field\]/);
});

test('modal action icons share one unified icon set', async () => {
    const css = await readText('web-components/modals/expanded-modal/expanded-modal.css');

    assert.match(css, /expanded-modal \.expanded-modal-icon\s*\{[^}]*width:\s*18px/);
    assert.doesNotMatch(css, /#expandedModal(Close|Fullscreen|OpenTab)\s+\.expanded-modal-icon/);

    for (const name of ['refresh', 'fullscreen', 'open-in-new-tab', 'close']) {
        // The shared fullscreen icon is guest-reachable; the others live under /assets.
        const iconPath = name === 'fullscreen'
            ? `shared/assets/icons/${name}.svg`
            : `assets/icons/${name}.svg`;
        const svg = await readText(iconPath);
        assert.match(svg, /viewBox="0 0 24 24"/);
        assert.match(svg, /stroke-width="2"/);
    }
});

test('openExpandedModal is a thin host shell over assistOS.UI.showModal', async () => {
    const source = await readText('shared/ui/expanded-modal.js');

    assert.match(source, /export function openExpandedModal/);
    assert.match(source, /showModal\(EXPANDED_MODAL_COMPONENT/);
    assert.doesNotMatch(source, /document\.createElement/);
});

test('Explorer exposes the expanded modal host API', async () => {
    const source = await readText('main.js');

    assert.match(source, /import \{ openExpandedModal, restoreExpandedModal \} from '\.\/shared\/ui\/expanded-modal\.js'/);
    assert.match(source, /webSkel\.openExpandedModal = openExpandedModal/);
    assert.match(source, /restoreExpandedModal\(\)/);
});

test('the expanded modal shell persists and restores resumable panels', async () => {
    const source = await readText('shared/ui/expanded-modal.js');

    assert.match(source, /export function restoreExpandedModal/);
    assert.match(source, /function persistResume/);
    assert.match(source, /descriptor\.resume === true/);
    assert.match(source, /pageUnloading/);
});

test('toolbar plugins declare a toolbarModal descriptor', async () => {
    const help = await readJson('IDE-plugins/help/config.json');
    const marketplace = await readJson('IDE-plugins/marketplace/config.json');

    assert.equal(help.toolbarModal.mode, 'component');
    assert.equal(help.toolbarModal.component, 'help-modal');
    assert.equal(marketplace.toolbarModal.mode, 'component');
    assert.equal(marketplace.toolbarModal.component, 'settings-modal');
    assert.equal(marketplace.toolbarModal.props.tab, 'marketplace');
});

test('Explorer opens the toolbar panel from the manifest descriptor before loading the plugin', async () => {
    const source = await readText('web-components/pages/file-exp/file-exp-application-plugins.js');

    assert.match(source, /import \{ openExpandedModal \} from "\.\.\/\.\.\/\.\.\/shared\/ui\/expanded-modal\.js"/);
    assert.match(source, /function openPluginToolbarModal/);
    assert.match(source, /return openPluginPanel\(getPluginKey\(plugin\)\)/);
    assert.match(source, /openToolbarPluginWithFeedback\(trigger, \(\) => openPluginToolbarModal\(plugin\)\)/);
});

test('Help opens the shared modal and the Marketplace shortcut opens Settings', async () => {
    const helpButton = await readText('IDE-plugins/help/help-tool-button.js');
    const marketplaceButton = await readText('IDE-plugins/marketplace/marketplace-tool-button.js');

    assert.match(helpButton, /openExpandedModal/);
    assert.match(marketplaceButton, /openSettingsModal/);
    assert.doesNotMatch(marketplaceButton, /window\.open/);
});
