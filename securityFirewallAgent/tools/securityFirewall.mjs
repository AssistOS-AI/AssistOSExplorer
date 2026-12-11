import { inspectIntake } from './intake.mjs';
import { requestScan } from './submission-scans.mjs';

try {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) throw Error('securityFirewall request is too large');
        chunks.push(chunk);
    }
    const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const grant = envelope.metadata?.invocation;
    if (grant?.actor?.kind !== 'agent' || grant.actor.id !== grant.sub || !/^agent:[^/]+\/[^/]+$/.test(grant.sub || '')) {
        process.stdout.write(JSON.stringify({ error: 'Authenticated agent required', statusCode: 403 }));
    } else {
        const input = envelope.input ?? envelope.arguments ?? {};
        const outcome = input.action === 'scan' ? await requestScan(grant.sub, input.id, input.digest) : await inspectIntake(grant.sub, input);
        process.stdout.write(JSON.stringify(outcome));
    }
} catch {
    // User data and utility output must not enter Ploinky task logs.
    process.stdout.write(JSON.stringify({ state: 'unavailable', findings: [] }));
}
