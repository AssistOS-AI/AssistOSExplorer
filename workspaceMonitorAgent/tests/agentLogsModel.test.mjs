import assert from 'node:assert/strict';
import test from 'node:test';

import {
    REASON_COPY,
    downloadName,
    displayTime,
    findMatches,
    instanceMessage,
    isNewInstance,
    lineText,
    metaText,
    parseEngineTime,
    PAUSED_NOTICE,
    pausedMessage,
    optionLabel,
    plainLabel,
    reasonCopy,
    reconcileTail,
    rowKey,
    segmentText,
    staleMessage,
} from '../IDE-plugins/workspace-monitor/components/workspace-monitor-dashboard/workspace-monitor-agent-log-model.js';

const lines = (...texts) => texts.map((text) => ({ text }));
const timed = (...entries) => entries.map(([time, stream, text]) => ({ time, stream, text }));

// Applying a reconcile result to the previous window must reproduce the next window.
function apply(previous, result) {
    return [...previous.slice(result.drop), ...result.append];
}

test('reconcileTail: an identical window returns the no-op result', () => {
    const window = lines('a', 'b', 'c');
    assert.deepEqual(reconcileTail(window, lines('a', 'b', 'c')), { drop: 0, append: [], reset: false });
    assert.deepEqual(reconcileTail([], []), { drop: 0, append: [], reset: false });
});

test('reconcileTail: repeated identical lines twice drop 0 and append 0', () => {
    assert.deepEqual(reconcileTail(lines('tick', 'tick'), lines('tick', 'tick')), { drop: 0, append: [], reset: false });
    const withTime = timed(['2026-12-03T10:00:00.000000000Z', 'stdout', 'tick'], ['2026-12-03T10:00:00.000000000Z', 'stdout', 'tick']);
    assert.deepEqual(reconcileTail(withTime, structuredClone(withTime)), { drop: 0, append: [], reset: false });
});

test('reconcileTail: new rows are appended and rows that left the window are dropped', () => {
    const previous = lines('a', 'b', 'c');
    const next = lines('b', 'c', 'd', 'e');
    const result = reconcileTail(previous, next);
    assert.deepEqual(result, { drop: 1, append: lines('d', 'e'), reset: false });
    assert.deepEqual(apply(previous, result), next);
});

test('reconcileTail: the longest overlap wins when lines repeat', () => {
    const previous = lines('tick', 'tick');
    const next = lines('tick', 'tick', 'tick');
    const result = reconcileTail(previous, next);
    assert.deepEqual(result, { drop: 0, append: lines('tick'), reset: false });
    assert.deepEqual(apply(previous, result), next);
    const shifted = reconcileTail(lines('x', 'tick', 'tick'), lines('tick', 'tick', 'tick', 'y'));
    assert.deepEqual(shifted, { drop: 1, append: lines('tick', 'y'), reset: false });
});

test('reconcileTail: a smaller window that is a suffix of the previous one only drops rows', () => {
    const previous = lines('a', 'b', 'c', 'd');
    const result = reconcileTail(previous, lines('c', 'd'));
    assert.deepEqual(result, { drop: 2, append: [], reset: false });
    assert.deepEqual(apply(previous, result), lines('c', 'd'));
});

test('reconcileTail: zero overlap replaces the window and reports reset', () => {
    const previous = lines('a', 'b');
    const next = lines('x', 'y', 'z');
    const result = reconcileTail(previous, next);
    assert.deepEqual(result, { drop: 2, append: next, reset: true });
    assert.deepEqual(apply(previous, result), next);
    assert.deepEqual(reconcileTail(previous, []), { drop: 2, append: [], reset: true });
});

test('reconcileTail: the first window from an empty previous window is a plain append', () => {
    assert.deepEqual(reconcileTail([], lines('a', 'b')), { drop: 0, append: lines('a', 'b'), reset: false });
});

test('reconcileTail: row identity is time, stream and text', () => {
    const time = '2026-12-03T10:00:00.000000000Z';
    const previous = timed([time, 'stdout', 'same']);
    assert.equal(reconcileTail(previous, timed([time, 'stdout', 'same'])).reset, false);
    assert.equal(reconcileTail(previous, timed([time, 'stderr', 'same'])).reset, true, 'stream differs');
    assert.equal(reconcileTail(previous, timed(['2026-12-03T10:00:01.000000000Z', 'stdout', 'same'])).reset, true, 'time differs');
    assert.notEqual(rowKey({ text: 'a' }), rowKey({ text: 'a', stream: 'stdout' }));
    assert.equal(rowKey({ text: 'a' }), rowKey({ text: 'a', time: '', stream: '' }));
});

test('reconcileTail: repeated lines with and without timestamps keep identity stable across a shift', () => {
    const t = (second) => `2026-12-03T10:00:0${second}.000000000Z`;
    const previous = timed([t(0), 'stdout', 'tick'], [t(1), 'stdout', 'tick'], [t(2), 'stdout', 'tick']);
    const next = timed([t(1), 'stdout', 'tick'], [t(2), 'stdout', 'tick'], [t(3), 'stdout', 'tick']);
    const result = reconcileTail(previous, next);
    assert.deepEqual(result, { drop: 1, append: [next[2]], reset: false });
    const plainPrevious = lines('tick', 'tick', 'tick');
    assert.deepEqual(reconcileTail(plainPrevious, lines('tick', 'tick', 'tick')), { drop: 0, append: [], reset: false });
});

