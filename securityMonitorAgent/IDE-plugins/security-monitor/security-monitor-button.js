import { TOOLS, normalizeStatus } from './components/security-monitor-page/security-monitor-contract.js';
import { isAdminProjection } from './components/security-monitor-page/security-monitor-model.js';

// The alert indicator asks for the status at most once a minute, and only while the Explorer page is visible.
export const ALERT_REFRESH_MS = 60_000;

// The account-menu entry. Hiding it is a convenience of the browser application only: the Router and the agent
// refuse anyone who is not an administrator.
//
// It also shows the alert indicator: the number of open High findings, from `security_monitor_status_get`, as plain text.
// E-mail alerts are deferred (owner decision 2026-12-11); the administrator sees the alerts here and on the page. A failed
// call leaves the indicator empty and shows nothing else: it uses the quiet read of security-monitor-api.js, which never
// raises Explorer's session-expired alert. That module is loaded on first use (it imports Explorer's own modules), and
// `options` lets a test give the call, the clock, the timers and the document.
export class SecurityMonitorButton {
    constructor(element, invalidate, options = {}) {
        this.element = element;
        this.invalidate = invalidate;
        this.hostContext = {};
        this.callMonitor = options.callMonitor || null;
        this.indicatorSlot = options.indicatorSlot || null;
        this.headerIndicator = null;
        this.unloaded = false;
        this.now = options.now || (() => Date.now());
        this.schedule = options.schedule || ((fn, ms) => setTimeout(fn, ms));
        this.unschedule = options.unschedule || ((id) => clearTimeout(id));
        this.document = options.document !== undefined ? options.document : globalThis.document;
        this.high = 0;
        this.started = false;
        this.timer = null;
        this.inFlight = false;
        // The time of the last attempt, successful or not: the limit of one call a minute counts every attempt.
        this.lastAttemptAt = null;
        this.onVisibility = () => this.resume();
        this.invalidate();
    }

    beforeRender() {}

    // A host that was detached during the render, or an entry that was already unloaded, starts no timer (as the page does).
    afterRender() {
        if (this.unloaded || this.element.isConnected === false) return;
        if (!isAdminProjection(globalThis.assistOS?.user)) {
            this.element.hidden = true;
            this.removeHeaderIndicator();
            this.stop();
            return;
        }
        // Symmetric with the hiding above: a user who became an administrator in this page life sees the entry again.
        this.element.hidden = false;
        this.syncButtonMetadata();
        this.ensureHeaderIndicator();
        // The template is drawn again on every render: the count is put back into the new element.
        this.renderCount();
        this.start();
    }

    afterUnload() {
        this.unloaded = true;
        this.stop();
        this.removeHeaderIndicator();
    }

    updateHostContext(context = {}) {
        this.hostContext = context;
        this.syncButtonMetadata();
    }

    syncButtonMetadata() {
        const icon = typeof this.hostContext?.pluginIcon === 'string' && this.hostContext.pluginIcon.trim()
            ? this.hostContext.pluginIcon.trim()
            : this.element.getAttribute('data-plugin-icon') || '';
        const iconElement = this.element.querySelector('.action-menu-item-icon');
        if (iconElement && icon) iconElement.src = icon;
    }

    openPage() {
        const targetUrl = new URL(globalThis.location.href);
        targetUrl.hash = 'security-monitor-page';
        globalThis.open(targetUrl.toString(), '_blank', 'noopener,noreferrer');
    }

    isVisible() {
        return !this.document || (this.document.visibilityState !== 'hidden' && this.document.hidden !== true);
    }

    start() {
        if (this.started) return;
        this.started = true;
        this.document?.addEventListener?.('visibilitychange', this.onVisibility);
        this.resume();
    }

    stop() {
        this.started = false;
        this.high = 0;
        this.clearTimer();
        this.removeHeaderIndicator();
        this.document?.removeEventListener?.('visibilitychange', this.onVisibility);
    }

    resolveIndicatorSlot() {
        return this.indicatorSlot
            || this.document?.getElementById?.('fileExpAccountIndicators')
            || this.document?.querySelector?.('#fileExpAccountIndicators')
            || null;
    }

