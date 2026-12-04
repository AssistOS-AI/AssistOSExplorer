import {
    getKeymap,
    setKeymap,
    getDefaultKeymap,
    getKeymapActions,
    eventToShortcut,
    formatShortcutForDisplay,
    normalizeShortcutString
} from "../../../utils/keymap.js";
import { getCurrentTheme, setTheme } from "../../../shared/ui/theme.js";
import {
    applyAgentRuntimeStatuses,
    buildAgentSettingsItems,
    normalizeAgentRuntimeStatus
} from "./settings-agent-model.js";
import {
    openPluginSettingsUrl,
    resolvePluginSettingsUrl,
    resolveSettingsComponentBase
} from "./settings-component-loader.js";
import { avatarController, defaultAvatarConfig } from "./settings-avatar-controller.js";
import { runtimeSettingsController } from "./settings-runtime-controller.js";
import { accountController } from "./settings-account-controller.js";
import { usersController } from "./settings-users-controller.js";
import { hardwareController } from "./settings-hardware-controller.js";
import { cacheController } from "./settings-cache-controller.js";
import { buildSettingsUrl, updateSettingsLocation } from "../../../shared/ui/settings-navigation.js";
import {
    loadEditorAutoSavePreference,
    loadEditorAutoSaveIntervalPreference,
    saveEditorAutoSavePreference,
    saveEditorAutoSaveIntervalPreference
} from "../../pages/file-exp/file-exp-state.js";

const BASE_TABS = ['account', 'marketplace', 'plugins', 'keymap', 'editor', 'theme', 'avatar'];

export {
    applyAgentRuntimeStatuses,
    buildAgentSettingsItems,
    normalizeAgentRuntimeStatus,
    openPluginSettingsUrl,
    resolvePluginSettingsUrl,
    resolveSettingsComponentBase
};

export class SettingsModal {
    constructor(element, invalidate, props = {}) {
        this.element = element;
        this.invalidate = invalidate;
        this.props = props || {};
        const initialTab = [...BASE_TABS, 'users', 'hardware', 'cache'].includes(this.props.tab) ? this.props.tab : 'marketplace';
        this.requestedInitialTab = initialTab;
        this.state = {
            activeTab: initialTab,
            selectedTheme: this.props.theme === "dark" ? "dark" : getCurrentTheme(),
            keymap: { ...(this.props.keymap || getKeymap()) },
            editorAutoSaveEnabled: this.props.editorAutoSaveEnabled === undefined
                ? loadEditorAutoSavePreference() : Boolean(this.props.editorAutoSaveEnabled),
            editorAutoSaveIntervalSeconds: Number.isFinite(this.props.editorAutoSaveIntervalSeconds)
                ? Math.max(1, Math.round(this.props.editorAutoSaveIntervalSeconds))
                : loadEditorAutoSaveIntervalPreference(),
            hasConflicts: false,
            pluginItems: [],
            pluginSettings: {},
            pluginBusyActionKey: "",
            pluginStatus: "",
            pluginStatusType: "",
            pluginDataLoaded: false,
            avatarDataLoaded: false,
            avatarStatus: "",
            avatarStatusType: "",
            avatarBusy: false,
            avatarUser: null,
            profileAvatar: defaultAvatarConfig('profile:current-user', '72'),
            profileAvatarEnabled: true,
            profileAvatarSource: null,
            activeAvatarTab: 'profile',
            axiFacePacks: [],
            axiFaceGeneratedFaceStyles: [],
            axiFaceGeneratedFacePalettes: [],
            agentAvatarItems: [],
            selectedAvatarAgentId: "",
            selectedAgentAvatar: defaultAvatarConfig('agent', '72'),
            selectedAgentAvatarEnabled: true,
            canManageAgentAvatars: false,
            usersAccessChecked: false,
            accountDashboardUrl: '',
            accountServiceError: '',
            usersAccess: false,
            accountSettingsAccess: false,
            hardwareAccessChecked: false,
            hardwareAccess: false,
            cacheAccess: false,
        };
        this.savedPreferences = this.preferenceSignature();
        this.invalidate();
    }

