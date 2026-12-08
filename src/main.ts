/// <reference types="@songloft/plugin-sdk" />
import { jsonResponse, createRouter, parseQuery, HTTPRequest, HTTPResponse } from '@songloft/plugin-sdk';
import {
    getVapidPublicKey,
    getPushSubscriptionCount,
    savePushSubscription,
    sendPushNotification,
    listPushDevices,
    renamePushDevice,
    removePushDeviceById
} from './webpush';

const router = createRouter();

const PAT_RECORD_KEY = 'remote_caller_pat_v1';
const SPEAKER_ALIASES_KEY = 'remote_caller_speaker_aliases_v1';
const RECEPTION_RULES_KEY = 'remote_caller_reception_rules_v1';
const PUSH_SETTINGS_KEY = 'remote_caller_push_settings_v1';
const WEBHOOK_NAME = '远程呼唤';
const CHAT_HISTORY_FILE = 'data/chat_history.json';
const LEGACY_SENT_HISTORY_FILE = 'data/sent_history.json';
const CHAT_HISTORY_LIMIT = 200;
const ACTIVE_PRESENCE_TTL_MS = 3500;

type ReceptionMode = 'all' | 'keyword' | 'intercom';

type ReceptionRules = {
    mode: ReceptionMode;
    ignore_back_home: boolean;
    keyword_prefixes: string[];
    intercom_enter_keywords: string[];
    intercom_exit_keywords: string[];
    targeted_push: boolean;
    foreground_direct_receive: boolean;
};

type PushSettings = {
    mute_when_open: boolean;
};

type ChatHistoryItem = {
    id: string;
    type: 'local' | 'remote';
    timestamp: number;
    account_id: string;
    device_id: string;
    device_name: string;
    text: string;
    mode?: string;
    sender_id?: string;
    sender_name?: string;
    target_alias?: string;
};

const DEFAULT_RULES: ReceptionRules = {
    mode: 'all',
    ignore_back_home: true,
    keyword_prefixes: ['发信息', '发消息'],
    intercom_enter_keywords: ['发信息'],
    intercom_exit_keywords: ['退出对讲'],
    targeted_push: true,
    foreground_direct_receive: true
};

const DEFAULT_PUSH_SETTINGS: PushSettings = {
    mute_when_open: true
};

let rulesCache: ReceptionRules | null = null;
let pushSettingsCache: PushSettings | null = null;
let chatHistoryCache: ChatHistoryItem[] | null = null;
let chatHistoryWriteChain: Promise<void> = Promise.resolve();
const seenIncomingKeys = new Set<string>();
const lastBackendInterruptByDevice: Record<string, number> = {};
const deviceAccountMap: Record<string, string> = {};
let deviceAccountFetchedAt = 0;
const activeClientPresence: Record<string, { visible: boolean; deviceId: string; updatedAt: number }> = {};

function getReqBodyText(body: any): string {
    if (!body) return '';
    if (typeof body === 'string') return body;
    try {
        return new TextDecoder().decode(body);
    } catch {
        return '';
    }
}

function getHeaderValue(headers: any, name: string): string {
    if (!headers) return '';
    try {
        if (typeof headers.get === 'function') {
            return String(headers.get(name) || headers.get(name.toLowerCase()) || '').trim();
        }
    } catch {}
    const lower = name.toLowerCase();
    for (const k of Object.keys(headers)) {
        if (k.toLowerCase() === lower) {
            const v = headers[k];
            return Array.isArray(v) ? String(v[0] || '').trim() : String(v || '').trim();
        }
    }
    return '';
}

function randId(n: number): string {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let s = '';
    for (let i = 0; i < n; i++) s += chars[Math.floor(Math.random() * chars.length)];
    return s;
}

function normalizeTs(rawTs: any): number {
    const n = Number(rawTs);
    if (!Number.isFinite(n) || n <= 0) return Date.now();
    return n < 1e12 ? n * 1000 : n;
}

function updateClientPresence(clientId: string, deviceId: string, visible: boolean): void {
    const cid = String(clientId || '').trim();
    if (!cid) return;
    if (!visible) {
        delete activeClientPresence[cid];
        return;
    }
    activeClientPresence[cid] = {
        visible: true,
        deviceId: String(deviceId || '').trim(),
        updatedAt: Date.now()
    };
}

function pruneExpiredPresence(): number {
    const now = Date.now();
    for (const cid of Object.keys(activeClientPresence)) {
        const entry = activeClientPresence[cid];
        if (!entry || !entry.visible || now - entry.updatedAt > ACTIVE_PRESENCE_TTL_MS) {
            delete activeClientPresence[cid];
        }
    }
    return now;
}

function isDeviceActivelyViewed(deviceId: string): boolean {
    const target = String(deviceId || '').trim();
    if (!target) return false;
    pruneExpiredPresence();
    for (const cid of Object.keys(activeClientPresence)) {
        if (activeClientPresence[cid].deviceId === target) return true;
    }
    return false;
}

function getOpenClientIds(): string[] {
    pruneExpiredPresence();
    return Object.keys(activeClientPresence);
}

function sanitizeKeywords(list: any, fallback: string[]): string[] {
    if (!Array.isArray(list)) return [...fallback];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of list) {
        const clean = String(item || '').trim().slice(0, 20);
        if (clean && !seen.has(clean)) {
            seen.add(clean);
            out.push(clean);
        }
    }
    return out;
}

