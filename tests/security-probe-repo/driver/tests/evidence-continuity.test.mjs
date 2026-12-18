import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyStreamContinuity } from '../lib/evidenceCollector.mjs';
import { adaptEvidenceEnvelopeForVerifier } from '../../securityProbeAgent/lib/evidenceEnvelope.mjs';

test('continuity requires a numbered stream covering all ordered boundaries', () => {
    const valid = { configurationAuditComplete: true, configurationChanges: [], hello: { epoch: 'e' }, records: [1, 2, 3, 4].map((s) => ({ e: 'e', s, at: s * 10 })), boundaries: { baselineSeq: 1, launchSeq: 2, endSeq: 3, commitSeq: 4 } };
    const context = { baseline: { capturedAtMs: 5, status: { stream: { cursor: { epoch: 'e', seq: 1 } } } }, actualLaunchAt: 22, workReleasedAt: 25, measuredAt: 29, postCapturedAtMs: 50, postStatus: { stream: { cursor: { epoch: 'e', seq: 4 } } } };
    assert.equal(verifyStreamContinuity(valid, context).contiguous, true);
    assert.equal(verifyStreamContinuity(valid).contiguous, false);
    assert.equal(verifyStreamContinuity(valid, { ...context, measuredAt: 35 }).contiguous, false);
    assert.equal(verifyStreamContinuity({ ...valid, configurationAuditComplete: false }, context).contiguous, false);
    assert.equal(verifyStreamContinuity({ ...valid, configurationChanges: [{ at: 22 }] }, context).contiguous, false);
    assert.equal(verifyStreamContinuity(valid, { ...context, workReleasedAt: 35 }).contiguous, false);
    assert.equal(verifyStreamContinuity(valid, { ...context, postStatus: { stream: { cursor: { epoch: 'e', seq: 5 } } } }).contiguous, false);
    assert.equal(verifyStreamContinuity({ hello: { epoch: 'e' }, records: [] }).contiguous, false);
    assert.equal(verifyStreamContinuity({ ...valid, records: valid.records.slice(0, 3) }).contiguous, false);
    assert.equal(verifyStreamContinuity({ ...valid, records: [valid.records[0], {}, ...valid.records.slice(1)] }).contiguous, false);
});

test('stream continuity does not fabricate target observation', () => {
    const result = adaptEvidenceEnvelopeForVerifier({ observations: { streamContinuity: { contiguous: true } }, interval: { contiguous: true }, completeness: { streamContiguous: true, findingsComplete: true, programsComplete: true } }, {});
    assert.equal(result.trace.contiguous, false);
    assert.equal(result.observation, undefined);
    assert.equal(result.evaluation, undefined);
});
