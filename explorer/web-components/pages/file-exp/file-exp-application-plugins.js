import { normalizePanelPath, resolveExpandedPanelUrl } from '../../../shared/ui/plugin-panel-navigation.js';
import { buildSettingsUrl } from '../../../shared/ui/settings-navigation.js';
import { openToolbarPluginWithFeedback, isToolbarPluginOpening } from "../../../shared/ui/toolbar-plugin-feedback.js";
const APP_PLUGIN_SLOTS = Object.freeze({
    toolbar: 'file-exp:toolbar',
    toolbarPluginsDropdown: 'file-exp:toolbar-plugins-dropdown',
    rightBar: 'file-exp:right-bar',
    internal: 'file-exp:internal',
    global: 'file-exp:global',
    accountMenu: 'file-exp:account-menu'
});

const MOUNT_CONTRIBUTION_TYPE = 'mount';

import { sortRuntimePluginEntries, getRuntimePluginPolicyKey } from "../../../utils/pluginUtils.core.js";
import { emitPluginMountedAudit } from "../../../services/audit/auditService.js";
import { resolveExplorerPathToFilesystemPath } from "../../../services/infrastructure/explorerApi.js";
import { isAdminUser } from "../../../services/auth/adminUser.js";
import { openExpandedModal } from "../../../shared/ui/expanded-modal.js";

function getPluginSettingsMap() {
    const settings = window.assistOS?.pluginSettings;
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
        return {};
    }
    return settings;
}

function getPluginKey(plugin) {
    return getRuntimePluginPolicyKey(plugin);
}

function isPluginEnabled(plugin) {
    const key = getPluginKey(plugin);
    if (!key) {
        return true;
    }
    const settings = getPluginSettingsMap();
    const entry = settings[key];
    return !entry || entry.enabled !== false;
}

export function getApplicationPluginsForSlot(slot, { contributionType = null } = {}) {
    const appPlugins = window.assistOS?.workspace?.appPlugins;
    const plugins = appPlugins && typeof appPlugins === 'object' && !Array.isArray(appPlugins)
        ? appPlugins[slot]
        : null;
    const filteredPlugins = Array.isArray(plugins)
        ? plugins.filter((plugin) => {
            if (!plugin || !isPluginEnabled(plugin) || (plugin.adminOnly === true && !isAdminUser(window.assistOS?.user))) {
                return false;
            }
            if (!contributionType) {
                return true;
            }
            return String(plugin.contributionType || MOUNT_CONTRIBUTION_TYPE).trim() === contributionType;
        })
        : [];
    return filteredPlugins.length
        ? sortRuntimePluginEntries(filteredPlugins)
        : [];
}

// Primary launchers are also listed in the Tools menu.
const PRIMARY_TOOLBAR_PLUGIN_KEYS = new Set(['webmeetAgent/webmeet', 'explorer/help', 'bizanso/bizanso', 'scriptahubAgent/scriptahub', 'explorer/live-sessions']);

const TOOL_GROUPS = [
    { label: 'Data & research', ids: ['data-sharing', 'dpu-research-launcher'] },
    { label: 'Development & automation', ids: ['git', 'roboteam', 'live-sessions', 'soul-gateway-configure', 'local-llm-tool-button'] },
    { label: 'Collaboration & apps', ids: ['webmeet', 'bizanso', 'scriptahub'] },
    { label: 'Workspace & monitoring', ids: ['marketplace', 'observability', 'umami'] },
    { label: 'Other tools', ids: [] },
    { label: 'Support', ids: [] },
];

function toolsGroup(plugin) {
    if (getPluginKey(plugin) === 'explorer/help') return 'Support';
    return TOOL_GROUPS.find(({ ids }) => ids.includes(plugin.id))?.label || 'Other tools';
}

function groupTools(plugins) {
    const groups = new Map(TOOL_GROUPS.map(({ label }) => [label, []]));
    for (const plugin of sortRuntimePluginEntries(plugins)) {
        groups.get(toolsGroup(plugin)).push(plugin);
    }
    return [...groups].filter(([, entries]) => entries.length);
}

export function getToolbarPluginLayout(toolbarPlugins, dropdownPlugins, mobile = isMobileToolbarLayout()) {
    const primaryPlugins = mobile ? [] : toolbarPlugins.filter(plugin => PRIMARY_TOOLBAR_PLUGIN_KEYS.has(getPluginKey(plugin)));
    return {
        visibleToolbarPlugins: primaryPlugins,
        visibleToolbarDropdownPlugins: groupTools(mergeUniquePlugins(toolbarPlugins, dropdownPlugins)).flatMap(([, entries]) => entries),
    };
}

function getVisibleToolbarPluginLayout() {
    const options = { contributionType: MOUNT_CONTRIBUTION_TYPE };
    return getToolbarPluginLayout(
        getApplicationPluginsForSlot(APP_PLUGIN_SLOTS.toolbar, options),
        getApplicationPluginsForSlot(APP_PLUGIN_SLOTS.toolbarPluginsDropdown, options),
    );
}

function encodeContext(context) {
    try {
        return encodeURIComponent(JSON.stringify(context || {}));
    } catch {
        return encodeURIComponent('{}');
    }
}

export function buildPluginContext(fileExp, slot, { currentFsPath = '', workspaceFsRoot = '' } = {}) {
    return {
        slot,
        currentPath: fileExp.normalizePath(fileExp.state.path || '/'),
        currentFsPath,
        workspaceFsRoot,
        selectedPath: fileExp.normalizePath(fileExp.state.selectedPath || ''),
        workspaceVersion: Number.isFinite(fileExp.state.workspaceVersion) ? fileExp.state.workspaceVersion : 0
    };
}