function normalizeRules(raw: any): ReceptionRules {
    const mode: ReceptionMode = (raw?.mode === 'keyword' || raw?.mode === 'intercom') ? raw.mode : 'all';
    const kw = sanitizeKeywords(raw?.keyword_prefixes, DEFAULT_RULES.keyword_prefixes);
    const enterKw = sanitizeKeywords(raw?.intercom_enter_keywords, DEFAULT_RULES.intercom_enter_keywords);
    const exitKw = sanitizeKeywords(raw?.intercom_exit_keywords, DEFAULT_RULES.intercom_exit_keywords);
    return {
        mode,
        ignore_back_home: true,
        keyword_prefixes: kw.length ? kw : [...DEFAULT_RULES.keyword_prefixes],
        intercom_enter_keywords: enterKw.length ? enterKw : [...DEFAULT_RULES.intercom_enter_keywords],
        intercom_exit_keywords: exitKw.length ? exitKw : [...DEFAULT_RULES.intercom_exit_keywords],
        targeted_push: raw?.targeted_push !== undefined ? Boolean(raw.targeted_push) : DEFAULT_RULES.targeted_push,
        foreground_direct_receive: raw?.foreground_direct_receive !== undefined
            ? Boolean(raw.foreground_direct_receive)
            : DEFAULT_RULES.foreground_direct_receive
    };
}

async function getReceptionRules(): Promise<ReceptionRules> {
    if (rulesCache) return rulesCache;
    const saved: any = await songloft.persistentStorage.get(RECEPTION_RULES_KEY);
    rulesCache = normalizeRules(saved || {});
    return rulesCache;
}

async function saveReceptionRules(next: ReceptionRules): Promise<ReceptionRules> {
    const normalized = normalizeRules(next);
    rulesCache = normalized;
    await songloft.persistentStorage.set(RECEPTION_RULES_KEY, normalized);
    return normalized;
}

async function getPushSettings(): Promise<PushSettings> {
    if (pushSettingsCache) return pushSettingsCache;
    const saved: any = await songloft.persistentStorage.get(PUSH_SETTINGS_KEY);
    pushSettingsCache = {
        mute_when_open: saved?.mute_when_open !== undefined
            ? Boolean(saved.mute_when_open)
            : DEFAULT_PUSH_SETTINGS.mute_when_open
    };
    return pushSettingsCache;
}

async function savePushSettings(next: Partial<PushSettings>): Promise<PushSettings> {
    const current = await getPushSettings();
    const updated: PushSettings = {
        mute_when_open: next.mute_when_open !== undefined ? Boolean(next.mute_when_open) : current.mute_when_open
    };
    pushSettingsCache = updated;
    await songloft.persistentStorage.set(PUSH_SETTINGS_KEY, updated);
    return updated;
}

// ================= 永久 Token 存取与验活 =================

async function getValidSavedPat(): Promise<any | null> {
    const saved: any = await songloft.persistentStorage.get(PAT_RECORD_KEY);
    if (!saved?.token || !String(saved.token).startsWith('sl_pat_')) return null;
    try {
        const hostUrl = (await songloft.plugin.getHostUrl()).replace(/\/$/, '');
        const res = await fetch(`${hostUrl}/api/v1/jsplugin/miot/api/conversation/webhooks`, {
            method: 'GET',
            headers: { 'Authorization': `Bearer ${saved.token}`, 'X-Fetch-Timeout-Ms': '5000' }
        });
        if (res.ok) return saved;
        if (res.status === 401 || res.status === 403) {
            await songloft.persistentStorage.set(PAT_RECORD_KEY, null);
            return null;
        }
        return saved;
    } catch {
        return saved;
    }
}

async function getMiotApiAuthHeaders(req?: HTTPRequest): Promise<Record<string, string>[]> {
    const list: Record<string, string>[] = [];
    const reqAuth = req ? getHeaderValue(req.headers, 'Authorization') : '';
    if (reqAuth) list.push({ 'Content-Type': 'application/json', 'Authorization': reqAuth });
    try {
        const pluginToken = await songloft.plugin.getToken();
        if (pluginToken) list.push({ 'Content-Type': 'application/json', 'Authorization': `Bearer ${pluginToken}` });
    } catch {}
    try {
        const saved: any = await songloft.persistentStorage.get(PAT_RECORD_KEY);
        if (saved?.token) list.push({ 'Content-Type': 'application/json', 'Authorization': `Bearer ${saved.token}` });
    } catch {}
    return list;
}

async function fetchMiotApi(path: string, method: 'GET' | 'POST', body?: any, req?: HTTPRequest): Promise<any> {
    const hostUrl = (await songloft.plugin.getHostUrl()).replace(/\/$/, '');
    const authList = await getMiotApiAuthHeaders(req);
    let lastErr = '无法连接智能音箱插件';
    for (const headers of authList) {
        try {
            const res = await fetch(`${hostUrl}${path}`, {
                method,
                headers,
                body: body !== undefined ? JSON.stringify(body) : undefined
            });
            if (res.status === 401 || res.status === 403) {
                lastErr = `HTTP ${res.status}`;
                continue;
            }
            const json: any = await res.json().catch(() => null);
            if (!res.ok) {
                lastErr = json?.error || json?.detail || `HTTP ${res.status}`;
                continue;
            }
            return json;
        } catch (e: any) {
            lastErr = e?.message || String(e);
        }
    }
    throw new Error(lastErr);
}

router.get('/token', async () => {
    const saved = await getValidSavedPat();
    return jsonResponse({ success: true, valid: !!saved, token: saved?.token || '' });
});

