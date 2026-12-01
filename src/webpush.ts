import { p256 } from '@noble/curves/p256';
import { gcm } from '@noble/ciphers/aes';
import { hkdf } from '@noble/hashes/hkdf';
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';

const VAPID_KEY = 'remote_caller_vapid_v1';
const SUBSCRIPTIONS_KEY = 'remote_caller_push_subscriptions_v1';

type PushSubscription = {
  endpoint: string;
  expirationTime?: number | null;
  keys: { p256dh: string; auth: string };
};

function b64url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/=/g, '').replace(/\\+/g, '-').replace(/\\//g, '_');
}
function unb64url(value: string): Uint8Array {
  const s = value.replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(s + '='.repeat((4 - s.length % 4) % 4));
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}
function utf8(s: string): Uint8Array { return new TextEncoder().encode(s); }
function uint32be(n: number): Uint8Array {
  return new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
}
function jsonPart(value: unknown): string {
  return b64url(utf8(JSON.stringify(value)));
}

async function getVapidKeys(): Promise<{ publicKey: string; privateKey: string }> {
  const saved: any = await songloft.persistentStorage.get(VAPID_KEY);
  if (saved?.publicKey && saved?.privateKey) return saved;
  let privateBytes: Uint8Array;
  do {
    const hex = songloft.crypto.randomBytes(32).toString('hex');
    privateBytes = Uint8Array.from(hex.match(/.{2}/g) || [], x => parseInt(x, 16));
  } while (!p256.utils.isValidPrivateKey(privateBytes));
  const publicBytes = p256.getPublicKey(privateBytes, false);
  const keys = { publicKey: b64url(publicBytes), privateKey: b64url(privateBytes) };
  await songloft.persistentStorage.set(VAPID_KEY, keys);
  return keys;
}

export async function getVapidPublicKey(): Promise<string> {
  return (await getVapidKeys()).publicKey;
}

async function vapidAuthorization(endpoint: string, keys: { publicKey: string; privateKey: string }): Promise<string> {
  const audience = new URL(endpoint).origin;
  const header = jsonPart({ typ: 'JWT', alg: 'ES256' });
  const payload = jsonPart({ aud: audience, exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60, sub: 'mailto:remote-caller@localhost' });
  const unsigned = header + '.' + payload;
  const digest = sha256(utf8(unsigned));
  const signature = p256.sign(digest, unb64url(keys.privateKey)).toCompactRawBytes();
  return 'vapid t=' + unsigned + '.' + b64url(signature) + ', k=' + keys.publicKey;
}

async function encryptPayload(subscription: PushSubscription, payload: Uint8Array): Promise<Uint8Array> {
  const userPublic = unb64url(subscription.keys.p256dh);
  const authSecret = unb64url(subscription.keys.auth);
  if (userPublic.length !== 65 || authSecret.length !== 16) throw new Error('invalid subscription key material');

  const keys = await getVapidKeys();
  const serverPrivate = unb64url(keys.privateKey);
  const serverPublic = unb64url(keys.publicKey);
  const sharedSecret = p256.getSharedSecret(serverPrivate, userPublic, false).slice(1);
  const keyInfo = concat(utf8('WebPush: info\\0'), userPublic, serverPublic);
  const ikm = hkdf(sha256, sharedSecret, authSecret, keyInfo, 32);
  const saltHex = songloft.crypto.randomBytes(16).toString('hex');
  const salt = Uint8Array.from(saltHex.match(/.{2}/g) || [], x => parseInt(x, 16));
  const prk = hmac(sha256, salt, ikm);
  const cek = hkdf(sha256, prk, new Uint8Array(0), utf8('Content-Encoding: aes128gcm\\0'), 16);
  const nonce = hkdf(sha256, prk, new Uint8Array(0), utf8('Content-Encoding: nonce\\0'), 12);
  const plaintext = concat(payload, new Uint8Array([2]));
  const ciphertext = gcm(cek, nonce).encrypt(plaintext);
  // RFC 8188 aes128gcm record header: salt || rs(4096) || idlen || keyid || ciphertext+tag
  return concat(salt, uint32be(4096), new Uint8Array([serverPublic.length]), serverPublic, ciphertext);
}

export async function savePushSubscription(subscription: PushSubscription): Promise<void> {
  if (!subscription?.endpoint || !subscription.keys?.p256dh || !subscription.keys?.auth) {
    throw new Error('invalid push subscription');
  }
  const current: PushSubscription[] = (await songloft.persistentStorage.get(SUBSCRIPTIONS_KEY) as any) || [];
  const next = current.filter(item => item.endpoint !== subscription.endpoint);
  next.push(subscription);
  await songloft.persistentStorage.set(SUBSCRIPTIONS_KEY, next.slice(-100));
}

export async function removePushSubscription(endpoint: string): Promise<void> {
  const current: PushSubscription[] = (await songloft.persistentStorage.get(SUBSCRIPTIONS_KEY) as any) || [];
  await songloft.persistentStorage.set(SUBSCRIPTIONS_KEY, current.filter(item => item.endpoint !== endpoint));
}

export async function sendPushNotification(data: { title: string; body: string; tag: string; url: string }): Promise<void> {
  const subscriptions: PushSubscription[] = (await songloft.persistentStorage.get(SUBSCRIPTIONS_KEY) as any) || [];
  if (!subscriptions.length) return;
  const vapid = await getVapidKeys();
  const payload = utf8(JSON.stringify(data));
  const stale: string[] = [];
  for (const subscription of subscriptions) {
    try {
      const body = await encryptPayload(subscription, payload);
      const response = await fetch(subscription.endpoint, {
        method: 'POST',
        headers: {
          'Authorization': await vapidAuthorization(subscription.endpoint, vapid),
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          'TTL': '3600',
          'Urgency': 'high'
        },
        body
      });
      if (response.status === 404 || response.status === 410) stale.push(subscription.endpoint);
      else if (!response.ok) songloft.log.warn('[push] provider returned HTTP ' + response.status);
    } catch (error) {
      songloft.log.warn('[push] delivery failed: ' + String(error));
    }
  }
  if (stale.length) {
    const remaining = subscriptions.filter(item => !stale.includes(item.endpoint));
    await songloft.persistentStorage.set(SUBSCRIPTIONS_KEY, remaining);
  }
}