function getContainerOrientation(container, slot) {
    if (slot === APP_PLUGIN_SLOTS.toolbarPluginsDropdown) {
        return 'dropdown';
    }
    if (container?.classList?.contains('app-toolbar-slot')) {
        return 'horizontal';
    }
    if (container?.classList?.contains('app-plugin-bar')) {
        return 'vertical';
    }
    if (container?.classList?.contains('app-plugin-global-slot')) {
        return 'overlay';
    }
    return slot === APP_PLUGIN_SLOTS.toolbar ? 'horizontal' : 'vertical';
}

function isMobileToolbarLayout() {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
        return false;
    }
    return window.matchMedia('(max-width: 720px)').matches;
}

function mergeUniquePlugins(...pluginLists) {
    const plugins = [];
    const seen = new Set();
    for (const pluginList of pluginLists) {
        if (!Array.isArray(pluginList)) {
            continue;
        }
        for (const plugin of pluginList) {
            const key = getPluginKey(plugin);
            if (!key || seen.has(key)) {
                continue;
            }
            seen.add(key);
            plugins.push(plugin);
        }
    }
    return plugins;
}

// An iframe-mode toolbar modal renders in its own iframe, which loads its dependencies itself. Component-mode
// modals (Git, Marketplace, Help) mount their component in this page and need the full dependency set.
export function toolbarComponentRegistrationOptions(plugin) {
    return plugin?.toolbarModal?.mode === 'iframe' ? { includeDependencies: false } : undefined;
}

async function ensureRuntimeComponent(componentName, options) {
    const ensureComponentRegistered = window.assistOS?.webSkel?.ensureComponentRegistered || window.UI?.ensureComponentRegistered;
    if (typeof ensureComponentRegistered === 'function') {
        await ensureComponentRegistered(componentName, options);
    }
}

function updateMountedPluginElement(pluginElement, plugin, context) {
    if (!pluginElement) {
        return;
    }
    const label = typeof plugin?.label === 'string' && plugin.label.trim()
        ? plugin.label.trim()
        : typeof plugin?.tooltip === 'string' && plugin.tooltip.trim()
            ? plugin.tooltip.trim()
            : typeof plugin?.component === 'string' && plugin.component.trim()
                ? plugin.component.trim()
                : 'Plugin';
    const tooltip = typeof plugin?.tooltip === 'string' && plugin.tooltip.trim()
        ? plugin.tooltip.trim()
        : label;
    const encodedContext = encodeContext(context);
    pluginElement.setAttribute('data-context', encodedContext);
    pluginElement.setAttribute('data-plugin-label', label);
    pluginElement.setAttribute('data-plugin-tooltip', tooltip);
    pluginElement.setAttribute('data-plugin-icon', typeof plugin?.icon === 'string' ? plugin.icon : '');
    pluginElement.setAttribute('data-plugin-agent', typeof plugin?.agent === 'string' ? plugin.agent : '');
    if (typeof context?.slot === 'string' && context.slot.trim()) {
        pluginElement.setAttribute('data-host-slot', context.slot.trim());
    } else {
        pluginElement.removeAttribute('data-host-slot');
    }
    if (typeof context?.orientation === 'string' && context.orientation.trim()) {
        pluginElement.setAttribute('data-host-orientation', context.orientation.trim());
    } else {
        pluginElement.removeAttribute('data-host-orientation');
    }
    const presenter = pluginElement.webSkelPresenter;
    if (typeof presenter?.updateHostContext === 'function') {
        presenter.updateHostContext({
            ...(context || {}),
            pluginAgent: typeof plugin?.agent === 'string' ? plugin.agent : '',
            pluginLabel: label,
            pluginTooltip: tooltip,
            pluginIcon: typeof plugin?.icon === 'string' ? plugin.icon : '',
            pluginToolbarModal: getPluginToolbarModalDescriptor(plugin)
        });
    }
}

function collectExistingMounts(container) {
    const mounts = new Map();
    const nodes = Array.from(container.querySelectorAll('[data-app-plugin-key]'));
    for (const node of nodes) {
        const key = node.getAttribute('data-app-plugin-key');
        if (!key) {
            continue;
        }
        if (mounts.has(key)) {
            node.remove();
            continue;
        }
        mounts.set(key, node);
    }
    return mounts;
}

function getPluginPresentation(plugin) {
    const label = typeof plugin?.label === 'string' && plugin.label.trim()
        ? plugin.label.trim()
        : typeof plugin?.tooltip === 'string' && plugin.tooltip.trim()
            ? plugin.tooltip.trim()
            : typeof plugin?.component === 'string' && plugin.component.trim()
                ? plugin.component.trim()
                : 'Plugin';
    const tooltip = typeof plugin?.tooltip === 'string' && plugin.tooltip.trim()
        ? plugin.tooltip.trim()
        : label;
    return { label, tooltip };
}

export function getPluginToolbarModalDescriptor(plugin) {
    const descriptor = plugin?.toolbarModal;
    if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) return null;
    return { ...descriptor, pluginKey: getPluginKey(plugin) };
}

export function resolvePluginPanelDescriptor(pluginKey) {
    const plugins = [APP_PLUGIN_SLOTS.toolbar, APP_PLUGIN_SLOTS.toolbarPluginsDropdown]
        .flatMap(slot => getApplicationPluginsForSlot(slot, { contributionType: MOUNT_CONTRIBUTION_TYPE }));
    const plugin = plugins.find(entry => getPluginKey(entry) === pluginKey && entry.toolbarModal);
    if (!plugin) throw new Error('This plugin panel is unavailable, disabled, or not permitted for your account.');
    const descriptor = getPluginToolbarModalDescriptor(plugin);
    return { ...descriptor, title: descriptor.title || getPluginPresentation(plugin).label };
}

