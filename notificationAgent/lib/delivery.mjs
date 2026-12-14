import { randomUUID } from 'node:crypto';
import { applicationKey, validPushEndpoint } from './store.mjs';
import { pushRequest } from './web-push.mjs';

export async function deliverPending(db, send = fetch, clock = Date.now) {
  const devices = db.prepare(`SELECT app, endpoint FROM devices d WHERE retry<=? AND lease<=?
    AND EXISTS (SELECT 1 FROM notices n WHERE n.app=d.app AND n.user=d.user AND n.seq>d.cursor AND n.seen IS NULL)
    ORDER BY retry, endpoint LIMIT 50`).all(clock(), clock());
  await Promise.allSettled(devices.map(async ({ app, endpoint }) => {
    const claim = randomUUID(), now = clock();
    const device = db.prepare(`UPDATE devices SET claim=?,lease=? WHERE app=? AND endpoint=? AND retry<=? AND lease<=?
      RETURNING *`).get(claim, now + 30_000, app, endpoint, now, now);
    if (!device) return;
    const complete = db.prepare('UPDATE devices SET claim=NULL,lease=0,cursor=?,attempts=?,retry=? WHERE app=? AND endpoint=? AND claim=?');
    const event = db.prepare('SELECT seq,id FROM notices WHERE app=? AND user=? AND seq>? AND seen IS NULL ORDER BY seq DESC LIMIT 1')
      .get(app, device.user, device.cursor);
    if (!event) { complete.run(device.cursor, 0, 0, app, endpoint, claim); return; }
    let retryAfter;
    try {
      if (!validPushEndpoint(endpoint)) throw new Error('Unsupported push provider');
      const response = await send(endpoint, pushRequest(applicationKey(db, app), device, event.id, new Date(now)));
      await response.body?.cancel().catch(() => {});
      if ([404,410].includes(response.status)) {
        db.prepare('DELETE FROM devices WHERE app=? AND endpoint=? AND claim=?').run(app, endpoint, claim);
        return;
      }
      if (response.ok) { complete.run(event.seq, 0, 0, app, endpoint, claim); return; }
      if ([429,503].includes(response.status)) {
        const value = response.headers?.get('retry-after');
        if (value) retryAfter = /^\d+$/.test(value) ? clock() + Number(value) * 1000 : Date.parse(value);
      }
    } catch { /* The same subscription is eligible for retry. */ }
    const backoff = clock() + Math.min(60_000 * 2 ** Math.min(device.attempts, 5), 30 * 60_000);
    complete.run(device.cursor, device.attempts + 1, Number.isFinite(retryAfter) ? Math.max(backoff, retryAfter) : backoff, app, endpoint, claim);
  }));
}
