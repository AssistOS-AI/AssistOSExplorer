import { openNotificationStore, operation } from '../lib/store.mjs';

let db;
try {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 64 * 1024) throw Object.assign(new Error('Invalid notification request'), { statusCode: 400 });
    chunks.push(chunk);
  }
  const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const grant = envelope.metadata?.invocation;
  if (grant?.actor?.kind !== 'agent' || grant.actor.id !== grant.sub || !/^agent:[^/]+\/[^/]+$/u.test(grant.sub || '')) {
    throw Object.assign(new Error('Authenticated agent required'), { statusCode: 403 });
  }
  db = openNotificationStore();
  process.stdout.write(JSON.stringify(operation(db, grant.sub, envelope.input ?? envelope.arguments ?? {})));
} catch (error) {
  process.stdout.write(JSON.stringify({ error: error.statusCode ? error.message : 'Notifications are temporarily unavailable', statusCode: error.statusCode || 503 }));
} finally {
  db?.close();
}
