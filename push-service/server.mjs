import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import webpush from 'web-push';

const host = process.env.PUSH_HOST || '0.0.0.0';
const port = Number(process.env.PUSH_PORT || 58092);
const dataDir = process.env.PUSH_DATA_DIR || '/data';
const vapidFile = path.join(dataDir, 'vapid.json');
const subscriptionsFile = path.join(dataDir, 'subscriptions.json');
await fs.mkdir(dataDir, { recursive: true });

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}
async function writeJson(file, value) {
  const temp = file + '.tmp';
  await fs.writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
  await fs.rename(temp, file);
}
let vapid = await readJson(vapidFile, null);
if (!vapid || !vapid.publicKey || !vapid.privateKey) {
  vapid = webpush.generateVAPIDKeys();
  await writeJson(vapidFile, vapid);
  console.log('[push] generated persistent VAPID key pair');
}
webpush.setVapidDetails('mailto:admin@localhost', vapid.publicKey, vapid.privateKey);
let subscriptions = await readJson(subscriptionsFile, []);
if (!Array.isArray(subscriptions)) subscriptions = [];

function send(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) throw new Error('request body too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}
let writeChain = Promise.resolve();
function saveSubscriptions() {
  writeChain = writeChain.then(() => writeJson(subscriptionsFile, subscriptions));
  return writeChain;
}
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true, subscriptions: subscriptions.length });
    if (req.method === 'GET' && url.pathname === '/vapid-public-key') return send(res, 200, { publicKey: vapid.publicKey });
    if (req.method === 'POST' && url.pathname === '/subscribe') {
      const sub = await readBody(req);
      if (!sub.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) return send(res, 400, { error: 'invalid subscription' });
      subscriptions = subscriptions.filter(item => item.endpoint !== sub.endpoint);
      subscriptions.push(sub);
      await saveSubscriptions();
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/unsubscribe') {
      const body = await readBody(req);
      subscriptions = subscriptions.filter(item => item.endpoint !== body.endpoint);
      await saveSubscriptions();
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/notify') {
      const body = await readBody(req);
      if (!body.body) return send(res, 400, { error: 'notification body required' });
      const payload = JSON.stringify({
        title: String(body.title || '小爱音箱消息'),
        body: String(body.body).slice(0, 500),
        tag: String(body.tag || 'remote-caller'),
        url: String(body.url || '/api/v1/jsplugin/remote-caller/')
      });
      const stale = new Set();
      const results = await Promise.allSettled(subscriptions.map(async sub => {
        try {
          await webpush.sendNotification(sub, payload, { TTL: 60 * 60, urgency: 'high' });
        } catch (error) {
          if (error.statusCode === 404 || error.statusCode === 410) stale.add(sub.endpoint);
          throw error;
        }
      }));
      if (stale.size) {
        subscriptions = subscriptions.filter(item => !stale.has(item.endpoint));
        await saveSubscriptions();
      }
      const sent = results.filter(item => item.status === 'fulfilled').length;
      console.log('[push] notification delivered=' + sent + ' failed=' + (results.length - sent));
      return send(res, 200, { ok: true, sent, failed: results.length - sent });
    }
    return send(res, 404, { error: 'not found' });
  } catch (error) {
    console.error('[push] request failed:', error);
    return send(res, 500, { error: error.message || String(error) });
  }
});
server.listen(port, host, () => console.log('[push] listening on ' + host + ':' + port));
