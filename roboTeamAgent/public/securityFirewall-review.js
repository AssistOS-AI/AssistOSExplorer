const reasons = {
    sexually_explicit: 'Possible sexually explicit content',
    graphic_violence: 'Possible graphic violence',
    violent_extremism: 'Possible violent extremist material',
    hate_or_harassment: 'Possible hate or harassment',
};
const reviewKeys = new WeakMap();

export function showSecurityFirewallReview(flow, anchor, element, request, refresh, setMessage) {
    const review = flow.securityFirewallReview;
    const pending = flow.status === 'paused' && review?.status === 'pending';
    let section = anchor.parentElement.querySelector('[data-security-firewall-review]');
    if (!pending) { section?.remove(); return; }
    const excerpts = flow.canReviewSecurityFirewall ? review.excerpts ?? [] : [];
    const objective = flow.canReviewSecurityFirewall ? review.objective : undefined;
    const key = JSON.stringify([flow.id, review.instanceId, review.reviewId, review.recheckRequired, flow.canReviewSecurityFirewall, review.reasons, excerpts, objective]);
    if (section && reviewKeys.get(section) === key) return;
    section?.remove();
    section = element('div');
    section.dataset.securityFirewallReview = '';
    reviewKeys.set(section, key);
    if (flow.canReviewSecurityFirewall && review.recheckRequired) {
        const retry = element('button', 'Recheck input and resume');
        retry.type = 'button';
        retry.className = 'button';
        retry.onclick = async () => {
            retry.disabled = true;
            try {
                await request(`api/roboflow/flows/${flow.id}/securityFirewall-review`, { decision: 'recheck' });
                await refresh();
            } catch (error) { setMessage(error.message, true); }
            finally { retry.disabled = false; }
        };
        section.append(element('p', 'This saved review needs a fresh scan. A passing result resumes the workflow.'), retry);
        anchor.after(section);
        return;
    }
    for (const reason of review.reasons) {
        section.append(element('p', reasons[reason] || 'Needs editorial review'));
        for (const { field, excerpt } of excerpts.filter(item => item.reason === reason)) {
            section.append(element('p', field === 'objective' ? 'Workflow objective' : field), element('blockquote', excerpt));
        }
    }
    if (flow.canReviewSecurityFirewall) {
        const canApprove = Boolean(review.reviewId) && (excerpts.length > 0 || typeof objective === 'string');
        if (typeof objective === 'string') {
            section.append(element('p', 'Review the workflow objective'), element('blockquote', objective));
        }
        if (!canApprove) section.append(element('p', 'The workflow input could not be opened for review.'));
        const approve = element('button', 'Approve input');
        approve.disabled = !canApprove;
        const reject = element('button', 'Reject input');
        reject.disabled = !canApprove;
        for (const [button, decision] of [[approve, 'approve'], [reject, 'reject']]) {
            button.type = 'button';
            button.className = 'button';
            button.onclick = async () => {
                if (!confirm(decision === 'approve' ? 'Approve the input and start the workflow?' : 'Reject the input and stop the workflow?')) return;
                approve.disabled = reject.disabled = true;
                try {
                    await request(`api/roboflow/flows/${flow.id}/securityFirewall-review`, { decision, reviewId: review.reviewId });
                    await refresh();
                } catch (error) { setMessage(error.message, true); }
                finally { approve.disabled = !canApprove; reject.disabled = !canApprove; }
            };
        }
        section.append(reject, approve);
    }
    anchor.after(section);
}

export function showSecurityFirewallDeferred(flow, anchor, element) {
    const step = flow.instances.find(instance => instance.securityFirewallDeferred || instance.securityFirewallAwaitingReview || instance.securityFirewallRejected);
    const count = step?.securityFirewallDeferred ?? 0;
    const review = step?.securityFirewallAwaitingReview ?? 0;
    const rejected = step?.securityFirewallRejected ?? 0;
    let notice = anchor.parentElement.querySelector('[data-security-firewall-deferred]');
    if (!count && !review && !rejected) { notice?.remove(); return; }
    if (!notice) {
        notice = element('div');
        notice.className = 'message';
        notice.dataset.securityFirewallDeferred = '';
        notice.setAttribute('role', 'status');
        anchor.after(notice);
    }
    const messages = [];
    if (count) messages.push(count === 1
        ? 'One submission is still waiting for a security check. It can be checked on the next run.'
        : `${count} submissions are still waiting for a security check. They can be checked on the next run.`);
    if (review) messages.push(review === 1
        ? 'One submission needs an administrator’s review in the source application before a workflow can process it.'
        : `${review} submissions need an administrator’s review in the source application before a workflow can process them.`);
    if (rejected) messages.push(rejected === 1 ? 'One submission was rejected.' : `${rejected} submissions were rejected.`);
    if ((review || rejected) && flow.canReviewSecurityFirewall) messages.push('See the securityFirewall human-report for details.');
    const text = messages.join(' ');
    if (notice.textContent !== text) notice.textContent = text;
}