router.post('/token', async (req: HTTPRequest) => {
    try {
        const raw = JSON.parse(getReqBodyText(req.body) || '{}');
        const record = raw?.data?.token ? raw.data : raw;
        if (!record?.token || !String(record.token).startsWith('sl_pat_')) {
            return jsonResponse({ success: false, error: '无效的永久 Token' }, 400);
        }
        await songloft.persistentStorage.set(PAT_RECORD_KEY, record);
        return jsonResponse({ success: true });
    } catch (e: any) {
        return jsonResponse({ success: false, error: e.message || String(e) }, 400);
    }
});

// ================= 前端前台在线状态上报 =================

router.post('/presence', async (req: HTTPRequest) => {
    try {
        const body = JSON.parse(getReqBodyText(req.body) || '{}');
        const visible = body.visible !== undefined ? Boolean(body.visible) : Boolean(body.device_id);
        updateClientPresence(String(body.client_id || ''), String(body.device_id || ''), visible);
        return jsonResponse({ success: true });
    } catch {
        return jsonResponse({ success: true });
    }
});

// ================= 音箱别名存取 =================

async function getSpeakerAliases(): Promise<Record<string, string>> {
    const saved: any = await songloft.persistentStorage.get(SPEAKER_ALIASES_KEY);
    return (saved && typeof saved === 'object' && !Array.isArray(saved)) ? saved : {};
}

router.get('/speaker-aliases', async () => {
    try {
        return jsonResponse({ success: true, data: await getSpeakerAliases() });
    } catch (e: any) {
        return jsonResponse({ success: false, error: e.message || String(e) }, 500);
    }
});

router.post('/speaker-aliases', async (req: HTTPRequest) => {
    try {
        const body = JSON.parse(getReqBodyText(req.body) || '{}');
        const deviceId = String(body.device_id || '').trim();
        const alias = String(body.alias || '').trim().slice(0, 24);
        if (!deviceId) {
            return jsonResponse({ success: false, error: 'device_id required' }, 400);
        }
        const aliases = await getSpeakerAliases();
        if (alias) {
            aliases[deviceId] = alias;
        } else {
            delete aliases[deviceId];
        }
        await songloft.persistentStorage.set(SPEAKER_ALIASES_KEY, aliases);
        return jsonResponse({ success: true, data: aliases });
    } catch (e: any) {
        return jsonResponse({ success: false, error: e.message || String(e) }, 400);
    }
});

// ================= 接收规则与 miot 语音口令同步 =================

async function inspectMiotIntercomCommands(req?: HTTPRequest): Promise<{
    supported: boolean;
    globalEnabled: boolean;
    enterKeywords: string[];
    exitKeywords: string[];
    enterEnabled: boolean;
    exitEnabled: boolean;
}> {
    try {
        const json = await fetchMiotApi('/api/v1/jsplugin/miot/api/voice-commands', 'GET', undefined, req);
        const cmds: any[] = Array.isArray(json?.data?.commands) ? json.data.commands : [];
        const enterCmd = cmds.find(c => c && c.type === 'remote_caller_intercom_enter');
        const exitCmd = cmds.find(c => c && c.type === 'remote_caller_intercom_exit');
        if (!enterCmd || !exitCmd) {
            return { supported: false, globalEnabled: Boolean(json?.data?.enabled), enterKeywords: [], exitKeywords: [], enterEnabled: false, exitEnabled: false };
        }
        return {
            supported: true,
            globalEnabled: json?.data?.enabled !== false,
            enterKeywords: sanitizeKeywords(enterCmd.keywords, DEFAULT_RULES.intercom_enter_keywords),
            exitKeywords: sanitizeKeywords(exitCmd.keywords, DEFAULT_RULES.intercom_exit_keywords),
            enterEnabled: Boolean(enterCmd.enabled),
            exitEnabled: Boolean(exitCmd.enabled)
        };
    } catch {
        return { supported: false, globalEnabled: false, enterKeywords: [], exitKeywords: [], enterEnabled: false, exitEnabled: false };
    }
}

async function syncMiotIntercomCommands(rules: ReceptionRules, req?: HTTPRequest): Promise<{ synced: boolean; supported: boolean; globalEnabled: boolean; error?: string }> {
    try {
        const json = await fetchMiotApi('/api/v1/jsplugin/miot/api/voice-commands', 'GET', undefined, req);
        const cmds: any[] = Array.isArray(json?.data?.commands) ? json.data.commands : [];
        const globalEnabled = json?.data?.enabled !== false;
        const hasEnter = cmds.some(c => c && c.type === 'remote_caller_intercom_enter');
        const hasExit = cmds.some(c => c && c.type === 'remote_caller_intercom_exit');

        if (!hasEnter || !hasExit) {
            if (rules.mode === 'intercom') {
                return { synced: false, supported: false, globalEnabled, error: '当前智能音箱插件未包含连续对讲指令，无法启用连续对讲模式' };
            }
            return { synced: false, supported: false, globalEnabled };
        }

        const enableIntercom = rules.mode === 'intercom';
        const nextCommands = cmds.map(cmd => {
            if (cmd?.type === 'remote_caller_intercom_enter') {
                return {
                    ...cmd,
                    keywords: rules.intercom_enter_keywords,
                    enabled: enableIntercom
                };
            }
            if (cmd?.type === 'remote_caller_intercom_exit') {
                return {
                    ...cmd,
                    keywords: rules.intercom_exit_keywords,
                    enabled: enableIntercom
                };
            }
            return cmd;
        });

        await fetchMiotApi('/api/v1/jsplugin/miot/api/voice-commands', 'POST', { commands: nextCommands }, req);
        return { synced: true, supported: true, globalEnabled };
    } catch (e: any) {
        return { synced: false, supported: false, globalEnabled: false, error: e?.message || String(e) };
    }
}

