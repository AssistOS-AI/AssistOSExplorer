import {
    callAgentTool,
    ensureSuccess,
    parseToolResult
} from "/explorer/services/infrastructure/explorerApi.js";

const SECRET_KEYS = new Set(["MAILJET_API_KEY", "MAILJET_API_SECRET", "GOOGLE_CLIENT_SECRET"]);
const PROVIDER_LABELS = { mailjet: "Mailjet", google: "Google" };
const CALLBACK_PATH = "/emailAgent/IDE-plugins/email-agent-settings/google-callback.html";

async function callEmailTool(name, args = {}) {
    const raw = await callAgentTool("emailAgent", name, args, { raw: true });
    ensureSuccess(raw);
    const parsed = parseToolResult(raw) || {};
    if (parsed?.ok === false || parsed?.error) {
        throw new Error(parsed.error || `${name} failed.`);
    }
    return parsed;
}

function settingValue(settings, key) {
    return String(settings?.[key] || "");
}

export class EmailAgentSettings {
    constructor(element, invalidate) {
        this.element = element;
        this.invalidate = invalidate;
        this.state = { status: "", statusType: "", settings: {} };
        this.settingsRequestId = 0;
        this.invalidate();
    }

    beforeRender() {}

    afterRender() {
        this.cacheElements();
        void this.loadSettings();
    }

    cacheElements() {
        this.statusEl = this.element.querySelector("#emailAgentSettingsStatus");
        this.testRecipientInput = this.element.querySelector("#emailTestRecipient");
        this.providerTabs = Array.from(this.element.querySelectorAll("[data-provider-tab]"));
        this.element.querySelector(".email-agent-tabs").onkeydown = (event) => this.handleProviderTabKey(event);
        this.providerFields = this.element.querySelectorAll("[data-email-provider]");
        this.showProviderTab();
        this.connectButton = this.element.querySelector("#emailConnectGoogle");
        this.disconnectButton = this.element.querySelector("#emailDisconnectGoogle");
        this.removeGoogleSecretButton = this.element.querySelector("#emailRemoveGoogleSecret");
        this.googleAccount = this.element.querySelector("#googleConnectedAccount");
        this.googleAccountHint = this.element.querySelector("#emailGoogleAccountHint");
        this.redirectUri = new URL(CALLBACK_PATH, location.origin).href;
        this.googleRedirect = this.element.querySelector("#emailGoogleRedirectUri");
        this.googleRedirect.textContent = this.redirectUri;
        this.inputs = {
            MAILJET_API_KEY: this.element.querySelector("#mailjetApiKey"),
            MAILJET_API_SECRET: this.element.querySelector("#mailjetApiSecret"),
            MAILJET_FROM_EMAIL: this.element.querySelector("#mailjetFromEmail"),
            MAILJET_FROM_NAME: this.element.querySelector("#mailjetFromName"),
            EMAIL_AUTH_CODE_TEMPLATE_ID: this.element.querySelector("#emailAuthCodeTemplateId"),
            GOOGLE_CLIENT_ID: this.element.querySelector("#googleClientId"),
            GOOGLE_CLIENT_SECRET: this.element.querySelector("#googleClientSecret"),
            GOOGLE_FROM_NAME: this.element.querySelector("#googleFromName"),
        };
    }

    showProviderTab() {
        const provider = this.providerTab || "mailjet";
        for (const tab of this.providerTabs) {
            const selected = tab.dataset.providerTab === provider;
            tab.setAttribute("aria-selected", String(selected));
            tab.tabIndex = selected ? 0 : -1;
            tab.classList.toggle("general-button", selected);
            tab.classList.toggle("gray-button", !selected);
        }
        for (const fields of this.providerFields) {
            fields.hidden = fields.dataset.emailProvider !== provider;
        }
    }

    switchProviderTab(_target, provider) {
        this.providerTab = provider;
        this.showProviderTab();
    }

    handleProviderTabKey(event) {
        const index = this.providerTabs.indexOf(event.target);
        const last = this.providerTabs.length - 1;
        const nextByKey = {
            ArrowLeft: index === 0 ? last : index - 1,
            ArrowRight: index === last ? 0 : index + 1,
            Home: 0,
            End: last,
        };
        if (index < 0 || !Object.hasOwn(nextByKey, event.key)) return;
        event.preventDefault();
        const next = this.providerTabs[nextByKey[event.key]];
        this.switchProviderTab(next, next.dataset.providerTab);
        next.focus();
    }

    setStatus(message, type = "") {
        this.state.status = message || "";
        this.state.statusType = type || "";
        if (!this.statusEl) return;
        this.statusEl.textContent = this.state.status;
        this.statusEl.classList.toggle("error", this.state.statusType === "error");
    }

