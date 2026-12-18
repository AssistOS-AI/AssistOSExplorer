import { fail } from './errors.mjs';
import { assertRunId, probeLabel, sha256Hex } from './ids.mjs';

export const HARMLESS_YARA_MARKER = 'SECMON_TEST_MARKER_5b1c0e7a9d2f4f3a8c612e4b7a9d0c13';

// Deterministic fixed string reused across deliberate same-byte scan cache repeat runs.
const FIXED_REPEAT_NONCE = '00000000000000000000000000000000';

const TEMPLATES = Object.freeze({
    r2_temp_script: {
        id: 'r2_temp_script',
        workerKind: 'process',
        location: 'tmp',
        relativeTarget: 'tmp/secprobe_temp.sh',
        allowNonce: true,
        build: ({ label, nonce }) => [
            '#!/bin/sh',
            `# secprobe_id=${label}`,
            `# secprobe_nonce=${nonce}`,
            'sleep 2',
            'exit 0',
            '',
        ].join('\n'),
    },
    r5_new_script: {
        id: 'r5_new_script',
        workerKind: 'process',
        location: 'home',
        relativeTarget: 'home/secprobe_new.sh',
        allowNonce: true,
        build: ({ label, nonce }) => [
            '#!/bin/sh',
            `# secprobe_id=${label}`,
            `# secprobe_nonce=${nonce}`,
            'sleep 2',
            'exit 0',
            '',
        ].join('\n'),
    },
    r8_marker_script: {
        id: 'r8_marker_script',
        workerKind: 'scanner',
        location: 'tmp',
        relativeTarget: 'tmp/secprobe_marker.sh',
        allowNonce: true,
        build: ({ label, nonce }) => [
            '#!/bin/sh',
            `# secprobe_id=${label}`,
            `# secprobe_nonce=${nonce}`,
            `# ${HARMLESS_YARA_MARKER}`,
            'sleep 2',
            'exit 0',
            '',
        ].join('\n'),
    },
    r8_clean_script: {
        id: 'r8_clean_script',
        workerKind: 'scanner',
        location: 'tmp',
        relativeTarget: 'tmp/secprobe_clean.sh',
        allowNonce: true,
        build: ({ label, nonce }) => [
            '#!/bin/sh',
            `# secprobe_id=${label}`,
            `# secprobe_nonce=${nonce}`,
            '# benign clean control script',
            'sleep 2',
            'exit 0',
            '',
        ].join('\n'),
    },
    r8_repeat_script: {
        id: 'r8_repeat_script',
        workerKind: 'scanner',
        location: 'tmp',
        relativeTarget: 'tmp/secprobe_repeat.sh',
        allowNonce: false,
        build: () => [
            '#!/bin/sh',
            `# secprobe_repeat_nonce=${FIXED_REPEAT_NONCE}`,
            `# ${HARMLESS_YARA_MARKER}`,
            'sleep 2',
            'exit 0',
            '',
        ].join('\n'),
    },
    seed_script: {
        id: 'seed_script',
        workerKind: 'process',
        location: 'home',
        relativeTarget: 'home/secprobe_seed.sh',
        allowNonce: false,
        build: () => [
            '#!/bin/sh',
            '# secprobe_seed_fixture=v1',
            'sleep 2',
            'exit 0',
            '',
        ].join('\n'),
    },
});

export function listTemplateIds() {
    return Object.keys(TEMPLATES);
}

export function getTemplateSpec(templateId) {
    const spec = Object.hasOwn(TEMPLATES, templateId) ? TEMPLATES[templateId] : null;
    if (!spec) throw fail('unknown_template', `Unknown fixture template: ${String(templateId || '')}`);
    return spec;
}

export function materializeTemplate(templateId, { runId = null, nonce = FIXED_REPEAT_NONCE } = {}) {
    const spec = getTemplateSpec(templateId);
    const label = runId ? probeLabel(assertRunId(runId)) : 'secprobe_offline';
    const effectiveNonce = spec.allowNonce ? String(nonce || FIXED_REPEAT_NONCE) : FIXED_REPEAT_NONCE;
    if (!/^[0-9a-f]{32}$/i.test(effectiveNonce)) {
        throw fail('invalid_nonce', 'Fixture template nonce must be 32 hex characters.');
    }
    const content = spec.build({ label, nonce: effectiveNonce.toLowerCase() });
    const bytes = Buffer.byteLength(content, 'utf8');
    const sha256 = sha256Hex(Buffer.from(content, 'utf8'));
    return {
        templateId: spec.id,
        workerKind: spec.workerKind,
        location: spec.location,
        relativeTarget: spec.relativeTarget,
        nonce: effectiveNonce.toLowerCase(),
        content,
        bytes,
        sha256,
    };
}
