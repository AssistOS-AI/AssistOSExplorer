import test from 'node:test';
import assert from 'node:assert/strict';
import { sessionAge } from '../../web-components/modals/coding-sessions-modal/session-age.js';
import { importFromSibling } from '../../../tests/helpers/sibling-roots.mjs';

test('session ages follow CLI rounding and omit missing timestamps', () => {
    const now = 1800000000000;
    for (const [seconds, expected] of [[0, 'just now'], [60, '1 minute ago'], [120, '2 minutes ago'],
        [3600, '1 hour ago'], [7200, '2 hours ago'], [86400, '1 day ago'], [172800, '2 days ago'], [-10, 'just now']]) {
        assert.equal(sessionAge(now - seconds * 1000, now), expected);
    }
    for (const value of [undefined, null, NaN, 0, 'bad']) assert.equal(sessionAge(value, now), '');
});

test('temporary titles use session start time and yield to native titles', async () => {
    const { sessionTitle } = await import('../../web-components/modals/coding-sessions-modal/session-age.js');
    const { codingSessionTitle } = await importFromSibling('ploinky', 'cli/server/webchat/codingSessionTitle.js');
    const createdAt = new Date(2026, 11, 2, 15, 2).getTime();
    const entry = { id: 'native-id', createdAt, updatedAt: createdAt + 86400000 };
    for (const title of ['', 'native-id', 'Untitled conversation', 'untitled conversation', 'new session', 'New session']) {
        assert.equal(sessionTitle({ ...entry, title }), '2 decembrie 15:02');
        assert.equal(codingSessionTitle({ ...entry, title }), sessionTitle({ ...entry, title }));
    }
    assert.equal(sessionTitle({ ...entry, title: 'Implement login' }), 'Implement login');
    assert.equal(codingSessionTitle({ ...entry, title: 'Implement login' }), 'Implement login');
    assert.equal(sessionTitle({ startedAt: createdAt }), '2 decembrie 15:02');
});
