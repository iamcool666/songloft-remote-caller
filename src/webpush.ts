import { p256 } from '@noble/curves/p256';
import { gcm } from '@noble/ciphers/aes';
import { hkdf, expand } from '@noble/hashes/hkdf';
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';

const VAPID_KEY = 'remote_caller_vapid_v1';
const SUBSCRIPTIONS_KEY = 'remote_caller_push_subscriptions_v1';

type PushSubscription = { endpoint: string; expirationTime?: number | null; keys: { p256dh: string; auth: string } };

function b64url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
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
function uint32be(n: number): Uint8Array { return new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]); }
function jsonPart(value: unknown): string { return b64url(utf8(JSON.stringify(value))); }

async function getVapidKeys(): Promise<{ publicKey: string; privateKey: string }> {
  const saved: any = await songloft.persistentStorage.get(VAPID_KEY);
  if (saved?.publicKey && saved?.privateKey) return saved;
  let privateBytes: Uint8Array;
  do {
    const hex = crypto.randomBytes(32).toString('hex');
    privateBytes = Uint8Array.from(hex.match(/.{2}/g) || [], x => parseInt(x, 16));
  } while (!p256.utils.isValidPrivateKey(privateBytes));
  const publicBytes = p256.getPublicKey(privateBytes, false);
  const keys = { publicKey: b64url(publicBytes), privateKey: b64url(privateBytes) };
  await songloft.persistentStorage.set(VAPID_KEY, keys);
  return keys;
}

export async function getVapidPublicKey(): Promise<string> { return (await getVapidKeys()).publicKey; }

async function vapidAuthorization(endpoint: string, keys: { publicKey: string; privateKey: string }): Promise<string> {
  const audience = new URL(endpoint).origin;
  // RFC 8292 application-server contact URI. Use the public project URL,
  // not a placeholder localhost address.
  const unsigned = jsonPart({ typ: 'JWT', alg: 'ES256' }) + '.' + jsonPart({
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
    sub: 'https://github.com/iamcool666/songloft-remote-caller'
  });

  // @noble/curves 1.x signs a precomputed message hash by default.
  // Keep the prehash behavior explicit so a future dependency upgrade cannot
  // silently change the VAPID JWT signature semantics.
  const digest = sha256(utf8(unsigned));
  const privateKey = unb64url(keys.privateKey);
  const publicKey = unb64url(keys.publicKey);
  const derivedPublicKey = p256.getPublicKey(privateKey, false);
  if (derivedPublicKey.length !== publicKey.length ||
      !derivedPublicKey.every((byte, index) => byte === publicKey[index])) {
    throw new Error('VAPID public/private key pair mismatch');
  }

  const signature = p256.sign(digest, privateKey, { prehash: false }).toCompactRawBytes();
  if (signature.length !== 64 || !p256.verify(signature, digest, publicKey, { prehash: false, lowS: false })) {
    throw new Error('VAPID JWT signature self-check failed');
  }
  return 'vapid t=' + unsigned + '.' + b64url(signature) + ', k=' + keys.publicKey;
}

function randomPrivateKey(): Uint8Array {
  let privateKey: Uint8Array;
  do {
    const hex = crypto.randomBytes(32).toString('hex');
    privateKey = Uint8Array.from(hex.match(/.{2}/g) || [], x => parseInt(x, 16));
  } while (!p256.utils.isValidPrivateKey(privateKey));
  return privateKey;
}