export function openPluginPanel(pluginKey, { props, panelNavigation } = {}, openModal = openExpandedModal) {
    const descriptor = resolvePluginPanelDescriptor(pluginKey);
    const path = normalizePanelPath(panelNavigation?.path);
    const componentProps = { ...descriptor.props, ...props, ...(path ? { panelNavigation: { path } } : {}) };
    return openModal({
        ...descriptor,
        ...(Object.keys(componentProps).length ? { props: componentProps } : {}),
        ...(path ? { panelNavigation: { path } } : {}),
    });
}

function openPluginToolbarModal(plugin) {
    if (!plugin?.toolbarModal) return;
    return openPluginPanel(getPluginKey(plugin));
}

function markPluginLoadingFailed(mount, plugin, error) {
    const pluginElement = mount?.querySelector?.('[data-app-plugin-loading]');
    if (!pluginElement) return;
    const { label } = getPluginPresentation(plugin);
    pluginElement.classList.add('is-error');
    pluginElement.removeAttribute('aria-busy');
    pluginElement.setAttribute('aria-disabled', 'true');
    pluginElement.setAttribute('aria-label', `${label} unavailable`);
    pluginElement.title = error?.message || `${label} could not be loaded`;
}

function createPluginMount(key, slot) {
    const mount = document.createElement('div');
    mount.className = 'app-plugin-mount';
    mount.setAttribute('data-app-plugin-key', key);
    mount.setAttribute('data-app-plugin-slot', slot);
    return mount;
}

function createLazyPluginButton(plugin, key) {
    const { label, tooltip } = getPluginPresentation(plugin);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'app-plugin-tool-button app-plugin-lazy-trigger';
    button.setAttribute('data-app-plugin-trigger', key);
    button.setAttribute('data-plugin-label', label);
    button.setAttribute('aria-label', label);
    button.title = tooltip;

    const icon = document.createElement('span');
    icon.className = 'app-plugin-tool-icon';
    icon.setAttribute('aria-hidden', 'true');
    const iconImage = document.createElement('img');
    iconImage.className = 'app-plugin-tool-icon-image';
    iconImage.alt = '';
    iconImage.loading = 'lazy';
    iconImage.src = typeof plugin?.icon === 'string' ? plugin.icon : '';
    icon.appendChild(iconImage);

    const labelElement = document.createElement('span');
    labelElement.className = 'app-plugin-tool-label';
    labelElement.textContent = label;
    button.append(icon, labelElement);
    return button;
}

function stageToolbarShortcut(mount, plugin, toolbarMount) {
    if (mount.querySelector('[data-app-plugin-toolbar-shortcut]')) return;
    const button = createLazyPluginButton(plugin, getPluginKey(plugin));
    button.removeAttribute('data-app-plugin-trigger');
    button.setAttribute('data-app-plugin-toolbar-shortcut', '');
    button.setAttribute('role', 'menuitem');
    button.addEventListener('click', () => {
        const target = toolbarMount.querySelector('[data-app-plugin-trigger]')
            || toolbarMount.querySelector('button:not([disabled]):not([hidden]), [role="button"]:not([aria-disabled="true"]), [data-local-action]');
        if (target) {
            target.click();
        } else if (plugin.toolbarModal) {
            try {
                openToolbarPluginWithFeedback(button, () => openPluginToolbarModal(plugin));
            } catch (error) {
                window.assistOS?.showToast?.(error.message, 'error');
            }
        }
    });
    mount.replaceChildren(button);
}

function getPluginLoadingClasses(container) {
    if (container?.classList?.contains('app-plugin-account-slot')) {
        return ['toolbar-dropdown-item', 'action-menu-item'];
    }
    if (
        container?.classList?.contains('app-toolbar-slot')
        || container?.classList?.contains('app-menu-list')
        || container?.classList?.contains('app-plugin-bar')
    ) {
        return ['app-plugin-tool-button'];
    }
    return [];
}

function orderChildren(container, nodes) {
    let anchor = container.firstElementChild;
    for (const node of nodes) {
        if (node === anchor) {
            anchor = anchor.nextElementSibling;
        } else {
            container.insertBefore(node, anchor);
        }
    }
}

function orderSlotMounts(container, slot, plugins, mounts) {
    if (slot !== APP_PLUGIN_SLOTS.toolbarPluginsDropdown) {
        orderChildren(container, plugins.map((plugin) => mounts.get(getPluginKey(plugin))).filter(Boolean));
        return;
    }

    const existing = new Map(Array.from(container.children)
        .filter((element) => element.dataset.toolsGroup)
        .map((element) => [element.dataset.toolsGroup, element]));
    const ordered = [];
    for (const [label, entries] of groupTools(plugins)) {
        let group = existing.get(label);
        if (!group) {
            group = document.createElement('div');
            group.className = 'app-tools-group';
            group.dataset.toolsGroup = label;
            group.setAttribute('role', 'group');
            group.setAttribute('aria-label', label);
            const heading = document.createElement('div');
            heading.className = 'app-tools-group-title';
            heading.setAttribute('aria-hidden', 'true');
            heading.textContent = label;
            group.appendChild(heading);
        }
        const items = entries.map((plugin) => mounts.get(getPluginKey(plugin))).filter(Boolean);
        if (!items.length) continue;
        orderChildren(group, [group.firstElementChild, ...items]);
        ordered.push(group);
        existing.delete(label);
    }
    orderChildren(container, ordered);
    for (const unused of existing.values()) unused.remove();
}

