// A provider-free test of the actual Linux launch path. Run alone inside a disposable RoboWork-compatible container.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RobotManager } from '../../server/robot-manager.mjs';
import { RobotPaths } from '../../server/robot-paths.mjs';
import { SecurityOpinions } from '../../server/security-opinion.mjs';
import { EventEmitter } from 'node:events';

test('private native CLI sees only its selected read-only login and never the workspace, service or another home', async t => {
    assert.equal(process.platform, 'linux');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'opinion-'));
    t.after(() => fs.rm(root, { force: true, recursive: true }));
    const paths = new RobotPaths({ robotsDir: path.join(root, 'robots'), dataDir: path.join(root, 'data'), workspaceRoot: path.join(root, 'workspace') });
    const robotId = 'ada-123';
    const hidden = [paths.workspaceRoot, paths.home('bob-456'), paths.dataDir, paths.home(robotId)];
    for (const dir of hidden) {
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, 'marker'), 'private');
    }
    await fs.writeFile(path.join(paths.robot(robotId), 'label'), JSON.stringify({ id: robotId }));
    const host = net.createServer(socket => socket.end('private'));
    await new Promise(resolve => host.listen(0, '127.0.0.1', resolve));
    t.after(() => host.close());
    const port = host.address().port;
    await new Promise((resolve, reject) => net.connect(port, '127.0.0.1').on('error', reject).on('data', data => {
        assert.equal(data.toString(), 'private');
        resolve();
    }));
    const cache = path.join(paths.dataDir, 'tool-cache');
    const toolCache = { root: cache, async prepareCodingAgent(agent) {
        const generation = path.join(cache, agent, 'generations', '1'.repeat(64));
        return { path: generation, binPath: path.join(generation, 'bin') };
    } };
    const opinions = new SecurityOpinions(new RobotManager({ paths, toolCache }));
    t.after(() => opinions.close());
    for (const agent of ['pi', 'claude']) {
        const login = agent === 'pi' ? '.pi/agent/auth.json' : '.claude/.credentials.json';
        const auth = path.join(paths.home(robotId), login);
        await fs.mkdir(path.dirname(auth), { recursive: true });
        const selected = { provider: { type: 'api_key', key: 'selected-pi' } };
        const source = agent === 'pi' ? JSON.stringify({ ...selected, hidden: { type: 'api_key', key: '!unused' } })
            : JSON.stringify({ claudeAiOauth: { accessToken: 'selected-claude', refreshToken: 'synthetic', expiresAt: Date.now() + 60 * 60 * 1000 } });
        await fs.writeFile(auth, source);
        const { binPath } = await toolCache.prepareCodingAgent(agent);
        await fs.mkdir(binPath, { recursive: true });
        const executable = path.join(binPath, agent);
        const model = agent === 'pi' ? 'provider/name' : 'sonnet';
        const outputText = JSON.stringify({ risk: 'medium', explanation: 'isolated' });
        const fake = `#!/usr/bin/env node
const fs = require('node:fs'), assert = require('node:assert/strict'), net = require('node:net');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.1.300'); process.exit(0); }
if (args.includes('--help')) {
    console.log('--restricted --tools --disallowedTools --strict-mcp-config --mcp-config --disable-slash-commands --no-session-persistence --print --output-format --model --no-tools --no-mcp --no-extensions --no-skills --no-prompt-templates --no-context-files --no-session --mode --offline --provider');
    process.exit(0);
}
const login = '/home/ada-123/${login}';
assert.equal(fs.readFileSync(login, 'utf8'), ${JSON.stringify(agent === 'pi' ? JSON.stringify(selected) : source)});
assert.throws(() => fs.writeFileSync(login, 'mutated'), { code: 'EROFS' });
assert.equal(process.cwd(), '/work');
assert.deepEqual(fs.readdirSync('/work'), []);
for (const dir of ${JSON.stringify(hidden)}) assert.equal(fs.existsSync(dir + '/marker'), false);
assert.equal(fs.existsSync('/proc/${process.pid}/root${paths.dataDir}/marker'), false);
assert.equal(fs.existsSync('/home/ada-123/marker'), false);
assert.equal(process.env.TEST_SERVICE_SECRET, undefined);
if (args.includes('--list-models')) { console.log('provider name'); process.exit(0); }
assert.equal(args.includes('HOSTILE_INPUT'), false);
let data = '';
process.stdin.on('data', chunk => data += chunk).on('end', () => {
    assert.equal(data, 'HOSTILE_INPUT');
    net.connect(${port}, '127.0.0.1').on('connect', () => process.exit(3)).on('error', () => {
        const answer = ${JSON.stringify(outputText)};
        const result = '${agent}' === 'pi' ? { type: 'message_end', message: { role: 'assistant', model: 'name', provider: 'provider', stopReason: 'stop', content: [{ type: 'text', text: answer }] } }
            : { type: 'result', subtype: 'success', is_error: false, result: answer };
        console.log(JSON.stringify(result));
    });
});`;
        await fs.writeFile(executable, fake, { mode: 0o700 });
        const request = () => opinions.request({ robotId, agent, model, prompt: 'HOSTILE_INPUT', deadline: Date.now() + 10000 }, new EventEmitter());
        assert.deepEqual(await request(), { outputText });
        assert.equal(await fs.readFile(auth, 'utf8'), source);
        if (agent === 'pi') {
            await fs.writeFile(auth, JSON.stringify({ provider: { type: 'api_key', key: '!invalid' } }));
            await assert.rejects(request(), { code: 'CODING_AGENT_NOT_LOGGED_IN' });
        }
        if (agent === 'claude') {
            await fs.writeFile(auth, JSON.stringify({ claudeAiOauth: { accessToken: 'selected-claude', refreshToken: 'synthetic', expiresAt: Date.now() + 60 * 1000 } }));
            await assert.rejects(request(), { code: 'CODING_AGENT_NOT_LOGGED_IN' });
        }
        await fs.unlink(auth);
        await fs.symlink(path.join(paths.home('bob-456'), 'marker'), auth);
        await assert.rejects(request(), { code: 'CODING_AGENT_NOT_LOGGED_IN' });
    }
});
