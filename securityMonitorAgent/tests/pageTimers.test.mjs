// A browser's setTimeout and clearTimeout throw "Illegal invocation" when they are called with any `this` other than the
// window. The page kept them as methods (`this.schedule(...)`) and rendered nothing in a real browser (2026-12-11 E2E:
// "Error rendering component: security-monitor-page : TypeError: Illegal invocation at tick"). The unit tests had always
// passed their own scheduler, so this builds both views with the defaults under browser-like timers.
import assert from 'node:assert/strict';
import test from 'node:test';

import { SecurityMonitorFindings } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-findings.js';
import { SecurityMonitorHealth } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-health.js';
import { finding, flush, installDocument, makeRoot } from './pageFakeDom.mjs';

function installBrowserTimers(t) {
    const previous = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
    const pending = new Set();
    const calls = { set: 0, clear: 0 };
    function strictSet(callback, ms) {
        if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
        calls.set += 1;
        const handle = previous.setTimeout.call(globalThis, callback, ms);
        pending.add(handle);
        return handle;
    }
    function strictClear(handle) {
        if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
        calls.clear += 1;
        pending.delete(handle);
        previous.clearTimeout.call(globalThis, handle);
    }
    globalThis.setTimeout = strictSet;
    globalThis.clearTimeout = strictClear;
    t.after(() => {
        for (const handle of pending) previous.clearTimeout.call(globalThis, handle);
        globalThis.setTimeout = previous.setTimeout;
        globalThis.clearTimeout = previous.clearTimeout;
    });
    return calls;
}

test('the health banner starts and stops with the default timers of a browser', async (t) => {
    installDocument(t);
    const calls = installBrowserTimers(t);
    const root = makeRoot({ 'health-banner': 'div', 'health-announcer': 'p' });
    const view = new SecurityMonitorHealth(root, {
        callMonitor: async () => ({ ok: true, status: { stream: { connected: true, ageMs: 1_000 } } }),
    });
    view.initialize();
    view.start();
    await flush();
    assert.ok(calls.set >= 2, `the banner tick and the status poll are scheduled (${calls.set} calls)`);
    view.stop();
    assert.ok(calls.clear >= 1, 'stopping clears the timers');
});

test('the findings list refreshes and stops with the default timers of a browser', async (t) => {
    installDocument(t);
    const calls = installBrowserTimers(t);
    const root = makeRoot({ 'findings-filters': 'div', 'findings-rows': 'tbody', 'findings-empty': 'p', 'finding-detail': 'article' });
    const view = new SecurityMonitorFindings(root, {
        callMonitor: async (name, args) => (name === 'security_monitor_findings_list'
            ? { ok: true, findings: [finding()].filter((item) => item.status === args.status) }
            : { ok: true }),
        disable: async () => ({ status: 200, ok: true, data: { ok: true } }),
    });
    view.initialize();
    await view.activate();
    await flush();
    assert.ok(calls.set >= 1, 'the refresh is scheduled');
    view.deactivate();
    assert.ok(calls.clear >= 1, 'hiding the tab clears the refresh');
});
