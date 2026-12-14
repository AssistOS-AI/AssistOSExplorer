import { TOOLS, normalizeStatus } from './security-monitor-contract.js';
import { clear, el } from './security-monitor-dom.js';
import { healthConditions } from './security-monitor-model.js';

const STATUS_POLL_MS = 5_000;
const BANNER_TICK_MS = 1_000;

// The health banner above the tabs. The status is polled; the banner is redrawn every second from the last answer,
// so the age of the stream keeps counting between polls. Screen readers hear it only when a condition appears or goes.
export class SecurityMonitorHealth {
    constructor(root, { callMonitor, now = () => Date.now(), schedule = (callback, ms) => setTimeout(callback, ms), unschedule = (timer) => clearTimeout(timer) }) {
        // A browser's timers throw "Illegal invocation" when called as methods of this object, so the defaults call them plainly.
        this.root = root;
        this.callMonitor = callMonitor;
        this.now = now;
        this.schedule = schedule;
        this.unschedule = unschedule;
        this.status = null;
        this.fetchedAt = 0;
        this.fetchError = null;
        this.timers = [];
        this.running = false;
        this.announced = '';
    }

    initialize() {
        this.banner = this.root.querySelector('[data-role="health-banner"]');
        // The only live region: written when the set of conditions changes, never for the counter.
        this.announcer = this.root.querySelector('[data-role="health-announcer"]');
    }

    start() {
        this.stop();
        this.running = true;
        const poll = async () => {
            await this.refresh();
            if (this.running) this.timers[0] = this.schedule(poll, STATUS_POLL_MS);
        };
        const tick = () => {
            this.render();
            if (this.running) this.timers[1] = this.schedule(tick, BANNER_TICK_MS);
        };
        void poll();
        tick();
    }

    stop() {
        this.running = false;
        for (const timer of this.timers) if (timer !== undefined) this.unschedule(timer);
        this.timers = [];
    }

    async refresh() {
        try {
            this.status = normalizeStatus(await this.callMonitor(TOOLS.status, {}));
            this.fetchedAt = this.now();
            this.fetchError = null;
        } catch (error) {
            this.fetchError = error?.message || 'no answer';
        }
        this.render();
    }

    conditions() {
        return healthConditions(this.status, { now: this.now(), fetchedAt: this.fetchedAt, fetchError: this.fetchError });
    }

    render() {
        if (!this.banner) return;
        const conditions = this.conditions();
        this.banner.hidden = conditions.length === 0;
        clear(this.banner, conditions.map((condition) => el('p', {
            className: `sm-health sm-health-${condition.level}`, text: condition.text, data: { condition: condition.id },
        })));
        this.announce(conditions);
    }

    announce(conditions) {
        if (!this.announcer) return;
        const signature = conditions.map((condition) => `${condition.id}:${condition.level}`).join('|');
        if (signature === this.announced) return;
        this.announced = signature;
        this.announcer.textContent = conditions.map((condition) => condition.text).join(' ');
    }
}
