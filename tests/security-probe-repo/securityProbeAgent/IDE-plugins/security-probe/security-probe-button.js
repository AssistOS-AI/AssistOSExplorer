import { isAdminProjection } from './components/security-probe-page/security-probe-model.js';

/**
 * Account-menu entry for the Security Probe administrator page.
 * Strictly idle: creates no timers and performs no background polling or tool calls.
 */
export class SecurityProbeButton {
    constructor(element, invalidate, options = {}) {
        this.element = element;
        this.invalidate = invalidate;
        this.hostContext = {};
        this.unloaded = false;
        this.window = options.window !== undefined ? options.window : globalThis;
        this.invalidate();
    }

    beforeRender() {}

    afterRender() {
        if (this.unloaded || this.element?.isConnected === false) return;
        const user = this.window?.assistOS?.user;
        if (!isAdminProjection(user)) {
            this.element.hidden = true;
            return;
        }
        this.element.hidden = false;
        this.syncButtonMetadata();
    }

    afterUnload() {
        this.unloaded = true;
    }

    updateHostContext(context = {}) {
        this.hostContext = context || {};
        this.syncButtonMetadata();
    }

    syncButtonMetadata() {
        const icon = typeof this.hostContext?.pluginIcon === 'string' && this.hostContext.pluginIcon.trim()
            ? this.hostContext.pluginIcon.trim()
            : this.element?.getAttribute?.('data-plugin-icon') || '';
        const iconElement = this.element?.querySelector?.('.action-menu-item-icon');
        if (iconElement && icon) iconElement.src = icon;
    }

    openPage() {
        const targetUrl = new URL(this.window?.location?.href || 'http://localhost/');
        targetUrl.hash = 'security-probe-page';
        this.window?.open?.(targetUrl.toString(), '_blank', 'noopener,noreferrer');
    }
}