    applySettings(payload = {}) {
        const settings = payload.settings && typeof payload.settings === "object" ? payload.settings : payload;
        this.state.settings = settings || {};
        this.providerTab ||= settingValue(this.state.settings, "EMAIL_PROVIDER") || "mailjet";
        this.showProviderTab();
        const accountEmail = settingValue(settings, "GOOGLE_FROM_EMAIL");
        const connected = Boolean(settings.GOOGLE_REFRESH_TOKEN && accountEmail);
        this.googleAccount.textContent = connected ? accountEmail : "No Google account connected";
        this.googleAccountHint.textContent = connected
            ? "Connected with Google OAuth2. Access renews automatically."
            : "Connect the Gmail or Google Workspace account you want to send from.";
        this.connectButton.textContent = connected ? "Reconnect Google" : "Sign in with Google";
        this.disconnectButton.hidden = !connected;
        this.removeGoogleSecretButton.hidden = !settings.GOOGLE_CLIENT_SECRET;
        for (const [key, input] of Object.entries(this.inputs)) {
            const value = settingValue(this.state.settings, key);
            const mask = this.element.querySelector(`[data-mask-for="${key}"]`);
            if (mask) {
                mask.textContent = value ? `Current: ${value}` : "Not configured";
            }
            if (!input) continue;
            if (SECRET_KEYS.has(key)) {
                input.value = "";
                if (key === "GOOGLE_CLIENT_SECRET") input.placeholder = value ? "Saved in Email Agent" : "";
            } else {
                input.value = value;
            }
        }
    }

    async loadSettings() {
        const requestId = ++this.settingsRequestId;
        try {
            const payload = await callEmailTool("email_config_get");
            if (requestId !== this.settingsRequestId) return;
            this.applySettings(payload);
            this.setStatus("");
        } catch (error) {
            if (requestId !== this.settingsRequestId) return;
            this.setStatus(error?.message || "Failed to load EmailAgent settings.", "error");
        }
    }

    collectSettingsPatch() {
        const patch = {};
        const provider = this.providerTab || "mailjet";
        if (provider !== (this.state.settings.EMAIL_PROVIDER || "mailjet")) patch.EMAIL_PROVIDER = provider;
        for (const [key, input] of Object.entries(this.inputs || {})) {
            if (input?.closest("[data-email-provider]")?.dataset.emailProvider !== provider) continue;
            const value = String(input?.value || "").trim();
            if (!value || (!SECRET_KEYS.has(key) && value === settingValue(this.state.settings, key))) continue;
            patch[key] = value;
        }
        return patch;
    }

    async saveSettings() {
        const patch = this.collectSettingsPatch();
        if (!Object.keys(patch).length) {
            this.setStatus("No settings have changed.");
            return;
        }
        const requestId = ++this.settingsRequestId;
        try {
            const payload = await callEmailTool("email_config_set", patch);
            if (requestId !== this.settingsRequestId) return;
            this.applySettings(payload);
            this.setStatus("EmailAgent settings saved.");
        } catch (error) {
            if (requestId !== this.settingsRequestId) return;
            this.setStatus(error?.message || "Failed to save EmailAgent settings.", "error");
        }
    }

    async removeSecret(_target, key) {
        const settingKey = String(key || "").trim();
        if (!SECRET_KEYS.has(settingKey) && settingKey !== "GOOGLE_REFRESH_TOKEN") return;
        if (settingKey.startsWith("GOOGLE_")) this.stopGoogleConnection();
        const requestId = ++this.settingsRequestId;
        try {
            const payload = await callEmailTool("email_config_set", { remove: [settingKey] });
            if (requestId !== this.settingsRequestId) return;
            this.applySettings(payload);
            this.setStatus(settingKey === "GOOGLE_REFRESH_TOKEN" ? "Google account disconnected." : "Secret removed.");
        } catch (error) {
            if (requestId !== this.settingsRequestId) return;
            this.setStatus(error?.message || "Failed to remove secret.", "error");
        }
    }

    async copyGoogleRedirect() {
        try {
            await navigator.clipboard.writeText(this.redirectUri);
            this.setStatus("Redirect URI copied.");
        } catch {
            const range = document.createRange();
            range.selectNodeContents(this.googleRedirect);
            const selection = window.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            this.setStatus("Redirect URI selected. Press Ctrl+C or Command+C to copy.");
        }
    }

