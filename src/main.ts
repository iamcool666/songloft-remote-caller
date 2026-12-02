/// <reference types="@songloft/plugin-sdk" />
import { jsonResponse, createRouter, parseQuery, HTTPRequest, HTTPResponse } from '@songloft/plugin-sdk';
import { getVapidPublicKey, getPushSubscriptionCount, savePushSubscription, removePushSubscription, sendPushNotification } from './webpush';

const router = createRouter();

// Serve the existing worker script at the plugin entry root. The explicit
// Service-Worker-Allowed header lets it control the installed PWA start URL,
// not only the /static/ asset directory.
router.get('/sw.js', async () => {
    const script: any = await songloft.fs.readFile('static/sw.js', { encoding: 'utf8' });
    return new Response(String(script), {
        status: 200,
        headers: {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Service-Worker-Allowed': '/api/v1/jsplugin/remote-caller/',
            'Cache-Control': 'no-cache'
        }
    });
});


const INTERCOM_MESSAGES_KEY = 'intercom_messages_v1';
const INTERCOM_STATUS_KEY = 'intercom_status_v1';
let intercomWriteChain: Promise<void> = Promise.resolve();

async function appendIntercomMessage(payload: any): Promise<void> {
    if (!payload || typeof payload !== 'object') throw new Error('invalid intercom payload');
    const id = String(payload.id || '').trim();
    const text = String(payload.text || '').trim();
    if (!id || !text) throw new Error('message id/text is required');

    const task = intercomWriteChain.then(async () => {
        const stored: any = await songloft.persistentStorage.get(INTERCOM_MESSAGES_KEY);
        const messages: any[] = Array.isArray(stored) ? stored : [];
        if (messages.some(item => item && item.id === id)) return;
        messages.push({
            id,
            timestamp: Number(payload.timestamp) || Date.now(),
            account_id: String(payload.account_id || ''),
            device_id: String(payload.device_id || ''),
            device_name: String(payload.device_name || ''),
            text,
        });
        // 保留最近 2000 条；服务端存储是消息事实来源，页面关闭不会影响接收。
        await songloft.persistentStorage.set(INTERCOM_MESSAGES_KEY, messages.slice(-2000));
        // Push is best-effort; the durable message record remains authoritative.
        await sendPushNotification({
            title: payload.device_name ? '小爱音箱 · ' + String(payload.device_name) : '小爱音箱消息',
            body: text,
            tag: 'intercom-' + id,
            url: '/api/v1/jsplugin/remote-caller/'
        });
    });
    intercomWriteChain = task.catch(error => {
        songloft.log.error('[intercom] persist message failed: ' + String(error));
    });
    await task;
}

async function saveIntercomStatus(payload: any): Promise<void> {
    if (!payload || typeof payload !== 'object') return;
    const status: any = await songloft.persistentStorage.get(INTERCOM_STATUS_KEY) || {};
    const key = String(payload.account_id || '') + ':' + String(payload.device_id || '');
    if (payload.active) {
        status[key] = {
            account_id: String(payload.account_id || ''),
            device_id: String(payload.device_id || ''),
            device_name: String(payload.device_name || ''),
            active: true,
            timestamp: Number(payload.timestamp) || Date.now(),
        };
    } else {
        delete status[key];
    }
    await songloft.persistentStorage.set(INTERCOM_STATUS_KEY, status);
}


router.get('/push/config', async () => {
    try {
        return jsonResponse({ success: true, publicKey: await getVapidPublicKey() });
    } catch (e: any) {
        return jsonResponse({ success: false, error: e.message || String(e) }, 500);
    }
});

router.post('/push/subscribe', async (req: HTTPRequest) => {
    try {
        const payload = JSON.parse(getReqBodyText(req.body));
        await savePushSubscription(payload);
        return jsonResponse({ success: true });
    } catch (e: any) {
        return jsonResponse({ success: false, error: e.message || String(e) }, 400);
    }
});

router.post('/push/unsubscribe', async (req: HTTPRequest) => {
    try {
        const payload = JSON.parse(getReqBodyText(req.body));
        await removePushSubscription(String(payload.endpoint || ''));
        return jsonResponse({ success: true });
    } catch (e: any) {
        return jsonResponse({ success: false, error: e.message || String(e) }, 400);
    }
});

router.get('/push/status', async () => {
    try {
        return jsonResponse({
            success: true,
            subscriptionCount: await getPushSubscriptionCount(),
            vapidConfigured: !!(await getVapidPublicKey())
        });
    } catch (e: any) {
        return jsonResponse({ success: false, error: e.message || String(e) }, 500);
    }
});

