import { parseArgs } from 'node:util';
import { applyUpdate } from './ploinkyInvocation.mjs';

try {
    const { values } = parseArgs({ options: { input: { type: 'string' } } });
    const target = /^([^/]+)\/([^/]+)$/u.exec(values.input?.trim());
    if (!target) throw new Error('Provide the exact repository and agent as --input repo/agent.');
    const result = await applyUpdate({ repo: target[1], agent: target[2] });
    console.log(JSON.stringify(result));
    const accepted = result.ok === true && result.outcome === 'running' && /^[a-f0-9]{32}$/u.test(result.operationId || '');
    process.exitCode = accepted ? 0 : [0, 3, 4, 5].includes(result.exit) ? result.exit : 1;
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
