import path from 'path';
import fs from 'fs';
import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
  Browsers,
  type proto,
  type WASocket,
} from '@whiskeysockets/baileys';
import { getSettings } from './moderationEngine.ts';
import {
  clearCompanionMemory,
  getCompanionFemaleResponse,
  getCompanionMultimodalResponse,
} from './aiEngine.ts';
import { COMPANION_SESSIONS_DIR } from './storagePaths.ts';
import { recordConnectionOpen, recordDisconnectEvent } from './connectionDiagnostics.ts';

if (!fs.existsSync(COMPANION_SESSIONS_DIR)) {
  fs.mkdirSync(COMPANION_SESSIONS_DIR, { recursive: true });
}

export interface CompanionRecentChat {
  id: string;
  chatJid: string;
  chatName: string;
  senderName: string;
  isGroup: boolean;
  userText: string;
  botReply: string;
  provider: string;
  timestamp: number;
}

export interface CompanionBotState {
  status: 'disconnected' | 'connecting' | 'pairing' | 'connected';
  step: 'idle' | 'initializing' | 'waiting_for_phone' | 'connected' | 'error';
  stepMessage: string;
  lastConnectionStatus: string;
  phoneNumber: string;
  pairingCode: string;
  qrCodeDataUrl: string;
  pairingStartedAt: number;
  user: any;
  repliesSent: number;
  inboxReplies: number;
  groupReplies: number;
  groups: Array<{ id: string; name: string; participants: number }>;
  recentChats: CompanionRecentChat[];
  lastError: string | null;
}

const companionState: CompanionBotState = {
  status: 'disconnected',
  step: 'idle',
  stepMessage: 'দ্বিতীয় AI অ্যাকাউন্ট সংযোগের জন্য প্রস্তুত',
  lastConnectionStatus: 'Ready to connect 2nd account',
  phoneNumber: '',
  pairingCode: '',
  qrCodeDataUrl: '',
  pairingStartedAt: 0,
  user: null,
  repliesSent: 0,
  inboxReplies: 0,
  groupReplies: 0,
  groups: [],
  recentChats: [],
  lastError: null,
};

const COMPANION_CODE_VALIDITY_SEC = 120;
const COMPANION_COOLDOWN_SEC = 60;
const WA_VERSION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

let companionSock: WASocket | null = null;
let activeCompanionToken = 0;
let companionReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let companionExpiryTimer: ReturnType<typeof setTimeout> | null = null;
let isRestoringCompanion = false;
let companionVerifyPending = false;
let pairingInFlight: Promise<{ pairingCode: string; qrCode: string }> | null = null;
let pairingInFlightPhone = '';
let manualDisconnect = false;
let reconnectAttempts = 0;
let lastPairingRequestAt = 0;
let pendingCompanionCredsSave: Promise<void> = Promise.resolve();
let cachedCompanionWaVersion: { version: [number, number, number]; fetchedAt: number } | null = null;
let primaryJidGetter: () => string | undefined = () => undefined;

const logger = pino({ level: 'silent' });
const processedMsgIds = new Set<string>();
const lastReplyAtByChat = new Map<string, number>();
const inFlightChats = new Set<string>();
const groupSubjectCache = new Map<string, string>();
let recentGlobalReplyTimestamps: number[] = [];

function checkAndRecordGlobalAntiBanQuota(): boolean {
  const now = Date.now();
  recentGlobalReplyTimestamps = recentGlobalReplyTimestamps.filter((ts) => now - ts < 3600_000);
  const lastMinuteCount = recentGlobalReplyTimestamps.filter((ts) => now - ts < 60_000).length;
  if (lastMinuteCount >= 8 || recentGlobalReplyTimestamps.length >= 40) {
    return false;
  }
  return true;
}

function clearCompanionReconnectTimer() {
  if (companionReconnectTimer) {
    clearTimeout(companionReconnectTimer);
    companionReconnectTimer = null;
  }
}

function clearCompanionExpiryTimer() {
  if (companionExpiryTimer) {
    clearTimeout(companionExpiryTimer);
    companionExpiryTimer = null;
  }
}

function isCompanionSocketAlive(sock: WASocket | null): boolean {
  if (!sock) return false;
  const ws = (sock as any).ws;
  if (!ws) return false;
  return Boolean(ws.isOpen || ws.isConnecting);
}

function getCompanionTimingFields() {
  const now = Date.now();
  const pairingExpiresAt =
    companionState.status === 'pairing' && companionState.pairingStartedAt > 0
      ? companionState.pairingStartedAt + COMPANION_CODE_VALIDITY_SEC * 1000
      : 0;
  const remainingSeconds =
    pairingExpiresAt > now ? Math.max(0, Math.ceil((pairingExpiresAt - now) / 1000)) : 0;

  const cooldownUntil =
    lastPairingRequestAt > 0 ? lastPairingRequestAt + COMPANION_COOLDOWN_SEC * 1000 : 0;
  const cooldownSeconds =
    cooldownUntil > now ? Math.max(0, Math.ceil((cooldownUntil - now) / 1000)) : 0;

  return {
    remainingSeconds,
    codeTotalSeconds: COMPANION_CODE_VALIDITY_SEC,
    cooldownSeconds,
    cooldownTotalSeconds: COMPANION_COOLDOWN_SEC,
    pairingExpiresAt,
    cooldownUntil,
  };
}

function expireCompanionPairingIfNeeded(forceExpire = false) {
  if (companionState.status !== 'pairing') return;
  const now = Date.now();
  const expired =
    forceExpire ||
    !companionState.pairingStartedAt ||
    now - companionState.pairingStartedAt >= COMPANION_CODE_VALIDITY_SEC * 1000;
  if (!expired) return;

  clearCompanionExpiryTimer();
  companionState.status = 'disconnected';
  companionState.step = 'idle';
  companionState.stepMessage = '২য় অ্যাকাউন্টের কোডের মেয়াদ (০২:০০) শেষ হয়েছে। নতুন কোড নিন।';
  companionState.lastConnectionStatus = 'Companion code expired';
  companionState.pairingCode = '';
  companionState.qrCodeDataUrl = '';
  companionState.pairingStartedAt = 0;

  if (companionSock && !isVerifiedCompanionCreds(companionSock.authState?.creds)) {
    destroyCompanionSocket();
  }
}

function scheduleCompanionExpiryTimer() {
  clearCompanionExpiryTimer();
  if (!companionState.pairingStartedAt || companionState.status !== 'pairing') return;
  const ms = Math.max(
    100,
    companionState.pairingStartedAt + COMPANION_CODE_VALIDITY_SEC * 1000 - Date.now()
  );
  companionExpiryTimer = setTimeout(() => {
    companionExpiryTimer = null;
    expireCompanionPairingIfNeeded(true);
  }, ms);
}

