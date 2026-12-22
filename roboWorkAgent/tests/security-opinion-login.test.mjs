import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { selectLogin } from '../server/opinion-sandbox.mjs';

const minute = 60000;
const now = Date.parse('2026-01-01T12:00:00Z');
const oauth = { accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', expiresAt: now + 60 * minute };
const encode = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));

async function loginFile(t, agent, contents) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opinion-login-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'login.json');
    await fs.writeFile(file, contents);
    const handle = await fs.open(file, 'r');
    t.after(() => handle.close());
    // /dev/fd opens the same pinned descriptor where /proc is missing. The original name is gone, so only the descriptor can be read.
    await fs.unlink(file);
    return () => selectLogin(agent, handle, 'provider/model', '/home/robot/login.json', { now, descriptors: '/dev/fd' });
}

test('a Claude login that the CLI could refresh during an opinion is refused before the prompt is sent', async t => {
    for (const expiresAt of [0, now - minute, now, now + 20000, now + 5 * minute, now + 10 * minute, String(now + 60 * minute), {}, NaN + '']) {
        const select = await loginFile(t, 'claude', encode({ claudeAiOauth: { ...oauth, expiresAt } }));
        await assert.rejects(select(), error => {
            assert.doesNotMatch(error.stack + JSON.stringify(error), /synthetic/);
            return error.loginUnusable === true;
        }, String(expiresAt));
    }
    for (const contents of ['synthetic-access', '[]', 'null', '{"claudeAiOauth":"synthetic-access"}', Buffer.of(255), Buffer.alloc(1024 * 1024 + 1, 32)]) {
        await assert.rejects(await loginFile(t, 'claude', contents), { loginUnusable: true });
    }
});

test('a current Claude login and forms without an expiry keep the original file mount', async t => {
    const { expiresAt, ...withoutExpiry } = oauth;
    for (const value of [{ claudeAiOauth: { ...oauth, expiresAt: now + 11 * minute } }, { claudeAiOauth: { ...oauth, expiresAt: null } },
        { claudeAiOauth: withoutExpiry }, { claudeAiOauth: { accessToken: 'synthetic-long-lived' } }, { apiKey: 'synthetic-key' }, {}]) {
        const login = await (await loginFile(t, 'claude', encode(value)))();
        assert.equal(login.data, undefined);
        assert.equal(typeof login.handle.fd, 'number');
        assert.equal(login.destination, '/home/robot/login.json');
    }
});

test('Pi still receives only its projected provider from the pinned file', async t => {
    const key = { type: 'api_key', key: 'synthetic-key' };
    const login = await (await loginFile(t, 'pi', encode({ provider: key, other: key })))();
    assert.deepEqual(JSON.parse(login.data), { provider: key });
    await assert.rejects(await loginFile(t, 'pi', encode({ other: key })), { loginUnusable: true });
    // Pi renews its OAuth logins too, and the sandbox cannot save the result.
    const token = { type: 'oauth', access: 'synthetic-access', refresh: 'synthetic-refresh' };
    const expiring = await loginFile(t, 'pi', encode({ provider: { ...token, expires: now + 10 * minute } }));
    await assert.rejects(expiring(), error => {
        assert.doesNotMatch(error.stack + JSON.stringify(error), /synthetic/);
        return error.loginUnusable === true;
    });
    const current = await (await loginFile(t, 'pi', encode({ provider: { ...token, expires: now + 11 * minute } })))();
    assert.equal(JSON.parse(current.data).provider.expires, now + 11 * minute);
});