    beforeRender() {}

    async afterRender() {
        this.cacheElements();
        this.updateTabUI();
        this.renderRows();
        this.renderPluginSettings();
        this.updateThemeSelection();
        this.bindEvents();
        this.refreshUsersAccess();
        void this.refreshHardwareAccess();
        void this.refreshCacheAccess();
        if (this.state.activeTab === "plugins" && !this.state.pluginDataLoaded) {
            await this.withTabLoading(() => this.loadPluginSettingsData());
        }
        if (this.state.activeTab === "avatar" && !this.state.avatarDataLoaded) {
            await this.withTabLoading(() => this.loadAvatarSettingsData());
        }
    }

    async withTabLoading(load) {
        const ui = globalThis.assistOS?.UI;
        const loading = ui?.showLoading?.();
        try {
            return await load();
        } finally {
            ui?.hideLoading?.(loading);
        }
    }

    cacheElements() {
        this.keymapSection = this.element.querySelector('[data-section="keymap"]');
        this.editorSection = this.element.querySelector('[data-section="editor"]');
        this.themeSection = this.element.querySelector('[data-section="theme"]');
        this.pluginsSection = this.element.querySelector('[data-section="plugins"]');
        this.marketplaceSection = this.element.querySelector('[data-section="marketplace"]');
        this.avatarSection = this.element.querySelector('[data-section="avatar"]');
        this.accountSection = this.element.querySelector('[data-section="account"]');
        this.usersSection = this.element.querySelector('[data-section="users"]');
        this.usersTab = this.element.querySelector('[data-admin-tab]');
        this.hardwareTab = this.element.querySelector('[data-hardware-tab]');
        this.hardwareSection = this.element.querySelector('[data-section="hardware"]');
        this.cacheTab = this.element.querySelector('[data-cache-tab]');
        this.cacheSection = this.element.querySelector('[data-section="cache"]');
        this.cacheAccessStatus = this.element.querySelector('[data-cache-access-status]');
        this.listEl = this.element.querySelector("#keymapList");
        this.warningEl = this.element.querySelector("#keymapWarning");
        this.pluginSettingsListEl = this.element.querySelector("#pluginSettingsList");
        this.pluginSettingsStatusEl = this.element.querySelector("#pluginSettingsStatus");
        this.avatarSettingsStatusEl = this.element.querySelector("#avatarSettingsStatus");
        this.profileAvatarControlsEl = this.element.querySelector('avatar-settings-form[data-avatar-scope="profile"]');
        this.agentAvatarControlsEl = this.element.querySelector('avatar-settings-form[data-avatar-scope="agent"]');
        this.avatarSubtabEls = Array.from(this.element.querySelectorAll('[data-avatar-tab]'));
        this.avatarPanelEls = Array.from(this.element.querySelectorAll('[data-avatar-panel]'));
        this.agentAvatarCardEl = this.element.querySelector("#agentAvatarCard");
        this.avatarAgentListEl = this.element.querySelector("#avatarAgentList");
        this.profileAvatarEnabledInput = this.element.querySelector("#profileAvatarEnabled");
        this.agentAvatarEnabledInput = this.element.querySelector("#agentAvatarEnabled");
        this.saveProfileAvatarButton = this.element.querySelector("#saveProfileAvatarButton");
        this.saveAgentAvatarButton = this.element.querySelector("#saveAgentAvatarButton");
        this.editorAutoSaveEnabledInput = this.element.querySelector('#editorAutoSaveEnabled');
        this.editorAutoSaveIntervalInput = this.element.querySelector('#editorAutoSaveIntervalSeconds');
        this.actionsEl = this.element.querySelector('.settings-modal-body > .modal-actions');
        this.saveButton = this.element.querySelector('[data-local-action="saveSettings"]');
        this.resetButton = this.element.querySelector('[data-role="reset-keymap"]');
    }