function queueCompanionCredsSave(saveCreds: () => Promise<void>, socketToken: number): Promise<void> {
  if (socketToken !== activeCompanionToken) return Promise.resolve();
  pendingCompanionCredsSave = pendingCompanionCredsSave
    .catch(() => {})
    .then(async () => {
      if (socketToken === activeCompanionToken) {
        await saveCreds();
      }
    });
  return pendingCompanionCredsSave;
}

function withCompanionTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Operation timed out')), timeoutMs);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

function isVerifiedCompanionCreds(creds: any): boolean {
  return Boolean(creds?.registered || (creds?.me?.id && creds?.account));
}

function hasRegisteredCompanionCreds(): boolean {
  try {
    const credsPath = path.join(COMPANION_SESSIONS_DIR, 'creds.json');
    if (!fs.existsSync(credsPath)) return false;
    const content = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
    return isVerifiedCompanionCreds(content);
  } catch {
    return false;
  }
}

function wipeCompanionSessionsDir() {
  try {
    fs.rmSync(COMPANION_SESSIONS_DIR, { recursive: true, force: true });
    fs.mkdirSync(COMPANION_SESSIONS_DIR, { recursive: true });
  } catch {}
}

async function resolveCompanionWaVersion(): Promise<[number, number, number]> {
  if (cachedCompanionWaVersion && Date.now() - cachedCompanionWaVersion.fetchedAt < WA_VERSION_CACHE_TTL_MS) {
    return cachedCompanionWaVersion.version;
  }
  try {
    const waWeb = await withCompanionTimeout(fetchLatestWaWebVersion({}), 3500);
    if (Array.isArray(waWeb?.version) && waWeb.version.length === 3) {
      cachedCompanionWaVersion = { version: waWeb.version as [number, number, number], fetchedAt: Date.now() };
      return cachedCompanionWaVersion.version;
    }
  } catch {}
  try {
    const fallback = await withCompanionTimeout(fetchLatestBaileysVersion(), 3500);
    if (Array.isArray(fallback?.version) && fallback.version.length === 3) {
      cachedCompanionWaVersion = { version: fallback.version as [number, number, number], fetchedAt: Date.now() };
      return cachedCompanionWaVersion.version;
    }
  } catch {}
  return cachedCompanionWaVersion?.version || [2, 3000, 1054933766];
}

function destroyCompanionSocket() {
  clearCompanionReconnectTimer();
  activeCompanionToken += 1;
  if (companionSock) {
    const old = companionSock;
    companionSock = null;
    try {
      old.ev.removeAllListeners('connection.update');
      old.ev.removeAllListeners('creds.update');
      old.ev.removeAllListeners('messages.upsert');
      old.end(undefined);
    } catch {
      // ignore cleanup error
    }
  }
}

function scheduleCompanionReconnect(delayMs: number) {
  if (manualDisconnect || companionReconnectTimer) return;
  companionReconnectTimer = setTimeout(() => {
    companionReconnectTimer = null;
    if (!manualDisconnect && !pairingInFlight) {
      restoreCompanionSession().catch(() => {});
    }
  }, delayMs);
}

function cleanPhoneDigits(jidOrPhone?: string): string {
  if (!jidOrPhone) return '';
  return String(jidOrPhone).split(':')[0].split('@')[0].replace(/\D/g, '');
}

function inferCompanionCountryCode(cleanPhone: string): string {
  if (cleanPhone.startsWith('880')) return 'BD';
  if (cleanPhone.startsWith('91')) return 'IN';
  if (cleanPhone.startsWith('92')) return 'PK';
  if (cleanPhone.startsWith('966')) return 'SA';
  if (cleanPhone.startsWith('971')) return 'AE';
  if (cleanPhone.startsWith('60')) return 'MY';
  if (cleanPhone.startsWith('65')) return 'SG';
  if (cleanPhone.startsWith('44')) return 'GB';
  if (cleanPhone.startsWith('1')) return 'US';
  return 'BD';
}

function formatAndValidatePhone(inputPhone: string): { valid: boolean; cleanPhone: string; error?: string } {
  if (!inputPhone) {
    return { valid: false, cleanPhone: '', error: 'দ্বিতীয় অ্যাকাউন্টের ফোন নম্বর লিখুন (যেমন: 88017XXXXXXXX)' };
  }
  let clean = String(inputPhone).replace(/\D/g, '');
  if (clean.startsWith('00')) clean = clean.slice(2);
  if (clean.startsWith('88001') && clean.length === 14) {
    clean = '880' + clean.slice(4);
  } else if (clean.startsWith('910') && clean.length === 13) {
    clean = '91' + clean.slice(3);
  } else if (clean.startsWith('1') && clean.length === 10) {
    clean = '880' + clean;
  } else if (clean.startsWith('01') && clean.length === 11) {
    clean = '88' + clean;
  }
  if (clean.length < 10 || clean.length > 15) {
    return {
      valid: false,
      cleanPhone: clean,
      error: 'সঠিক আন্তর্জাতিক ফোন নম্বর দিন (যেমন: 88017XXXXXXXX বা 017XXXXXXXX)',
    };
  }
  return { valid: true, cleanPhone: clean };
}

function attachPairingIqObserver(sock: WASocket) {
  const ws = (sock as any)?.ws;
  let settled = false;
  let resolvedValue: { accepted: boolean; errorCode?: number; errorText?: string } | null = null;
  let notify: ((val: { accepted: boolean; errorCode?: number; errorText?: string }) => void) | null = null;

  const finish = (val: { accepted: boolean; errorCode?: number; errorText?: string }) => {
    if (settled) return;
    settled = true;
    resolvedValue = val;
    try {
      ws?.off?.('CB:iq', onIq);
    } catch {}
    if (notify) {
      notify(val);
      notify = null;
    }
  };

  const onIq = (node: any) => {
    const type = node?.attrs?.type;
    if (type === 'error') {
      const children = Array.isArray(node?.content) ? node.content : [];
      const errChild = children.find((c: any) => c?.tag === 'error') || node;
      const errCode = Number(errChild?.attrs?.code || node?.attrs?.code || 400);
      const errText = String(errChild?.attrs?.text || node?.attrs?.text || 'WhatsApp rejected pairing request');
      finish({ accepted: false, errorCode: Number.isFinite(errCode) ? errCode : 400, errorText: errText });
    } else if (type === 'result' && node?.attrs?.from === 's.whatsapp.net') {
      finish({ accepted: true });
    }
  };

  try {
    ws?.on?.('CB:iq', onIq);
  } catch {}

  return {
    waitForResult(timeoutMs = 2400): Promise<{ accepted: boolean; errorCode?: number; errorText?: string }> {
      if (settled && resolvedValue) {
        return Promise.resolve(resolvedValue);
      }
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          finish({ accepted: true });
        }, timeoutMs);
        notify = (val) => {
          clearTimeout(timer);
          resolve(val);
        };
      });
    },
    cleanup() {
      try {
        ws?.off?.('CB:iq', onIq);
      } catch {}
    },
  };
}