async function runCryptoSelfTest(): Promise<Record<string, unknown>> {
  let stage = '初始化随机密钥';
  try {
    const senderPrivate = randomPrivateKey();
    const receiverPrivate = randomPrivateKey();
    stage = 'ECDH 公钥生成';
    const senderPublic = Uint8Array.from(p256.getPublicKey(senderPrivate, false));
    const receiverPublic = Uint8Array.from(p256.getPublicKey(receiverPrivate, false));
    stage = 'ECDH 共享密钥计算';
    const senderSecret = Uint8Array.from(p256.getSharedSecret(senderPrivate, receiverPublic, true)).slice(1);
    const receiverSecret = Uint8Array.from(p256.getSharedSecret(receiverPrivate, senderPublic, true)).slice(1);
    if (senderSecret.length !== 32 || receiverSecret.length !== 32 ||
        !senderSecret.every((byte, index) => byte === receiverSecret[index])) {
      throw new Error('ECDH self-test failed');
    }
    stage = 'HKDF 密钥派生';
    const authSecret = Uint8Array.from(crypto.randomBytes(16));
    const info = concat(utf8('WebPush: info\\0'), receiverPublic, senderPublic);
    const ikm = Uint8Array.from(hkdf(sha256, senderSecret, authSecret, info, 32));
    stage = 'AES-GCM 密钥扩展';
    const salt = Uint8Array.from(crypto.randomBytes(16));
    const prk = Uint8Array.from(hmac(sha256, salt, ikm));
    const cek = Uint8Array.from(expand(sha256, prk, utf8('Content-Encoding: aes128gcm\\0'), 16));
    const nonce = Uint8Array.from(expand(sha256, prk, utf8('Content-Encoding: nonce\\0'), 12));
    stage = 'AES-128-GCM 加解密';
    const sample = utf8('remote-caller-webpush-crypto-self-test');
    const encrypted = Uint8Array.from(gcm(cek, nonce).encrypt(concat(sample, new Uint8Array([2]))));
    const decrypted = Uint8Array.from(gcm(cek, nonce).decrypt(encrypted));
    if (decrypted.length !== sample.length + 1 ||
        !sample.every((byte, index) => byte === decrypted[index]) ||
        decrypted[decrypted.length - 1] !== 2) {
      throw new Error('AES-128-GCM round-trip self-test failed');
    }
    return {
      passed: true,
      ecdh: 'passed',
      sharedSecretBytes: senderSecret.length,
      ecdhSidesMatch: true,
      hkdfOutputBytes: ikm.length,
      aesKeyBytes: cek.length,
      nonceBytes: nonce.length,
      aes128gcmRoundTrip: true
    };
  } catch (error) {
    throw new Error('加密自检失败 [' + stage + ']: ' + String((error as any)?.message || error));
  }
}

async function encryptPayload(subscription: PushSubscription, payload: Uint8Array): Promise<Uint8Array> {
  const userPublic = unb64url(subscription.keys.p256dh);
  const authSecret = unb64url(subscription.keys.auth);
  if (userPublic.length !== 65 || authSecret.length !== 16) throw new Error('invalid subscription key material');
  // RFC 8291 requires a fresh application-server ECDH key pair for every
  // message. VAPID keys authenticate the HTTP request; they are not the
  // per-message ECDH key pair.
  let senderPrivate: Uint8Array;
  do {
    const hex = crypto.randomBytes(32).toString('hex');
    senderPrivate = Uint8Array.from(hex.match(/.{2}/g) || [], x => parseInt(x, 16));
  } while (!p256.utils.isValidPrivateKey(senderPrivate));
  const senderPublic = p256.getPublicKey(senderPrivate, false);
  // ECDH returns the compressed point (02/03 || X); RFC 8291 uses X only.
  const sharedSecret = p256.getSharedSecret(senderPrivate, userPublic, true).slice(1);
  if (sharedSecret.length !== 32) {
    throw new Error('unexpected ECDH shared secret length: ' + sharedSecret.length);
  }
  const ikm = hkdf(sha256, sharedSecret, authSecret, concat(utf8('WebPush: info\0'), userPublic, senderPublic), 32);
  const saltHex = crypto.randomBytes(16).toString('hex');
  const salt = Uint8Array.from(saltHex.match(/.{2}/g) || [], x => parseInt(x, 16));
  const prk = hmac(sha256, salt, ikm);
  const cek = expand(sha256, prk, utf8('Content-Encoding: aes128gcm\0'), 16);
  const nonce = expand(sha256, prk, utf8('Content-Encoding: nonce\0'), 12);
  const ciphertext = gcm(cek, nonce).encrypt(concat(payload, new Uint8Array([2])));
  return concat(salt, uint32be(4096), new Uint8Array([senderPublic.length]), senderPublic, ciphertext);
}

