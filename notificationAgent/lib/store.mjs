import { DatabaseSync } from 'node:sqlite';
import { chmodSync } from 'node:fs';
import { randomUUID, createHash, ECDH, generateKeyPairSync } from 'node:crypto';

export function openNotificationStore(file = '/root/notifications.sqlite') {
  const db = new DatabaseSync(file);
  if (file !== ':memory:') chmodSync(file, 0o600);
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS notices (
      seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, app TEXT NOT NULL, user TEXT NOT NULL,
      event_key TEXT NOT NULL, title TEXT NOT NULL, message TEXT NOT NULL, href TEXT NOT NULL,
      created INTEGER NOT NULL, seen INTEGER, UNIQUE(app,user,event_key)
    );
    CREATE INDEX IF NOT EXISTS notices_recipient ON notices(app,user,seen,seq);
    CREATE TABLE IF NOT EXISTS devices (
      app TEXT NOT NULL, endpoint TEXT NOT NULL, user TEXT NOT NULL, fingerprint TEXT NOT NULL,
      generation TEXT NOT NULL, keys TEXT NOT NULL, contact TEXT NOT NULL, cursor INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, retry INTEGER NOT NULL DEFAULT 0, lease INTEGER NOT NULL DEFAULT 0,
      claim TEXT, PRIMARY KEY(app,endpoint)
    );
    CREATE TABLE IF NOT EXISTS app_keys (app TEXT PRIMARY KEY, data TEXT NOT NULL);
  `);
  if (!db.prepare('PRAGMA table_info(notices)').all().some(column => column.name === 'i18n')) {
    db.exec('ALTER TABLE notices ADD COLUMN i18n TEXT');
  }
  return db;
}

export function applicationKey(db, app) {
  const saved = db.prepare('SELECT data FROM app_keys WHERE app=?').get(app);
  if (saved) return JSON.parse(saved.data);
  const privateKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' });
  const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(privateKey.x, 'base64url'), Buffer.from(privateKey.y, 'base64url')]).toString('base64url');
  db.prepare('INSERT OR IGNORE INTO app_keys VALUES(?,?)').run(app, JSON.stringify({ publicKey, privateKey }));
  return JSON.parse(db.prepare('SELECT data FROM app_keys WHERE app=?').get(app).data);
}

function string(value, max) {
  if (typeof value !== 'string' || value.length > max || !value.trim() || /\u0000/u.test(value)) throw invalid();
  return value;
}
const invalid = () => Object.assign(new Error('Invalid notification request'), { statusCode: 400 });

function safeLink(value) {
  const link = string(value, 2048);
  if (link.startsWith('/') || /^[a-z][a-z\d+.-]*:/iu.test(link) || /[\\\s\u0000-\u001f]/u.test(link)) throw invalid();
  const pathname = new URL(link, 'https://local.invalid/application/').pathname;
  if (!pathname.startsWith('/application/')) throw invalid();
  return link;
}

// Provider allowlist from Bizanso. Provider redirect responses are never followed.
export function validPushEndpoint(value) {
  try {
    const url = new URL(string(value, 2048));
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash
      && (['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com'].includes(url.hostname)
        || url.hostname === 'jmt17.google.com' && url.pathname.startsWith('/fcm/send/')
        || url.hostname.endsWith('.notify.windows.com'));
  } catch { return false; }
}

function deviceKeys(keys) {
  if (!/^[\w-]{87}$/u.test(keys?.p256dh ?? '') || !/^[\w-]{22}$/u.test(keys?.auth ?? '')) throw invalid();
  const point = Buffer.from(keys.p256dh, 'base64url');
  try { if (point[0] !== 4) throw invalid(); ECDH.convertKey(point, 'prime256v1'); }
  catch { throw invalid(); }
  return JSON.stringify({ p256dh: keys.p256dh, auth: keys.auth });
}

function contactUrl(value) {
  let url;
  try { url = new URL(string(value, 2048)); } catch { throw invalid(); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw invalid();
  return url.origin;
}

export function operation(db, app, input, now = Date.now()) {
  const user = string(input.userId, 256);
  if (!user.startsWith('user:') || user.length === 5) throw invalid();
  const unread = () => db.prepare('SELECT count(*) AS n FROM notices WHERE app=? AND user=? AND seen IS NULL').get(app, user).n;
  switch (input.action) {
    case 'publish': {
      const key = string(input.key, 512), title = string(input.title, 512), message = string(input.message ?? title, 4000);
      const { i18n } = input;
      if (i18n !== undefined && (typeof i18n?.key !== 'string' || !i18n.key.trim()
          || (i18n.params !== undefined && (!i18n.params || typeof i18n.params !== 'object' || Array.isArray(i18n.params))))) throw invalid();
      db.prepare('INSERT OR IGNORE INTO notices(id,app,user,event_key,title,message,href,created,i18n) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(randomUUID(), app, user, key, title, message, safeLink(input.href), now, i18n ? JSON.stringify({key:i18n.key, params:i18n.params}) : null);
      return { id: db.prepare('SELECT id FROM notices WHERE app=? AND user=? AND event_key=?').get(app, user, key).id };
    }
    case 'list': {
      const rows = db.prepare('SELECT id,title,message,href,created,seen,i18n FROM notices WHERE app=? AND user=? AND seen IS NULL ORDER BY seq DESC LIMIT 50').all(app,user);
      return { unread: unread(), items: rows.map(({i18n, ...item}) =>
        i18n ? { ...item, i18n: JSON.parse(i18n) } : item) };
    }
    case 'summary': return { unread: unread() };
    case 'read':
      if (input.id) db.prepare('UPDATE notices SET seen=? WHERE app=? AND user=? AND id=? AND seen IS NULL').run(now,app,user,input.id);
      else db.prepare('UPDATE notices SET seen=? WHERE app=? AND user=? AND seen IS NULL').run(now,app,user);
      return { unread: unread() };
    case 'read-target': {
      const href = safeLink(input.href);
      db.prepare('UPDATE notices SET seen=? WHERE app=? AND user=? AND href=? AND seen IS NULL').run(now,app,user,href);
      return { unread: unread() };
    }
    case 'key': return { publicKey: applicationKey(db,app).publicKey };
    case 'device-status':
      return { subscribed: Boolean(db.prepare('SELECT 1 FROM devices WHERE app=? AND user=? AND fingerprint=?').get(app,user,string(input.fingerprint,64))) };
    case 'subscribe': {
      const { endpoint } = input;
      if (!validPushEndpoint(endpoint)) throw invalid();
      const keys = deviceKeys(input.keys);
      const contact = contactUrl(input.contact);
      const cursor = db.prepare('SELECT coalesce(max(seq),0) AS n FROM notices WHERE app=? AND user=?').get(app,user).n;
      const fingerprint = createHash('sha256').update(endpoint).digest('hex');
      db.prepare(`INSERT INTO devices(app,endpoint,user,fingerprint,generation,keys,contact,cursor) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(app,endpoint) DO UPDATE SET user=excluded.user,keys=excluded.keys,contact=excluded.contact,
        generation=excluded.generation,cursor=excluded.cursor,attempts=0,retry=0,lease=0,claim=NULL
        WHERE devices.user<>excluded.user OR devices.keys<>excluded.keys`)
        .run(app,endpoint,user,fingerprint,randomUUID(),keys,contact,cursor);
      return { subscribed: true };
    }
    case 'unsubscribe':
      if (!validPushEndpoint(input.endpoint)) throw invalid();
      db.prepare('DELETE FROM devices WHERE app=? AND user=? AND endpoint=?').run(app,user,input.endpoint);
      return { subscribed: false };
    default: throw invalid();
  }
}
