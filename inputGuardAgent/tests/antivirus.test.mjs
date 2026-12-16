import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectAntivirus } from '../lib/check-files.mjs';

test('one antivirus invocation attributes findings to each attachment', async () => {
    const files = ['/intake/0', '/intake/1', '/intake/2', '/intake/3', '/intake/4'];
    let calls = 0;
    const findings = await inspectAntivirus(files, async (program, args) => {
        calls++;
        assert.equal(program, '/usr/bin/clamscan');
        assert.deepEqual(args.slice(args.indexOf('--') + 1), files);
        return { code: 1, stdout: [
            '/intake/3: Signature.Name FOUND',
            '/intake/1: Heuristics.OLE2.ContainsMacros FOUND',
            '/intake/0: OK',
            '/intake/2: Heuristics.Encrypted.PDF FOUND',
            '/intake/4: Heuristics.Limits.Exceeded FOUND',
        ].join('\n') };
    });
    assert.equal(calls, 1);
    assert.equal(findings.get(files[4]).detail, 'antivirus-limit');
    assert.deepEqual(files.map(file => findings.get(file)?.reason),
        [undefined, 'macros', 'password-protected', 'malware', 'inspection-incomplete']);
    assert.equal((await inspectAntivirus([], () => assert.fail('Unexpected scan'))).size, 0);
});

test('an incomplete ClamAV report cannot clear the request', async () => {
    const files = ['/intake/0', '/intake/1'];
    await assert.rejects(() => inspectAntivirus(files, async () => ({
        code: 0, stdout: '/intake/0: OK\n/intake/1: Unable to scan file ERROR\n',
    })), /incomplete/);
    await assert.rejects(() => inspectAntivirus(files, async () => ({ code: 2, stdout: '' })), /did not complete/);
});