export async function savePushSubscription(subscription: PushSubscription): Promise<void> {
  if (!subscription?.endpoint || !subscription.keys?.p256dh || !subscription.keys?.auth) throw new Error('invalid push subscription');
  const current: PushSubscription[] = (await songloft.persistentStorage.get(SUBSCRIPTIONS_KEY) as any) || [];
  const next = current.filter(item => item.endpoint !== subscription.endpoint);
  next.push(subscription);
  await songloft.persistentStorage.set(SUBSCRIPTIONS_KEY, next.slice(-100));
}
export async function removePushSubscription(endpoint: string): Promise<void> {
  const current: PushSubscription[] = (await songloft.persistentStorage.get(SUBSCRIPTIONS_KEY) as any) || [];
  await songloft.persistentStorage.set(SUBSCRIPTIONS_KEY, current.filter(item => item.endpoint !== endpoint));
}
export type PushDeliveryResult = {
  subscriptions: number;
  accepted: number;
  failed: number;
  staleRemoved: number;
  details: string[];
  cryptoSelfTest?: Record<string, unknown>;
  deliveries: Array<Record<string, unknown>>;
};

export async function getPushSubscriptionCount(): Promise<number> {
  const subscriptions: PushSubscription[] = (await songloft.persistentStorage.get(SUBSCRIPTIONS_KEY) as any) || [];
  return subscriptions.length;
}

export async function sendPushNotification(
  data: { title: string; body: string; tag: string; url: string },
  targetEndpoint?: string
): Promise<PushDeliveryResult> {
  const allSubscriptions: PushSubscription[] = (await songloft.persistentStorage.get(SUBSCRIPTIONS_KEY) as any) || [];
  const subscriptions = targetEndpoint
    ? allSubscriptions.filter(item => item.endpoint === targetEndpoint)
    : allSubscriptions;
  const result: PushDeliveryResult = { subscriptions: subscriptions.length, accepted: 0, failed: 0, staleRemoved: 0, details: [], deliveries: [] };
  if (targetEndpoint && subscriptions.length === 0) {
    result.failed = 1;
    result.details.push('当前设备的订阅未在服务器找到，请重新开启消息通知');
    return result;
  }
  if (!subscriptions.length) return result;
  // Run a real local cryptographic round-trip before attempting delivery.
  // This validates the primitives and key derivation independently of APNs.
  result.cryptoSelfTest = await runCryptoSelfTest();
  const vapid = await getVapidKeys();
  const payload = utf8(JSON.stringify(data));
  const stale: string[] = [];
  for (const subscription of subscriptions) {
    const endpointId = b64url(sha256(utf8(subscription.endpoint))).slice(0, 10);
    try {
      const body = await encryptPayload(subscription, payload);
      const requestStartedAt = Date.now();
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
      const responseTimeMs = Date.now() - requestStartedAt;
      const delivery: Record<string, unknown> = {
        device: endpointId,
        status: response.status,
        acceptedByProvider: response.ok,
        responseTimeMs,
        encryptedBodyBytes: body.byteLength,
        contentEncoding: 'aes128gcm',
        apnsId: response.headers.get('apns-id') || undefined,
        date: response.headers.get('date') || undefined,
        retryAfter: response.headers.get('retry-after') || undefined,
        location: response.headers.get('location') || undefined
      };
      result.deliveries.push(delivery);
      if (response.ok) {
        result.accepted++;
        result.details.push('设备 ' + endpointId + '：HTTP ' + response.status + '（服务商已接受，' + responseTimeMs + ' ms）');
      } else {
        const responseText = (await response.text()).slice(0, 240);
        delivery.responseBody = responseText || undefined;
        result.failed++;
        result.details.push('设备 ' + endpointId + '：HTTP ' + response.status + '（' + responseTimeMs + ' ms）' + (responseText ? ': ' + responseText : ''));
        songloft.log.warn('[push] provider returned HTTP ' + response.status + (responseText ? ': ' + responseText : ''));
        if (response.status === 404 || response.status === 410) stale.push(subscription.endpoint);
      }
    } catch (error) {
      result.failed++;
      const message = String(error);
      result.details.push('设备 ' + endpointId + '：' + message.slice(0, 220));
      songloft.log.warn('[push] delivery failed: ' + message);
    }
  }
  if (stale.length) {
    await songloft.persistentStorage.set(SUBSCRIPTIONS_KEY, allSubscriptions.filter(item => !stale.includes(item.endpoint)));
    result.staleRemoved = stale.length;
  }
  return result;
}
