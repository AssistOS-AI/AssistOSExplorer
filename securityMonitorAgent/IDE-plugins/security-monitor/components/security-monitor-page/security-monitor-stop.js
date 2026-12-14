// The stop button's two parts: the Marketplace call and the audited flow around it. Dependencies are injected so a
// test can run both without a browser: `fetchProof` is Explorer's fetchMarketplaceProof, `fetchImpl` is fetch.

import { STOP_OUTCOMES, TOOLS, args } from './security-monitor-contract.js';
import { STOP_MESSAGES, errorCodeOf, stopEligibility } from './security-monitor-model.js';

export const MARKETPLACE_AGENTS_URL = '/api/marketplace/agents';
const STALE_PROOF_CODES = ['csrf_invalid', 'browser_csrf_invalid'];

export class MarketplaceSendError extends Error {
    // `sent: false` means the request never left the browser (no proof could be obtained).
    constructor(message, { sent, cause } = {}) {
        super(message, { cause });
        this.name = 'MarketplaceSendError';
        this.sent = sent === true;
    }
}

// POST /api/marketplace/agents the way the Marketplace's own Disable does (marketplace-modal.js, sendRequest): a
// fresh proof per attempt, and one more attempt when the Router answers 403 csrf_invalid or browser_csrf_invalid.
// A plain POST: disable_agent answers at once, so no respond-async receipt is involved.
export async function postMarketplaceDisable(body, { fetchProof, fetchImpl }) {
    const send = async () => {
        let proof;
        try {
            proof = await fetchProof();
        } catch (error) {
            throw new MarketplaceSendError(error?.message || 'Marketplace authorisation is unavailable.', { sent: false, cause: error });
        }
        let response;
        try {
            response = await fetchImpl(MARKETPLACE_AGENTS_URL, {
                method: 'POST',
                credentials: 'include',
                cache: 'no-store',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json', [proof.header]: proof.csrfToken },
                body: JSON.stringify(body),
            });
        } catch (error) {
            throw new MarketplaceSendError(error?.message || 'The request to the Marketplace failed.', { sent: true, cause: error });
        }
        const data = await response.json().catch(() => ({}));
        return { status: response.status, ok: response.ok, data };
    };
    let result = await send();
    if (result.status === 403 && STALE_PROOF_CODES.includes(errorCodeOf(result.data))) result = await send();
    return result;
}

function outcomeOf(result) {
    if (result.ok && result.data?.ok === true) return { outcome: STOP_OUTCOMES.disabled, code: '' };
    // A 2xx that does not say `ok: true` is not a confirmed disable: the agent may or may not be down.
    if (result.ok) return { outcome: STOP_OUTCOMES.noAnswer, code: '' };
    const code = errorCodeOf(result.data);
    if (result.status === 409 && code === 'stale_target') return { outcome: STOP_OUTCOMES.staleTarget, code };
    if (result.status === 409 && code === 'agent_instance_not_found') return { outcome: STOP_OUTCOMES.instanceGone, code };
    return { outcome: STOP_OUTCOMES.refused, code: code || `http_${result.status}` };
}

// The flow of one press, in a fixed order: (1) record "stop requested" in the monitor's audit trail, (2) only then
// call the Marketplace, (3) record the outcome. A failure at (1) ends the flow before any call. A failure at (3)
// leaves the finding's stop record without an outcome, which the page shows as "outcome unknown".
// It never takes an abort signal: a tab switch or an unload must not cancel it between (2) and (3).
export async function runStop(finding, { callMonitor, disable }) {
    const eligibility = stopEligibility(finding);
    if (!eligibility.allowed) return { phase: 'refused', outcome: null, recorded: false, message: eligibility.reason };
    let requestId;
    let target;
    try {
        const request = await callMonitor(TOOLS.findingUpdate, args.findingUpdate(finding.id, 'stop_requested'));
        requestId = request?.requestId;
        target = stopEligibility({ agent: request?.finding?.agent, owner: request?.finding?.stop?.target });
        if (typeof requestId !== 'string' || !requestId || request?.finding?.stop?.requestId !== requestId) throw new Error('Invalid stop request response.');
        if (!target.allowed || JSON.stringify(target.body) !== JSON.stringify(eligibility.body)) {
            let recorded = false;
            try {
                const result = await callMonitor(TOOLS.findingUpdate, args.findingUpdate(finding.id, 'stop_outcome', { requestId, outcome: STOP_OUTCOMES.notSent }));
                recorded = result?.applied === true;
            } catch { /* No Marketplace call was made. */ }
            return { phase: 'refused', outcome: null, recorded, message: 'The stop target changed. Nothing was sent to Ploinky; refresh the finding before retrying.' };
        }
    } catch (error) {
        return { phase: 'audit', outcome: null, recorded: false, message: STOP_MESSAGES.auditFailed, error };
    }
    let outcome;
    let code = '';
    try {
        ({ outcome, code } = outcomeOf(await disable(target.body)));
    } catch (error) {
        outcome = error instanceof MarketplaceSendError && error.sent === false ? STOP_OUTCOMES.notSent : STOP_OUTCOMES.noAnswer;
    }
    let recorded = true;
    let applied = false;
    try {
        const result = await callMonitor(TOOLS.findingUpdate, args.findingUpdate(finding.id, 'stop_outcome', { requestId, outcome, ...(code ? { code } : {}) }));
        applied = result?.applied === true;
    } catch {
        recorded = false;
    }
    return { phase: 'done', outcome, code, recorded, applied };
}