function unwrapMessageContent(content: proto.IMessage | null | undefined): proto.IMessage | undefined {
  if (!content) return undefined;
  let current: any = content;
  for (let i = 0; i < 4; i++) {
    if (current?.ephemeralMessage?.message) current = current.ephemeralMessage.message;
    else if (current?.viewOnceMessage?.message) current = current.viewOnceMessage.message;
    else if (current?.viewOnceMessageV2?.message) current = current.viewOnceMessageV2.message;
    else if (current?.viewOnceMessageV2Extension?.message) current = current.viewOnceMessageV2Extension.message;
    else if (current?.documentWithCaptionMessage?.message) current = current.documentWithCaptionMessage.message;
    else break;
  }
  return current as proto.IMessage;
}

function isLikelyQuestionOrGreeting(text: string, botDisplayName: string): boolean {
  const lower = text.toLowerCase().trim();
  if (!lower) return false;
  if (lower.includes('?')) return true;

  const firstWordOfBot = botDisplayName
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .trim()
    .split(/\s+/)[0];
  if (firstWordOfBot && firstWordOfBot.length >= 2 && lower.includes(firstWordOfBot)) {
    return true;
  }

  const conversationalHints = [
    'কেমন আছ',
    'কেমন আছেন',
    'কি করো',
    'কী করো',
    'কি খবর',
    'কী খবর',
    'সালাম',
    'assalamu',
    'salam',
    'hello',
    'hi ',
    'hey',
    'হ্যালো',
    'হাই',
    'ভালোবাসি',
    'love you',
    'miss you',
    'মিস করি',
    'মিস করছি',
    'বলো',
    'বলতো',
    'বলোতো',
    'শুনো',
    'জানু',
    'জান ',
    'সোনা',
    'বাবু',
    'কেন',
    'কিভাবে',
    'কীভাবে',
    'কোথায়',
    'কখন',
    'কত',
    'কোনটা',
    'ব্যাখ্যা',
    'মানে কি',
    'ki koro',
    'kemon acho',
    'kmn acho',
    'kmn aso',
  ];
  if (lower === 'hi' || lower === 'hello' || lower === 'hey' || lower === 'হাই' || lower === 'হ্যালো') {
    return true;
  }
  return conversationalHints.some((hint) => lower.includes(hint));
}

