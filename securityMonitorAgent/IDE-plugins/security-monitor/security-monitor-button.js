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
            this.stop();
            return;
        }
        // Symmetric with the hiding above: a user who became an administrator in this page life sees the entry again.
        this.element.hidden = false;
        this.syncButtonMetadata();
        // The template is drawn again on every render: the count is put back into the new element.
        this.renderCount();
        this.start();
    }

    afterUnload() {
        this.unloaded = true;
        this.stop();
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
        this.document?.removeEventListener?.('visibilitychange', this.onVisibility);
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
        const badge = this.element.querySelector('[data-role="alert-count"]');
        if (!badge) return;
        badge.textContent = this.high > 0 ? `${this.high} High` : '';
        badge.hidden = this.high === 0;
    }
}
