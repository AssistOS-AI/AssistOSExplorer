import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { describeScanPolicy, createScanIdentity, sealScanResult, verifyScanResult } from '../lib/scan-contract.mjs';

const fixture = JSON.parse(await readFile(new URL('./fixtures/scan-contract.json', import.meta.url)));
const request = () => structuredClone(fixture.request);
const identity = input => createScanIdentity({ ...input, policy: describeScanPolicy(input.policy) });

test('golden identity preserves the v1 digest and seals decision evidence', () => {
    const input = request(), policy = describeScanPolicy(input.policy), actual = identity(input);
    assert.deepEqual(policy, fixture.expected.policy);
    assert.deepEqual(actual, fixture.expected.identity);
    assert.equal(actual.digest, createHash('sha256').update(JSON.stringify({ fields: input.fields, files: input.files })).digest('hex'));
    assert.deepEqual(sealScanResult(actual, fixture.core), fixture.expected.result);
    assert.deepEqual(verifyScanResult(actual, fixture.expected.result), { ...fixture.core, digest: actual.digest });
});

test('context, policy and decision mutations invalidate bindings', () => {
    const original = identity(request()), result = fixture.expected.result;
    for (const mutate of [x => x.owner = 'user:other', x => x.sources[0].role = 'edit_instruction',
        x => x.originalIndexes[0] = x.sources[1].originalIndex = 2, x => x.policy.revision = 'rules-2',
        x => x.policy.analysisId = 'c'.repeat(64)]) {
        const input = request(); mutate(input);
        assert.throws(() => verifyScanResult(identity(input), result));
    }
    const altered = structuredClone(result); altered.findings[0].reason = 'other';
    assert.throws(() => verifyScanResult(original, altered));
});

test('optional observations are ignored and invalid core is rejected', () => {
    const result = structuredClone(fixture.expected.result);
    result.observations = { arbitrary: ['new', null, { nested: true }] };
    assert.deepEqual(verifyScanResult(identity(request()), result), { ...fixture.core, digest: fixture.expected.identity.digest });
    for (const core of [{ ...fixture.core, pendingChecks: ['later'] }, { ...fixture.core, state: 'passed' },
        { ...fixture.core, findings: [{ state: 'review', reason: 'x', unexpected: true }] }]) {
        assert.throws(() => sealScanResult(identity(request()), core));
    }
});

test('rejects altered source order, unsupported formats and duplicate source IDs', () => {
    for (const mutate of [x => x.sources.reverse(), x => x.files[0].format = 'html',
        x => x.sources[1].id = x.sources[0].id, x => x.sources[1].role = 'cover',
        x => x.sources[0].field = 'other']) {
        const input = request(); mutate(input); assert.throws(() => identity(input));
    }
});

test('numeric document evidence is bound to the scan and cannot carry arbitrary document text', () => {
    const id = identity(request());
    const row = { index: 0, pages: 4, words: 700, repeated: 0, transitions: 2, linked: 2,
        replacements: 0, form: 0, illustrated: 0, empty: 0 };
    const result = sealScanResult(id, { ...fixture.core, documentMetrics: [row] });
    assert.deepEqual(verifyScanResult(id, result).documentMetrics, [row]);
    assert.throws(() => verifyScanResult(id, { ...result, documentMetrics: [{ ...row, words: 500 }] }));
    for (const rows of [[row, row], [{ ...row, text: 'private' }], [{ ...row, words: -1 }]]) {
        assert.throws(() => sealScanResult(id, { ...fixture.core, documentMetrics: rows }));
    }
});
