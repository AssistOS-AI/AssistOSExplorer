export function inputGuardSummaries(flow, instance, canAdmin) {
    const summaries = [];
    const line = text => summaries.push({ text, plainText: true });
    const { inputGuardDeferred: pending, inputGuardRejected: rejected, inputGuardAwaitingReview: review } = instance;
    if (pending) line(`Waiting for security checks: ${pending}`);
    if (review) line(`Waiting for administrator review: ${review}`);
    if (rejected) line(`Rejected: ${rejected}`);
    if (canAdmin) for (const item of flow.inputGuardIntakeReviewItems ?? []) {
        if (item.instanceId !== instance.id) continue;
        const status = item.state === 'rejected' ? 'Rejected' : 'Needs review';
        const title = item.kind === 'manuscript' ? 'Manuscript' : 'Submission';
        const lines = item.findings.map(({ index, page, field, message }) => [
            Number.isSafeInteger(index) ? `Attachment ${index + 1}` : field,
            page && `Page ${page}`, message,
        ].filter(Boolean).join(' · '));
        line([[status, title, item.submissionId].join(' · '), ...lines].join('\n'));
    }
    return { summaries, active: instance.state === 'running' };
}