router.get('/rules', async (req: HTTPRequest) => {
    try {
        const rules = await getReceptionRules();
        const miotInfo = await inspectMiotIntercomCommands(req);
        const merged: ReceptionRules = {
            ...rules,
            intercom_enter_keywords: miotInfo.supported && miotInfo.enterKeywords.length
                ? miotInfo.enterKeywords
                : rules.intercom_enter_keywords,
            intercom_exit_keywords: miotInfo.supported && miotInfo.exitKeywords.length
                ? miotInfo.exitKeywords
                : rules.intercom_exit_keywords
        };
        return jsonResponse({
            success: true,
            data: merged,
            miot_intercom: {
                supported: miotInfo.supported,
                global_enabled: miotInfo.globalEnabled
            }
        });
    } catch (e: any) {
        return jsonResponse({ success: false, error: e.message || String(e) }, 500);
    }
});

router.post('/rules', async (req: HTTPRequest) => {
    try {
        const body = JSON.parse(getReqBodyText(req.body) || '{}');
        const candidate = normalizeRules(body);
        const syncRes = await syncMiotIntercomCommands(candidate, req);

        if (candidate.mode === 'intercom' && !syncRes.synced) {
            return jsonResponse({
                success: false,
                error: syncRes.error || '同步连续对讲指令到智能音箱插件失败'
            }, 400);
        }

        const saved = await saveReceptionRules(candidate);
        return jsonResponse({
            success: true,
            data: saved,
            miot_intercom: {
                supported: syncRes.supported,
                global_enabled: syncRes.globalEnabled,
                synced: syncRes.synced
            }
        });
    } catch (e: any) {
        return jsonResponse({ success: false, error: e.message || String(e) }, 400);
    }
});

// ================= 统一对话历史留存（data/chat_history.json，上限 200 条） =================

async function readJsonArrayFile(file: string): Promise<any[] | null> {
    try {
        const raw: any = await songloft.fs.readFile(file, { encoding: 'utf8' });
        const text = typeof raw === 'string' ? raw : (raw ? new TextDecoder().decode(raw) : '');
        if (!text.trim()) return [];
        const parsed = JSON.parse(text);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return null;
    }
}

async function readChatHistory(): Promise<ChatHistoryItem[]> {
    if (chatHistoryCache) return chatHistoryCache;

    for (const file of [CHAT_HISTORY_FILE, 'chat_history.json']) {
        const parsed = await readJsonArrayFile(file);
        if (parsed !== null) {
            chatHistoryCache = parsed.slice(-CHAT_HISTORY_LIMIT);
            return chatHistoryCache;
        }
    }

    for (const legacyFile of [LEGACY_SENT_HISTORY_FILE, 'sent_history.json']) {
        const legacy = await readJsonArrayFile(legacyFile);
        if (legacy && legacy.length) {
            const migrated: ChatHistoryItem[] = legacy
                .filter(x => x && x.text && x.device_id)
                .map(x => ({
                    id: String(x.id || `sent_${x.timestamp}_${randId(4)}`),
                    type: 'local',
                    timestamp: normalizeTs(x.timestamp),
                    account_id: String(x.account_id || ''),
                    device_id: String(x.device_id || ''),
                    device_name: String(x.device_name || ''),
                    sender_id: String(x.sender_id || ''),
                    sender_name: String(x.sender_name || ''),
                    mode: x.mode === 'tts' ? 'tts' : 'voice',
                    text: String(x.text || '')
                }))
                .slice(-CHAT_HISTORY_LIMIT);
            chatHistoryCache = migrated;
            await writeChatHistory(migrated).catch(() => {});
            return chatHistoryCache;
        }
    }

    chatHistoryCache = [];
    return chatHistoryCache;
}

async function writeChatHistory(list: ChatHistoryItem[]): Promise<void> {
    const trimmed = list.slice(-CHAT_HISTORY_LIMIT);
    chatHistoryCache = trimmed;
    const content = JSON.stringify(trimmed);
    try {
        await songloft.fs.writeFile(CHAT_HISTORY_FILE, content, { encoding: 'utf8' });
    } catch {
        try {
            const fsAny = songloft.fs as any;
            if (typeof fsAny.mkdir === 'function') {
                await fsAny.mkdir('data');
                await songloft.fs.writeFile(CHAT_HISTORY_FILE, content, { encoding: 'utf8' });
                return;
            }
        } catch {}
        await songloft.fs.writeFile('chat_history.json', content, { encoding: 'utf8' });
    }
}

async function appendChatHistory(item: ChatHistoryItem): Promise<boolean> {
    let added = false;
    const task = chatHistoryWriteChain.then(async () => {
        const list = [...(await readChatHistory())];
        if (item.id && list.some(x => x && x.id === item.id)) return;
        if (item.type === 'remote') {
            const dup = list.some(x =>
                x &&
                x.type === 'remote' &&
                String(x.device_id) === String(item.device_id) &&
                x.text === item.text &&
                Math.abs(Number(x.timestamp) - Number(item.timestamp)) <= 3000
            );
            if (dup) return;
        }
        list.push(item);
        list.sort((a, b) => Number(a.timestamp) - Number(b.timestamp));
        await writeChatHistory(list);
        added = true;
    });
    chatHistoryWriteChain = task.catch(err => {
        songloft.log.warn('[chat-history] 写入失败: ' + String(err));
    });
    await task;
    return added;
}

