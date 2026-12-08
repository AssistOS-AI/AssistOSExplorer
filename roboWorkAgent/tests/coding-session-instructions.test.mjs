import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { codingSessionInstructions } from '../server/coding-session-instructions.mjs';
import { resolveAlaInstallation } from '../server/ala-installation.mjs';
import { CODING_AGENT_NAMES } from '../server/coding-agents.mjs';

const alaRoot = (await resolveAlaInstallation()).packageRoot;
const { prepareNativeInstructions } = await import(pathToFileURL(path.join(alaRoot, 'src/coding-agents/native-instructions.mjs')));
const context = { workspaceRoot: '/workspace/root with spaces', directory: 'My Project' };

test('workspace guidance preserves role instructions and encodes paths as data', () => {
    const prompt = codingSessionInstructions({ ...context, systemPrompt: 'Existing role\nKeep worker control.' });
    assert.ok(prompt.startsWith('Existing role\nKeep worker control.\n\n'));
    assert.ok(prompt.includes(JSON.stringify(context.workspaceRoot)));
    assert.ok(prompt.includes(JSON.stringify(context.directory)));
    assert.match(prompt, /My%20Project\/README.md/);
    assert.match(prompt, /do not append it to the URL path/);
    assert.match(prompt, /verified exist or have created/);
    const quoted = codingSessionInstructions({ workspaceRoot: '/workspace/"quoted"', directory: '' });
    assert.ok(quoted.includes(JSON.stringify('/workspace/"quoted"')));
    assert.match(quoted, /relative to that root\): "\."/);
    assert.throws(() => codingSessionInstructions({ ...context, systemPrompt: 'x'.repeat(16384) }), /16 KiB/);
    assert.throws(() => codingSessionInstructions({ ...context, systemPrompt: 'bad\0text' }));
});

for (const agent of CODING_AGENT_NAMES) {
    test(`${agent}: ALA delivers workspace guidance through native instructions, not a user message`, async () => {
        const prompt = codingSessionInstructions({ ...context, systemPrompt: 'Existing supervisor instructions.' });
        const prepared = prepareNativeInstructions(agent, prompt);
        try {
            const files = await Promise.all(prepared.fileMounts.map(file => fs.readFile(file.source, 'utf8')));
            const values = [...prepared.args, ...Object.values(prepared.env), ...files];
            assert.ok(values.some(value => value.includes(prompt) || value.includes(JSON.stringify(prompt))));
            assert.equal(prepared.args.includes(prompt), false, 'instructions must not be a positional user prompt');
            assert.ok(prepared.fileMounts.every(file => file.target.startsWith('/tmp/')));
        } finally { prepared.cleanup(); }
    });
}