export async function waitForPluginPresenterRender(pluginElement) {
    if (pluginElement?.presenterReadyPromise?.then) {
        await pluginElement.presenterReadyPromise;
    }
    // WebSkel replaces the constructor-time render promise after presenter
    // initialization. Yield once, then wait for that active render, including
    // the presenter's afterRender listener registration.
    await Promise.resolve();
    if (pluginElement?.renderCompletePromise?.then) {
        await pluginElement.renderCompletePromise;
    }
}

export function syncPluginNewTabLink(mount, plugin, slot, location = window.location) {
    if (slot !== APP_PLUGIN_SLOTS.toolbarPluginsDropdown) return;
    let link = mount.querySelector('[data-plugin-new-tab]');
    const descriptor = getPluginToolbarModalDescriptor(plugin);
    const { label } = getPluginPresentation(plugin);
    let href = '';
    if (descriptor) {
        try {
            href = descriptor.component === 'settings-modal'
                ? buildSettingsUrl(location, descriptor.props?.tab)
                : resolveExpandedPanelUrl({
                    location,
                    mode: descriptor.mode || (descriptor.component ? 'component' : 'iframe'),
                    frameUrl: descriptor.url || descriptor.iframeUrl,
                    pluginKey: descriptor.pluginKey,
                    agentRef: descriptor.agentRef,
                });
        } catch (error) {
            console.warn(`[app-plugins] Invalid new-tab destination for ${descriptor.pluginKey}:`, error.message);
        }
    }
    if (!href) {
        link?.remove();
        return;
    }
    if (!link) {
        link = document.createElement('a');
        link.className = 'app-plugin-new-tab';
        link.setAttribute('data-plugin-new-tab', '');
        link.setAttribute('target', '_blank');
        link.setAttribute('rel', 'noopener noreferrer');
        link.setAttribute('role', 'menuitem');
        const icon = document.createElement('img');
        icon.className = 'app-plugin-tool-icon-image';
        icon.src = '/explorer/assets/icons/open-in-new-tab.svg';
        icon.alt = '';
        icon.setAttribute('aria-hidden', 'true');
        link.appendChild(icon);
        // Keep the launch separate from the plugin control and the menu's click handler.
        link.addEventListener('click', event => event.stopPropagation());
        mount.appendChild(link);
    }
    link.setAttribute('href', href);
    const actionLabel = `Open ${label} in new tab`;
    link.setAttribute('aria-label', actionLabel);
    link.title = actionLabel;
}

function stageSlotMounts(container, slot, plugins, { deferMount = false, shortcutToolbar = null } = {}) {
    if (!container) return new Map();

    container.classList.toggle('is-empty', plugins.length === 0);
    const loadingClasses = getPluginLoadingClasses(container);
    const showLoadingPlaceholder = loadingClasses.length > 0;
    const existingMounts = collectExistingMounts(container);
    const toolbarMounts = shortcutToolbar ? collectExistingMounts(shortcutToolbar) : new Map();
    const stagedMounts = new Map();
    const seen = new Set();

    for (const plugin of plugins) {
        const key = getPluginKey(plugin);
        if (!key) continue;
        seen.add(key);

        let mount = existingMounts.get(key);
        if (!mount && showLoadingPlaceholder) mount = createPluginMount(key, slot);
        if (!mount) continue;

        const toolbarMount = toolbarMounts.get(key);
        if (toolbarMount) {
            stageToolbarShortcut(mount, plugin, toolbarMount);
            syncPluginNewTabLink(mount, plugin, slot);
            stagedMounts.set(key, mount);
            continue;
        }

        const expectedComponent = typeof plugin?.component === 'string' ? plugin.component.trim() : '';
        const mountedComponent = expectedComponent ? mount.querySelector(expectedComponent) : null;
        // A plugin that opted in with mountOnStart is never replaced by the on-demand trigger.
        if (deferMount && !plugin?.mountOnStart && expectedComponent && !mountedComponent) {
            const existingTrigger = mount.querySelector('[data-app-plugin-trigger]');
            if (!existingTrigger) {
                mount.replaceChildren(createLazyPluginButton(plugin, key));
            }
            stagedMounts.set(key, mount);
            continue;
        }
        if (showLoadingPlaceholder && expectedComponent && !mountedComponent) {
            const { label, tooltip } = getPluginPresentation(plugin);
            const pluginElement = document.createElement(expectedComponent);
            pluginElement.setAttribute('data-presenter', expectedComponent);
            pluginElement.classList.add(...loadingClasses, 'app-plugin-loading-state');
            pluginElement.setAttribute('data-app-plugin-loading', '');
            pluginElement.setAttribute('data-plugin-label', label);
            pluginElement.setAttribute('aria-label', `Loading ${label}`);
            pluginElement.setAttribute('aria-busy', 'true');
            pluginElement.title = `Loading ${tooltip}`;
            mount.replaceChildren(pluginElement);
        }
        syncPluginNewTabLink(mount, plugin, slot);
        stagedMounts.set(key, mount);
    }

    for (const [key, node] of existingMounts.entries()) {
        if (!seen.has(key)) node.remove();
    }
    orderSlotMounts(container, slot, plugins, stagedMounts);

    return stagedMounts;
}