router.get('/history', async (req: HTTPRequest) => {
    try {
        await chatHistoryWriteChain;
        const query = parseQuery(req.query);
        if (query.client_id) {
            const visible = query.visible !== '0';
            updateClientPresence(String(query.client_id), String(query.active_device_id || ''), visible);
        }
        const deviceId = String(query.device_id || '').trim();
        const all = await readChatHistory();
        const data = deviceId ? all.filter(item => String(item.device_id || '') === deviceId) : all;
        return jsonResponse({ success: true, data: data.slice(-CHAT_HISTORY_LIMIT) });
    } catch (e: any) {
        return jsonResponse({ success: false, error: e.message || String(e) }, 500);
    }
});

router.get('/sent-history', async (req: HTTPRequest) => {
    try {
        await chatHistoryWriteChain;
        const query = parseQuery(req.query);
        const deviceId = String(query.device_id || '').trim();
        const all = (await readChatHistory()).filter(item => item.type === 'local');
        const data = deviceId ? all.filter(item => String(item.device_id || '') === deviceId) : all;
        return jsonResponse({ success: true, data: data.slice(-CHAT_HISTORY_LIMIT) });
    } catch (e: any) {
        return jsonResponse({ success: false, error: e.message || String(e) }, 500);
    }
});

router.post('/sent-history', async (req: HTTPRequest) => {
    try {
        const body = JSON.parse(getReqBodyText(req.body) || '{}');
        const text = String(body.text || '').trim();
        const deviceId = String(body.device_id || '').trim();
        if (!text || !deviceId) {
            return jsonResponse({ success: false, error: 'text and device_id required' }, 400);
        }
        const entry: ChatHistoryItem = {
            id: String(body.id || `sent_${Date.now()}_${randId(6)}`),
            type: 'local',
            timestamp: normalizeTs(body.timestamp),
            account_id: String(body.account_id || ''),
            device_id: deviceId,
            device_name: String(body.device_name || '小爱音箱'),
            sender_id: String(body.sender_id || '').trim(),
            sender_name: String(body.sender_name || '').trim().slice(0, 24),
            mode: body.mode === 'tts' ? 'tts' : 'voice',
            text
        };
        await appendChatHistory(entry);
        return jsonResponse({ success: true, data: entry });
    } catch (e: any) {
        return jsonResponse({ success: false, error: e.message || String(e) }, 400);
    }
});

// ================= 消息过滤、定向推送匹配与后端「。」打断 =================

function stripLeadingPunct(text: string): string {
    return String(text || '').replace(/^[\s，,。\.：:、！!？?]+/, '').trim();
}

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractTargetAlias(
    text: string,
    aliases: string[],
    mode: 'loose' | 'strict' | 'gei_only'
): { targetAlias: string; content: string } {
    const clean = stripLeadingPunct(text);
    if (!clean || !aliases.length) return { targetAlias: '', content: clean };

    for (const alias of aliases) {
        const esc = escapeRegExp(alias);
        let match: RegExpMatchArray | null = null;
        if (mode === 'gei_only') {
            match = clean.match(new RegExp(`^给\\s*${esc}(?:[\\s，,。\\.：:、！!？?]+|$)`))
                || clean.match(new RegExp(`^给\\s*${esc}(.+)`));
        } else if (mode === 'strict') {
            match = clean.match(new RegExp(`^给\\s*${esc}`))
                || clean.match(new RegExp(`^${esc}[\\s，,。\\.：:、！!？?]+`));
        } else {
            match = clean.match(new RegExp(`^(?:给\\s*)?${esc}`));
        }
        if (match) {
            const matchedPrefix = clean.startsWith('给')
                ? clean.match(new RegExp(`^给\\s*${esc}`))?.[0] || match[0]
                : (clean.match(new RegExp(`^${esc}`))?.[0] || match[0]);
            const rest = stripLeadingPunct(clean.slice(matchedPrefix.length));
            return {
                targetAlias: alias,
                content: rest || clean
            };
        }
    }
    return { targetAlias: '', content: clean };
}

function parseKeywordModeMessage(
    rawText: string,
    prefixes: string[],
    aliases: string[],
    enableTargeted: boolean
): { matched: boolean; content: string; targetAlias: string } {
    const text = rawText.trim();
    const sortedPrefixes = [...prefixes].filter(Boolean).sort((a, b) => b.length - a.length);
    if (!text || !sortedPrefixes.length) return { matched: false, content: '', targetAlias: '' };

    for (const kw of sortedPrefixes) {
        if (text.startsWith(kw)) {
            const afterKw = stripLeadingPunct(text.slice(kw.length));
            if (!afterKw) return { matched: false, content: '', targetAlias: '' };
            if (enableTargeted && aliases.length) {
                const { targetAlias, content } = extractTargetAlias(afterKw, aliases, 'loose');
                return { matched: true, content, targetAlias };
            }
            return { matched: true, content: afterKw, targetAlias: '' };
        }
    }

    if (enableTargeted && aliases.length) {
        for (const alias of aliases) {
            const m = text.match(new RegExp(`^(?:给\\s*)?${escapeRegExp(alias)}[\\s，,：:]*`));
            if (!m) continue;
            const afterAlias = text.slice(m[0].length);
            for (const kw of sortedPrefixes) {
                if (afterAlias.startsWith(kw)) {
                    const rest = stripLeadingPunct(afterAlias.slice(kw.length));
                    if (!rest) return { matched: false, content: '', targetAlias: '' };
                    return { matched: true, content: rest, targetAlias: alias };
                }
            }
        }
    }

    return { matched: false, content: '', targetAlias: '' };
}

