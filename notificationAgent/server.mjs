import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { openNotificationStore } from './lib/store.mjs';
import { deliverPending } from './lib/delivery.mjs';

const db = openNotificationStore();
const mount = '/base-agent-additional-server/notificationAgent/3019';
const assets = new Map(['client.js','push-worker.js'].map(file => [
  '/' + file, readFileSync(new URL('./public/' + file, import.meta.url)),
]));
const server = createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  const route = pathname.startsWith(mount + '/') ? pathname.slice(mount.length) : pathname;
  const content = assets.get(route);
  if (!content || !['GET','HEAD'].includes(req.method)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, {
    'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin',
  });
  res.end(req.method === 'HEAD' ? undefined : content);
});
let running;
function tick() {
  running ??= deliverPending(db).catch(() => console.error('Notification delivery sweep failed')).finally(() => { running = undefined; });
}
const timer = setInterval(tick, 5000);
server.listen(3019, '0.0.0.0', tick);
for (const signal of ['SIGINT','SIGTERM']) process.once(signal, async () => {
  clearInterval(timer);
  server.close();
  await running;
  db.close();
});