function stageApplicationPluginPlaceholders(fileExp) {
    const toolbarContainer = fileExp?.element?.querySelector?.('#fileExpToolbarPlugins');
    const toolbarPluginsDropdownContainer = fileExp?.element?.querySelector?.('#fileExpToolbarPluginsDropdown');
    const rightBarContainer = fileExp?.element?.querySelector?.('#fileExpPluginBar');
    const accountMenuContainer = fileExp?.element?.querySelector?.('#fileExpAccountMenuPlugins');
    const { visibleToolbarPlugins, visibleToolbarDropdownPlugins } = getVisibleToolbarPluginLayout();
    const rightBarPlugins = getApplicationPluginsForSlot(APP_PLUGIN_SLOTS.rightBar, {
        contributionType: MOUNT_CONTRIBUTION_TYPE
    });
    const accountMenuPlugins = getApplicationPluginsForSlot(APP_PLUGIN_SLOTS.accountMenu, {
        contributionType: MOUNT_CONTRIBUTION_TYPE
    });
    stageSlotMounts(toolbarContainer, APP_PLUGIN_SLOTS.toolbar, visibleToolbarPlugins, { deferMount: true });
    stageSlotMounts(toolbarPluginsDropdownContainer, APP_PLUGIN_SLOTS.toolbarPluginsDropdown, visibleToolbarDropdownPlugins, {
        shortcutToolbar: toolbarContainer
    });
    stageSlotMounts(rightBarContainer, APP_PLUGIN_SLOTS.rightBar, rightBarPlugins);
    stageSlotMounts(accountMenuContainer, APP_PLUGIN_SLOTS.accountMenu, accountMenuPlugins);
}

export async function mountSlot(container, slot, plugins, context, { onlyKey = '', componentsReady = false, cancelled = () => false, background = false, shortcutToolbar = null } = {}) {
    if (!container) {
        return;
    }

    const contextWithOrientation = {
        ...(context || {}),
        orientation: getContainerOrientation(container, slot)
    };
    const loadingClasses = getPluginLoadingClasses(container);
    const showLoadingPlaceholder = loadingClasses.length > 0;
    const stagedMounts = stageSlotMounts(container, slot, plugins, { deferMount: Boolean(onlyKey), shortcutToolbar });

    const pendingPlugins = [];
    const queuedKeys = new Set();
    for (const plugin of plugins) {
        const key = getPluginKey(plugin);
        if (onlyKey && key !== onlyKey) continue;
        const mount = key ? stagedMounts.get(key) : null;
        // A repeated key shares one mount; only its first entry creates the element.
        if (!key || queuedKeys.has(key) || mount?.querySelector('[data-app-plugin-toolbar-shortcut]')) continue;

        const pluginElement = mount?.querySelector?.(plugin.component) || null;
        if (pluginElement && !pluginElement.hasAttribute('data-app-plugin-loading')) {
            updateMountedPluginElement(pluginElement, plugin, contextWithOrientation);
            continue;
        }
        queuedKeys.add(key);
        pendingPlugins.push({ plugin, key, mount, pluginElement });
    }

    // Step 1: register every component of the slot together. One failing component fails only its plugin.
    const registrations = componentsReady
        ? pendingPlugins.map(() => ({ status: 'fulfilled' }))
        : await Promise.allSettled(pendingPlugins.map(({ plugin }) => ensureRuntimeComponent(plugin.component)));

    // Step 2: create and append the elements in plugin order so every presenter starts rendering at once.
    const renderingPlugins = [];
    for (const [index, entry] of pendingPlugins.entries()) {
        const { plugin, key } = entry;
        let { mount, pluginElement } = entry;
        const registration = registrations[index];
        if (registration.status === 'rejected') {
            console.error(`[app-plugins] Failed to load ${key}:`, registration.reason);
            if (showLoadingPlaceholder) markPluginLoadingFailed(mount, plugin, registration.reason);
            continue;
        }

        if (!mount) {
            mount = createPluginMount(key, slot);
            stagedMounts.set(key, mount);
            container.appendChild(mount);
        }
        if (cancelled()) throw new Error('Panel closed');
        pluginElement ||= document.createElement(plugin.component);
        if (!pluginElement.hasAttribute('data-presenter')) {
            pluginElement.setAttribute('data-presenter', plugin.component);
        }
        updateMountedPluginElement(pluginElement, plugin, contextWithOrientation);
        if (!pluginElement.isConnected) {
            if (showLoadingPlaceholder && !background) {
                pluginElement.classList.add(...loadingClasses, 'app-plugin-loading-state');
                pluginElement.setAttribute('data-app-plugin-loading', '');
                pluginElement.setAttribute('aria-busy', 'true');
            }
            if (background) {
                pluginElement.style.setProperty('display', 'none', 'important');
                mount.appendChild(pluginElement);
            } else if (mount.querySelector('[data-app-plugin-trigger]')) {
                mount.replaceChildren(pluginElement);
            } else {
                mount.appendChild(pluginElement);
            }
        }
        renderingPlugins.push({
            plugin,
            key,
            mount,
            pluginElement,
            ownsLoadingState: pluginElement.hasAttribute('data-app-plugin-loading')
        });
    }

    // Step 3: each plugin is finalized as soon as its own render settles, so a slow plugin never holds back
    // its siblings. The mounts are put in plugin order once every plugin has settled.
    const finalized = await Promise.allSettled(renderingPlugins.map(async ({ plugin, key, mount, pluginElement, ownsLoadingState }) => {
        try {
            if (ownsLoadingState || background) {
                await waitForPluginPresenterRender(pluginElement);
                if (cancelled()) throw new Error('Panel closed');
            }
            updateMountedPluginElement(pluginElement, plugin, contextWithOrientation);
            if (ownsLoadingState) {
                pluginElement.classList.remove(...loadingClasses, 'app-plugin-loading-state', 'is-error');
                pluginElement.removeAttribute('data-app-plugin-loading');
                pluginElement.removeAttribute('aria-busy');
                pluginElement.removeAttribute('aria-disabled');
                pluginElement.removeAttribute('aria-label');
                pluginElement.removeAttribute('title');
            }
            if (background) {
                mount.querySelector('[data-app-plugin-trigger]')?.remove();
                pluginElement.style.removeProperty('display');
            }
            void emitPluginMountedAudit(key, contextWithOrientation);
        } catch (error) {
            if (cancelled()) {
                pluginElement.remove();
                throw error;
            }
            if (background) {
                pluginElement.remove();
                throw error;
            }
            markPluginLoadingFailed(mount, plugin, error);
            console.error(`[app-plugins] Failed to render ${key}:`, error);
        }
    }));
    const abandoned = finalized.find((result) => result.status === 'rejected');
    if (abandoned) throw abandoned.reason;

    orderSlotMounts(container, slot, plugins, stagedMounts);
}

