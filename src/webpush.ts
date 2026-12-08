import { p256 } from '@noble/curves/p256';
import { gcm } from '@noble/ciphers/aes';
import { hkdf } from '@noble/hashes/hkdf';
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';

const VAPID_KEY = 'remote_caller_vapid_v1';
const SUBSCRIPTIONS_KEY = 'remote_caller_push_subscriptions_v1';

export type PushSubscriptionMeta = {
  clientId?: string;
  deviceName?: string;
  osInfo?: string;
  disabled?: boolean;
  createdAt?: number;
  updatedAt?: number;
  lastPushAt?: number;
  lastPushStatus?: string;
};

export type PushSubscription = {
  endpoint: string;
  expirationTime?: number | null;
  keys: { p256dh: string; auth: string };
  meta?: PushSubscriptionMeta;
};

export type PushDeviceInfo = {
  id: string;
  clientId: string;
  deviceName: string;
  osInfo: string;
  provider: string;
  disabled: boolean;
  createdAt: number | null;
  updatedAt: number | null;
  lastPushAt: number | null;
  lastPushStatus: string;
};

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
function hkdfExpandSha256(prk: Uint8Array, info: Uint8Array, length: number): Uint8Array {
  if (!Number.isInteger(length) || length < 0 || length > 32) {
    throw new Error('HKDF-SHA256 output length must be between 0 and 32 bytes');
  }
  return Uint8Array.from(hmac(sha256, prk, concat(info, new Uint8Array([1]))).slice(0, length));
}
function uint32be(n: number): Uint8Array { return new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]); }
function jsonPart(value: unknown): string { return b64url(utf8(JSON.stringify(value))); }

function getEndpointId(endpoint: string): string {
  return b64url(sha256(utf8(endpoint))).slice(0, 10);
}

function detectPushProvider(endpoint: string): string {
  try {
    const host = new URL(endpoint).hostname.toLowerCase();
    if (host.includes('apple.com')) return 'Apple Push';
    if (host.includes('fcm.googleapis.com') || host.includes('googleapis.com')) return 'Google FCM';
    if (host.includes('mozilla.com')) return 'Mozilla Push';
    if (host.includes('windows.com')) return 'Windows Push';
    return host;
  } catch {
    return 'Web Push';
  }
}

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

const vapidAuthorizationCache = new Map<string, { authorization: string; createdAt: number }>();
const VAPID_JWT_CACHE_MS = 60 * 60 * 1000;

async function vapidAuthorization(endpoint: string, keys: { publicKey: string; privateKey: string }): Promise<string> {
  const audience = new URL(endpoint).origin;
  const cacheKey = audience + '|' + keys.publicKey;
  const now = Date.now();
  const cached = vapidAuthorizationCache.get(cacheKey);
  if (cached && now - cached.createdAt < VAPID_JWT_CACHE_MS) {
    return cached.authorization;
  }

  const unsigned = jsonPart({ typ: 'JWT', alg: 'ES256' }) + '.' + jsonPart({
    aud: audience,
    exp: Math.floor(now / 1000) + 12 * 60 * 60,
    sub: 'https://github.com/iamcool666/songloft-remote-caller'
  });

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
  const authorization = 'vapid t=' + unsigned + '.' + b64url(signature) + ', k=' + keys.publicKey;
  vapidAuthorizationCache.set(cacheKey, { authorization, createdAt: now });
  return authorization;
}

function randomPrivateKey(): Uint8Array {
  let privateKey: Uint8Array;
  do {
    const hex = crypto.randomBytes(32).toString('hex');
    privateKey = Uint8Array.from(hex.match(/.{2}/g) || [], x => parseInt(x, 16));
  } while (!p256.utils.isValidPrivateKey(privateKey));
  return privateKey;
}

