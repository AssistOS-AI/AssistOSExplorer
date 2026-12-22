import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { SecurityOpinions, captureOpinion } from '../server/security-opinion.mjs';
import { LOGIN_EXIT_CODE, answerText, checkCli, nativeArgs } from '../server/opinion-sandbox.mjs';
import { RobotManager } from '../server/robot-manager.mjs';

const input = (robotId = 'robot-1') => ({ robotId, agent: 'claude', model: 'sonnet', prompt: 'masked', deadline: Date.now() + 5000 });
const unavailable = { code: 'OPINION_UNAVAILABLE' };

test('only native versions with the required tool restrictions can receive a prompt', () => {
    for (const agent of ['pi', 'claude']) {
        const args = nativeArgs(agent, agent === 'pi' ? 'provider/one/two' : 'sonnet');
        if (agent === 'pi') {
            assert.deepEqual(args.slice(-4), ['--provider', 'provider', '--model', 'one/two']);
            for (const flag of ['--no-tools', '--no-mcp', '--no-extensions', '--no-context-files', '--no-session']) assert.ok(args.includes(flag));
        } else {
            assert.deepEqual(args.slice(-2), ['--model', 'sonnet']);
            assert.equal(args[args.indexOf('--tools') + 1], '');
            assert.equal(args[args.indexOf('--disallowedTools') + 1], '*');
            assert.ok(args.includes('--restricted') && args.includes('--strict-mcp-config'));
        }
        const help = args.join(' ');
        const version = agent === 'pi' ? '0.85.1' : '2.1.248 (Claude Code)';
        checkCli(agent, version, help);
        assert.throws(() => checkCli(agent, '0.2.0', help));
        assert.throws(() => checkCli(agent, version, help.replace(args[0], '')));
    }
});

test('the native result must be successful and bounded, and Pi must report the requested provider and model', () => {
    const result = { type: 'result', subtype: 'success', is_error: false, result: 'answer' };
    assert.equal(answerText('claude', 'sonnet', JSON.stringify(result)), 'answer');
    for (const invalid of [{ is_error: true }, { result: 'a'.repeat(4001) }, { subtype: 'error' }]) {
        assert.throws(() => answerText('claude', 'sonnet', JSON.stringify({ ...result, ...invalid })));
    }
    const message = JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', provider: 'a', model: 'b',
        content: [{ type: 'thinking', text: 'private' }, { type: 'text', text: 'answer' }] } });
    assert.equal(answerText('pi', 'a/b', message), 'answer');
    assert.throws(() => answerText('pi', 'c/b', message));
});

test('a disconnect or shutdown releases the robot only after the launch settles and prevents overlapping deletion', async () => {
    const robots = new RobotManager({});
    robots.require = async () => {};
    let started = 0;
    const opinions = new SecurityOpinions(robots, async (request, owner, signal) => {
        started++;
        await once(signal, 'abort');
        await delay(5);
        started--;
    });
    const response = new EventEmitter();
    const first = assert.rejects(opinions.request(input(), response), unavailable);
    await assert.rejects(opinions.request(input(), response), unavailable);
    const second = assert.rejects(opinions.request(input('robot-2'), new EventEmitter()), unavailable);
    await assert.rejects(opinions.request(input('robot-3'), new EventEmitter()), unavailable);
    await delay(0);
    assert.equal(started, 2);
    const deletion = robots.serialized('robot-1', () => assert.equal(started, 1));
    response.emit('close');
    await Promise.all([first, deletion]);
    await opinions.close();
    await second;
    assert.equal(started, 0);
    await assert.rejects(opinions.request(input(), response), unavailable);
});

test('a stopped service releases its claim while tool preparation is pending', async () => {
    const robots = new RobotManager({ toolCache: { prepareCodingAgent: () => new Promise(() => {}) } });
    robots.require = async () => {};
    const opinions = new SecurityOpinions(robots);
    const result = assert.rejects(opinions.request(input(), new EventEmitter()), unavailable);
    await delay(5);
    await opinions.close();
    await result;
    assert.equal(robots.operations.size, 0);
});

test('native output is capped and an unresponsive child is killed and reaped on cancellation', async () => {
    const launch = (code, signal) => captureOpinion(process.execPath, ['-e', code], 'data', signal);
    await assert.rejects(launch("process.stdout.write('x'.repeat(20000))", AbortSignal.timeout(2000)), unavailable);
    await assert.rejects(launch("process.on('SIGTERM', () => {}); setInterval(() => {}, 2000)", AbortSignal.timeout(250)), unavailable);
});

test('an unusable login is reported by its own code, without any detail, and every other failure stays generic', async () => {
    const exits = code => captureOpinion(process.execPath, ['-e', `process.stdout.write('synthetic-secret'); process.exitCode = ${code}`], 'data', AbortSignal.timeout(2000));
    const reported = error => {
        assert.equal(error.code, 'CODING_AGENT_NOT_LOGGED_IN');
        assert.equal(error.statusCode, 409);
        assert.doesNotMatch(error.message + JSON.stringify(error), /synthetic/);
        return true;
    };
    await assert.rejects(exits(LOGIN_EXIT_CODE), reported);
    await assert.rejects(exits(1), unavailable);
    // A cancelled request never blames the login.
    await assert.rejects(captureOpinion(process.execPath, ['-e', `process.on('SIGTERM', () => process.exit(${LOGIN_EXIT_CODE})); setInterval(() => {}, 1000); process.stdout.write('ready')`],
        'data', AbortSignal.timeout(400)), unavailable);

    const robots = new RobotManager({});
    robots.require = async () => {};
    const opinions = new SecurityOpinions(robots, () => exits(LOGIN_EXIT_CODE));
    await assert.rejects(opinions.request(input(), new EventEmitter()), reported);
    const other = new SecurityOpinions(robots, async () => { throw Object.assign(new Error('synthetic-secret'), { code: 'EACCES' }); });
    await assert.rejects(other.request(input(), new EventEmitter()), unavailable);
});

test('Pi receives only its own provider with literal authentication, never resolver commands or endpoint settings', async () => {
    const { projectPiLogin } = await import('../server/pi-opinion-login.mjs');
    const key = { type: 'api_key', key: 'synthetic-123' };
    const token = { type: 'oauth', access: 'access.token', refresh: 'refresh', expires: Date.now() + 11 * 60000 };
    const project = entry => JSON.parse(projectPiLogin(Buffer.from(JSON.stringify({ selected: entry, other: { ...key, key: '!ignore' } })), 'selected'));
    assert.deepEqual(project(key), { selected: key });
    assert.deepEqual(project(token), { selected: token });
    for (const value of ['!command', ' !command', 'abc$TOKEN', '${TOKEN}', '', 'a\nb', { env: 'KEY' }]) {
        assert.throws(() => project({ ...key, key: value }));
    }
    for (const value of [null, [], { ...key, env: {} }, { ...token, expires: 0 }, { ...token, expires: Date.now() + 9 * 60000 }, { ...token, baseUrl: 'https://invalid.test' },
        { ...token, enterpriseUrl: 'invalid' }, { ...token, access: 1 }]) assert.throws(() => project(value));
    for (const bytes of [Buffer.alloc(1024 * 1024 + 1), Buffer.of(255), Buffer.from('{}'), Buffer.from('[]')]) {
        assert.throws(() => projectPiLogin(bytes, 'selected'));
    }
});