router.post('/push/test', async (req: HTTPRequest) => {
    try {
        let targetEndpoint = '';
        const bodyText = getReqBodyText(req.body);
        if (bodyText) {
            const payload = JSON.parse(bodyText);
            targetEndpoint = String(payload.endpoint || '');
        }
        const result = await sendPushNotification({
            title: '远程呼唤通知测试',
            body: '如果你看到了这条系统通知，说明 iPhone 推送链路已打通。',
            tag: 'remote-caller-push-test-' + Date.now(),
            url: '/api/v1/jsplugin/remote-caller/'
        }, targetEndpoint || undefined);
        return jsonResponse({ success: true, targeted: !!targetEndpoint, ...result });
    } catch (e: any) {
        return jsonResponse({ success: false, error: e.message || String(e) }, 500);
    }
});

router.get('/messages', async (req: HTTPRequest) => {
    try {
        await intercomWriteChain;
        const query = parseQuery(req.query);
        const limit = Math.max(1, Math.min(500, Number(query.limit) || 200));
        const since = Math.max(0, Number(query.since) || 0);
        const deviceId = String(query.device_id || '');
        const stored: any = await songloft.persistentStorage.get(INTERCOM_MESSAGES_KEY);
        const messages: any[] = Array.isArray(stored) ? stored : [];
        const data = messages.filter(item =>
            (!since || Number(item.timestamp) > since) &&
            (!deviceId || item.device_id === deviceId)
        ).slice(-limit);
        return jsonResponse({ success: true, data, count: data.length });
    } catch (e: any) {
        return jsonResponse({ success: false, error: e.message || String(e) }, 500);
    }
});

router.get('/intercom/status', async () => {
    try {
        const stored: any = await songloft.persistentStorage.get(INTERCOM_STATUS_KEY);
        return jsonResponse({ success: true, data: stored || {} });
    } catch (e: any) {
        return jsonResponse({ success: false, error: e.message || String(e) }, 500);
    }
});

// 缓存 static/silence.mp3 字节流，避免每次重复读盘解码
let cachedSilenceBytes: Uint8Array | null = null;
// 记录上一次的停止播放与退桌面定时器，防止连续发送时误停新语音
let stopPlayTimer: any = null;
let backHomeTimer: any = null;

// 缓存各小米账号的 micoapi serviceToken（30 分钟有效）
const TOKEN_TTL_MS = 30 * 60 * 1000;
const UBUS_URL = 'https://api2.mina.mi.com/remote/ubus';
const micoTokenCache: Record<string, { userId: string; serviceToken: string; ts: number }> = {};

function getReqBodyText(body: any): string {
    if (!body) return "";
    if (typeof body === 'string') return body;
    try {
        return new TextDecoder().decode(body);
    } catch (e) {
        return "";
    }
}

function base64ToBytes(b64: string): Uint8Array {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const lookup = new Uint8Array(256);
    for (let i = 0; i < chars.length; i++) lookup[chars.charCodeAt(i)] = i;

    const clean = b64.replace(/[\r\n\s]/g, '');
    let bufferLength = Math.floor(clean.length * 0.75);
    if (clean[clean.length - 1] === '=') bufferLength--;
    if (clean[clean.length - 2] === '=') bufferLength--;

    const bytes = new Uint8Array(bufferLength);
    let p = 0;
    for (let i = 0; i < clean.length; i += 4) {
        const e1 = lookup[clean.charCodeAt(i)];
        const e2 = lookup[clean.charCodeAt(i + 1)];
        const e3 = lookup[clean.charCodeAt(i + 2)];
        const e4 = lookup[clean.charCodeAt(i + 3)];

        bytes[p++] = (e1 << 2) | (e2 >> 4);
        if (p < bufferLength) bytes[p++] = ((e2 & 15) << 4) | (e3 >> 2);
        if (p < bufferLength) bytes[p++] = ((e3 & 3) << 6) | (e4 & 63);
    }
    return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const chunks: string[] = [];
    let chunk = '';
    const len = bytes.byteLength;

    for (let i = 0; i < len; i += 3) {
        const b1 = bytes[i];
        const b2 = i + 1 < len ? bytes[i + 1] : 0;
        const b3 = i + 2 < len ? bytes[i + 2] : 0;

        chunk += chars[b1 >> 2];
        chunk += chars[((b1 & 3) << 4) | (b2 >> 4)];
        chunk += i + 1 < len ? chars[((b2 & 15) << 2) | (b3 >> 6)] : '=';
        chunk += i + 2 < len ? chars[b3 & 63] : '=';

        if (chunk.length >= 8192) {
            chunks.push(chunk);
            chunk = '';
        }
    }
    if (chunk) chunks.push(chunk);
    return chunks.join('');
}

