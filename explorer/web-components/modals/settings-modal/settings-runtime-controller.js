import {
    callExplorerTool,
    parseToolResult
} from "../../../services/infrastructure/explorerApi.js";
import {
    flattenPluginsByKey,
    getCachedRuntimePlugins,
    normalizeSettingsMap
} from "./settings-plugin-model.js";

export const runtimeSettingsController = {
    renderPluginSettings() {
        this.renderPluginSettingsStatus();
        this.renderPluginSettingsList();
    },

    renderPluginSettingsStatus() {
        if (!this.pluginSettingsStatusEl) return;
        this.pluginSettingsStatusEl.textContent = this.state.pluginStatus || "";
        this.pluginSettingsStatusEl.classList.toggle("error", this.state.pluginStatusType === "error");
    },

    renderPluginSettingsList() {
        if (!this.pluginSettingsListEl) return;
        if (!this.state.pluginItems.length) {
            this.pluginSettingsListEl.innerHTML = `<div class="plugin-settings-empty">No plugins discovered for this workspace.</div>`;
            return;
        }
        const visibleItems = this.state.usersAccess
            ? this.state.pluginItems
            : this.state.pluginItems.filter((item) => !item.adminOnly);
        this.pluginSettingsListEl.innerHTML = visibleItems.map((item) => {
            const enabled = this.isPluginEnabled(item.key);
            const busyToggle = this.state.pluginBusyActionKey === `${item.key}::toggle`;
            const locations = item.locations.filter(Boolean).join(", ") || "(hidden)";
            const contributionTypes = Array.isArray(item.contributionTypes) ? item.contributionTypes.join(", ") : "";
            return `
                <div class="plugin-settings-row">
                    <div class="plugin-settings-info">
                        <div class="plugin-settings-key">${item.label || item.component}</div>
                        <div class="plugin-settings-meta">${item.key} · Category: ${item.pluginCategory} · Types: ${contributionTypes} · Locations: ${locations}</div>
                    </div>
                    <div class="plugin-settings-actions">
                        <button
                            type="button"
                            class="plugin-settings-toggle ${enabled ? "enabled" : ""}"
                            data-local-action="togglePlugin ${item.key}"
                            aria-pressed="${enabled ? "true" : "false"}"
                            ${busyToggle ? "disabled" : ""}
                        >
                            <span class="plugin-settings-switch-track" aria-hidden="true">
                                <span class="plugin-settings-switch-thumb"></span>
                            </span>
                        </button>
                    </div>
                </div>
            `;
        }).join("");
    },

    isPluginEnabled(key) {
        const entry = this.state.pluginSettings[key];
        if (!entry || typeof entry !== "object") {
            return true;
        }
        return entry.enabled !== false;
    },

    async loadPluginSettingsData() {
        this.state.pluginStatus = "Loading plugins...";
        this.state.pluginStatusType = "";
        this.renderPluginSettingsStatus();
        try {
            let pluginsByLocation = getCachedRuntimePlugins();
            if (!pluginsByLocation) {
                const pluginsPayload = await callExplorerTool("collect_ide_plugins", {}, { raw: true, withLoader: false });
                pluginsByLocation = parseToolResult(pluginsPayload) || {};
            }
            const settingsPayload = await callExplorerTool("get_plugin_settings", {}, { raw: true, withLoader: false });
            const settings = normalizeSettingsMap(parseToolResult(settingsPayload));
            this.state.pluginItems = flattenPluginsByKey(pluginsByLocation);
            this.state.pluginSettings = settings;
            this.state.pluginDataLoaded = true;
            if (window.assistOS) {
                window.assistOS.pluginSettings = settings;
            }
            if (typeof window !== "undefined") {
                window.dispatchEvent(new CustomEvent("assistos:plugin-settings-updated", {
                    detail: { settings: this.state.pluginSettings }
                }));
            }
            this.state.pluginStatus = this.state.pluginItems.length
                ? `${this.state.pluginItems.length} plugins loaded.`
                : "No plugins discovered.";
            this.state.pluginStatusType = "";
            this.renderPluginSettings();
        } catch (error) {
            this.state.pluginStatus = error?.message || "Failed to load plugin settings.";
            this.state.pluginStatusType = "error";
            this.renderPluginSettingsStatus();
        }
    },

    async togglePlugin(_target, key) {
        if (!key) return;
        const nextEnabled = !this.isPluginEnabled(key);
        this.state.pluginBusyActionKey = `${key}::toggle`;
        this.state.pluginStatus = `Saving ${key}...`;
        this.state.pluginStatusType = "";
        this.renderPluginSettings();
        try {
            const payload = await callExplorerTool("set_plugin_enabled", {
                key,
                enabled: nextEnabled
            }, { raw: true, withLoader: false });
            const parsed = parseToolResult(payload) || {};
            this.state.pluginSettings = normalizeSettingsMap(parsed.settings || { plugins: this.state.pluginSettings });
            if (window.assistOS) {
                window.assistOS.pluginSettings = this.state.pluginSettings;
            }
            if (typeof window !== "undefined") {
                window.dispatchEvent(new CustomEvent("assistos:plugin-settings-updated", {
                    detail: { settings: this.state.pluginSettings }
                }));
            }
            this.state.pluginStatus = `${key} ${nextEnabled ? "enabled" : "disabled"} in workspace settings.`;
            this.state.pluginStatusType = "";
        } catch (error) {
            this.state.pluginStatus = error?.message || `Failed to update ${key}.`;
            this.state.pluginStatusType = "error";
        } finally {
            this.state.pluginBusyActionKey = "";
            this.renderPluginSettings();
        }
    }
};