async function resolveAccountIdForDevice(deviceId: string): Promise<string> {
    const did = String(deviceId || '').trim();
    if (!did) return '';
    if (deviceAccountMap[did] && Date.now() - deviceAccountFetchedAt < 10 * 60 * 1000) {
        return deviceAccountMap[did];
    }
    try {
        const json = await fetchMiotApi('/api/v1/jsplugin/miot/mina/devices', 'GET');
        const accounts: any[] = Array.isArray(json?.data) ? json.data : [];
        for (const acc of accounts) {
            const aid = String(acc?.account_id || '').trim();
            const devs: any[] = Array.isArray(acc?.devices) ? acc.devices : [];
            for (const d of devs) {
                if (d?.deviceID && aid) deviceAccountMap[String(d.deviceID)] = aid;
            }
        }
        deviceAccountFetchedAt = Date.now();
        return deviceAccountMap[did] || '';
    } catch {
        return deviceAccountMap[did] || '';
    }
}

async function interruptXiaoAiBackend(accountId: string, deviceId: string): Promise<void> {
    const did = String(deviceId || '').trim();
    if (!did) return;
    const now = Date.now();
    if (now - (lastBackendInterruptByDevice[did] || 0) < 2000) return;
    lastBackendInterruptByDevice[did] = now;

    const aid = String(accountId || '').trim() || await resolveAccountIdForDevice(did);
    if (!aid) return;

    try {
        await fetchMiotApi('/api/v1/jsplugin/miot/mina/tts', 'POST', {
            account_id: aid,
            device_id: did,
            text: '。'
        });
    } catch (e) {
        songloft.log.warn('[interrupt] 后端打断小爱失败: ' + String(e));
    }
}

function markIncomingSeen(key: string): boolean {
    if (seenIncomingKeys.has(key)) return false;
    seenIncomingKeys.add(key);
    if (seenIncomingKeys.size > 300) {
        const oldest = seenIncomingKeys.values().next().value;
        if (oldest) seenIncomingKeys.delete(oldest);
    }
    return true;
}

async function handleIncomingRemoteMessage(input: {
    source: 'webhook' | 'intercom';
    id?: string;
    timestamp: number;
    account_id: string;
    device_id: string;
    device_name: string;
    text: string;
}): Promise<void> {
    const rules = await getReceptionRules();
    const rawText = String(input.text || '').trim();
    const deviceId = String(input.device_id || '').trim();
    if (!rawText || !deviceId) return;

    const isActivelyViewed = isDeviceActivelyViewed(deviceId);
    const allowForegroundDirect = Boolean(rules.foreground_direct_receive && isActivelyViewed);

    if (input.source === 'intercom' && rules.mode !== 'intercom') return;
    if (input.source === 'webhook' && rules.mode === 'intercom') {
        if (!allowForegroundDirect) return;
    }

    // 始终默认过滤触屏音箱静默下发的「退出」（兼容旧「返回桌面」）
    const cleanForIgnore = rawText.replace(/[。！!？?.\s]/g, '');
    if (cleanForIgnore === '退出' || cleanForIgnore === '返回桌面') {
        return;
    }

    if (input.source === 'webhook' && rules.mode === 'intercom') {
        if (rules.intercom_enter_keywords.includes(cleanForIgnore) || rules.intercom_exit_keywords.includes(cleanForIgnore)) {
            return;
        }
        await new Promise(resolve => setTimeout(resolve, 350));
    }

    const ts = normalizeTs(input.timestamp);
    if (!markIncomingSeen(`${input.source}:${deviceId}:${ts}:${rawText}`)) return;

    const pushDevices = rules.targeted_push ? await listPushDevices() : [];
    const aliasList = Array.from(
        new Set(pushDevices.map(d => String(d.deviceName || '').trim()).filter(Boolean))
    ).sort((a, b) => b.length - a.length);

    let finalContent = rawText;
    let targetAlias = '';
    let shouldPush = true;

    if (rules.mode === 'keyword') {
        const parsed = parseKeywordModeMessage(rawText, rules.keyword_prefixes, aliasList, rules.targeted_push);
        if (parsed.matched) {
            finalContent = parsed.content;
            targetAlias = parsed.targetAlias;
        } else if (allowForegroundDirect) {
            finalContent = rawText;
            targetAlias = '';
            shouldPush = false;
        } else {
            return;
        }
    } else if (rules.mode === 'intercom') {
        if (input.source === 'webhook') {
            finalContent = rawText;
            targetAlias = '';
            shouldPush = false;
        } else if (rules.targeted_push && aliasList.length) {
            const extracted = extractTargetAlias(rawText, aliasList, 'strict');
            finalContent = extracted.content;
            targetAlias = extracted.targetAlias;
        }
    } else {
        if (rules.targeted_push && aliasList.length) {
            const extracted = extractTargetAlias(rawText, aliasList, 'gei_only');
            finalContent = extracted.content;
            targetAlias = extracted.targetAlias;
        }
    }

    if (rules.mode === 'keyword' || rules.mode === 'intercom') {
        if (!isActivelyViewed) {
            interruptXiaoAiBackend(input.account_id, deviceId).catch(() => {});
        }
    }

    const added = await appendChatHistory({
        id: input.id || `remote_${deviceId}_${ts}_${randId(4)}`,
        type: 'remote',
        timestamp: ts,
        account_id: input.account_id || '',
        device_id: deviceId,
        device_name: input.device_name || '',
        mode: rules.mode,
        target_alias: targetAlias,
        text: finalContent
    });
    if (!added || !shouldPush) return;

    const pushSettings = await getPushSettings();
    const excludeClientIds = pushSettings.mute_when_open ? getOpenClientIds() : [];
    const aliases = await getSpeakerAliases();
    const displaySpeaker = (deviceId && aliases[deviceId]) || input.device_name;

    await sendPushNotification(
        {
            title: displaySpeaker ? `${displaySpeaker}` : '远程呼唤',
            body: finalContent,
            tag: `xiaoai-${deviceId}-${ts}`,
            url: '/api/v1/jsplugin/remote-caller/'
        },
        {
            deviceName: targetAlias || undefined,
            excludeClientIds
        }
    );
}