async function getSilenceBytes(): Promise<Uint8Array | null> {
    if (cachedSilenceBytes) return cachedSilenceBytes;
    try {
        const raw: any = await songloft.fs.readFile('static/silence.mp3', { encoding: 'base64' });
        cachedSilenceBytes = typeof raw === 'string' ? base64ToBytes(raw) : new Uint8Array(raw);
        return cachedSilenceBytes;
    } catch (e) {
        songloft.log.warn("读取 static/silence.mp3 失败，将跳过静音拼接: " + e);
        return null;
    }
}

// ================= 触屏音箱识别 & 静默「返回桌面」 =================

function isTouchScreenSpeaker(hardware: string, deviceName: string): boolean {
    const hw = String(hardware || '').trim().toUpperCase();
    const name = String(deviceName || '').trim();
    if (/^(LX04|X06|X08|X10)/.test(hw)) return true;
    if (/触屏|家庭屏/.test(name)) return true;
    return false;
}

function randId(n: number): string {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let s = '';
    for (let i = 0; i < n; i++) s += chars[Math.floor(Math.random() * chars.length)];
    return s;
}

function extractCookieValue(headers: any, name: string): string {
    if (!headers) return '';
    let list: string[] = [];
    try {
        if (typeof headers.getSetCookie === 'function') {
            const arr = headers.getSetCookie();
            if (Array.isArray(arr) && arr.length) list = arr;
        }
    } catch (e) {}
    if (!list.length) {
        try {
            const v = typeof headers.get === 'function' ? headers.get('Set-Cookie') : '';
            if (v) list = [v];
        } catch (e) {}
    }
    for (const item of list) {
        const parts = String(item).split(';');
        for (const rawPart of parts) {
            const p = rawPart.trim();
            const idx = p.indexOf('=');
            if (idx > 0 && p.slice(0, idx).trim() === name) {
                return p.slice(idx + 1).trim();
            }
        }
    }
    return '';
}

async function exchangeMicoServiceToken(passToken: string, userId: string): Promise<string | null> {
    const g = globalThis as any;
    if (typeof g.__go_crypto_sha1 !== 'function' || typeof g.__go_buffer_to_string !== 'function') {
        songloft.log.warn("宿主缺少 SHA1 加密原语，无法换取 micoapi token");
        return null;
    }

    const dev = randId(16);
    const ua = `Android-7.1.1-1.0.0-ONEPLUS A3010-136-${dev} APP/xiaomi.smarthome APPV/62830`;
    const commonHeaders = {
        'User-Agent': ua,
        'Cookie': `passToken=${passToken};userId=${userId};deviceId=${dev};sdkVersion=3.8.6`,
        'X-Fetch-No-Redirect': '1',
        'X-Fetch-Timeout-Ms': '5000'
    };

    const r1 = await fetch('https://account.xiaomi.com/pass/serviceLogin?sid=micoapi&_json=true', {
        method: 'GET',
        headers: commonHeaders
    });
    const raw1 = (await r1.text()).replace(/&&&START&&&/g, '').trim();
    let d: any = null;
    try { d = JSON.parse(raw1); } catch (e) {}
    if (!d || String(d.code || '0') !== '0' || !d.location) return null;

    const ssec = String(d.ssecurity || '');
    const nm = raw1.match(/"nonce"\s*:\s*(\d+)/);
    const nonce = nm ? nm[1] : String(d.nonce || '');
    const sign = g.__go_buffer_to_string(g.__go_crypto_sha1(`nonce=${nonce}&${ssec}`), 'base64');

    const loc = String(d.location);
    const url2 = loc + (loc.includes('?') ? '&' : '?') + `_userIdNeedEncrypt=true&clientSign=${encodeURIComponent(sign)}`;
    const r2 = await fetch(url2, { method: 'GET', headers: commonHeaders });
    const st = extractCookieValue(r2.headers, 'serviceToken');
    return st || null;
}