    bindEvents() {
        if (this.editorAutoSaveEnabledInput && !this.editorAutoSaveEnabledInput.dataset.bound) {
            this.editorAutoSaveEnabledInput.addEventListener('change', () => this.handleEditorAutoSaveToggle());
            this.editorAutoSaveEnabledInput.dataset.bound = 'true';
        }
        if (this.editorAutoSaveIntervalInput && !this.editorAutoSaveIntervalInput.dataset.bound) {
            this.editorAutoSaveIntervalInput.addEventListener('input', () => this.handleEditorAutoSaveIntervalInput());
            this.editorAutoSaveIntervalInput.dataset.bound = 'true';
        }
        if (this.profileAvatarControlsEl && !this.profileAvatarControlsEl.dataset.bound) {
            this.profileAvatarControlsEl.addEventListener('avatar-settings-change', (event) => this.handleAvatarControlsInput('profile', event));
            this.profileAvatarControlsEl.dataset.bound = 'true';
        }
        if (this.agentAvatarControlsEl && !this.agentAvatarControlsEl.dataset.bound) {
            this.agentAvatarControlsEl.addEventListener('avatar-settings-change', (event) => this.handleAvatarControlsInput('agent', event));
            this.agentAvatarControlsEl.dataset.bound = 'true';
        }
        if (this.agentAvatarEnabledInput && !this.agentAvatarEnabledInput.dataset.bound) {
            this.agentAvatarEnabledInput.addEventListener('change', () => {
                this.state.selectedAgentAvatarEnabled = Boolean(this.agentAvatarEnabledInput.checked);
            });
            this.agentAvatarEnabledInput.dataset.bound = 'true';
        }
        if (this.profileAvatarEnabledInput && !this.profileAvatarEnabledInput.dataset.bound) {
            this.profileAvatarEnabledInput.addEventListener('change', () => {
                this.state.profileAvatarEnabled = Boolean(this.profileAvatarEnabledInput.checked);
                this.renderAvatarPreviews();
            });
            this.profileAvatarEnabledInput.dataset.bound = 'true';
        }
    }

    switchAvatarTab(_target, tab) {
        const normalizedTab = tab === 'agent' && this.state.canManageAgentAvatars ? 'agent' : 'profile';
        this.state.activeAvatarTab = normalizedTab;
        this.renderAvatarSettings();
    }

    switchTab(_target, tab) {
        this.requestedInitialTab = '';
        if (this.cacheAccessStatus) this.cacheAccessStatus.hidden = true;
        const allowedTabs = this.getAllowedTabs();
        this.state.activeTab = allowedTabs.includes(tab) ? tab : 'marketplace';
        this.updateTabUI();
        if (this.state.activeTab === 'hardware') void this.withTabLoading(() => this.loadHardwarePanel());
        if (this.state.activeTab === 'cache') void this.withTabLoading(() => this.loadCachePanel());
        if (this.state.activeTab === "plugins" && !this.state.pluginDataLoaded) {
            this.withTabLoading(() => this.loadPluginSettingsData()).catch((error) => {
                this.state.pluginStatus = error?.message || "Failed to load plugin settings.";
                this.state.pluginStatusType = "error";
                this.renderPluginSettingsStatus();
            });
        }
        if (this.state.activeTab === "avatar") {
            this.state.avatarDataLoaded = false;
            this.withTabLoading(() => this.loadAvatarSettingsData()).catch((error) => {
                this.state.avatarStatus = error?.message || "Failed to load avatar settings.";
                this.state.avatarStatusType = "error";
                this.renderAvatarSettings();
            });
        }
    }

    getAllowedTabs() {
        return [...BASE_TABS,
            ...(this.state.usersAccess || this.state.accountSettingsAccess ? ['users'] : []),
            ...(this.state.hardwareAccess ? ['hardware'] : []),
            ...(this.state.cacheAccess ? ['cache'] : []),
        ];
    }