async function handleCompanionIncomingMessage(sock: WASocket, msg: proto.IWebMessageInfo) {
  const settings = getSettings();
  if (settings.companionEnabled === false) return;

  const msgId = msg.key?.id;
  const remoteJid = msg.key?.remoteJid;
  if (!remoteJid || !msgId) return;
  if (msg.key?.fromMe) return;
  if (
    remoteJid === 'status@broadcast' ||
    remoteJid.endsWith('@broadcast') ||
    remoteJid.endsWith('@newsletter')
  ) {
    return;
  }

  if (processedMsgIds.has(msgId)) return;
  processedMsgIds.add(msgId);
  if (processedMsgIds.size > 1000) {
    const first = processedMsgIds.values().next().value;
    if (first) processedMsgIds.delete(first);
  }

  const isGroup = remoteJid.endsWith('@g.us');
  if (!isGroup && settings.companionInboxReply === false) return;
  if (isGroup && settings.companionGroupReply === false) return;

  // Optional per-group allowlist
  if (isGroup && Array.isArray(settings.companionAllowedGroups) && settings.companionAllowedGroups.length > 0) {
    if (!settings.companionAllowedGroups.includes(remoteJid)) return;
  }

  const rawSenderJid = isGroup ? msg.key?.participant || remoteJid : remoteJid;
  const senderPhone = cleanPhoneDigits(rawSenderJid);
  const myPhone = cleanPhoneDigits(sock.user?.id);
  const myLidPhone = cleanPhoneDigits((sock.user as any)?.lid);
  const primaryBotPhone = cleanPhoneDigits(primaryJidGetter());

  // Prevent bot-to-bot ping-pong loop between Primary Security Bot & Secondary Companion Bot
  if (senderPhone && (senderPhone === myPhone || senderPhone === myLidPhone || (primaryBotPhone && senderPhone === primaryBotPhone))) {
    return;
  }

  const unwrapped = unwrapMessageContent(msg.message);
  if (!unwrapped) return;

  // Ignore reaction/protocol/sticker/poll-update/call spam cleanly (Companion ONLY chats)
  if (
    unwrapped.reactionMessage ||
    unwrapped.protocolMessage ||
    unwrapped.stickerMessage ||
    unwrapped.pollUpdateMessage
  ) {
    return;
  }

  const textBody = (
    unwrapped.conversation ||
    unwrapped.extendedTextMessage?.text ||
    unwrapped.imageMessage?.caption ||
    unwrapped.videoMessage?.caption ||
    ''
  ).trim();

  const hasAudio = Boolean(unwrapped.audioMessage);
  const hasImage = Boolean(unwrapped.imageMessage);

  // Skip empty messages unless it's an image/audio in inbox or addressed in group
  if (!textBody && !hasAudio && !hasImage) return;

  // Ignore primary bot moderation alert style messages
  if (
    textBody &&
    /^(⚠️\s*\*?সতর্কবার্তা|🔕\s*\*?সাময়িক|🌙|🚫\s*\*?নাইট|🔒)/.test(textBody)
  ) {
    return;
  }

  const botName = (settings.companionName || 'নিলা (Nila)').trim();

  // Check Group reply rules
  if (isGroup) {
    const mode = settings.companionGroupMode || 'smart_auto';
    const ctxInfo = unwrapped.extendedTextMessage?.contextInfo || unwrapped.imageMessage?.contextInfo;
    const mentionedJids: string[] = Array.isArray(ctxInfo?.mentionedJid) ? ctxInfo.mentionedJid : [];
    const quotedParticipant = ctxInfo?.participant ? cleanPhoneDigits(ctxInfo.participant) : '';

    const isTagged = mentionedJids.some((mj) => {
      const p = cleanPhoneDigits(mj);
      return p && (p === myPhone || p === myLidPhone);
    });
    const isRepliedToMe = Boolean(
      quotedParticipant && (quotedParticipant === myPhone || quotedParticipant === myLidPhone)
    );
    const isAddressed = isTagged || isRepliedToMe;

    if (mode === 'mention_or_reply') {
      if (!isAddressed && !isLikelyQuestionOrGreeting(textBody, botName).valueOf()) {
        // Strict check for mention_or_reply: require tag, quote-reply, or calling her exact first name
        const firstWord = botName.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').trim().split(/\s+/)[0];
        const calledByName = Boolean(firstWord && firstWord.length >= 2 && textBody.toLowerCase().includes(firstWord));
        if (!calledByName) return;
      } else if (!isAddressed) {
        const firstWord = botName.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').trim().split(/\s+/)[0];
        const calledByName = Boolean(firstWord && firstWord.length >= 2 && textBody.toLowerCase().includes(firstWord));
        if (!calledByName) return;
      }
    } else if (mode === 'smart_auto') {
      if (!isAddressed) {
        // In smart_auto, skip ultra-short noise ("ok", "hmm", "👍", single emoji) or random media without caption
        if (!textBody && (hasImage || hasAudio)) return;
        if (textBody.length < 3) return;
        if (!isLikelyQuestionOrGreeting(textBody, botName) && textBody.split(/\s+/).length < 3) {
          return;
        }
      }
    }
    // For audio/image in group mode 'all', skip media without text unless addressed
    if (!isAddressed && !textBody && mode !== 'all') return;
  }

  // Cooldown & concurrency protection per chat
  const minCooldownMs = Math.max(isGroup ? 3000 : 2000, (settings.companionCooldownSec ?? 6) * 1000);
  const lastAt = lastReplyAtByChat.get(remoteJid) || 0;
  if (Date.now() - lastAt < minCooldownMs) {
    // Still allow direct mention/reply in group after 2s
    if (!isGroup || Date.now() - lastAt < 2000) return;
  }
  if (inFlightChats.has(remoteJid)) return;
  if (!checkAndRecordGlobalAntiBanQuota()) {
    console.warn('[Companion Anti-Ban Guard] Global reply rate cap reached temporarily to protect account.');
    return;
  }

  inFlightChats.add(remoteJid);
  try {
    let chatName = msg.pushName || senderPhone || 'Friend';
    if (isGroup) {
      let cachedSubject = groupSubjectCache.get(remoteJid);
      if (!cachedSubject) {
        try {
          const meta = await sock.groupMetadata(remoteJid);
          if (meta?.subject) {
            cachedSubject = meta.subject;
            groupSubjectCache.set(remoteJid, meta.subject);
          }
        } catch {
          // non-blocking
        }
      }
      chatName = cachedSubject || 'WhatsApp Group';
    }

    const userName = msg.pushName || senderPhone || 'বন্ধু';
    const memoryKey = `companion:${remoteJid}:${isGroup ? senderPhone : 'dm'}`;

    try {
      await sock.sendPresenceUpdate('composing', remoteJid);
    } catch {}

    const aiOptions = {
      companionName: botName,
      romanticLevel: settings.companionRomanticLevel || 'romantic',
      strictAccuracy: settings.companionStrictAccuracy !== false,
      customBio: settings.companionCustomBio || '',
      isPrivate: !isGroup,
      aiProvider: settings.aiProvider || 'auto',
      geminiModel: 'gemini-4-hydrogen',
      memoryLimit: 12,
    };

    let result;
    if ((hasAudio || hasImage) && !textBody) {
      try {
        const buffer = await downloadMediaMessage(msg as any, 'buffer', {});
        const mime = hasAudio
          ? unwrapped.audioMessage?.mimetype || 'audio/ogg; codecs=opus'
          : unwrapped.imageMessage?.mimetype || 'image/jpeg';
        result = await getCompanionMultimodalResponse(
          buffer as Buffer,
          mime,
          textBody,
          hasAudio ? 'audio' : 'image',
          senderPhone,
          userName,
          chatName,
          memoryKey,
          aiOptions
        );
      } catch {
        result = { reply: '', provider: 'none' as const, latencyMs: 0, error: 'Media download failed' };
      }
    } else if (hasImage && textBody) {
      try {
        const buffer = await downloadMediaMessage(msg as any, 'buffer', {});
        const mime = unwrapped.imageMessage?.mimetype || 'image/jpeg';
        result = await getCompanionMultimodalResponse(
          buffer as Buffer,
          mime,
          textBody,
          'image',
          senderPhone,
          userName,
          chatName,
          memoryKey,
          aiOptions
        );
      } catch {
        result = await getCompanionFemaleResponse(
          textBody,
          senderPhone,
          userName,
          chatName,
          memoryKey,
          aiOptions
        );
      }
    } else {
      result = await getCompanionFemaleResponse(
        textBody,
        senderPhone,
        userName,
        chatName,
        memoryKey,
        aiOptions
      );
    }

    if (!result?.reply || result.provider === 'none') {
      try {
        await sock.sendPresenceUpdate('paused', remoteJid);
      } catch {}
      return;
    }

    // Human-like reading/typing pause (1.4s - 2.2s) to protect WhatsApp account from bot-speed detection
    const naturalDelayMs = 1400 + Math.floor(Math.random() * 800);
    await new Promise((r) => setTimeout(r, naturalDelayMs));
    await sock.sendMessage(remoteJid, { text: result.reply }, { quoted: msg as any });
    try {
      await sock.sendPresenceUpdate('paused', remoteJid);
    } catch {}

    const sentNow = Date.now();
    lastReplyAtByChat.set(remoteJid, sentNow);
    recentGlobalReplyTimestamps.push(sentNow);
    companionState.repliesSent += 1;
    if (isGroup) companionState.groupReplies += 1;
    else companionState.inboxReplies += 1;

    companionState.recentChats.unshift({
      id: `comp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      chatJid: remoteJid,
      chatName,
      senderName: userName,
      isGroup,
      userText: textBody || (hasAudio ? '[ভয়েস নোট]' : '[ছবি]'),
      botReply: result.reply,
      provider: result.provider,
      timestamp: Date.now(),
    });
    if (companionState.recentChats.length > 15) {
      companionState.recentChats = companionState.recentChats.slice(0, 15);
    }
  } catch (err: any) {
    console.warn('[Companion Bot Error]:', err?.message || err);
  } finally {
    inFlightChats.delete(remoteJid);
  }
}

function setupCompanionSocketEvents(sock: WASocket, socketToken: number) {
  sock.ev.on('connection.update', async (update) => {
    if (socketToken !== activeCompanionToken || sock !== companionSock) return;

    const { connection, lastDisconnect, qr } = update;
    const isNewLogin = Boolean((update as any)?.isNewLogin);
    if (qr) {
      try {
        companionState.qrCodeDataUrl = await QRCode.toDataURL(qr, { margin: 2, scale: 5 });
      } catch {}
    }

    if (isNewLogin) {
      companionVerifyPending = true;
      clearCompanionExpiryTimer();
      companionState.status = 'connecting';
      companionState.step = 'initializing';
      companionState.pairingCode = '';
      companionState.qrCodeDataUrl = '';
      companionState.pairingStartedAt = 0;
      companionState.lastError = null;
      companionState.stepMessage = '২য় অ্যাকাউন্ট কোড যাচাই সম্পন্ন! চূড়ান্ত সংযোগ হচ্ছে...';
      companionState.lastConnectionStatus = 'Companion pairing verified — finishing login...';
    }

    if (connection === 'connecting') {
      if (companionState.status !== 'pairing') {
        companionState.status = 'connecting';
        companionState.step = 'initializing';
        companionState.stepMessage = companionVerifyPending
          ? 'কোড যাচাই সম্পন্ন! দ্বিতীয় অ্যাকাউন্ট কানেক্ট হচ্ছে...'
          : 'দ্বিতীয় WhatsApp অ্যাকাউন্ট সার্ভারের সাথে সংযোগ হচ্ছে...';
        companionState.lastConnectionStatus = 'Connecting companion account...';
      }
    } else if (connection === 'open') {
      reconnectAttempts = 0;
      companionVerifyPending = false;
      clearCompanionReconnectTimer();
      clearCompanionExpiryTimer();
      companionState.status = 'connected';
      companionState.step = 'connected';
      companionState.stepMessage = 'দ্বিতীয় Female AI অ্যাকাউন্ট সফলভাবে কানেক্ট হয়েছে!';
      companionState.lastConnectionStatus = 'Connected & Ready to Chat';
      companionState.user = sock.user;
      if (sock.user?.id && !companionState.phoneNumber) {
        companionState.phoneNumber = cleanPhoneDigits(sock.user.id);
      }
      companionState.lastError = null;
      companionState.pairingCode = '';
      companionState.qrCodeDataUrl = '';
      companionState.pairingStartedAt = 0;
      recordConnectionOpen('companion', sock.user?.id);

      setTimeout(async () => {
        if (socketToken !== activeCompanionToken || sock !== companionSock) return;
        await refreshCompanionGroups().catch(() => {});
      }, 900);
    } else if (connection === 'close') {
      const statusCode = (lastDisconnect?.error as any)?.output?.statusCode;
      const errMsg = lastDisconnect?.error?.message || 'Connection closed';
      const isLoggedOut = statusCode === DisconnectReason.loggedOut;
      const isReplaced = statusCode === DisconnectReason.connectionReplaced || statusCode === 440;
      const isRestartRequired = statusCode === DisconnectReason.restartRequired || statusCode === 515;
      const isBanned = statusCode === 403 || statusCode === 405 || /banned|blocked|restricted/i.test(errMsg);
      const isRegistered = isVerifiedCompanionCreds(sock.authState?.creds) || hasRegisteredCompanionCreds();

      if (manualDisconnect) {
        companionVerifyPending = false;
        clearCompanionExpiryTimer();
        companionState.status = 'disconnected';
        companionState.step = 'idle';
        companionState.lastConnectionStatus = 'Disconnected by admin';
        return;
      }

      if (isLoggedOut) {
        clearCompanionReconnectTimer();
        clearCompanionExpiryTimer();
        companionVerifyPending = false;
        companionState.status = 'disconnected';
        companionState.step = 'idle';
        companionState.stepMessage = 'দ্বিতীয় অ্যাকাউন্ট লগআউট বা অসম্পূর্ণ সেশন ছিল। পুনরায় কানেক্ট করুন।';
        companionState.lastConnectionStatus = 'Logged out (401) — Re-pairing required';
        companionState.lastError = errMsg;
        companionState.pairingCode = '';
        companionState.qrCodeDataUrl = '';
        companionState.pairingStartedAt = 0;
        companionState.user = null;
        wipeCompanionSessionsDir();
        recordDisconnectEvent({
          account: 'companion',
          statusCode: 401,
          errMsg,
          autoReconnecting: false,
          phoneNumber: companionState.phoneNumber,
        });
        return;
      }

      if (isBanned) {
        clearCompanionReconnectTimer();
        clearCompanionExpiryTimer();
        companionVerifyPending = false;
        if (!isRegistered) wipeCompanionSessionsDir();
        companionState.status = 'disconnected';
        companionState.step = 'error';
        companionState.stepMessage =
          statusCode === 405
            ? 'WhatsApp সার্ভার হ্যান্ডশেক প্রত্যাখ্যান করেছে (405 Connection Failure)। কিছুক্ষণ অপেক্ষা করে চেষ্টা করুন অথবা নম্বর স্ট্যাটাস চেক করুন।'
            : `WhatsApp থেকে সাময়িক সীমাবদ্ধতা দেওয়া হয়েছে (${statusCode || 'Restricted'})। কিছুক্ষণ অপেক্ষা করে চেষ্টা করুন।`;
        companionState.lastConnectionStatus = `Closed (${statusCode || 'Restricted'}): ${errMsg}`;
        companionState.lastError = errMsg;
        companionState.pairingCode = '';
        companionState.qrCodeDataUrl = '';
        companionState.pairingStartedAt = 0;
        recordDisconnectEvent({
          account: 'companion',
          statusCode: statusCode || 405,
          errMsg,
          autoReconnecting: false,
          phoneNumber: companionState.phoneNumber,
        });
        return;
      }

      if (isReplaced) {
        clearCompanionReconnectTimer();
        clearCompanionExpiryTimer();
        companionVerifyPending = false;
        companionState.status = 'disconnected';
        companionState.step = 'error';
        companionState.stepMessage = 'অন্য জায়গায় একই সেশন চালু হওয়ায় সংযোগ বিচ্ছিন্ন হয়েছে।';
        companionState.lastConnectionStatus = 'Replaced by another session (440)';
        companionState.lastError = errMsg;
        recordDisconnectEvent({
          account: 'companion',
          statusCode: 440,
          errMsg,
          autoReconnecting: false,
          phoneNumber: companionState.phoneNumber,
        });
        return;
      }

      if (isRestartRequired || isRegistered) {
        if (isRestartRequired || companionState.status === 'pairing') {
          companionVerifyPending = true;
          clearCompanionExpiryTimer();
          companionState.pairingCode = '';
          companionState.qrCodeDataUrl = '';
          companionState.pairingStartedAt = 0;
        }
        companionState.status = 'connecting';
        companionState.step = 'initializing';
        companionState.stepMessage = isRestartRequired || companionVerifyPending
          ? 'পেয়ারিং ভেরিফাই সম্পন্ন! দ্বিতীয় অ্যাকাউন্ট কানেক্ট হচ্ছে...'
          : 'পুনঃসংযোগ চেষ্টা চলছে...';
        companionState.lastConnectionStatus = isRestartRequired
          ? 'Pairing verified — connecting...'
          : `Reconnecting (${reconnectAttempts + 1})...`;
        companionState.lastError = null;

        if (!isRestartRequired && reconnectAttempts === 0) {
          recordDisconnectEvent({
            account: 'companion',
            statusCode,
            errMsg,
            autoReconnecting: true,
            phoneNumber: companionState.phoneNumber,
          });
        }

        if (companionVerifyPending && reconnectAttempts >= 6) {
          companionVerifyPending = false;
          clearCompanionReconnectTimer();
          destroyCompanionSocket();
          wipeCompanionSessionsDir();
          lastPairingRequestAt = 0;
          companionState.status = 'disconnected';
          companionState.step = 'error';
          companionState.stepMessage = '২য় অ্যাকাউন্ট চূড়ান্ত সংযোগ সম্পন্ন হয়নি। নতুন কোড নিয়ে আবার চেষ্টা করুন।';
          companionState.lastConnectionStatus = `Final login failed (${statusCode || 'Timeout'})`;
          companionState.lastError = companionState.stepMessage;
          recordDisconnectEvent({
            account: 'companion',
            statusCode: statusCode || 'VERIFY_TIMEOUT',
            errMsg: `${errMsg} (companion pairing verify failed after ${reconnectAttempts} retries)`,
            autoReconnecting: false,
            phoneNumber: companionState.phoneNumber,
          });
          return;
        }

        if (reconnectAttempts >= 35) {
          companionState.status = 'disconnected';
          companionState.step = 'error';
          companionState.stepMessage = 'নেটওয়ার্ক পাওয়া যায়নি। পুনরায় কানেক্ট করুন।';
          recordDisconnectEvent({
            account: 'companion',
            statusCode: statusCode || 'TIMEOUT',
            errMsg: `${errMsg} (reconnect paused after 35 attempts)`,
            autoReconnecting: false,
            phoneNumber: companionState.phoneNumber,
          });
          return;
        }
        const delayMs = isRestartRequired
          ? 350
          : companionVerifyPending
            ? Math.min(6000, 1500 * (reconnectAttempts + 1))
            : Math.min(30000, 2500 * Math.pow(2, Math.min(4, reconnectAttempts)));
        reconnectAttempts += 1;
        scheduleCompanionReconnect(delayMs);
        return;
      }

      clearCompanionExpiryTimer();
      companionVerifyPending = false;
      const wasPairing = companionState.status === 'pairing';
      if (wasPairing && !isRegistered) {
        wipeCompanionSessionsDir();
      }
      companionState.status = 'disconnected';
      companionState.step = wasPairing ? 'error' : 'idle';
      companionState.pairingCode = '';
      companionState.qrCodeDataUrl = '';
      companionState.pairingStartedAt = 0;
      companionState.stepMessage = wasPairing
        ? 'পেয়ারিং সংযোগ বিচ্ছিন্ন হয়েছে। নতুন কোড নিয়ে আবার চেষ্টা করুন।'
        : 'সংযোগ বিচ্ছিন্ন হয়েছে। পুনরায় নতুন কোড নিন।';
      companionState.lastConnectionStatus = `Disconnected (${errMsg})`;
      companionState.lastError = wasPairing ? companionState.stepMessage : errMsg;
      recordDisconnectEvent({
        account: 'companion',
        statusCode,
        errMsg,
        isPairing: wasPairing,
        autoReconnecting: false,
        phoneNumber: companionState.phoneNumber,
      });
    }
  });

  // Zero-moderation: ONLY listen to messages.upsert for friendly Inbox & Group replies
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (socketToken !== activeCompanionToken || sock !== companionSock) return;
    if (type === 'notify' && Array.isArray(messages)) {
      await Promise.allSettled(
        messages.map((msg) => handleCompanionIncomingMessage(sock, msg))
      );
    }
  });
}

async function restoreCompanionSession() {
  if (isRestoringCompanion || manualDisconnect || pairingInFlight) return;
  isRestoringCompanion = true;
  try {
    await pendingCompanionCredsSave.catch(() => {});

    const { state, saveCreds } = await useMultiFileAuthState(COMPANION_SESSIONS_DIR);
    if (!isVerifiedCompanionCreds(state.creds)) {
      if (state.creds?.me?.id || fs.readdirSync(COMPANION_SESSIONS_DIR).length > 0) {
        wipeCompanionSessionsDir();
      }
      if (companionVerifyPending || companionState.status === 'connecting') {
        companionVerifyPending = false;
        clearCompanionExpiryTimer();
        lastPairingRequestAt = 0;
        companionState.status = 'disconnected';
        companionState.step = 'error';
        companionState.stepMessage = '২য় অ্যাকাউন্ট সেশন সম্পন্ন হয়নি। পুনরায় কোড নিয়ে লিংক করুন।';
        companionState.lastConnectionStatus = 'Companion pairing incomplete';
        companionState.lastError = companionState.stepMessage;
        companionState.pairingCode = '';
        companionState.qrCodeDataUrl = '';
        companionState.pairingStartedAt = 0;
      }
      return;
    }

    destroyCompanionSocket();
    const myToken = activeCompanionToken;
    const version = await resolveCompanionWaVersion();

    companionState.status = 'connecting';
    companionState.step = 'initializing';
    companionState.stepMessage = companionVerifyPending
      ? 'পেয়ারিং ভেরিফাই সম্পন্ন! দ্বিতীয় অ্যাকাউন্ট কানেক্ট হচ্ছে...'
      : 'সংরক্ষিত দ্বিতীয় অ্যাকাউন্ট সেশন চালু হচ্ছে...';
    companionState.lastConnectionStatus = companionVerifyPending
      ? 'Completing verified 2nd account login...'
      : 'Restoring 2nd account session...';

    const sock = makeWASocket({
      version,
      logger,
      printQRInTerminal: false,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      browser: Browsers.macOS('Chrome'),
      countryCode: inferCompanionCountryCode(cleanPhoneDigits(state.creds?.me?.id)),
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      emitOwnEvents: false,
      connectTimeoutMs: 45000,
      keepAliveIntervalMs: 30000,
      defaultQueryTimeoutMs: 60000,
      retryRequestDelayMs: 2500,
      maxMsgRetryCount: 3,
    });

    companionSock = sock;
    sock.ev.on('creds.update', () => {
      void queueCompanionCredsSave(saveCreds, myToken);
    });
    setupCompanionSocketEvents(sock, myToken);
  } catch (err: any) {
    companionState.lastConnectionStatus = `Companion restore note: ${err?.message || err}`;
    if (companionVerifyPending || companionState.status === 'connecting') {
      companionVerifyPending = false;
      companionState.status = 'disconnected';
      companionState.step = 'error';
      companionState.lastError = err?.message || 'Restore failed';
    }
  } finally {
    isRestoringCompanion = false;
  }
}

export function initCompanionBot(getPrimaryJid: () => string | undefined) {
  primaryJidGetter = getPrimaryJid;
  restoreCompanionSession().catch(() => {});
}

export async function refreshCompanionGroups() {
  if (!companionSock || companionState.status !== 'connected') {
    return companionState.groups;
  }
  try {
    const groups = await companionSock.groupFetchAllParticipating();
    const list = Object.values(groups).map((g) => {
      if (g.subject) groupSubjectCache.set(g.id, g.subject);
      return {
        id: g.id,
        name: g.subject || 'WhatsApp Group',
        participants: g.participants?.length || 0,
      };
    });
    companionState.groups = list;
    return list;
  } catch {
    return companionState.groups;
  }
}

export function getCompanionStatus() {
  expireCompanionPairingIfNeeded();
  const timing = getCompanionTimingFields();
  return {
    status: companionState.status,
    step: companionState.step,
    stepMessage: companionState.stepMessage,
    lastConnectionStatus: companionState.lastConnectionStatus,
    online: companionState.status === 'connected',
    phoneNumber: companionState.phoneNumber,
    pairingCode: companionState.pairingCode,
    qrCode: companionState.qrCodeDataUrl,
    ...timing,
    user: companionState.user,
    repliesSent: companionState.repliesSent,
    inboxReplies: companionState.inboxReplies,
    groupReplies: companionState.groupReplies,
    groups: companionState.groups,
    recentChats: companionState.recentChats,
    lastError: companionState.lastError,
  };
}

export async function startCompanionPairing(phoneInput: string): Promise<{ pairingCode: string; qrCode: string; phoneNumber: string }> {
  expireCompanionPairingIfNeeded();
  const validation = formatAndValidatePhone(phoneInput);
  if (!validation.valid) {
    throw new Error(validation.error);
  }
  const cleanPhone = validation.cleanPhone;

  // Prevent accidentally linking the exact same active number as Primary Security Bot
  const primaryDigits = cleanPhoneDigits(primaryJidGetter());
  if (primaryDigits && primaryDigits === cleanPhone) {
    throw new Error('এই নম্বরটি ইতোমধ্যেই প্রাইমারি সিকিউরিটি বটে যুক্ত! দ্বিতীয় অ্যাকাউন্টের জন্য আপনার অন্য আরেকটি WhatsApp নম্বর দিন।');
  }

  if (companionSock?.authState?.creds?.registered && companionState.status === 'connected') {
    return { pairingCode: '', qrCode: '', phoneNumber: companionState.phoneNumber || cleanPhone };
  }

  if (pairingInFlight && pairingInFlightPhone === cleanPhone) {
    const res = await pairingInFlight;
    return { ...res, phoneNumber: cleanPhone };
  }

  const timingBefore = getCompanionTimingFields();
  if (
    companionState.status === 'pairing' &&
    companionState.pairingCode &&
    companionState.phoneNumber === cleanPhone &&
    isCompanionSocketAlive(companionSock) &&
    timingBefore.remainingSeconds > 0
  ) {
    return {
      pairingCode: companionState.pairingCode,
      qrCode: companionState.qrCodeDataUrl,
      phoneNumber: cleanPhone,
    };
  }

  if (timingBefore.cooldownSeconds > 0) {
    throw new Error(`নতুন কোড জেনারেট করার আগে আরও ${timingBefore.cooldownSeconds} সেকেন্ড অপেক্ষা করুন।`);
  }

  pairingInFlightPhone = cleanPhone;
  pairingInFlight = (async () => {
    try {
      manualDisconnect = false;
      reconnectAttempts = 0;
      companionVerifyPending = false;
      clearCompanionExpiryTimer();

      destroyCompanionSocket();
      const myToken = activeCompanionToken;

      await pendingCompanionCredsSave.catch(() => {});

      companionState.pairingCode = '';
      companionState.qrCodeDataUrl = '';
      companionState.pairingStartedAt = 0;
      wipeCompanionSessionsDir();

      const { state, saveCreds } = await useMultiFileAuthState(COMPANION_SESSIONS_DIR);
      const version = await resolveCompanionWaVersion();

      companionState.status = 'connecting';
      companionState.step = 'initializing';
      companionState.stepMessage = 'দ্বিতীয় অ্যাকাউন্ট WhatsApp সার্ভারের সাথে সংযোগ হচ্ছে...';
      companionState.lastConnectionStatus = 'Connecting companion socket...';
      companionState.phoneNumber = cleanPhone;
      companionState.lastError = null;

      const sock = makeWASocket({
        version,
        logger,
        printQRInTerminal: false,
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, logger),
        },
        browser: Browsers.macOS('Chrome'),
        countryCode: inferCompanionCountryCode(cleanPhone),
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        markOnlineOnConnect: false,
        generateHighQualityLinkPreview: false,
        emitOwnEvents: false,
        connectTimeoutMs: 45000,
        keepAliveIntervalMs: 30000,
        defaultQueryTimeoutMs: 60000,
        retryRequestDelayMs: 2500,
        maxMsgRetryCount: 3,
      });

      companionSock = sock;
      sock.ev.on('creds.update', () => {
        void queueCompanionCredsSave(saveCreds, myToken);
      });
      setupCompanionSocketEvents(sock, myToken);

      return await new Promise<{ pairingCode: string; qrCode: string }>((resolve, reject) => {
        let resolved = false;
        const timer = setTimeout(() => {
          if (!resolved) {
            resolved = true;
            sock.ev.off('connection.update', onUpdate);
            destroyCompanionSocket();
            wipeCompanionSessionsDir();
            companionState.status = 'disconnected';
            companionState.step = 'error';
            companionState.pairingCode = '';
            companionState.qrCodeDataUrl = '';
            companionState.pairingStartedAt = 0;
            companionState.stepMessage = 'WhatsApp সার্ভার টাইমআউট হয়েছে। পুনরায় চেষ্টা করুন।';
            companionState.lastConnectionStatus = 'Companion handshake timeout';
            companionState.lastError = companionState.stepMessage;
            reject(new Error('Companion WhatsApp handshake timeout.'));
          }
        }, 35000);

        const onUpdate = async (update: any) => {
          if (resolved || myToken !== activeCompanionToken || sock !== companionSock) return;

          if (update.qr) {
            resolved = true;
            clearTimeout(timer);
            sock.ev.off('connection.update', onUpdate);
            const iqObserver = attachPairingIqObserver(sock);
            try {
              await new Promise((r) => setTimeout(r, 1050));
              if (myToken !== activeCompanionToken || sock !== companionSock) {
                iqObserver.cleanup();
                return reject(new Error('Companion socket superseded'));
              }
              const rawCode = await withCompanionTimeout(sock.requestPairingCode(cleanPhone), 15000);
              const iqCheck = await iqObserver.waitForResult(2400);
              if (!iqCheck.accepted) {
                const err = new Error(
                  `WhatsApp সার্ভার +${cleanPhone} নম্বরের পেয়ারিং কোড রিকোয়েস্ট বাতিল করেছে (Code ${iqCheck.errorCode || 400})। নম্বরটি সঠিক WhatsApp নম্বর কিনা যাচাই করুন অথবা QR কোড ব্যবহার করুন।`
                ) as any;
                err.output = { statusCode: iqCheck.errorCode || 400 };
                throw err;
              }

              console.log(`[Companion Baileys] 8-digit pairing code generated for ${cleanPhone}: ${rawCode}`);
              const formatted =
                rawCode.length === 8 && !rawCode.includes('-')
                  ? `${rawCode.slice(0, 4)}-${rawCode.slice(4)}`
                  : rawCode;
              const qrUrl = await QRCode.toDataURL(update.qr, { margin: 2, scale: 5 }).catch(() => '');

              const now = Date.now();
              lastPairingRequestAt = now;
              companionState.status = 'pairing';
              companionState.step = 'waiting_for_phone';
              companionState.stepMessage = '২য় অ্যাকাউন্টের কোড প্রস্তুত! ০২:০০ মিনিটের মধ্যে ফোনে কোডটি এন্টার করুন।';
              companionState.lastConnectionStatus = 'Companion pairing code active';
              companionState.pairingCode = formatted;
              companionState.qrCodeDataUrl = qrUrl;
              companionState.pairingStartedAt = now;
              companionState.lastError = null;
              scheduleCompanionExpiryTimer();
              resolve({ pairingCode: formatted, qrCode: qrUrl });
            } catch (err: any) {
              iqObserver.cleanup();
              const errStatus = (err as any)?.output?.statusCode;
              if (errStatus === 403 || errStatus === 429) {
                lastPairingRequestAt = Date.now();
              }
              destroyCompanionSocket();
              wipeCompanionSessionsDir();
              companionState.status = 'disconnected';
              companionState.step = 'error';
              companionState.pairingCode = '';
              companionState.qrCodeDataUrl = '';
              companionState.pairingStartedAt = 0;
              companionState.stepMessage = `কোড ত্রুটি: ${err?.message || 'Error'}`;
              companionState.lastError = err?.message || 'Error';
              reject(err);
            }
          } else if (update.connection === 'close' && !resolved) {
            resolved = true;
            clearTimeout(timer);
            sock.ev.off('connection.update', onUpdate);
            const err = update.lastDisconnect?.error as any;
            const statusCode = err?.output?.statusCode;
            destroyCompanionSocket();
            wipeCompanionSessionsDir();
            if (statusCode === 403 || statusCode === 429) {
              lastPairingRequestAt = Date.now();
            }
            const friendly =
              statusCode === 401
                ? 'পুরোনো অসম্পূর্ণ সেশন রিসেট করা হয়েছে — আবার কোড নিন।'
                : statusCode === 405
                  ? 'WhatsApp সার্ভার হ্যান্ডশেক প্রত্যাখ্যান করেছে (405 Connection Failure)। কিছুক্ষণ অপেক্ষা করে চেষ্টা করুন।'
                  : `WhatsApp সংযোগ বিচ্ছিন্ন (Code ${statusCode || 'Err'}): ${err?.message || 'Connection Failure'}`;
            companionState.status = 'disconnected';
            companionState.step = 'error';
            companionState.pairingCode = '';
            companionState.qrCodeDataUrl = '';
            companionState.pairingStartedAt = 0;
            companionState.stepMessage = friendly;
            companionState.lastConnectionStatus = `Closed (${statusCode || 'Err'}): ${err?.message || 'Connection Failure'}`;
            companionState.lastError = friendly;
            reject(new Error(friendly));
          }
        };

        sock.ev.on('connection.update', onUpdate);
      });
    } finally {
      pairingInFlight = null;
      pairingInFlightPhone = '';
    }
  })();

  const result = await pairingInFlight;
  return { ...result, phoneNumber: cleanPhone };
}

export async function disconnectCompanionBot() {
  manualDisconnect = true;
  companionVerifyPending = false;
  clearCompanionReconnectTimer();
  clearCompanionExpiryTimer();
  reconnectAttempts = 0;
  lastPairingRequestAt = 0;
  if (companionSock) {
    const s = companionSock;
    try {
      await s.logout().catch(() => {});
    } catch {}
    destroyCompanionSocket();
  }
  fs.rmSync(COMPANION_SESSIONS_DIR, { recursive: true, force: true });
  fs.mkdirSync(COMPANION_SESSIONS_DIR, { recursive: true });
  companionState.status = 'disconnected';
  companionState.step = 'idle';
  companionState.stepMessage = 'দ্বিতীয় AI অ্যাকাউন্ট ডিসকানেক্ট করা হয়েছে';
  companionState.lastConnectionStatus = 'Disconnected';
  companionState.pairingCode = '';
  companionState.qrCodeDataUrl = '';
  companionState.pairingStartedAt = 0;
  companionState.phoneNumber = '';
  companionState.user = null;
  companionState.groups = [];
  companionState.lastError = null;
  recordDisconnectEvent({
    account: 'companion',
    manual: true,
    errMsg: 'Disconnected manually by admin',
    autoReconnecting: false,
  });
}

export function clearCompanionChatLogsAndMemory() {
  clearCompanionMemory();
  companionState.recentChats = [];
}

export function getCompanionOwnJid(): string | undefined {
  return companionSock?.user?.id;
}

export function exportCompanionSessionFiles(): Record<string, string> {
  if (!hasRegisteredCompanionCreds()) return {};
  const files: Record<string, string> = {};
  try {
    for (const entry of fs.readdirSync(COMPANION_SESSIONS_DIR, { withFileTypes: true })) {
      if (entry.isFile()) {
        const fullPath = path.join(COMPANION_SESSIONS_DIR, entry.name);
        files[entry.name] = fs.readFileSync(fullPath).toString('base64');
      }
    }
  } catch {
    return {};
  }
  return files['creds.json'] ? files : {};
}

export async function importCompanionSessionFiles(files: Record<string, string>): Promise<boolean> {
  if (!files || typeof files !== 'object' || !files['creds.json']) return false;
  try {
    const credsRaw = Buffer.from(String(files['creds.json']), 'base64').toString('utf8');
    const credsObj = JSON.parse(credsRaw);
    if (!isVerifiedCompanionCreds(credsObj)) return false;

    clearCompanionReconnectTimer();
    manualDisconnect = false;
    reconnectAttempts = 0;
    destroyCompanionSocket();
    wipeCompanionSessionsDir();

    for (const [rawName, b64] of Object.entries(files)) {
      const safeName = path.basename(rawName);
      if (!safeName || safeName === '.' || safeName === '..') continue;
      fs.writeFileSync(path.join(COMPANION_SESSIONS_DIR, safeName), Buffer.from(String(b64), 'base64'));
    }

    companionState.pairingCode = '';
    companionState.qrCodeDataUrl = '';
    companionState.pairingStartedAt = 0;
    companionState.lastError = null;
    companionState.status = 'connecting';
    companionState.step = 'initializing';
    companionState.stepMessage = 'ব্যাকআপ থেকে ২য় AI অ্যাকাউন্ট রিস্টোর হচ্ছে...';
    companionState.lastConnectionStatus = 'Restoring 2nd account session...';

    restoreCompanionSession().catch((err) => {
      console.warn('[Companion Session Import] Connect note:', err?.message || err);
    });
    return true;
  } catch {
    return false;
  }
}