async function getMicoAuth(hostUrl: string, pluginToken: string, accountId: string, forceRefresh = false): Promise<{ userId: string; serviceToken: string } | null> {
    const cacheKey = String(accountId || 'default');
    const cached = micoTokenCache[cacheKey];
    if (!forceRefresh && cached && (Date.now() - cached.ts < TOKEN_TTL_MS)) {
        return { userId: cached.userId, serviceToken: cached.serviceToken };
    }

    try {
        const res = await fetch(`${hostUrl}/api/v1/jsplugin/miot/accounts`, {
            method: 'GET',
            headers: { 'Authorization': `Bearer ${pluginToken}` }
        });
        if (!res.ok) return null;

        const json: any = await res.json();
        const list = Array.isArray(json?.data) ? json.data : (Array.isArray(json?.accounts) ? json.accounts : (Array.isArray(json) ? json : []));
        if (!list.length) return null;

        const target = list.find((a: any) =>
            String(a.id || a.account_id || a.account || a.user_id || a.userId || '') === String(accountId)
        ) || list[0];

        const userId = String(target.user_id || target.userId || target.id || '').trim();
        const passToken = String(target.pass_token || target.passToken || '').trim();
        if (!userId || !passToken) return null;

        const serviceToken = await exchangeMicoServiceToken(passToken, userId);
        if (!serviceToken) return null;

        micoTokenCache[cacheKey] = { userId, serviceToken, ts: Date.now() };
        return { userId, serviceToken };
    } catch (e) {
        songloft.log.warn("获取小米云凭据失败: " + e);
        return null;
    }
}

async function sendSilentBackToHome(hostUrl: string, pluginToken: string, accountId: string, deviceId: string): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt++) {
        const auth = await getMicoAuth(hostUrl, pluginToken, accountId, attempt === 1);
        if (!auth) return false;

        const form = [
            'deviceId=' + encodeURIComponent(deviceId),
            'method=ai_service',
            'path=mibrain',
            'message=' + encodeURIComponent(JSON.stringify({ tts: 0, nlp: 1, nlp_text: '返回桌面' })),
            'requestId=' + encodeURIComponent('app_ios_' + randId(30))
        ].join('&');

        try {
            const resp = await fetch(UBUS_URL, {
                method: 'POST',
                headers: {
                    'User-Agent': 'Android-7.1.1-1.0.0-ONEPLUS A3010-136-RCAPP01 APP/xiaomi.smarthome APPV/62830',
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'Cookie': `userId=${auth.userId}; serviceToken=${auth.serviceToken}; channel=MI_APP_STORE`,
                    'X-Fetch-Timeout-Ms': '8000'
                },
                body: form
            });

            if (resp.status === 401 && attempt === 0) {
                delete micoTokenCache[String(accountId || 'default')];
                continue;
            }

            const text = await resp.text();
            let data: any = null;
            try { data = JSON.parse(text); } catch (e) {}

            const ok = resp.status >= 200 && resp.status < 300 && (data?.code === 0 || data?.code === '0');
            if (!ok) {
                songloft.log.warn(`触屏「返回桌面」未受理: HTTP ${resp.status} / ${text.slice(0, 200)}`);
            }
            return ok;
        } catch (err) {
            songloft.log.warn("触屏「返回桌面」请求异常: " + err);
            return false;
        }
    }
    return false;
}

async function stopSpeakerPlayback(hostUrl: string, headers: Record<string, string>, accountId: string, deviceId: string): Promise<void> {
    try {
        await fetch(`${hostUrl}/api/v1/jsplugin/miot/player/stop`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                account_id: accountId,
                device_id: deviceId
            })
        });
    } catch (err) {
        songloft.log.error("停止小爱音箱循环播放失败: " + err);
    }
}

// ================= 路由处理 =================

