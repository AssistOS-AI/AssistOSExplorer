const bytes = key => Uint8Array.from(atob(key.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0));
const capable = () => window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

export function createNotificationClient({ root, worker = 'notification-worker.js' }) {
  root = new URL(root, location.href);
  const api = new URL('api/notifications', root);
  async function request(action, input) {
    const options = { credentials: 'same-origin', cache: 'no-store', redirect: 'error' };
    const url = new URL(api);
    url.searchParams.set('action', action);
    if (input !== undefined) Object.assign(options, {
      method: 'POST', keepalive: action === 'read', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
    });
    const response = await fetch(url, options);
    if (!response.ok) throw new Error('Notifications are unavailable.');
    return response.json();
  }
  async function currentDevice() {
    if (!capable()) return null;
    const registration = await navigator.serviceWorker.getRegistration(root.href);
    return registration?.scope === root.href ? registration.pushManager.getSubscription() : null;
  }
  async function deviceStatus() {
    const subscription = await currentDevice();
    if (!subscription) return false;
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(subscription.endpoint));
    const fingerprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    return (await request('device-status', { fingerprint })).subscribed;
  }
  async function enable() {
    if (!capable()) throw new Error('Browser notifications are unavailable.');
    const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
    if (permission !== 'granted') throw new Error('Browser permission is required.');
    const { publicKey } = await request('key');
    const registration = await navigator.serviceWorker.register(new URL(worker, root), { scope: root.href });
    if (!registration.active) await navigator.serviceWorker.ready;
    const key = bytes(publicKey);
    let subscription = await registration.pushManager.getSubscription();
    if (subscription && String(new Uint8Array(subscription.options.applicationServerKey)) !== String(key)) {
      await subscription.unsubscribe();
      subscription = null;
    }
    subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    await request('subscribe', subscription.toJSON());
  }
  async function disable() {
    const subscription = await currentDevice();
    if (!subscription) return;
    await request('unsubscribe', { endpoint: subscription.endpoint });
    await subscription.unsubscribe();
  }
  return {
    list: () => request('list'), summary: () => request('summary'),
    read: id => request('read', id ? { id } : {}),
    readTarget: href => request('read-target', { href }),
    canPush: capable, deviceStatus, enable, disable,
    localLink(href) {
      const url = new URL(href, root);
      return url.origin === root.origin && url.pathname.startsWith(root.pathname) ? url.href : null;
    },
  };
}
