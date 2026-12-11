import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createContext } from './context.mjs';

test('operator decisions belong to a single gate attempt', async (t) => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'secmon-gates-'));
    t.after(() => fs.rmSync(runDir, { recursive: true, force: true }));
    const results = [];
    const config = { runDir, gateWaitMs: 2000 };
    const ctx = createContext({ stepId: 'A18', config, results });
    const gates = path.join(runDir, 'gates');
    const first = ctx.gate('reinstall', 'Reinstall the fixture.');
    const [firstDir] = fs.readdirSync(gates);
    fs.writeFileSync(path.join(gates, firstDir, 'done'), '');
    assert.equal(await first, true);

    const second = ctx.gate('reinstall', 'Reinstall the new instance.');
    const secondDir = fs.readdirSync(gates).find((dir) => dir !== firstDir);
    assert.ok(secondDir);
    fs.writeFileSync(path.join(gates, secondDir, 'not-run.txt'), 'Fixture unavailable');
    assert.equal(await second, false);
    assert.deepEqual(results.map(({ status, detail }) => [status, detail]), [['NOT_RUN', 'Fixture unavailable']]);
    assert.match(fs.readFileSync(path.join(gates, firstDir, 'instructions.txt'), 'utf8'), /Reinstall the fixture/);
    assert.ok(fs.existsSync(path.join(gates, firstDir, 'done')));
});