router.post('/upload', async (req) => {
    try {
        const bodyText = getReqBodyText(req.body);
        if (!bodyText) return jsonResponse({ error: '请求体为空' }, 400);

        const data = JSON.parse(bodyText);
        const base64Str = data.audio_base64;
        const accountId = data.account_id;
        const deviceId = data.device_id;
        const hardware = data.hardware || '';
        const deviceName = data.device_name || '';
        const durationMs = data.duration_ms || 3000;

        if (!base64Str) return jsonResponse({ error: '未找到 audio_base64 字段' }, 400);

        // 1. 自动识别 iPhone (MP4/AAC) 与 PC/Android (WebM/Opus) 容器并落盘
        const isMp4 = base64Str.slice(4, 12).includes('ZnR5c');
        const rawFile = isMp4 ? 'voice_raw.m4a' : 'voice_raw.webm';
        await songloft.fs.writeFile(rawFile, base64Str, { encoding: 'base64' });

        // 2. 单次转码为与 silence.mp3 完全同规格的无头 MP3 帧流
        const execRes: any = await songloft.command.exec('ffmpeg', [
            '-y',
            '-i', rawFile,
            '-vn',
            '-c:a', 'libmp3lame',
            '-ar', '44100',
            '-ac', '1',
            '-b:a', '128k',
            '-write_xing', '0',
            '-id3v2_version', '0',
            '-map_metadata', '-1',
            'voice_body.mp3'
        ]);

        if ((execRes?.exitCode ?? 0) !== 0) {
            throw new Error('ffmpeg 转码失败');
        }

        // 3. 在内存中将录音 MP3 与 3 秒静音 MP3 拼接并输出到 static/voice.mp3
        const rawBodyMp3: any = await songloft.fs.readFile('voice_body.mp3', { encoding: 'base64' });
        const bodyBytes = typeof rawBodyMp3 === 'string' ? base64ToBytes(rawBodyMp3) : new Uint8Array(rawBodyMp3);
        const silenceBytes = await getSilenceBytes();

        if (silenceBytes && silenceBytes.byteLength > 0) {
            const merged = new Uint8Array(bodyBytes.byteLength + silenceBytes.byteLength);
            merged.set(bodyBytes, 0);
            merged.set(silenceBytes, bodyBytes.byteLength);
            await songloft.fs.writeFile('static/voice.mp3', bytesToBase64(merged), { encoding: 'base64' });
        } else {
            await songloft.fs.writeFile('static/voice.mp3', bytesToBase64(bodyBytes), { encoding: 'base64' });
        }

        const hostUrl = await songloft.plugin.getHostUrl();
        const clientOrigin = data.origin || hostUrl;
        const mp3Url = `${clientOrigin}/api/v1/jsplugin/remote-caller/static/voice.mp3?t=${Date.now()}`;

        if (!accountId || !deviceId) {
            return jsonResponse({ success: true, url: mp3Url });
        }

        // 4. 触发小爱音箱播放
        const token = await songloft.plugin.getToken();
        const headers = {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`
        };

        await fetch(`${hostUrl}/api/v1/jsplugin/miot/mina/play-url`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                account_id: accountId,
                device_id: deviceId,
                url: mp3Url
            })
        });

        // 5. 定时停止：所有音箱先执行 player/stop 保证停播；触屏音箱停播后再静默「返回桌面」
        const isScreen = isTouchScreenSpeaker(hardware, deviceName);
        if (stopPlayTimer) {
            clearTimeout(stopPlayTimer);
            stopPlayTimer = null;
        }
        if (backHomeTimer) {
            clearTimeout(backHomeTimer);
            backHomeTimer = null;
        }

        stopPlayTimer = setTimeout(async () => {
            stopPlayTimer = null;
            await stopSpeakerPlayback(hostUrl, headers, accountId, deviceId);

            if (isScreen) {
                backHomeTimer = setTimeout(async () => {
                    backHomeTimer = null;
                    await sendSilentBackToHome(hostUrl, token, accountId, deviceId);
                }, 300);
            }
        }, durationMs + 1500);

        return jsonResponse({ success: true });

    } catch (e: any) {
        songloft.log.error("转码处理失败: " + e.toString());
        return jsonResponse({ success: false, error: e.toString() }, 500);
    }
});

function onInit(): void {
    songloft.comm.onMessage('miot.intercom.message', async (payload, from) => {
        if (from !== 'miot') throw new Error('untrusted intercom sender: ' + from);
        await appendIntercomMessage(payload);
        return { stored: true };
    });
    songloft.comm.onMessage('miot.intercom.mode', async (payload, from) => {
        if (from !== 'miot') throw new Error('untrusted intercom sender: ' + from);
        await saveIntercomStatus(payload);
        return { stored: true };
    });
    songloft.log.info('remote-caller initialized');
}
function onDeinit(): void { songloft.log.info('remote-caller deinitialized'); }
function onHTTPRequest(req: HTTPRequest): HTTPResponse | Promise<HTTPResponse> { return router.handle(req); }

// @ts-expect-error
globalThis.onInit = onInit;
// @ts-expect-error
globalThis.onDeinit = onDeinit;
// @ts-expect-error
globalThis.onHTTPRequest = onHTTPRequest;