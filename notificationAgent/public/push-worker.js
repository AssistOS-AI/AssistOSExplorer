/* One installation per application service worker, using its own scope. */
self.installNotificationWorker = ({ title, text, destination, icon }) => {
  const base = self.registration.scope;
  self.addEventListener('push', event => {
    event.waitUntil(self.registration.showNotification(title, {
      body: text, icon: new URL(icon, base).href, tag: base,
    }));
  });
  self.addEventListener('notificationclick', event => {
    event.notification.close();
    event.waitUntil((async () => {
      const target = new URL(destination, base).href;
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const current = windows.find(client => client.url.startsWith(base));
      if (current) { await current.navigate(target); await current.focus(); }
      else await self.clients.openWindow(target);
    })());
  });
};