    updateTabUI() {
        if (this.hardwareClosed || this.element?.isConnected === false) return;
        if (!this.getAllowedTabs().includes(this.state.activeTab)) {
            this.state.activeTab = 'marketplace';
        }
        this.element.dataset.activeTab = this.state.activeTab;
        // Only a Settings-addressed tab tracks this route; the originating Explorer URL stays intact.
        if (typeof window !== 'undefined' && window.location?.href) {
            updateSettingsLocation(window.location, window.history, this.requestedInitialTab || this.state.activeTab);
        }
        const tabs = this.element.querySelectorAll(".settings-modal-body > .settings-tabs > .settings-tab");
        tabs.forEach((tab) => {
            const isActive = tab.dataset.tab === this.state.activeTab;
            tab.classList.toggle("active", isActive);
            tab.setAttribute("aria-selected", isActive ? "true" : "false");
        });
        if (this.usersTab) {
            this.usersTab.hidden = !this.state.usersAccess && !this.state.accountSettingsAccess;
        }
        if (this.hardwareTab) this.hardwareTab.hidden = !this.state.hardwareAccess;
        if (this.cacheTab) this.cacheTab.hidden = !this.state.cacheAccess;
        this.cacheSection?.querySelector('cache-panel')?.dispatchEvent(new CustomEvent('cache-active', { detail: this.state.activeTab === 'cache' }));
        this.hardwareSection?.querySelector('hardware-limits-panel')?.dispatchEvent(new CustomEvent('hardware-limits-active', { detail: this.state.activeTab === 'hardware' }));

        const sections = [
            { key: 'account', element: this.accountSection },
            { key: 'keymap', element: this.keymapSection },
            { key: 'editor', element: this.editorSection },
            { key: 'theme', element: this.themeSection },
            { key: 'plugins', element: this.pluginsSection },
            { key: 'marketplace', element: this.marketplaceSection },
            { key: 'avatar', element: this.avatarSection },
            { key: 'users', element: this.usersSection },
            { key: 'hardware', element: this.hardwareSection },
            { key: 'cache', element: this.cacheSection },
        ];
        sections.forEach(({ key, element }) => {
            if (!element) return;
            element.classList.toggle('hidden', key !== this.state.activeTab);
        });

        if (this.resetButton) {
            this.resetButton.style.display = this.state.activeTab === "keymap" ? "" : "none";
        }
        if (this.actionsEl) {
            this.actionsEl.hidden = this.state.activeTab === "users"
                || this.state.activeTab === "hardware"
                || this.state.activeTab === "cache"
                || this.state.activeTab === "avatar"
                || this.state.activeTab === "marketplace"
                || this.state.activeTab === "theme"
                || this.state.activeTab === "account";
        }
        this.syncEditorSettingsUi();
        this.updateAccountLinks();
        this.syncMarketplace();
    }

    syncMarketplace() {
        const section = this.marketplaceSection;
        if (!section) return;
        if (this.state.activeTab !== 'marketplace') {
            if (section.firstElementChild) section.replaceChildren();
            return;
        }
        if (section.firstElementChild || this.marketplaceLoad) return;

        this.marketplaceLoad = this.withTabLoading(async () => {
            const isCurrentSection = () => !this.hardwareClosed && section.isConnected && this.marketplaceSection === section
                && this.state.activeTab === 'marketplace';
            try {
                await assistOS.UI.ensureComponentRegistered('marketplace-modal');
                if (!isCurrentSection()) return;
                const panel = document.createElement('marketplace-modal');
                panel.setAttribute('data-presenter', 'marketplace-modal');
                section.appendChild(panel);
            } catch (error) {
                if (!isCurrentSection()) return;
                const status = document.createElement('p');
                status.setAttribute('role', 'alert');
                status.textContent = error?.message || 'Marketplace could not be loaded.';
                section.appendChild(status);
            }
        }).finally(() => {
            this.marketplaceLoad = null;
            if (this.marketplaceSection !== section && !this.hardwareClosed) this.syncMarketplace();
        });
    }