    ensureHeaderIndicator() {
        const slot = this.resolveIndicatorSlot();
        if (!slot || !this.document?.createElement) return null;
        if (this.headerIndicator && slot.querySelector?.('[data-role="security-monitor-alert-indicator"]') === this.headerIndicator) {
            return this.headerIndicator;
        }
        const existing = slot.querySelector?.('[data-role="security-monitor-alert-indicator"]');
        if (existing) {
            this.headerIndicator = existing;
            return existing;
        }
        const indicator = this.document.createElement('button');
        indicator.type = 'button';
        indicator.className = 'secondary path-info-menu-button security-monitor-header-alert';
        indicator.setAttribute('data-role', 'security-monitor-alert-indicator');
        indicator.setAttribute('title', 'Open security monitoring');
        indicator.hidden = true;
        const count = this.document.createElement('span');
        count.className = 'security-monitor-alert-count';
        count.setAttribute('data-role', 'alert-count');
        count.hidden = true;
        indicator.append(count);
        indicator.addEventListener('click', () => this.openPage());
        slot.append(indicator);
        this.headerIndicator = indicator;
        return indicator;
    }

    removeHeaderIndicator() {
        const slot = this.resolveIndicatorSlot();
        const target = this.headerIndicator || slot?.querySelector?.('[data-role="security-monitor-alert-indicator"]');
        this.headerIndicator = null;
        if (!target) return;
        target.hidden = true;
        const badge = target.querySelector?.('[data-role="alert-count"]');
        if (badge) {
            badge.textContent = '';
            badge.hidden = true;
        }
        target.remove?.();
    }

    clearTimer() {
        if (this.timer !== null) this.unschedule(this.timer);
        this.timer = null;
    }

    // Ask now if the last attempt is more than a minute old, then wait for the next minute. Nothing runs while the page is hidden:
    // the visibility event starts it again.
    resume() {
        this.clearTimer();
        if (!this.started || !this.isVisible()) return;
        void this.refresh();
        // A call that is still out (it can hang for longer than a minute) is waited for: the next wake-up is a full minute
        // away, never a short loop of timers that each find it still out.
        const wait = this.inFlight || this.lastAttemptAt === null ? ALERT_REFRESH_MS : Math.max(1_000, ALERT_REFRESH_MS - (this.now() - this.lastAttemptAt));
        this.timer = this.schedule(() => { this.timer = null; this.resume(); }, wait);
        this.timer?.unref?.();
    }

    async refresh() {
        const at = this.now();
        if (this.inFlight || (this.lastAttemptAt !== null && at - this.lastAttemptAt < ALERT_REFRESH_MS)) return;
        this.lastAttemptAt = at;
        this.inFlight = true;
        let high = 0;
        try {
            if (!this.callMonitor) ({ callMonitorQuietly: this.callMonitor } = await import('./components/security-monitor-page/security-monitor-api.js'));
            high = normalizeStatus(await this.callMonitor(TOOLS.status, {})).openFindings.high;
        } catch {
            // The indicator stays empty: no message, no popup.
            high = 0;
        } finally {
            this.inFlight = false;
        }
        if (!this.started) return;
        this.high = high;
        this.renderCount();
    }

    renderCount() {
        const text = this.high > 0 ? `${this.high} High` : '';
        const hidden = this.high === 0;
        const badge = this.element.querySelector('[data-role="alert-count"]');
        if (badge) {
            badge.textContent = text;
            badge.hidden = hidden;
        }
        const indicator = this.started ? this.ensureHeaderIndicator() : null;
        if (indicator) {
            indicator.hidden = hidden;
            indicator.setAttribute('aria-label', text ? `${text} security monitor findings. Open Security monitor` : 'Security monitor');
            const headerBadge = indicator.querySelector?.('[data-role="alert-count"]');
            if (headerBadge) {
                headerBadge.textContent = text;
                headerBadge.hidden = hidden;
            }
        }
    }
}
