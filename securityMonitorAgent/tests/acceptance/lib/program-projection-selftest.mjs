import assert from 'node:assert/strict';
import test from 'node:test';
import { projectProgram } from '../probes/private-call.mjs';

for (const actorKind of ['admin', 'agent']) {
    test('preserves the ' + actorKind + ' Reinstall time and kind in stream evidence', () => {
        const owner = { kind: 'agent', agent: 'secmonFixture/plainAgent', lastReinstall: { at: 1760000000123, actorKind, label: 'extra' } };
        assert.deepEqual(projectProgram({ owner }).owner.lastReinstall, { at: 1760000000123, actorKind });
    });
}

test('missing or malformed lifecycle facts do not appear in stream evidence', () => {
    for (const lastReinstall of [undefined, null, {}, { at: 1, actorKind: 'unknown' }, { at: '1', actorKind: 'admin' }]) {
        assert.equal(Object.hasOwn(projectProgram({ owner: { kind: 'agent', lastReinstall } }).owner, 'lastReinstall'), false);
    }
});
