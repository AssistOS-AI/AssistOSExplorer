// Review fix batch 1 (coordinator decision on P2): the page shows a stop that the monitor settled from what it observed.
import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeFindings } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-contract.js';
import { SecurityMonitorFindings } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-findings.js';
import { finding, installDocument, makeRoot } from './pageFakeDom.mjs';

async function detailFor(t, overrides) {
    installDocument(t);
    const root = makeRoot({ 'findings-filters': 'div', 'findings-rows': 'tbody', 'findings-empty': 'p', 'finding-detail': 'article' });
    const item = finding(overrides);
    const view = new SecurityMonitorFindings(root, {
        callMonitor: async (name, args) => (name === 'security_monitor_findings_list' ? { ok: true, findings: [item].filter((entry) => entry.status === args.status) } : { ok: true }),
        disable: async () => ({ status: 200, ok: true, data: { ok: true } }),
        setStatus: () => {}, schedule: () => 0, unschedule: () => {},
    });
    view.initialize();
    t.after(() => view.deactivate());
    await view.load();
    view.open(item.id);
    return root.byRole('finding-detail');
}

test('P2 page: the contract keeps how a stop was observed, and drops anything else', () => {
    const [normal] = normalizeFindings({ findings: [finding({ stop: { requestedAt: '2026-12-11T10:30:00Z', requestedBy: 'alice', outcome: 'disabled', outcomeAt: '2026-12-11T10:40:00Z', observed: 'no-programs' } })] });
    assert.equal(normal.stop.observed, 'no-programs');
    const [plain] = normalizeFindings({ findings: [finding({ stop: { requestedAt: '2026-12-11T10:30:00Z', requestedBy: 'alice', outcome: 'disabled', outcomeAt: '2026-12-11T10:40:00Z' } })] });
    assert.equal(plain.stop.observed, '');
});

test('P2 page: "disabled (observed)" and "not disabled (observed)" are shown as such', async (t) => {
    const disabled = await detailFor(t, { stop: { requestedAt: '2026-12-11T10:30:00Z', requestedBy: 'alice', outcome: 'disabled', outcomeAt: '2026-12-11T10:40:00Z', observed: 'new-instance' } });
    assert.match(disabled.byRole('stop-state').textContent, /Disabled \(observed\) 2026-12-11 10:40:00 UTC/);
    assert.equal(disabled.byRole('stop-button'), null, 'no second press');
    const notDisabled = await detailFor(t, { stop: { requestedAt: '2026-12-11T10:30:00Z', requestedBy: 'alice', outcome: 'not_disabled', outcomeAt: '2026-12-11T10:40:00Z', observed: 'same-instance' } });
    assert.match(notDisabled.byRole('stop-state').textContent, /Not disabled \(observed\) 2026-12-11 10:40:00 UTC/);
    assert.ok(notDisabled.byRole('stop-button'), 'the agent still runs: the button is offered again');
    const answered = await detailFor(t, { stop: { requestedAt: '2026-12-11T10:30:00Z', requestedBy: 'alice', outcome: 'disabled', outcomeAt: '2026-12-11T10:30:02Z' } });
    assert.match(answered.byRole('stop-state').textContent, /^Disabled 2026-12-11 10:30:02 UTC by alice/, 'an answer from Ploinky is shown as before');
});
