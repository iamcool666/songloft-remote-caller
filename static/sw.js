self.addEventListener('push', event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; }
  catch (_) { data = { body: event.data ? event.data.text() : '收到一条新消息' }; }
  const title = data.title || '远程呼唤';
  const options = {
    body: data.body || '小爱音箱发来一条消息',
    tag: data.tag || 'remote-caller',
    renotify: true,
    icon: 'icon.png',
    badge: 'icon.png',
    data: { url: data.url || '../' }
  };
  event.waitUntil((async () => {
    try {
      const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windows) client.postMessage({ type: 'remote-caller-push-received' });
      await self.registration.showNotification(title, options);
    } catch (error) {
      console.error('[remote-caller] showNotification failed:', error);
      const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windows) {
        client.postMessage({
          type: 'remote-caller-push-error',
          message: String(error && error.message ? error.message : error)
        });
      }
      throw error;
    }
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '../', self.registration.scope).href;
  event.waitUntil((async () => {
    const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if (client.url.startsWith(new URL('../', self.registration.scope).href) && 'focus' in client) {
        await client.focus();
        if ('navigate' in client) await client.navigate(target);
        return;
      }
    }
    await clients.openWindow(target);
  })());
});