test('findMatches: case-insensitive literal substring with every occurrence', () => {
    const rows = lines('Hello hello HELLO', 'nothing', 'a.b', 'xaxb');
    const found = findMatches(rows, 'hello');
    assert.deepEqual(found, [{ index: 0, ranges: [[0, 5], [6, 11], [12, 17]] }]);
    assert.deepEqual(findMatches(rows, 'a.b'), [{ index: 2, ranges: [[0, 3]] }], 'the dot is literal, not a regex');
    assert.deepEqual(findMatches(rows, ''), []);
    assert.deepEqual(findMatches(rows, '[a'), []);
});

test('findMatches: offsets stay valid when lower-casing changes the string length', () => {
    const rows = lines('İstanbul error');
    const found = findMatches(rows, 'ERROR');
    assert.equal(found.length, 1);
    const [[start, end]] = found[0].ranges;
    assert.equal(rows[0].text.slice(start, end), 'error');
});

test('segmentText splits plain and highlighted text without losing characters', () => {
    const segments = segmentText('ab<script>cd', [[2, 10]]);
    assert.deepEqual(segments, [
        { text: 'ab', match: false },
        { text: '<script>', match: true },
        { text: 'cd', match: false },
    ]);
    assert.equal(segments.map((segment) => segment.text).join(''), 'ab<script>cd');
    assert.deepEqual(segmentText('abc', []), [{ text: 'abc', match: false }]);
    assert.deepEqual(segmentText('', []), [{ text: '', match: false }]);
});

test('optionLabel: alias or name, canary suffix, and a badge only when the status is known', () => {
    const base = { id: 'id1', agentName: 'explorer', repoName: 'AssistOSExplorer', alias: null, runtime: 'podman', canaryOf: null };
    assert.equal(optionLabel({ ...base, status: { status: 'running', running: true, ready: true } }), 'explorer (running)');
    assert.equal(optionLabel({ ...base, status: { status: 'exited', running: false, ready: false } }), 'explorer (stopped)');
    assert.equal(optionLabel({ ...base, status: null }), 'explorer');
    assert.equal(optionLabel({ ...base, alias: 'main', status: null }), 'main');
    assert.equal(optionLabel({ ...base, canaryOf: 'explorer', status: null }), 'explorer (canary)');
    assert.equal(optionLabel({ ...base, canaryOf: 'explorer', status: { status: 'running', running: true, ready: true } }), 'explorer (canary) (running)');
    assert.doesNotMatch(optionLabel({ ...base, status: null }), /null|unknown/);
    assert.equal(plainLabel({ ...base, canaryOf: 'explorer', status: { running: true } }), 'explorer (canary)');
});

test('downloadName builds <label>-<YYYYMMDD-HHMMSS>.log from a safe label', () => {
    const now = new Date(2026, 11, 3, 4, 5, 9);
    assert.equal(downloadName('explorer', now), 'explorer-20261203-040509.log');
    assert.equal(downloadName('explorer (canary)', now), 'explorer-canary-20261203-040509.log');
    assert.equal(downloadName('../../etc/passwd', now), 'etc-passwd-20261203-040509.log');
    assert.equal(downloadName('', now), 'agent-20261203-040509.log');
    assert.doesNotMatch(downloadName('a b/c\\d', now), /[\s/\\]/);
});

test('every reason has copy, none says restart, and unknown reasons fall back to a generic sentence', () => {
    for (const reason of ['agent_not_found', 'no_runtime_instance', 'container_missing', 'ownership_unproven', 'log_not_recorded',
        'unsupported_runtime', 'registry_unreadable', 'busy', 'timeout', 'engine_error', 'changed', 'output_too_large']) {
        assert.ok(REASON_COPY[reason], reason);
        assert.doesNotMatch(REASON_COPY[reason], /restart/i);
    }
    for (const reason of ['busy', 'timeout', 'engine_error', 'changed', 'registry_unreadable']) {
        assert.match(REASON_COPY[reason], /Retrying automatically\.$/);
    }
    assert.equal(REASON_COPY.output_too_large, 'The selected tail is too large to load. Choose fewer lines.');
    assert.equal(reasonCopy('constructor'), reasonCopy('something_new'));
    assert.match(reasonCopy('something_new'), /Retrying automatically\.$/);
    assert.equal(reasonCopy('timeout'), REASON_COPY.timeout);
});

test('paused copy never tells the user to select Follow, and falls back when no label is known', () => {
    assert.equal(pausedMessage('explorer'), 'Paused on explorer. Select Pause again to resume.');
    assert.equal(pausedMessage(''), 'Paused.');
    assert.doesNotMatch(`${pausedMessage('x')} ${PAUSED_NOTICE}`, /Follow/);
});