    renderRows() {
        if (!this.listEl) return;
        const actions = getKeymapActions();
        this.listEl.innerHTML = actions.map((action) => {
            const shortcut = this.state.keymap[action.id] || "";
            const displayValue = formatShortcutForDisplay(shortcut) || "";
            return `
                <div class="keymap-row">
                    <div class="keymap-info">
                        <div class="keymap-label">${action.label}</div>
                        <div class="keymap-meta">${action.description}</div>
                    </div>
                    <div class="keymap-input-group">
                        <input type="text" class="form-input keymap-input" data-action-id="${action.id}" value="${displayValue}" readonly>
                        <button type="button" class="gray-button keymap-clear" data-action-id="${action.id}" data-local-action="clearShortcut ${action.id}">Clear</button>
                    </div>
                </div>
            `;
        }).join("");
        this.bindRowEvents();
        this.updateConflicts();
    }

    bindRowEvents() {
        const inputs = this.element.querySelectorAll(".keymap-input");
        inputs.forEach((input) => {
            if (input.dataset.bound) return;
            input.addEventListener("keydown", (event) => {
                const actionId = event.currentTarget?.dataset?.actionId;
                if (!actionId) return;
                if (event.key === "Tab") return;
                event.preventDefault();
                event.stopPropagation();
                if (event.key === "Escape") {
                    event.currentTarget.blur();
                    return;
                }
                if (event.key === "Backspace" || event.key === "Delete") {
                    this.setShortcut(actionId, "");
                    return;
                }
                const shortcut = eventToShortcut(event);
                if (!shortcut) return;
                this.setShortcut(actionId, shortcut);
            });
            input.dataset.bound = "true";
        });
    }

    clearShortcut(_target, actionId) {
        if (!actionId) return;
        this.setShortcut(actionId, "");
    }

    setShortcut(actionId, shortcut) {
        const normalized = shortcut ? normalizeShortcutString(shortcut) : "";
        this.state.keymap[actionId] = normalized;
        this.updateRowDisplay(actionId);
        this.updateConflicts();
    }

    updateRowDisplay(actionId) {
        const input = this.element.querySelector(`.keymap-input[data-action-id="${actionId}"]`);
        if (!input) return;
        const raw = this.state.keymap[actionId] || "";
        input.value = formatShortcutForDisplay(raw) || "";
    }

    updateConflicts() {
        const actions = getKeymapActions();
        const buckets = new Map();
        actions.forEach((action) => {
            const raw = this.state.keymap[action.id];
            const normalized = normalizeShortcutString(raw);
            if (!normalized) return;
            if (!buckets.has(normalized)) {
                buckets.set(normalized, []);
            }
            buckets.get(normalized).push(action.label);
        });

        const conflicts = [];
        for (const [shortcut, labels] of buckets.entries()) {
            if (labels.length > 1) {
                conflicts.push(`${formatShortcutForDisplay(shortcut)}: ${labels.join(", ")}`);
            }
        }

        this.state.hasConflicts = conflicts.length > 0;
        if (this.warningEl) {
            this.warningEl.textContent = conflicts.length
                ? `Shortcut conflicts: ${conflicts.join(" | ")}`
                : "";
        }
        if (this.saveButton) {
            this.saveButton.disabled = this.state.hasConflicts;
        }
    }

    selectTheme(_target, theme) {
        this.state.selectedTheme = setTheme(theme === "dark" ? "dark" : "light");
        this.updateThemeSelection();
    }

    updateThemeSelection() {
        const options = this.element.querySelectorAll(".theme-option");
        options.forEach((option) => {
            const isActive = option.dataset.theme === this.state.selectedTheme;
            option.classList.toggle("active", isActive);
            option.setAttribute("aria-checked", isActive ? "true" : "false");
        });
    }