// Mounts one toolbar plugin that opted in with `mountOnStart`. The other toolbar plugins keep their on-demand triggers,
// and a plugin that is already mounted is only updated.
async function mountToolbarPluginOnStart(container, plugins, plugin, context) {
    const key = getPluginKey(plugin);
    const mount = Array.from(container.querySelectorAll('[data-app-plugin-key]'))
        .find((entry) => entry.getAttribute('data-app-plugin-key') === key);
    const mounted = mount?.querySelector?.(plugin.component);
    if (!mounted || mounted.hasAttribute('data-app-plugin-loading')) {
        await ensureRuntimeComponent(plugin.component, toolbarComponentRegistrationOptions(plugin));
    }
    await mountSlot(container, APP_PLUGIN_SLOTS.toolbar, plugins, context, { onlyKey: key, componentsReady: true });
}

async function loadToolbarPluginOnDemand(fileExp, trigger) {
    const key = String(trigger?.getAttribute?.('data-app-plugin-trigger') || '').trim();
    if (!key || trigger.getAttribute('aria-busy') === 'true') return;
    const toolbarContainer = fileExp?.element?.querySelector?.('#fileExpToolbarPlugins');
    if (!toolbarContainer?.contains?.(trigger)) return;
    const { visibleToolbarPlugins } = getVisibleToolbarPluginLayout();
    const plugin = visibleToolbarPlugins.find((entry) => getPluginKey(entry) === key);
    if (!plugin) return;

    const opening = openToolbarPluginWithFeedback(trigger, () => openPluginToolbarModal(plugin));
    if (opening?.opened && !await opening.opened) return;

    const cancelled = () => opening?.isClosed?.() === true;
    fileExp.__toolbarPluginLoadPromises ||= new Map();
    let loadPromise = fileExp.__toolbarPluginLoadPromises.get(key);
    if (!loadPromise) {
        if (!plugin.toolbarModal) {
            trigger.setAttribute('data-app-plugin-loading', '');
            trigger.setAttribute('aria-busy', 'true');
            trigger.setAttribute('aria-disabled', 'true');
            trigger.disabled = true;
        }

        loadPromise = (async () => {
            const currentPath = fileExp.normalizePath(fileExp.state.path || '/');
            const [, currentFsPath, workspaceFsRoot] = await Promise.all([
                ensureRuntimeComponent(plugin.component, toolbarComponentRegistrationOptions(plugin)),
                resolveExplorerPathToFilesystemPath(currentPath),
                resolveExplorerPathToFilesystemPath('/')
            ]);
            if (cancelled()) throw new Error('Panel closed');
            const context = buildPluginContext(fileExp, APP_PLUGIN_SLOTS.toolbar, {
                currentFsPath,
                workspaceFsRoot
            });
            const currentToolbar = getVisibleToolbarPluginLayout().visibleToolbarPlugins;
            if (!currentToolbar.some(entry => getPluginKey(entry) === key)) return;
            await mountSlot(toolbarContainer, APP_PLUGIN_SLOTS.toolbar, currentToolbar, context, {
                onlyKey: key,
                componentsReady: true,
                background: Boolean(plugin.toolbarModal),
                cancelled
            });
            const mount = Array.from(toolbarContainer.querySelectorAll('[data-app-plugin-key]'))
                .find((entry) => entry.getAttribute('data-app-plugin-key') === key);
            const pluginElement = mount?.querySelector?.(plugin.component);
            if (!pluginElement || pluginElement.hasAttribute('data-app-plugin-loading')) {
                throw new Error(`${getPluginPresentation(plugin).label} could not be loaded.`);
            }
            const actionTarget = pluginElement?.querySelector?.('button:not([disabled]), [role="button"]:not([aria-disabled="true"]), [data-local-action]')
                || pluginElement;
            // Descriptor panels are already open; replaying the click can reopen a
            // panel the user closed while the toolbar presenter was loading.
            if (!plugin.toolbarModal) actionTarget?.click?.();
        })().finally(() => {
            fileExp.__toolbarPluginLoadPromises?.delete(key);
        });
        fileExp.__toolbarPluginLoadPromises.set(key, loadPromise);
    }

    try {
        await loadPromise;
    } catch (error) {
        if (cancelled()) {
            const mount = Array.from(toolbarContainer.querySelectorAll('[data-app-plugin-key]'))
                .find(entry => entry.getAttribute('data-app-plugin-key') === key);
            mount?.replaceChildren(createLazyPluginButton(plugin, key));
            return;
        }
        console.error(`[app-plugins] Failed to activate ${key}:`, error);
        const mount = trigger.closest?.('[data-app-plugin-key]');
        if (mount) {
            const retryTrigger = createLazyPluginButton(plugin, key);
            retryTrigger.classList.add('is-error');
            retryTrigger.title = `${error?.message || getPluginPresentation(plugin).label}. Click to retry.`;
            mount.replaceChildren(retryTrigger);
        }
    }
}