test('stale and instance messages follow the spec wording', () => {
    assert.equal(staleMessage('12:01:07'), 'Agent log refresh failed. Records may be stale; last successful check 12:01:07. Retrying automatically.');
    assert.equal(instanceMessage('12:01:07'), 'The agent started a new instance at 12:01:07. Earlier output belongs to the previous instance.');
});

test('isNewInstance: a different non-null source id, except startup to runtime', () => {
    assert.equal(isNewInstance(null, 'oci:aaaaaaaaaaaa'), false);
    assert.equal(isNewInstance('oci:aaaaaaaaaaaa', null), false);
    assert.equal(isNewInstance('oci:aaaaaaaaaaaa', 'oci:aaaaaaaaaaaa'), false);
    assert.equal(isNewInstance('oci:aaaaaaaaaaaa', 'oci:bbbbbbbbbbbb'), true);
    assert.equal(isNewInstance('startup:run-1', 'oci:aaaaaaaaaaaa'), false);
    assert.equal(isNewInstance('startup:run-1', 'sandbox:aaaaaaaaaaaa'), false);
    assert.equal(isNewInstance('oci:aaaaaaaaaaaa', 'startup:run-2'), true);
    assert.equal(isNewInstance('startup:run-1', 'startup:run-2'), true);
});

const two = (value) => String(value).padStart(2, '0');
const localLabel = (date) => `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;

test('displayTime shows the viewer\'s local time of day as HH:MM:SS, whatever the time zone of the test host', () => {
    // Expected values come from Date components of the same instant, so the test holds in every time zone.
    assert.equal(displayTime('2026-12-03T10:36:37.123456789+00:00'), localLabel(new Date(Date.UTC(2026, 11, 3, 10, 36, 37))));
    assert.equal(displayTime('2026-12-03T10:36:37Z'), localLabel(new Date(Date.UTC(2026, 11, 3, 10, 36, 37))));
    assert.equal(displayTime('2026-12-03T11:49:43.108629000+02:00'), localLabel(new Date(Date.UTC(2026, 11, 3, 9, 49, 43))));
    assert.match(displayTime('2026-12-03T01:02:03.5-00:00'), /^\d{2}:\d{2}:\d{2}$/, 'zero padded 24-hour form');
});

test('displayTime honours the offset of the engine time', () => {
    const plus = displayTime('2026-12-03T10:36:37.000000000+02:00');
    assert.equal(plus, displayTime('2026-12-03T08:36:37.000000000Z'), 'the same instant gives the same label');
    assert.equal(plus, displayTime('2026-12-03T09:36:37.5+01:00'));
    assert.notEqual(plus, displayTime('2026-12-03T10:36:37.000000000Z'), 'two hours apart gives different labels');
});

test('parseEngineTime cuts the fraction to milliseconds and rejects strings that are not RFC 3339', () => {
    assert.equal(parseEngineTime('2026-12-03T10:36:37.123456789+00:00').getTime(), Date.UTC(2026, 11, 3, 10, 36, 37, 123));
    assert.equal(parseEngineTime('2026-12-03T10:36:37.1Z').getTime(), Date.UTC(2026, 11, 3, 10, 36, 37, 100));
    assert.equal(parseEngineTime('2026-12-03T10:36:37+02:00').getTime(), Date.UTC(2026, 11, 3, 8, 36, 37));
    assert.equal(parseEngineTime('yesterday'), null);
    assert.equal(parseEngineTime(''), null);
    assert.equal(parseEngineTime(undefined), null);
    assert.equal(parseEngineTime('2026-13-45T99:99:99Z'), null);
});

test('displayTime falls back to the engine characters when the time cannot be parsed', () => {
    assert.equal(displayTime('2026-12-03T11:49:43 broken'), '11:49:43');
    assert.equal(displayTime('not a time'), 'not a time');
    assert.equal(displayTime(undefined), '');
});

test('lineText with timestamps emits the full original engine time, without them only the text', () => {
    const time = '2026-12-03T11:49:43.108629000+02:00';
    assert.equal(lineText({ text: 'x', time }, true), `${time}  x`);
    assert.equal(lineText({ text: 'x', time }, false), 'x');
    assert.equal(lineText({ text: 'x' }, true), 'x');
});

test('metaText describes the agent, source, window and masking', () => {
    const agent = { id: 'a', agentName: 'explorer', repoName: 'AssistOSExplorer', alias: null, runtime: 'podman', canaryOf: null, status: null };
    const text = metaText(agent, { kind: 'runtime', sourceId: 'oci:abc', running: true, truncated: true, lines: [] }, 500);
    assert.equal(text, 'explorer · AssistOSExplorer · podman · running · container output · 0 of 500 lines loaded · older lines trimmed · basic masking applied');
    assert.match(metaText(agent, { kind: 'runtime', sourceId: 'sandbox:abc', running: false, lines: lines('a', 'b', 'c') }, 200), /stopped · sandbox output · 3 of 200 lines loaded/);
    assert.match(metaText(agent, { kind: 'startup', sourceId: 'startup:r', running: null }, 200), /startup output/);
    assert.equal(metaText(null, {}, 200), '');
});
