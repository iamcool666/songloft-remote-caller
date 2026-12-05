const PUSH_DIAGNOSTICS_DB = 'remote-caller-push-diagnostics';
const PUSH_DIAGNOSTICS_STORE = 'events';
const PUSH_BADGE_STORE = 'badge-state';

function openDiagnosticsDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(PUSH_DIAGNOSTICS_DB, 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(PUSH_DIAGNOSTICS_STORE)) {
        db.createObjectStore(PUSH_DIAGNOSTICS_STORE, { keyPath: 'id', autoIncrement: true });
      }
      if (!db.objectStoreNames.contains(PUSH_BADGE_STORE)) {
        db.createObjectStore(PUSH_BADGE_STORE, { keyPath: 'key' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB open failed'));
  });
}

async function updateUnreadBadgeCount(increment = 0) {
  const db = await openDiagnosticsDb();
  const count = await new Promise((resolve, reject) => {
    const tx = db.transaction(PUSH_BADGE_STORE, 'readwrite');
    const store = tx.objectStore(PUSH_BADGE_STORE);
    const request = store.get('unread');
    let nextCount = 0;
    request.onsuccess = () => {
      const current = Math.max(0, Number(request.result?.count) || 0);
      nextCount = Math.max(0, current + increment);
      store.put({ key: 'unread', count: nextCount });
    };
    request.onerror = () => reject(request.error || new Error('Unread badge read failed'));
    tx.oncomplete = () => resolve(nextCount);
    tx.onerror = () => reject(tx.error || new Error('Unread badge update failed'));
    tx.onabort = () => reject(tx.error || new Error('Unread badge update aborted'));
  });
  db.close();
  return count;
}

async function applyUnreadBadge(count) {
  if (!self.navigator || typeof self.navigator.setAppBadge !== 'function') return false;
  try {
    if (count > 0) await self.navigator.setAppBadge(count);
    else await self.navigator.clearAppBadge();
    return true;
  } catch (error) {
    console.warn('[remote-caller] cannot update app badge:', error);
    return false;
  }
}

async function incrementUnreadBadge() {
  const count = await updateUnreadBadgeCount(1);
  await applyUnreadBadge(count);
  return count;
}

async function clearUnreadBadge() {
  await updateUnreadBadgeCount(-Number.MAX_SAFE_INTEGER);
  await applyUnreadBadge(0);
}

async function recordPushDiagnostic(stage, detail = '') {
  const record = { time: new Date().toISOString(), stage, detail: String(detail || '') };
  try {
    const db = await openDiagnosticsDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(PUSH_DIAGNOSTICS_STORE, 'readwrite');
      const store = tx.objectStore(PUSH_DIAGNOSTICS_STORE);
      store.add(record);
      const cursor = store.openCursor(null, 'prev');
      let count = 0;
      cursor.onsuccess = () => {
        const item = cursor.result;
        if (item) {
          count++;
          if (count > 30) item.delete();
          item.continue();
        }
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error('IndexedDB write failed'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB write aborted'));
    });
    db.close();
  } catch (error) {
    console.error('[remote-caller] cannot persist push diagnostic:', error);
  }
  const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of windows) {
    client.postMessage({ type: 'remote-caller-push-diagnostic', record });
  }
}

async function readPushDiagnostics() {
  const db = await openDiagnosticsDb();
  const records = await new Promise((resolve, reject) => {
    const tx = db.transaction(PUSH_DIAGNOSTICS_STORE, 'readonly');
    const request = tx.objectStore(PUSH_DIAGNOSTICS_STORE).getAll();
    request.onsuccess = () => resolve((request.result || []).slice(-30).reverse());
    request.onerror = () => reject(request.error || new Error('IndexedDB read failed'));
  });
  db.close();
  return records;
}

self.addEventListener('message', event => {
  if (event.data?.type === 'remote-caller-clear-unread-badge') {
    event.waitUntil(clearUnreadBadge().catch(error =>
      console.error('[remote-caller] cannot clear unread badge:', error)
    ));
    return;
  }
  if (event.data?.type !== 'remote-caller-get-push-diagnostics') return;
  const port = event.ports?.[0];
  if (!port) return;
  event.waitUntil((async () => {
    try {
      port.postMessage({ success: true, records: await readPushDiagnostics() });
    } catch (error) {
      port.postMessage({ success: false, error: String(error?.message || error) });
    }
  })());
});

self.addEventListener('push', event => {
  // Parse synchronously, then request the user-visible notification before
  // doing any IndexedDB or other asynchronous diagnostic work.
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (_) {
    let fallbackBody = '收到一条新消息';
    try { fallbackBody = event.data ? event.data.text() : fallbackBody; } catch (_) {}
    data = { body: fallbackBody };
  }

  const title = data.title || '远程呼唤';
  const options = {
    body: data.body || '小爱音箱发来一条消息',
    tag: data.tag || 'remote-caller',
    renotify: true,
    icon: 'icon.png',
    badge: 'icon.png',
    data: { url: data.url || '../' }
  };

  let notificationPromise;
  try {
    notificationPromise = self.registration.showNotification(title, options);
  } catch (error) {
    notificationPromise = Promise.reject(error);
  }

  event.waitUntil((async () => {
    // Diagnostics are best-effort and must never delay or prevent notification display.
    const diagnostic = (stage, detail = '') =>
      recordPushDiagnostic(stage, detail).catch(error =>
        console.error('[remote-caller] push diagnostic failed:', error)
      );

    await diagnostic('收到 Push 事件', '浏览器已唤醒 Service Worker');
    await diagnostic('准备显示通知', '已立即调用 showNotification()');

    try {
      await notificationPromise;
      let visibleCount = null;
      try {
        const notifications = await self.registration.getNotifications({ tag: options.tag });
        visibleCount = notifications.length;
      } catch (error) {
        await diagnostic('通知列表检查失败', error?.message || error);
      }
      await diagnostic('showNotification 已成功', 'Promise 已完成；当前同 tag 通知数：' +
        (visibleCount === null ? '无法读取' : visibleCount));
      const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });
      const appIsVisible = windows.some(client => client.visibilityState === 'visible');
      if (appIsVisible) {
        await clearUnreadBadge();
      } else {
        const unreadCount = await incrementUnreadBadge();
        await diagnostic('更新桌面角标', '当前未读消息数：' + unreadCount);
      }
      for (const client of windows) {
        client.postMessage({ type: 'remote-caller-push-received', visibleCount });
      }
    } catch (error) {
      const message = String(error?.message || error);
      console.error('[remote-caller] showNotification failed:', error);
      await diagnostic('通知显示失败', message);
      try {
        const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const client of windows) {
          client.postMessage({ type: 'remote-caller-push-error', message });
        }
      } catch (clientError) {
        console.error('[remote-caller] cannot notify clients about push failure:', clientError);
      }
    }
  })());
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '../', self.registration.scope).href;
  event.waitUntil((async () => {
    await recordPushDiagnostic('用户点击通知', target);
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
