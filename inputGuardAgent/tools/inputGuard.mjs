import { inspectIntake } from './intake.mjs';
import { authorizedV2, requestV2 } from './scan-v2.mjs';
import { intakeRoot } from './intake-storage.mjs';
import { requestScan, retryScan } from './submission-scans.mjs';

try {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) throw Error('Input Guard request is too large');
        chunks.push(chunk);
    }
    const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const grant = envelope.metadata?.invocation;
    if (grant?.actor?.kind !== 'agent' || grant.actor.id !== grant.sub || !/^agent:[^/]+\/[^/]+$/.test(grant.sub || '')) {
        process.stdout.write(JSON.stringify({ error: 'Authenticated agent required', statusCode: 403 }));
    } else {
        const input = envelope.input ?? envelope.arguments ?? {};
        const outcome = (input.contractVersion === undefined || input.contractVersion === 1) && !('identity' in input) && !('context' in input)
            ? input.action === 'scan' ? await requestScan(grant.sub, input.id, input.digest)
                : input.action === 'retry' ? await retryScan(grant.sub, input.id, input.digest) : await inspectIntake(grant.sub, input)
            : input.contractVersion === 2 && authorizedV2(grant)
                ? await requestV2(grant.sub, input, { objectives: intakeRoot, submissions: '/root/submission-scans', input: '/quarantine-input' })
                : { error: 'Authenticated agent required', statusCode: 403 };
        process.stdout.write(JSON.stringify(outcome));
    }
} catch {
    // User data and utility output must not enter Ploinky task logs.
    process.stdout.write(JSON.stringify({ state: 'unavailable', findings: [] }));
}