function bindLazyToolbarPluginActions(fileExp, toolbarContainer) {
    if (!toolbarContainer || typeof fileExp?.setElementListener !== 'function') return;
    fileExp.setElementListener('toolbar-plugin-opening-feedback', toolbarContainer, 'click', (event) => {
        const button = event.target?.closest?.('button, [role="button"]');
        if (!button || !toolbarContainer.contains(button)) return;
        if (isToolbarPluginOpening(button)) {
            event.preventDefault();
            event.stopImmediatePropagation();
            return;
        }
        // Lazy controls apply the same feedback in their activation handler.
        if (button.hasAttribute('data-app-plugin-trigger')) return;
        const mount = button.closest('[data-app-plugin-key]');
        const key = mount?.getAttribute('data-app-plugin-key');
        const plugin = getVisibleToolbarPluginLayout().visibleToolbarPlugins.find(entry => getPluginKey(entry) === key);
        if (!plugin?.toolbarModal) return;
        openToolbarPluginWithFeedback(button, () => openPluginToolbarModal(plugin));
    }, true);
    fileExp.setElementListener('lazy-toolbar-plugin-actions', toolbarContainer, 'click', (event) => {
        const trigger = event.target?.closest?.('[data-app-plugin-trigger]');
        if (!trigger || !toolbarContainer.contains(trigger)) return;
        event.preventDefault();
        event.stopPropagation();
        loadToolbarPluginOnDemand(fileExp, trigger);
    });
}

function updateLoadedToolbarPluginContexts(container, plugins, context) {
    if (!container) return;
    const contextWithOrientation = {
        ...(context || {}),
        orientation: getContainerOrientation(container, APP_PLUGIN_SLOTS.toolbar)
    };
    for (const plugin of plugins) {
        const key = getPluginKey(plugin);
        if (!key || !plugin?.component) continue;
        const mount = Array.from(container.querySelectorAll('[data-app-plugin-key]'))
            .find((entry) => entry.getAttribute('data-app-plugin-key') === key);
        const pluginElement = mount?.querySelector?.(plugin.component);
        if (pluginElement && !pluginElement.hasAttribute('data-app-plugin-loading')) {
            updateMountedPluginElement(pluginElement, plugin, contextWithOrientation);
        }
    }
}

async function performRenderApplicationPluginSlots(fileExp) {
    if (!fileExp?.element) {
        return;
    }

    const toolbarContainer = fileExp.element.querySelector('#fileExpToolbarPlugins');
    const toolbarPluginsDropdownContainer = fileExp.element.querySelector('#fileExpToolbarPluginsDropdown');
    const rightBarContainer = fileExp.element.querySelector('#fileExpPluginBar');
    const internalContainer = fileExp.element.querySelector('#fileExpInternalPlugins');
    const globalContainer = fileExp.element.querySelector('#fileExpGlobalPlugins');
    const accountMenuContainer = fileExp.element.querySelector('#fileExpAccountMenuPlugins');
    const { visibleToolbarPlugins, visibleToolbarDropdownPlugins } = getVisibleToolbarPluginLayout();
    const rightBarPlugins = getApplicationPluginsForSlot(APP_PLUGIN_SLOTS.rightBar, { contributionType: MOUNT_CONTRIBUTION_TYPE });
    const internalPlugins = getApplicationPluginsForSlot(APP_PLUGIN_SLOTS.internal, { contributionType: MOUNT_CONTRIBUTION_TYPE });
    const globalPlugins = getApplicationPluginsForSlot(APP_PLUGIN_SLOTS.global, { contributionType: MOUNT_CONTRIBUTION_TYPE });
    const accountMenuPlugins = getApplicationPluginsForSlot(APP_PLUGIN_SLOTS.accountMenu, { contributionType: MOUNT_CONTRIBUTION_TYPE });
    stageApplicationPluginPlaceholders(fileExp);
    bindLazyToolbarPluginActions(fileExp, toolbarContainer);
    const currentPath = fileExp.normalizePath(fileExp.state.path || '/');
    const [currentFsPath, workspaceFsRoot] = await Promise.all([
        resolveExplorerPathToFilesystemPath(currentPath),
        resolveExplorerPathToFilesystemPath('/')
    ]);
    const filesystemContext = { currentFsPath, workspaceFsRoot };
    const toolbarContext = buildPluginContext(fileExp, APP_PLUGIN_SLOTS.toolbar, filesystemContext);
    const toolbarPluginsDropdownContext = buildPluginContext(fileExp, APP_PLUGIN_SLOTS.toolbarPluginsDropdown, filesystemContext);
    const rightBarContext = buildPluginContext(fileExp, APP_PLUGIN_SLOTS.rightBar, filesystemContext);
    const internalContext = buildPluginContext(fileExp, APP_PLUGIN_SLOTS.internal, filesystemContext);
    const globalContext = buildPluginContext(fileExp, APP_PLUGIN_SLOTS.global, filesystemContext);
    const accountMenuContext = buildPluginContext(fileExp, APP_PLUGIN_SLOTS.accountMenu, filesystemContext);

    updateLoadedToolbarPluginContexts(toolbarContainer, visibleToolbarPlugins, toolbarContext);
    // Slots are independent: one slot's failure must not keep another from mounting.
    // Direct toolbar launchers stay on demand, except for plugins that opted in with mountOnStart.
    const mountOnStartToolbar = visibleToolbarPlugins.filter((entry) => entry?.mountOnStart === true);
    const slotResults = await Promise.allSettled([
        ...mountOnStartToolbar.map((entry) => mountToolbarPluginOnStart(toolbarContainer, visibleToolbarPlugins, entry, toolbarContext)),
        mountSlot(toolbarPluginsDropdownContainer, APP_PLUGIN_SLOTS.toolbarPluginsDropdown, visibleToolbarDropdownPlugins, toolbarPluginsDropdownContext, {
            shortcutToolbar: toolbarContainer
        }),
        mountSlot(rightBarContainer, APP_PLUGIN_SLOTS.rightBar, rightBarPlugins, rightBarContext),
        mountSlot(internalContainer, APP_PLUGIN_SLOTS.internal, internalPlugins, internalContext),
        mountSlot(globalContainer, APP_PLUGIN_SLOTS.global, globalPlugins, globalContext),
        mountSlot(accountMenuContainer, APP_PLUGIN_SLOTS.accountMenu, accountMenuPlugins, accountMenuContext)
    ]);
    const failedSlot = slotResults.find((result) => result.status === 'rejected');
    if (failedSlot) throw failedSlot.reason;
}