    syncEditorSettingsUi() {
        if (this.editorAutoSaveEnabledInput) {
            this.editorAutoSaveEnabledInput.checked = Boolean(this.state.editorAutoSaveEnabled);
        }
        if (this.editorAutoSaveIntervalInput) {
            const nextValue = String(this.state.editorAutoSaveIntervalSeconds || 10);
            if (this.editorAutoSaveIntervalInput.value !== nextValue) {
                this.editorAutoSaveIntervalInput.value = nextValue;
            }
            this.editorAutoSaveIntervalInput.disabled = !this.state.editorAutoSaveEnabled;
        }
    }

    handleEditorAutoSaveToggle() {
        this.state.editorAutoSaveEnabled = Boolean(this.editorAutoSaveEnabledInput?.checked);
        this.syncEditorSettingsUi();
    }

    handleEditorAutoSaveIntervalInput() {
        const nextValue = Number.parseInt(String(this.editorAutoSaveIntervalInput?.value ?? ''), 10);
        this.state.editorAutoSaveIntervalSeconds = Number.isFinite(nextValue) && nextValue >= 1 ? nextValue : 10;
        this.syncEditorSettingsUi();
    }

    resetDefaults() {
        this.state.keymap = { ...getDefaultKeymap() };
        this.renderRows();
    }

    saveSettings() {
        if (this.state.hasConflicts) return;
        const keymap = setKeymap(this.state.keymap);
        const theme = setTheme(this.state.selectedTheme);
        saveEditorAutoSavePreference(this.state.editorAutoSaveEnabled);
        saveEditorAutoSaveIntervalPreference(this.state.editorAutoSaveIntervalSeconds);
        this.savedPreferences = this.preferenceSignature();
        this.closeModal({
            keymap,
            theme,
            editorAutoSaveEnabled: Boolean(this.state.editorAutoSaveEnabled),
            editorAutoSaveIntervalSeconds: Number.isFinite(this.state.editorAutoSaveIntervalSeconds)
                ? Math.max(1, Math.round(this.state.editorAutoSaveIntervalSeconds))
                : 10
        });
    }

    preferenceSignature() {
        return JSON.stringify([
            Object.entries(this.state.keymap).sort(([a], [b]) => a.localeCompare(b)),
            Boolean(this.state.editorAutoSaveEnabled),
            this.state.editorAutoSaveIntervalSeconds
        ]);
    }

    confirmDiscardChanges(action) {
        const hardware = this.hardwareSection?.querySelector('hardware-limits-panel')?.webSkelPresenter;
        const dirtyHardware = [...(hardware?.drafts?.values() || [])].some(draft => draft.dirty);
        if (!dirtyHardware && this.preferenceSignature() === this.savedPreferences) return true;
        return window.confirm(`You have unsaved settings. ${action === 'reload' ? 'Reload' : 'Close'} and discard them?`);
    }

    getOpenInNewTabUrl() {
        return buildSettingsUrl(window.location, this.state.activeTab);
    }

    getReloadProps() {
        // Omit the launch snapshot so the remounted component reads saved preferences.
        return { tab: this.state.activeTab };
    }

    afterUnload() {
        this.hardwareClosed = true;
        this.hardwareAbort?.abort();
        this.cacheAbort?.abort();
    }

    closeModal(payload) {
        const shell = this.element.closest('expanded-modal')?.webSkelPresenter;
        if (!shell) return;
        // WebSkel passes the clicked control as the first argument to local actions.
        if (payload?.nodeType) payload = undefined;
        if (payload !== undefined) shell.completeComponent(payload);
        else void shell.closeModal();
    }
}

Object.assign(
    SettingsModal.prototype,
    runtimeSettingsController,
    avatarController,
    accountController,
    usersController,
    hardwareController,
    cacheController
);