// ================= miot Webhook 自动注册与接收 =================

async function syncMiotWebhook(patToken: string): Promise<void> {
    const hostUrl = (await songloft.plugin.getHostUrl()).replace(/\/$/, '');
    const hooksApi = `${hostUrl}/api/v1/jsplugin/miot/api/conversation/webhooks`;
    const targetUrl = `${hostUrl}/api/v1/jsplugin/remote-caller/webhook?access_token=${encodeURIComponent(patToken)}`;
    const headers = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${patToken}`
    };

    try {
        const listRes = await fetch(hooksApi, { method: 'GET', headers });
        if (!listRes.ok) return;
        const listJson: any = await listRes.json().catch(() => null);
        const oldHooks = (Array.isArray(listJson?.data) ? listJson.data : [])
            .filter((h: any) => h && h.name === WEBHOOK_NAME);

        if (oldHooks.length === 1 && oldHooks[0].url === targetUrl) return;

        for (const old of oldHooks) {
            if (!old?.id) continue;
            const del = await fetch(`${hooksApi}/${encodeURIComponent(old.id)}`, { method: 'DELETE', headers }).catch(() => null);
            if (!del || !del.ok) {
                await fetch(`${hooksApi}?id=${encodeURIComponent(old.id)}`, { method: 'DELETE', headers }).catch(() => null);
            }
        }

        await fetch(hooksApi, {
            method: 'POST',
            headers,
            body: JSON.stringify({ name: WEBHOOK_NAME, url: targetUrl })
        });
    } catch (e) {
        songloft.log.warn('[webhook] 自动同步失败: ' + String(e));
    }
}

router.post('/webhook', async (req: HTTPRequest) => {
    try {
        const payload = JSON.parse(getReqBodyText(req.body) || '{}');
        const list: any[] = Array.isArray(payload.messages) ? payload.messages : [];

        for (const item of list) {
            const deviceId = String(item?.device_id || payload.device_id || '').trim();
            const deviceName = String(item?.device_name || payload.device_name || '').trim();
            const accountId = String(item?.account_id || payload.account_id || '').trim();
            const ts = normalizeTs(item?.message?.timestamp_ms || item?.timestamp);
            const answers: any[] = Array.isArray(item?.message?.response?.answer)
                ? item.message.response.answer
                : [];
            const text = String(answers.find((a: any) => a?.question)?.question || item?.query || '').trim();

            if (!text || !deviceId) continue;

            await handleIncomingRemoteMessage({
                source: 'webhook',
                timestamp: ts,
                account_id: accountId,
                device_id: deviceId,
                device_name: deviceName,
                text
            });
        }
        return jsonResponse({ success: true });
    } catch (e: any) {
        songloft.log.warn('[webhook] 推送处理失败: ' + String(e));
        return jsonResponse({ success: false, error: e.message || String(e) }, 400);
    }
});

// ================= Web Push 订阅、设置、设备管理与测试路由 =================

router.get('/push/config', async () => {
    try {
        return jsonResponse({ success: true, publicKey: await getVapidPublicKey() });
    } catch (e: any) {
        return jsonResponse({ success: false, error: e.message || String(e) }, 500);
    }
});

router.get('/push/settings', async () => {
    try {
        return jsonResponse({ success: true, data: await getPushSettings() });
    } catch (e: any) {
        return jsonResponse({ success: false, error: e.message || String(e) }, 500);
    }
});

router.post('/push/settings', async (req: HTTPRequest) => {
    try {
        const payload = JSON.parse(getReqBodyText(req.body) || '{}');
        const saved = await savePushSettings({
            mute_when_open: payload.mute_when_open
        });
        return jsonResponse({ success: true, data: saved });
    } catch (e: any) {
        return jsonResponse({ success: false, error: e.message || String(e) }, 400);
    }
});

router.post('/push/subscribe', async (req: HTTPRequest) => {
    try {
        const savedPat = await getValidSavedPat();
        if (!savedPat) {
            return jsonResponse({ success: false, error: '版本已更新，请先回 Songloft 重新创建 PWA' }, 400);
        }
        const payload = JSON.parse(getReqBodyText(req.body));
        await savePushSubscription({
            endpoint: payload.endpoint,
            expirationTime: payload.expirationTime ?? null,
            keys: payload.keys,
            meta: {
                clientId: String(payload.client_id || '').trim(),
                deviceName: String(payload.device_name || '').trim(),
                osInfo: String(payload.os_info || '').trim()
            }
        });
        await syncMiotWebhook(savedPat.token);
        return jsonResponse({ success: true });
    } catch (e: any) {
        return jsonResponse({ success: false, error: e.message || String(e) }, 400);
    }
});

router.get('/push/devices', async () => {
    try {
        const devices = await listPushDevices();
        return jsonResponse({ success: true, data: devices, count: devices.length });
    } catch (e: any) {
        return jsonResponse({ success: false, error: e.message || String(e) }, 500);
    }
});

router.post('/push/devices/rename', async (req: HTTPRequest) => {
    try {
        const payload = JSON.parse(getReqBodyText(req.body) || '{}');
        const ok = await renamePushDevice({
            id: String(payload.id || ''),
            clientId: String(payload.client_id || ''),
            deviceName: String(payload.device_name || '')
        });
        if (!ok) return jsonResponse({ success: false, error: '未找到设备或名称无效' }, 400);
        return jsonResponse({ success: true });
    } catch (e: any) {
        return jsonResponse({ success: false, error: e.message || String(e) }, 400);
    }
});

router.post('/push/devices/remove', async (req: HTTPRequest) => {
    try {
        const payload = JSON.parse(getReqBodyText(req.body) || '{}');
        const ok = await removePushDeviceById(String(payload.id || ''));
        if (!ok) return jsonResponse({ success: false, error: '未找到要移除的设备' }, 404);
        return jsonResponse({ success: true });
    } catch (e: any) {
        return jsonResponse({ success: false, error: e.message || String(e) }, 400);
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

// ================= 音频转码与触屏音箱静默退出 =================

let cachedSilenceBytes: Uint8Array | null = null;
let stopPlayTimer: any = null;
let backHomeTimer: any = null;

const TOKEN_TTL_MS = 30 * 60 * 1000;
const UBUS_URL = 'https://api2.mina.mi.com/remote/ubus';
const micoTokenCache: Record<string, { userId: string; serviceToken: string; ts: number }> = {};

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
        songloft.log.warn('读取 static/silence.mp3 失败，将跳过静音拼接: ' + e);
        return null;
    }
}

function isTouchScreenSpeaker(hardware: string, deviceName: string): boolean {
    const hw = String(hardware || '').trim().toUpperCase();
    const name = String(deviceName || '').trim();
    if (/^(LX04|X06|X08|X10)/.test(hw)) return true;
    if (/触屏|家庭屏/.test(name)) return true;
    return false;
}

function extractCookieValue(headers: any, name: string): string {
    if (!headers) return '';
    let list: string[] = [];
    try {
        if (typeof headers.getSetCookie === 'function') {
            const arr = headers.getSetCookie();
            if (Array.isArray(arr) && arr.length) list = arr;
        }
    } catch {}
    if (!list.length) {
        try {
            const v = typeof headers.get === 'function' ? headers.get('Set-Cookie') : '';
            if (v) list = [v];
        } catch {}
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
        songloft.log.warn('宿主缺少 SHA1 加密原语，无法换取 micoapi token');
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
    try { d = JSON.parse(raw1); } catch {}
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
        songloft.log.warn('获取小米云凭据失败: ' + e);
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
            'message=' + encodeURIComponent(JSON.stringify({ tts: 0, nlp: 1, nlp_text: '退出' })),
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
            try { data = JSON.parse(text); } catch {}

            const ok = resp.status >= 200 && resp.status < 300 && (data?.code === 0 || data?.code === '0');
            if (!ok) {
                songloft.log.warn(`触屏「退出」未受理: HTTP ${resp.status} / ${text.slice(0, 200)}`);
            }
            return ok;
        } catch (err) {
            songloft.log.warn('触屏「退出」请求异常: ' + err);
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
        songloft.log.error('停止小爱音箱循环播放失败: ' + err);
    }
}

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

        const isMp4 = base64Str.slice(4, 12).includes('ZnR5c');
        const rawFile = isMp4 ? 'voice_raw.m4a' : 'voice_raw.webm';
        await songloft.fs.writeFile(rawFile, base64Str, { encoding: 'base64' });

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
        songloft.log.error('转码处理失败: ' + e.toString());
        return jsonResponse({ success: false, error: e.toString() }, 500);
    }
});

function onInit(): void {
    songloft.comm.onMessage('miot.intercom.message', async (payload: any, from: string) => {
        if (from !== 'miot') throw new Error('untrusted intercom sender: ' + from);
        await handleIncomingRemoteMessage({
            source: 'intercom',
            id: String(payload?.id || ''),
            timestamp: normalizeTs(payload?.timestamp),
            account_id: String(payload?.account_id || ''),
            device_id: String(payload?.device_id || ''),
            device_name: String(payload?.device_name || ''),
            text: String(payload?.text || payload?.query || '').trim()
        });
        return { stored: true };
    });

    songloft.comm.onMessage('miot.intercom.mode', async (_payload: any, from: string) => {
        if (from !== 'miot') throw new Error('untrusted intercom sender: ' + from);
        return { ok: true };
    });

    setTimeout(async () => {
        await readChatHistory().catch(() => {});
        if ((await getPushSubscriptionCount()) > 0) {
            const savedPat = await getValidSavedPat();
            if (savedPat) await syncMiotWebhook(savedPat.token);
        }
    }, 3000);
    songloft.log.info('remote-caller initialized');
}

function onDeinit(): void {
    songloft.log.info('remote-caller deinitialized');
}

function onHTTPRequest(req: HTTPRequest): HTTPResponse | Promise<HTTPResponse> {
    return router.handle(req);
}

// @ts-expect-error
globalThis.onInit = onInit;
// @ts-expect-error
globalThis.onDeinit = onDeinit;
// @ts-expect-error
globalThis.onHTTPRequest = onHTTPRequest;