export async function renderApplicationPluginSlots(fileExp) {
    if (!fileExp?.element) {
        return;
    }

    const previousRender = fileExp.__appPluginRenderPromise || Promise.resolve();
    const nextRender = previousRender
        .catch(() => {})
        .then(() => performRenderApplicationPluginSlots(fileExp));

    fileExp.__appPluginRenderPromise = nextRender;

    try {
        await nextRender;
    } finally {
        if (fileExp.__appPluginRenderPromise === nextRender) {
            fileExp.__appPluginRenderPromise = null;
        }
    }
}

export function attachApplicationPluginHost(fileExp) {
    const refreshPluginMenuMetadata = ({ preserveOpenMenu = false } = {}) => {
        fileExp.toolbarMenuItems = [];
        if (!preserveOpenMenu && typeof fileExp.closeActionMenu === 'function') {
            fileExp.closeActionMenu(false);
        }
        if (typeof fileExp.renderEntries === 'function') {
            fileExp.renderEntries();
        }
        if (typeof fileExp.refreshToolbarMenuItems === 'function') {
            try {
                fileExp.refreshToolbarMenuItems();
            } catch (error) {
                console.error('[app-plugins] Failed to refresh toolbar menu items', error);
            }
        }
    };
    const renderPluginSlots = () => {
        renderApplicationPluginSlots(fileExp).catch((error) => {
            console.error('[app-plugins] Failed to render application plugin slots', error);
        });
    };
    const rerender = () => {
        refreshPluginMenuMetadata();
        renderPluginSlots();
    };
    const rerenderForToolbarViewport = () => {
        const nextMobileToolbarLayout = isMobileToolbarLayout();
        if (fileExp.__appPluginMobileToolbarLayout === nextMobileToolbarLayout) {
            return;
        }
        fileExp.__appPluginMobileToolbarLayout = nextMobileToolbarLayout;
        renderApplicationPluginSlots(fileExp).catch((error) => {
            console.error('[app-plugins] Failed to render application plugin slots after viewport change', error);
        });
    };
    const handleRuntimePluginsUpdated = (event) => {
        if (event?.detail?.phase === 'discovered') {
            stageApplicationPluginPlaceholders(fileExp);
            refreshPluginMenuMetadata({ preserveOpenMenu: true });
            return;
        }
        if (event?.detail?.phase === 'ready') {
            renderPluginSlots();
            return;
        }
        rerender();
    };

    fileExp.__appPluginMobileToolbarLayout = isMobileToolbarLayout();
    fileExp.setWindowListener?.('file-exp-app-plugins-settings', 'assistos:plugin-settings-updated', rerender);
    fileExp.setWindowListener?.('file-exp-runtime-plugins', 'assistos:runtime-plugins-updated', handleRuntimePluginsUpdated);
    fileExp.setWindowListener?.('file-exp-app-plugins-toolbar-viewport', 'resize', rerenderForToolbarViewport, {
        passive: true
    });
    fileExp.registerCleanup?.(() => {
        const toolbarContainer = fileExp.element?.querySelector?.('#fileExpToolbarPlugins');
        const toolbarPluginsDropdownContainer = fileExp.element?.querySelector?.('#fileExpToolbarPluginsDropdown');
        const rightBarContainer = fileExp.element?.querySelector?.('#fileExpPluginBar');
        const internalContainer = fileExp.element?.querySelector?.('#fileExpInternalPlugins');
        const globalContainer = fileExp.element?.querySelector?.('#fileExpGlobalPlugins');
        if (toolbarContainer) {
            toolbarContainer.replaceChildren();
        }
        if (toolbarPluginsDropdownContainer) {
            toolbarPluginsDropdownContainer.replaceChildren();
        }
        if (rightBarContainer) {
            rightBarContainer.replaceChildren();
        }
        if (internalContainer) {
            internalContainer.replaceChildren();
        }
        if (globalContainer) {
            globalContainer.replaceChildren();
        }
        fileExp.__appPluginRenderPromise = null;
        fileExp.__toolbarPluginLoadPromises = null;
        fileExp.__appPluginMobileToolbarLayout = null;
    });
}