    stopGoogleConnection() {
        const attempt = this.googleConnection;
        this.googleConnection = null;
        if (!attempt) return;
        clearTimeout(attempt.timeout);
        attempt.channel?.close();
        attempt.popup.close();
        this.connectButton.disabled = false;
        this.disconnectButton.disabled = false;
    }

    async connectGoogle() {
        if (this.connectButton.disabled) return;
        const clientId = this.inputs.GOOGLE_CLIENT_ID.value.trim();
        const clientSecret = this.inputs.GOOGLE_CLIENT_SECRET.value.trim();
        const fromName = this.inputs.GOOGLE_FROM_NAME.value.trim();
        if (!clientId || (!clientSecret && (!this.state.settings.GOOGLE_CLIENT_SECRET
            || clientId !== this.state.settings.GOOGLE_CLIENT_ID))) {
            this.setStatus("Enter the Google OAuth client ID and client secret.", "error");
            return;
        }

        this.stopGoogleConnection();
        const popup = window.open("about:blank", "_blank", "popup,width=560,height=680");
        if (!popup) {
            this.setStatus("Allow pop-ups for this site and try again.", "error");
            return;
        }

        popup.opener = null;
        const attempt = { popup };
        this.googleConnection = attempt;
        this.connectButton.disabled = true;
        this.setStatus("Opening Google authorization…");
        try {
            const { authorizationUrl, state, browserProof } = await callEmailTool("email_google_oauth_start", {
                redirectUri: this.redirectUri, clientId, clientSecret, fromName,
            });
            if (this.googleConnection !== attempt) return;
            if (!this.element.isConnected) {
                this.stopGoogleConnection();
                return;
            }
            const destination = new URL(authorizationUrl);
            if (destination.origin !== "https://accounts.google.com" || destination.pathname !== "/o/oauth2/v2/auth") {
                throw new Error("EmailAgent returned an invalid Google authorization URL.");
            }
            attempt.channel = new BroadcastChannel(`emailagent-google-${state}`);
            attempt.channel.onmessage = ({ data }) => {
                if (data?.state !== state || this.googleConnection !== attempt) return;
                void this.finishGoogleConnection(attempt, { state, browserProof, code: data.code || "", denied: data.denied === true });
            };
            attempt.timeout = setTimeout(() => {
                this.stopGoogleConnection();
                this.setStatus("Google connection expired. Sign in again to retry.", "error");
            }, 10 * 60 * 1000);
            popup.location.replace(destination.href);
            this.connectButton.disabled = false;
            this.setStatus("Complete authorization in the Google window.");
        } catch (error) {
            if (this.googleConnection !== attempt) return;
            this.stopGoogleConnection();
            this.setStatus(error?.message || "Could not start Google authorization.", "error");
        }
    }

    async finishGoogleConnection(attempt, args) {
        if (!this.element.isConnected) {
            this.stopGoogleConnection();
            return;
        }
        attempt.channel.close();
        clearTimeout(attempt.timeout);
        this.connectButton.disabled = true;
        this.disconnectButton.disabled = true;
        const requestId = ++this.settingsRequestId;
        try {
            const settings = await callEmailTool("email_google_oauth_complete", args);
            if (requestId !== this.settingsRequestId || this.googleConnection !== attempt) return;
            this.applySettings(settings);
            this.setStatus(`Connected Google account ${this.googleAccount.textContent}.`);
        } catch (error) {
            if (requestId !== this.settingsRequestId || this.googleConnection !== attempt) return;
            this.setStatus(error?.message || "Could not connect Google.", "error");
        } finally {
            if (this.googleConnection === attempt) this.stopGoogleConnection();
        }
    }

    async testConfiguration() {
        try {
            const draft = { EMAIL_PROVIDER: this.providerTab || "mailjet", ...this.collectSettingsPatch() };
            const to = String(this.testRecipientInput?.value || "").trim();
            if (!to) {
                const status = await callEmailTool("email_provider_status", { draft });
                if (status.configured) {
                    this.setStatus("Required settings are present. Enter a test recipient to verify delivery.");
                } else {
                    this.setStatus(`Complete the required ${PROVIDER_LABELS[status.provider]} settings and enter a valid sender address.`, "error");
                }
                return;
            }
            const result = await callEmailTool("email_send_test", { to, draft });
            if (result.delivery === "unknown") {
                this.setStatus("Gmail could not confirm the test. Check Sent in Gmail before retrying.", "error");
                return;
            }
            this.setStatus("Test email sent.");
        } catch (error) {
            this.setStatus(error?.message || "Configuration test failed.", "error");
        }
    }

    closeModal() {
        this.stopGoogleConnection();
        assistOS.UI.closeModal(this.element, null);
    }
}
