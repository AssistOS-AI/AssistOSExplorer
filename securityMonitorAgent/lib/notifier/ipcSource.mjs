// The findings source as the notifier process sees it: every method is one IPC request to core, whose handlers
// (lib/ops/notify.mjs) forward to `ctx.notifyFindings`, the object core builds over its store. That object is the later
// mapping the notifier was written against; this file only fixes the operation names.

export const SOURCE_OPS = Object.freeze({
    listNewFindings: 'notify_findings_new',
    listHighFindings: 'notify_findings_high',
    getFinding: 'notify_finding_get',
    listOffAgents: 'notify_agents_off',
    listGaps: 'notify_gaps_list',
    setEmailState: 'notify_finding_email_set',
});

export function createIpcFindingsSource({ call }) {
    return {
        listNewFindings: ({ since }) => call(SOURCE_OPS.listNewFindings, { since }),
        listHighFindings: () => call(SOURCE_OPS.listHighFindings, {}),
        getFinding: (id) => call(SOURCE_OPS.getFinding, { id }),
        listOffAgents: () => call(SOURCE_OPS.listOffAgents, {}),
        listGaps: ({ from, to }) => call(SOURCE_OPS.listGaps, { from, to }),
        setEmailState: (findingId, status) => call(SOURCE_OPS.setEmailState, { findingId, status }),
    };
}