function runRfc8291AppendixATest(): Record<string, unknown> {
  let stage = 'RFC 8291 测试向量初始化';
  try {
    const senderPrivate = unb64url('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw');
    const receiverPrivate = unb64url('q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94');
    const authSecret = unb64url('BTBZMqHH6r4Tts7J_aSIgg');
    const salt = unb64url('DGv6ra1nlYgDCS1FRnbzlw');
    const expectedSenderPublic = unb64url(
      'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIg' +
      'Dll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8'
    );
    const expectedReceiverPublic = unb64url(
      'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcx' +
      'aOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4'
    );
    const expected = (label: string, actual: Uint8Array, encoded: string) => {
      const actualEncoded = b64url(actual);
      if (actualEncoded !== encoded) {
        throw new Error(label + ' 与 RFC 8291 附录 A 不一致（实际=' + actualEncoded + '，长度=' + actual.length + '，预期=' + encoded + '）');
      }
    };

    stage = '发送端和接收端公钥';
    const senderPublic = Uint8Array.from(p256.getPublicKey(senderPrivate, false));
    const receiverPublic = Uint8Array.from(p256.getPublicKey(receiverPrivate, false));
    expected('发送端公钥', senderPublic, b64url(expectedSenderPublic));
    expected('接收端公钥', receiverPublic, b64url(expectedReceiverPublic));

    stage = 'ECDH 共享密钥';
    const sharedSecret = Uint8Array.from(
      p256.getSharedSecret(senderPrivate, receiverPublic, true)
    ).slice(1);
    expected('ECDH 共享密钥', sharedSecret, 'kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs');

    stage = 'PRK_key 认证密钥混合';
    const prkKey = Uint8Array.from(hmac(sha256, authSecret, sharedSecret));
    expected('PRK_key', prkKey, 'Snr3JMxaHVDXHWJn5wdC52WjpCtd2EIEGBykDcZW32k');
    stage = 'IKM HKDF-Expand';
    const keyInfo = concat(utf8('WebPush: info'), new Uint8Array([0]), receiverPublic, senderPublic);
    if (keyInfo.length !== 144) throw new Error('RFC 8291 key_info 长度错误：' + keyInfo.length + '（预期 144，必须包含 0x00 分隔字节）');
    const ikm = hkdfExpandSha256(prkKey, keyInfo, 32);
    expected('IKM', ikm, 'S4lYMb_L0FxCeq0WhDx813KgSYqU26kOyzWUdsXYyrg');

    stage = '内容加密密钥和 Nonce';
    const prk = Uint8Array.from(hmac(sha256, salt, ikm));
    expected('PRK', prk, '09_eUZGrsvxChDCGRCdkLiDXrReGOEVeSCdCcPBSJSc');
    const cek = hkdfExpandSha256(prk, concat(utf8('Content-Encoding: aes128gcm'), new Uint8Array([0])), 16);
    expected('CEK', cek, 'oIhVW04MRdy2XN9CiKLxTg');
    const nonce = hkdfExpandSha256(prk, concat(utf8('Content-Encoding: nonce'), new Uint8Array([0])), 12);
    expected('Nonce', nonce, '4h_95klXJ5E_qnoN');

    stage = 'AES-128-GCM 密文与最终报文';
    const plaintext = utf8('When I grow up, I want to be a watermelon');
    const ciphertext = Uint8Array.from(
      gcm(cek, nonce).encrypt(concat(plaintext, new Uint8Array([2])))
    );
    expected(
      'AES-GCM 密文',
      ciphertext,
      '8pfeW0KbunFT06SuDKoJH9Ql87S1QUrd' +
      'irN6GcG7sFz1y1sqLgVi1VhjVkHsUoEs' +
      'bI_0LpXMuGvnzQ'
    );
    const header = concat(salt, uint32be(4096), new Uint8Array([senderPublic.length]), senderPublic);
    const body = concat(header, ciphertext);
    expected(
      '完整 aes128gcm 报文',
      body,
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml' +
      'mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT' +
      'pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN'
    );

    return {
      passed: true,
      standard: 'RFC 8291 Appendix A',
      ecdh: true,
      hkdf: true,
      aes128gcm: true,
      finalRecordBytes: body.length
    };
  } catch (error) {
    throw new Error('RFC 8291 标准向量验证失败 [' + stage + ']: ' +
      String((error as any)?.message || error));
  }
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
    const info = concat(utf8('WebPush: info'), new Uint8Array([0]), receiverPublic, senderPublic);
    const ikm = Uint8Array.from(hkdf(sha256, senderSecret, authSecret, info, 32));
    stage = 'AES-GCM 密钥扩展';
    const salt = Uint8Array.from(crypto.randomBytes(16));
    const prk = Uint8Array.from(hmac(sha256, salt, ikm));
    const cek = hkdfExpandSha256(prk, concat(utf8('Content-Encoding: aes128gcm'), new Uint8Array([0])), 16);
    const nonce = hkdfExpandSha256(prk, concat(utf8('Content-Encoding: nonce'), new Uint8Array([0])), 12);
    stage = 'AES-128-GCM 加解密';
    const sample = utf8('remote-caller-webpush-crypto-self-test');
    const encrypted = Uint8Array.from(gcm(cek, nonce).encrypt(concat(sample, new Uint8Array([2]))));
    const decrypted = Uint8Array.from(gcm(cek, nonce).decrypt(encrypted));
    if (decrypted.length !== sample.length + 1 ||
        !sample.every((byte, index) => byte === decrypted[index]) ||
        decrypted[decrypted.length - 1] !== 2) {
      throw new Error('AES-128-GCM round-trip self-test failed');
    }
    stage = 'RFC 8291 附录 A 标准向量';
    const rfc8291 = runRfc8291AppendixATest();
    return {
      passed: true,
      rfc8291AppendixATest: rfc8291,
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
  let senderPrivate: Uint8Array;
  do {
    const hex = crypto.randomBytes(32).toString('hex');
    senderPrivate = Uint8Array.from(hex.match(/.{2}/g) || [], x => parseInt(x, 16));
  } while (!p256.utils.isValidPrivateKey(senderPrivate));
  const senderPublic = p256.getPublicKey(senderPrivate, false);
  const sharedSecret = p256.getSharedSecret(senderPrivate, userPublic, true).slice(1);
  if (sharedSecret.length !== 32) {
    throw new Error('unexpected ECDH shared secret length: ' + sharedSecret.length);
  }
  const ikm = hkdf(sha256, sharedSecret, authSecret, concat(utf8('WebPush: info'), new Uint8Array([0]), userPublic, senderPublic), 32);
  const saltHex = crypto.randomBytes(16).toString('hex');
  const salt = Uint8Array.from(saltHex.match(/.{2}/g) || [], x => parseInt(x, 16));
  const prk = hmac(sha256, salt, ikm);
  const cek = hkdfExpandSha256(prk, concat(utf8('Content-Encoding: aes128gcm'), new Uint8Array([0])), 16);
  const nonce = hkdfExpandSha256(prk, concat(utf8('Content-Encoding: nonce'), new Uint8Array([0])), 12);
  const ciphertext = gcm(cek, nonce).encrypt(concat(payload, new Uint8Array([2])));
  return concat(salt, uint32be(4096), new Uint8Array([senderPublic.length]), senderPublic, ciphertext);
}

export async function savePushSubscription(subscription: PushSubscription): Promise<void> {
  if (!subscription?.endpoint || !subscription.keys?.p256dh || !subscription.keys?.auth) {
    throw new Error('invalid push subscription');
  }
  const now = Date.now();
  const current: PushSubscription[] = (await songloft.persistentStorage.get(SUBSCRIPTIONS_KEY) as any) || [];
  const incomingClientId = String(subscription.meta?.clientId || '').trim();
  const existing = current.find(item =>
    item.endpoint === subscription.endpoint ||
    (incomingClientId && item.meta?.clientId === incomingClientId)
  );
  const next = current.filter(item =>
    item.endpoint !== subscription.endpoint &&
    !(incomingClientId && item.meta?.clientId === incomingClientId)
  );

  const prevMeta = existing?.meta || {};
  const incomingName = String(subscription.meta?.deviceName || '').trim();
  const incomingOs = String(subscription.meta?.osInfo || '').trim();

  next.push({
    endpoint: subscription.endpoint,
    expirationTime: subscription.expirationTime ?? null,
    keys: subscription.keys,
    meta: {
      clientId: incomingClientId || prevMeta.clientId || '',
      deviceName: incomingName || prevMeta.deviceName || '',
      osInfo: incomingOs || prevMeta.osInfo || '',
      disabled: false,
      createdAt: prevMeta.createdAt || now,
      updatedAt: now,
      lastPushAt: prevMeta.lastPushAt,
      lastPushStatus: prevMeta.lastPushStatus
    }
  });
  await songloft.persistentStorage.set(SUBSCRIPTIONS_KEY, next.slice(-100));
}

export async function removePushSubscription(endpoint: string): Promise<void> {
  const current: PushSubscription[] = (await songloft.persistentStorage.get(SUBSCRIPTIONS_KEY) as any) || [];
  await songloft.persistentStorage.set(SUBSCRIPTIONS_KEY, current.filter(item => item.endpoint !== endpoint));
}

export async function removePushDeviceById(id: string): Promise<boolean> {
  const target = String(id || '').trim();
  if (!target) return false;
  const current: PushSubscription[] = (await songloft.persistentStorage.get(SUBSCRIPTIONS_KEY) as any) || [];
  const next = current.filter(item => getEndpointId(item.endpoint) !== target && item.endpoint !== target);
  if (next.length === current.length) return false;
  await songloft.persistentStorage.set(SUBSCRIPTIONS_KEY, next);
  return true;
}

export async function setPushDeviceDisabled(id: string, disabled: boolean): Promise<boolean> {
  const target = String(id || '').trim();
  if (!target) return false;
  const current: PushSubscription[] = (await songloft.persistentStorage.get(SUBSCRIPTIONS_KEY) as any) || [];
  let updated = false;
  for (const item of current) {
    if (getEndpointId(item.endpoint) === target || item.endpoint === target) {
      item.meta = { ...(item.meta || {}), disabled: Boolean(disabled), updatedAt: Date.now() };
      updated = true;
    }
  }
  if (updated) {
    await songloft.persistentStorage.set(SUBSCRIPTIONS_KEY, current);
  }
  return updated;
}

export async function renamePushDevice(target: { id?: string; clientId?: string; deviceName: string }): Promise<boolean> {
  const id = String(target.id || '').trim();
  const clientId = String(target.clientId || '').trim();
  const deviceName = String(target.deviceName || '').trim().slice(0, 24);
  if (!deviceName || (!id && !clientId)) return false;

  const current: PushSubscription[] = (await songloft.persistentStorage.get(SUBSCRIPTIONS_KEY) as any) || [];
  let updated = false;
  for (const item of current) {
    const matchId = id && getEndpointId(item.endpoint) === id;
    const matchClient = clientId && item.meta?.clientId === clientId;
    if (matchId || matchClient) {
      item.meta = { ...(item.meta || {}), deviceName, updatedAt: Date.now() };
      updated = true;
    }
  }
  if (updated) {
    await songloft.persistentStorage.set(SUBSCRIPTIONS_KEY, current);
  }
  return updated;
}

export async function listPushDevices(): Promise<PushDeviceInfo[]> {
  const current: PushSubscription[] = (await songloft.persistentStorage.get(SUBSCRIPTIONS_KEY) as any) || [];
  return current.map((item, idx) => {
    const id = getEndpointId(item.endpoint);
    const provider = detectPushProvider(item.endpoint);
    const meta = item.meta || {};
    const fallbackName = provider === 'Apple Push' ? `iPhone #${idx + 1}` : `设备 #${idx + 1}`;
    return {
      id,
      clientId: String(meta.clientId || ''),
      deviceName: String(meta.deviceName || fallbackName),
      osInfo: String(meta.osInfo || (provider === 'Apple Push' ? 'iOS' : '未知系统')),
      provider,
      disabled: Boolean(meta.disabled),
      createdAt: meta.createdAt || null,
      updatedAt: meta.updatedAt || null,
      lastPushAt: meta.lastPushAt || null,
      lastPushStatus: String(meta.lastPushStatus || '')
    };
  });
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
  target?: string | { endpoint?: string; deviceName?: string; excludeClientIds?: string[] }
): Promise<PushDeliveryResult> {
  const allSubscriptions: PushSubscription[] = (await songloft.persistentStorage.get(SUBSCRIPTIONS_KEY) as any) || [];
  const targetEndpoint = typeof target === 'string' ? target : (target?.endpoint || '');
  const targetDeviceName = typeof target === 'object' && target?.deviceName
    ? target.deviceName.trim().toLowerCase()
    : '';

  let subscriptions = allSubscriptions;
  if (targetEndpoint) {
    subscriptions = allSubscriptions.filter(item => item.endpoint === targetEndpoint);
  } else if (targetDeviceName) {
    const matched = allSubscriptions.filter((item, idx) => {
      const provider = detectPushProvider(item.endpoint);
      const fallbackName = provider === 'Apple Push' ? `iPhone #${idx + 1}` : `设备 #${idx + 1}`;
      const actualName = String(item.meta?.deviceName || fallbackName).trim().toLowerCase();
      return actualName === targetDeviceName;
    });
    subscriptions = matched.length ? matched : allSubscriptions;
  }

  // 非单机手动测试时，跳过当前正打开页面的设备
  if (!targetEndpoint && typeof target === 'object' && Array.isArray(target?.excludeClientIds) && target.excludeClientIds.length) {
    const excludeSet = new Set(target.excludeClientIds.map(id => String(id || '').trim()).filter(Boolean));
    if (excludeSet.size > 0) {
      subscriptions = subscriptions.filter(item => {
        const cid = String(item.meta?.clientId || '').trim();
        return !cid || !excludeSet.has(cid);
      });
    }
  }

  const result: PushDeliveryResult = { subscriptions: subscriptions.length, accepted: 0, failed: 0, staleRemoved: 0, details: [], deliveries: [] };
  if (targetEndpoint && subscriptions.length === 0) {
    result.failed = 1;
    result.details.push('当前设备的订阅未在服务器找到，请重新开启消息通知');
    return result;
  }
  if (!subscriptions.length) return result;
  result.cryptoSelfTest = await runCryptoSelfTest();
  const vapid = await getVapidKeys();
  const payload = utf8(JSON.stringify(data));
  const stale: string[] = [];
  for (const subscription of subscriptions) {
    const endpointId = getEndpointId(subscription.endpoint);
    const deviceLabel = subscription.meta?.deviceName
      ? `${subscription.meta.deviceName}(${endpointId.slice(0, 6)})`
      : `设备 ${endpointId}`;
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
        device: deviceLabel,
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
        subscription.meta = { ...(subscription.meta || {}), lastPushAt: Date.now(), lastPushStatus: '成功' };
        result.details.push(`${deviceLabel}：HTTP ${response.status}（服务商已接受，${responseTimeMs} ms）`);
      } else {
        const responseText = (await response.text()).slice(0, 240);
        delivery.responseBody = responseText || undefined;
        result.failed++;
        subscription.meta = { ...(subscription.meta || {}), lastPushAt: Date.now(), lastPushStatus: `失败(HTTP ${response.status})` };
        result.details.push(`${deviceLabel}：HTTP ${response.status}（${responseTimeMs} ms）${responseText ? ': ' + responseText : ''}`);
        songloft.log.warn('[push] provider returned HTTP ' + response.status + (responseText ? ': ' + responseText : ''));
        if (response.status === 404 || response.status === 410) stale.push(subscription.endpoint);
      }
    } catch (error) {
      result.failed++;
      const message = String(error);
      subscription.meta = { ...(subscription.meta || {}), lastPushAt: Date.now(), lastPushStatus: '请求异常' };
      result.details.push(`${deviceLabel}：${message.slice(0, 220)}`);
      songloft.log.warn('[push] delivery failed: ' + message);
    }
  }
  const remaining = stale.length
    ? allSubscriptions.filter(item => !stale.includes(item.endpoint))
    : allSubscriptions;
  await songloft.persistentStorage.set(SUBSCRIPTIONS_KEY, remaining);
  result.staleRemoved = stale.length;
  return result;
}