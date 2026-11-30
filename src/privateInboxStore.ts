import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
  downloadMediaMessage,
  type proto,
  type WASocket,
} from '@whiskeysockets/baileys';
import {
  PRIVATE_INBOX_DIR,
  PRIVATE_INBOX_MEDIA_DIR,
} from './storagePaths.ts';
import {
  cleanJidUser,
  emitInboxEvent,
  enqueueSenderAvatarFetches,
  extractQuotedPreview,
  formatMessageTimestampMs,
  isInboxDiskLow,
  parseVCard,
  resolveInboxIdentity,
  resolveSenderAvatarKey,
  safeNormalizeJid,
  sanitizeExtFromMimeOrName,
  unwrapBaileysMessageContent,
  writeCompactJsonSafeAsync,
  writeCompactJsonSafeSync,
  type InboxContactCard,
  type InboxLocationInfo,
  type InboxMediaInfo,
  type InboxMessageType,
  type InboxQuotedPreview,
} from './inboxStore.ts';

export const PRIVATE_INBOX_MESSAGES_DIR = path.join(PRIVATE_INBOX_DIR, 'messages');
export const PRIVATE_INBOX_INDEX_PATH = path.join(PRIVATE_INBOX_DIR, 'private_index.json');

const MAX_MESSAGES_PER_CHAT = 1200;
const MAX_SINGLE_PRIVATE_MEDIA_BYTES = 18 * 1024 * 1024;
const MAX_PRIVATE_MEDIA_DIR_BYTES = 60 * 1024 * 1024;
const MAX_PENDING_PRIVATE_MEDIA = 60;

export interface PrivateMessageRecord {
  id: string;
  chatId: string;
  chatName: string;
  senderJid: string;
  senderAltJid?: string;
  senderPhone: string;
  senderName: string;
  fromMe: boolean;
  timestamp: number;
  messageType: InboxMessageType;
  rawMessageKind: string;
  text: string;
  quotedMessage?: InboxQuotedPreview;
  media?: InboxMediaInfo;
  location?: InboxLocationInfo;
  contacts?: InboxContactCard[];
  isDeleted: boolean;
  deletedAt?: number;
  deletedBy?: string;
  deletionReason?: string;
  editedAt?: number;
  source: 'live' | 'history_sync' | 'bot_outgoing' | 'dashboard_outgoing';
}

export interface PrivateChatSummary {
  id: string;
  phone: string;
  name: string;
  altJid?: string;
  lastMessageId?: string;
  lastMessageText?: string;
  lastMessageType?: InboxMessageType;
  lastMessageFromMe?: boolean;
  lastMessageAt?: number;
  unreadCount: number;
  totalStoredMessages: number;
  mediaCount: number;
}

interface PersistedPrivateIndex {
  chats: Record<string, PrivateChatSummary>;
}

let indexLoaded = false;
let privateIndex: PersistedPrivateIndex = {
  chats: {},
};

const chatMessagesMap = new Map<string, PrivateMessageRecord[]>();
const dirtyChats = new Set<string>();
const chatFlushTimers = new Map<string, ReturnType<typeof setTimeout>>();
let indexFlushTimer: ReturnType<typeof setTimeout> | null = null;
let indexWriteInFlight = false;
let indexWritePendingAgain = false;
const chatWriteInFlight = new Set<string>();
const chatWritePendingAgain = new Set<string>();

function ensurePrivateInboxDirs() {
  for (const dir of [PRIVATE_INBOX_DIR, PRIVATE_INBOX_MESSAGES_DIR, PRIVATE_INBOX_MEDIA_DIR]) {
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    } catch {}
  }
}

ensurePrivateInboxDirs();

function hashChatId(chatId: string): string {
  return crypto.createHash('sha1').update(chatId).digest('hex').slice(0, 20);
}

function getChatMessagesFilePath(chatId: string): string {
  return path.join(PRIVATE_INBOX_MESSAGES_DIR, `${hashChatId(chatId)}.json`);
}

function loadPrivateIndex() {
  if (indexLoaded) return;
  indexLoaded = true;
  ensurePrivateInboxDirs();
  try {
    if (fs.existsSync(PRIVATE_INBOX_INDEX_PATH)) {
      const raw = JSON.parse(fs.readFileSync(PRIVATE_INBOX_INDEX_PATH, 'utf8'));
      if (raw && typeof raw === 'object' && raw.chats && typeof raw.chats === 'object') {
        privateIndex = { chats: raw.chats };
      }
    }
  } catch (err: any) {
    console.warn('[PrivateInbox] Index load note:', err?.message || err);
  }
}

function savePrivateIndexSync() {
  try {
    ensurePrivateInboxDirs();
    writeCompactJsonSafeSync(PRIVATE_INBOX_INDEX_PATH, JSON.stringify(privateIndex));
  } catch (err: any) {
    console.warn('[PrivateInbox] Index save error:', err?.message || err);
  }
}

async function savePrivateIndexAsync() {
  if (indexWriteInFlight) {
    indexWritePendingAgain = true;
    return;
  }
  indexWriteInFlight = true;
  try {
    ensurePrivateInboxDirs();
    await writeCompactJsonSafeAsync(PRIVATE_INBOX_INDEX_PATH, JSON.stringify(privateIndex));
  } catch (err: any) {
    console.warn('[PrivateInbox] Index async save error:', err?.message || err);
  } finally {
    indexWriteInFlight = false;
    if (indexWritePendingAgain) {
      indexWritePendingAgain = false;
      scheduleSavePrivateIndex();
    }
  }
}

function scheduleSavePrivateIndex() {
  if (indexFlushTimer) return;
  indexFlushTimer = setTimeout(() => {
    indexFlushTimer = null;
    void savePrivateIndexAsync();
  }, 900);
}

function loadChatMessages(chatId: string): PrivateMessageRecord[] {
  loadPrivateIndex();
  const cached = chatMessagesMap.get(chatId);
  if (cached) return cached;

  const filePath = getChatMessagesFilePath(chatId);
  let records: PrivateMessageRecord[] = [];
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(parsed)) records = parsed;
    }
  } catch (err: any) {
    console.warn(`[PrivateInbox] Chat load error (${chatId}):`, err?.message || err);
  }
  records.sort((a, b) => a.timestamp - b.timestamp);
  chatMessagesMap.set(chatId, records);
  return records;
}

function saveChatMessagesSync(chatId: string) {
  const list = chatMessagesMap.get(chatId);
  if (!list) return;
  try {
    ensurePrivateInboxDirs();
    writeCompactJsonSafeSync(getChatMessagesFilePath(chatId), JSON.stringify(list));
    dirtyChats.delete(chatId);
  } catch (err: any) {
    console.warn(`[PrivateInbox] Save chat error (${chatId}):`, err?.message || err);
  }
}

async function saveChatMessagesAsync(chatId: string) {
  const list = chatMessagesMap.get(chatId);
  if (!list) return;
  if (chatWriteInFlight.has(chatId)) {
    chatWritePendingAgain.add(chatId);
    return;
  }
  chatWriteInFlight.add(chatId);
  try {
    ensurePrivateInboxDirs();
    await writeCompactJsonSafeAsync(getChatMessagesFilePath(chatId), JSON.stringify(list));
    dirtyChats.delete(chatId);
  } catch (err: any) {
    console.warn(`[PrivateInbox] Async save chat error (${chatId}):`, err?.message || err);
  } finally {
    chatWriteInFlight.delete(chatId);
    if (chatWritePendingAgain.has(chatId)) {
      chatWritePendingAgain.delete(chatId);
      scheduleSaveChatMessages(chatId);
    }
  }
}

function scheduleSaveChatMessages(chatId: string) {
  dirtyChats.add(chatId);
  if (chatFlushTimers.has(chatId)) return;
  const t = setTimeout(() => {
    chatFlushTimers.delete(chatId);
    void saveChatMessagesAsync(chatId);
  }, 900);
  chatFlushTimers.set(chatId, t);
}

export function flushPrivateInboxStoreSync() {
  loadPrivateIndex();
  if (indexFlushTimer) {
    clearTimeout(indexFlushTimer);
    indexFlushTimer = null;
  }
  savePrivateIndexSync();
  for (const [cid, timer] of chatFlushTimers.entries()) {
    clearTimeout(timer);
    chatFlushTimers.delete(cid);
    saveChatMessagesSync(cid);
  }
  for (const cid of Array.from(dirtyChats)) {
    saveChatMessagesSync(cid);
  }
}

function isDirectPrivateJid(jid?: string | null): boolean {
  if (!jid) return false;
  const lower = String(jid).toLowerCase();
  if (
    lower === 'status@broadcast' ||
    lower.endsWith('@broadcast') ||
    lower.endsWith('@g.us') ||
    lower.endsWith('@newsletter')
  ) {
    return false;
  }
  return lower.endsWith('@s.whatsapp.net') || lower.endsWith('@lid');
}

function resolveCanonicalPrivateChat(
  remoteJid: string,
  altJid?: string,
  pushName?: string | null,
  fromMe?: boolean
): { chatId: string; phone: string; name: string; altJid?: string } {
  const normRemote = safeNormalizeJid(remoteJid);
  const normAlt = altJid ? safeNormalizeJid(altJid) : '';

  const resolved = resolveInboxIdentity({
    groupId: 'private',
    senderJid: normRemote,
    senderAltJid: normAlt || undefined,
    pushName: fromMe ? undefined : pushName,
  });

  let canonicalJid = normRemote;
  let storedAlt = normAlt || undefined;

  if (normRemote.endsWith('@lid')) {
    if (normAlt && normAlt.endsWith('@s.whatsapp.net')) {
      canonicalJid = normAlt;
      storedAlt = normRemote;
    } else if (resolved.senderPhone && /^\d{8,15}$/.test(resolved.senderPhone)) {
      canonicalJid = `${resolved.senderPhone}@s.whatsapp.net`;
      storedAlt = normRemote;
    }
  } else if (normRemote.endsWith('@s.whatsapp.net') && normAlt.endsWith('@lid')) {
    storedAlt = normAlt;
  }

  const phone =
    (resolved.senderPhone && /^\d{7,16}$/.test(resolved.senderPhone) ? resolved.senderPhone : '') ||
    cleanJidUser(canonicalJid) ||
    cleanJidUser(normRemote) ||
    'unknown';

  const existingChat = privateIndex.chats[canonicalJid];
  const candidatePush = !fromMe && pushName ? pushName.trim() : '';
  const name =
    resolved.senderName ||
    candidatePush ||
    (existingChat?.name && !existingChat.name.startsWith('@') && existingChat.name !== phone
      ? existingChat.name
      : '') ||
    `+${phone}`;

  return {
    chatId: canonicalJid,
    phone,
    name,
    altJid: storedAlt || existingChat?.altJid,
  };
}

function summarizePrivateMessage(msg: PrivateMessageRecord): string {
  if (msg.isDeleted) {
    return msg.text ? `🗑️ [Deleted] ${msg.text}` : '🗑️ মেসেজটি ডিলিট করা হয়েছে';
  }
  switch (msg.messageType) {
    case 'image':
      return msg.text ? `🖼️ ${msg.text}` : '🖼️ ছবি';
    case 'video':
      return msg.text ? `🎬 ${msg.text}` : '🎬 ভিডিও';
    case 'voice':
      return `🎙️ ভয়েস মেসেজ${msg.media?.durationSec ? ` (${msg.media.durationSec}s)` : ''}`;
    case 'audio':
      return `🎵 অডিও${msg.media?.fileName ? `: ${msg.media.fileName}` : ''}`;
    case 'sticker':
      return '✨ স্টিকার';
    case 'document':
      return `📄 ${msg.media?.fileName || 'ডকুমেন্ট'}`;
    case 'location':
      return `📍 ${msg.location?.name || msg.location?.address || 'লোকেশন'}`;
    case 'contact':
      return `👤 ${msg.contacts?.[0]?.displayName || 'কনট্যাক্ট'}`;
    default:
      return msg.text || '[মেসেজ]';
  }
}

function updatePrivateChatSummary(
  chatId: string,
  overrideMeta?: Partial<PrivateChatSummary>,
  opts?: { persist?: boolean; incrementUnread?: boolean }
): PrivateChatSummary {
  loadPrivateIndex();
  const records = loadChatMessages(chatId);
  const prev = privateIndex.chats[chatId] || {
    id: chatId,
    phone: cleanJidUser(chatId) || 'unknown',
    name: `+${cleanJidUser(chatId) || 'WhatsApp'}`,
    unreadCount: 0,
    totalStoredMessages: 0,
    mediaCount: 0,
  };

  let mediaCount = 0;
  for (const r of records) {
    if (r.media && r.media.status === 'saved') mediaCount++;
  }

  const lastMsg = records.length > 0 ? records[records.length - 1] : undefined;
  const unreadCount =
    typeof overrideMeta?.unreadCount === 'number'
      ? overrideMeta.unreadCount
      : opts?.incrementUnread
      ? (prev.unreadCount || 0) + 1
      : prev.unreadCount || 0;

  const updated: PrivateChatSummary = {
    ...prev,
    ...overrideMeta,
    id: chatId,
    phone: overrideMeta?.phone || prev.phone || cleanJidUser(chatId),
    name:
      (overrideMeta?.name && !overrideMeta.name.startsWith('+') ? overrideMeta.name : '') ||
      (prev.name && !prev.name.startsWith('+') ? prev.name : '') ||
      overrideMeta?.name ||
      prev.name,
    unreadCount,
    totalStoredMessages: records.length,
    mediaCount,
    lastMessageId: lastMsg?.id ?? prev.lastMessageId,
    lastMessageText: lastMsg ? summarizePrivateMessage(lastMsg) : prev.lastMessageText,
    lastMessageType: lastMsg?.messageType ?? prev.lastMessageType,
    lastMessageFromMe: lastMsg ? Boolean(lastMsg.fromMe) : prev.lastMessageFromMe,
    lastMessageAt: lastMsg?.timestamp ?? prev.lastMessageAt,
  };

  privateIndex.chats[chatId] = updated;
  if (opts?.persist !== false) {
    scheduleSavePrivateIndex();
  }
  return updated;
}

function insertOrdered(records: PrivateMessageRecord[], record: PrivateMessageRecord) {
  if (records.length === 0 || record.timestamp >= records[records.length - 1].timestamp) {
    records.push(record);
    return;
  }
  let idx = records.length - 1;
  while (idx >= 0 && records[idx].timestamp > record.timestamp) {
    idx--;
  }
  records.splice(idx + 1, 0, record);
}

function trimChatIfOverCap(records: PrivateMessageRecord[]) {
  if (records.length <= MAX_MESSAGES_PER_CHAT) return;
  while (records.length > MAX_MESSAGES_PER_CHAT) {
    const removed = records.shift();
    if (removed?.media?.relPath) {
      const full = path.resolve(PRIVATE_INBOX_MEDIA_DIR, removed.media.relPath);
      if (full.startsWith(path.resolve(PRIVATE_INBOX_MEDIA_DIR) + path.sep)) {
        fs.promises.unlink(full).catch(() => {});
      }
    }
  }
}

// ---------------------------------------------------------------------------
// SAFE ASYNC MEDIA DOWNLOAD QUEUE FOR PRIVATE CHATS
// ---------------------------------------------------------------------------
interface PendingPrivateMediaTask {
  sock: WASocket;
  waMsg: proto.IWebMessageInfo;
  chatId: string;
  messageId: string;
  messageType: InboxMessageType;
  mimeType?: string;
  fileName?: string;
  declaredSize?: number;
}

const pendingMediaQueue: PendingPrivateMediaTask[] = [];
const queuedMediaKeys = new Set<string>();
let activeWorkers = 0;

function enqueuePrivateMediaDownload(task: PendingPrivateMediaTask) {
  if (isInboxDiskLow(14)) return;
  if (task.messageType === 'sticker' && isInboxDiskLow(35)) return;
  const key = `${task.chatId}:${task.messageId}`;
  if (queuedMediaKeys.has(key)) return;
  if (pendingMediaQueue.length >= MAX_PENDING_PRIVATE_MEDIA) {
    const dropped = pendingMediaQueue.shift();
    if (dropped) queuedMediaKeys.delete(`${dropped.chatId}:${dropped.messageId}`);
  }
  queuedMediaKeys.add(key);
  pendingMediaQueue.push(task);
  pumpPrivateMediaQueue();
}

function pumpPrivateMediaQueue() {
  while (activeWorkers < 2 && pendingMediaQueue.length > 0) {
    const task = pendingMediaQueue.shift()!;
    activeWorkers++;
    processPrivateMediaTask(task)
      .catch(() => {})
      .finally(() => {
        queuedMediaKeys.delete(`${task.chatId}:${task.messageId}`);
        activeWorkers = Math.max(0, activeWorkers - 1);
        if (pendingMediaQueue.length > 0) {
          setTimeout(pumpPrivateMediaQueue, 35);
        }
      });
  }
}

async function processPrivateMediaTask(task: PendingPrivateMediaTask) {
  const { sock, waMsg, chatId, messageId, messageType, mimeType, fileName, declaredSize } = task;
  const records = loadChatMessages(chatId);
  const record = records.find((r) => r.id === messageId);
  if (!record || !record.media) return;
  if (record.media.status === 'saved' && record.media.relPath) return;

  if (isInboxDiskLow(12)) {
    record.media = {
      ...record.media,
      status: 'pruned_for_space',
      unavailableReason: 'ডিস্ক স্পেস কম থাকায় মিডিয়া ডাউনলোড স্কিপ হয়েছে।',
    };
    scheduleSaveChatMessages(chatId);
    return;
  }

  if (declaredSize && declaredSize > MAX_SINGLE_PRIVATE_MEDIA_BYTES) {
    record.media = {
      ...record.media,
      status: 'too_large',
      fileSize: declaredSize,
      unavailableReason: 'ফাইলের সাইজ ১৮ MB সীমার বেশি।',
    };
    scheduleSaveChatMessages(chatId);
    const summary = updatePrivateChatSummary(chatId);
    emitInboxEvent({
      type: 'private_inbox:message_updated',
      chatId,
      message: record,
      chatSummary: summary,
      timestamp: Date.now(),
    });
    return;
  }

  try {
    const buffer = (await Promise.race([
      downloadMediaMessage(
        waMsg as any,
        'buffer',
        {},
        {
          logger: {
            level: 'silent',
            trace: () => {},
            debug: () => {},
            info: () => {},
            warn: () => {},
            error: () => {},
            fatal: () => {},
            child: () => ({}) as any,
          } as any,
          reuploadRequest: sock.updateMediaMessage,
        }
      ) as Promise<Buffer>,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 22000)),
    ])) as Buffer | null;

    if (!buffer || buffer.length === 0) {
      record.media = {
        ...record.media,
        status: 'unavailable',
        unavailableReason: 'WhatsApp থেকে মিডিয়া পাওয়া যায়নি।',
      };
      scheduleSaveChatMessages(chatId);
      const summary = updatePrivateChatSummary(chatId);
      emitInboxEvent({
        type: 'private_inbox:message_updated',
        chatId,
        message: record,
        chatSummary: summary,
        timestamp: Date.now(),
      });
      return;
    }

    ensurePrivateInboxDirs();
    const chatHash = hashChatId(chatId);
    const dir = path.join(PRIVATE_INBOX_MEDIA_DIR, chatHash);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const ext = sanitizeExtFromMimeOrName(mimeType, fileName, messageType);
    const safeToken = messageId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || sha256.slice(0, 12);
    const relPath = path.join(chatHash, `${safeToken}_${sha256.slice(0, 8)}${ext}`);
    const fullDiskPath = path.resolve(PRIVATE_INBOX_MEDIA_DIR, relPath);

    if (!fullDiskPath.startsWith(path.resolve(PRIVATE_INBOX_MEDIA_DIR) + path.sep)) return;

    const tmp = `${fullDiskPath}.tmp`;
    await fs.promises.writeFile(tmp, buffer);
    await fs.promises.rename(tmp, fullDiskPath);

    record.media = {
      ...record.media,
      status: 'saved',
      relPath: relPath.split(path.sep).join('/'),
      fileSize: buffer.length,
      sha256,
      unavailableReason: undefined,
    };

    scheduleSaveChatMessages(chatId);
    const summary = updatePrivateChatSummary(chatId);
    emitInboxEvent({
      type: 'private_inbox:message_updated',
      chatId,
      message: record,
      chatSummary: summary,
      timestamp: Date.now(),
    });

    await enforcePrivateInboxMediaLimit().catch(() => {});
  } catch {
    record.media = {
      ...record.media,
      status: 'unavailable',
      unavailableReason: 'মিডিয়া ডাউনলোড করা যায়নি।',
    };
    scheduleSaveChatMessages(chatId);
  }
}

// ---------------------------------------------------------------------------
// CAPTURE INCOMING & HISTORY SYNC & OUTGOING PRIVATE MESSAGES
// ---------------------------------------------------------------------------
export async function captureIncomingPrivateMessages(
  sock: WASocket | null,
  messages: proto.IWebMessageInfo[],
  source: 'live' | 'history_sync'
) {
  if (!Array.isArray(messages) || messages.length === 0) return;
  loadPrivateIndex();

  for (let idx = 0; idx < messages.length; idx++) {
    if (source === 'history_sync' && idx > 0 && idx % 15 === 0) {
      await new Promise((r) => setTimeout(r, 4));
    }

    const msg = messages[idx];
    const remoteJid = msg?.key?.remoteJid;
    const messageId = msg?.key?.id;
    if (!remoteJid || !messageId || !isDirectPrivateJid(remoteJid)) continue;

    const altRemote = String(
      (msg.key as any)?.remoteJidAlt ||
        (msg.key as any)?.senderPn ||
        (msg.key as any)?.participantPn ||
        ''
    ).trim();

    const fromMe = Boolean(msg.key?.fromMe);
    const chatInfo = resolveCanonicalPrivateChat(remoteJid, altRemote, msg.pushName, fromMe);
    const chatId = chatInfo.chatId;

    if (!msg.message) {
      const stubType = (msg as any).messageStubType;
      if (stubType === 1 || stubType === 68) {
        await markPrivateMessageDeleted(chatId, messageId, 'sender_revoke', 'প্রেরক মেসেজটি মুছে দিয়েছেন');
      }
      continue;
    }

    const rawTop: any = msg.message;
    const protoMsg = rawTop.protocolMessage;
    if (protoMsg) {
      if (protoMsg.type === 0 && protoMsg.key?.id) {
        await markPrivateMessageDeleted(chatId, protoMsg.key.id, 'sender_revoke', 'প্রেরক মেসেজটি মুছে দিয়েছেন (Deleted)');
        continue;
      }
      if (protoMsg.type === 14 && protoMsg.key?.id && protoMsg.editedMessage) {
        const { content: editedContent } = unwrapBaileysMessageContent(protoMsg.editedMessage);
        const newText =
          editedContent?.conversation ||
          editedContent?.extendedTextMessage?.text ||
          editedContent?.imageMessage?.caption ||
          editedContent?.videoMessage?.caption ||
          '';
        if (newText) {
          const recs = loadChatMessages(chatId);
          const target = recs.find((r) => r.id === protoMsg.key.id);
          if (target) {
            target.text = newText;
            target.editedAt = Date.now();
            scheduleSaveChatMessages(chatId);
            const summary = updatePrivateChatSummary(chatId);
            emitInboxEvent({
              type: 'private_inbox:message_updated',
              chatId,
              message: target,
              chatSummary: summary,
              timestamp: Date.now(),
            });
          }
        }
        continue;
      }
      continue;
    }

    if (
      rawTop.senderKeyDistributionMessage &&
      Object.keys(rawTop).every((k) => k === 'senderKeyDistributionMessage' || k === 'messageContextInfo')
    ) {
      continue;
    }

    const { content, isViewOnce, isEdited } = unwrapBaileysMessageContent(rawTop);
    if (!content || typeof content !== 'object') continue;
    const contentKeys = Object.keys(content).filter((k) => k !== 'messageContextInfo');
    if (contentKeys.length === 0) continue;

    const quotedMessage = extractQuotedPreview(content);
    const timestamp = formatMessageTimestampMs(msg.messageTimestamp);

    let messageType: InboxMessageType = 'unknown';
    let rawMessageKind = contentKeys[0] || 'unknown';
    let text = '';
    let media: InboxMediaInfo | undefined;
    let location: InboxLocationInfo | undefined;
    let contacts: InboxContactCard[] | undefined;

    if (typeof content.conversation === 'string') {
      messageType = 'text';
      rawMessageKind = 'conversation';
      text = content.conversation;
    } else if (content.extendedTextMessage) {
      messageType = 'text';
      rawMessageKind = 'extendedTextMessage';
      text = String(content.extendedTextMessage.text || '');
    } else if (content.imageMessage) {
      messageType = 'image';
      rawMessageKind = isViewOnce ? 'viewOnceImage' : 'imageMessage';
      text = String(content.imageMessage.caption || '');
      const img = content.imageMessage;
      media = {
        status: source === 'history_sync' && !img.directPath && !img.url ? 'unavailable' : 'pending',
        mimeType: img.mimetype || 'image/jpeg',
        fileSize: Number(img.fileLength || 0) || undefined,
        width: Number(img.width || 0) || undefined,
        height: Number(img.height || 0) || undefined,
      };
    } else if (content.videoMessage) {
      messageType = 'video';
      rawMessageKind = content.videoMessage.gifPlayback ? 'gifVideoMessage' : 'videoMessage';
      text = String(content.videoMessage.caption || '');
      const vid = content.videoMessage;
      media = {
        status: source === 'history_sync' && !vid.directPath && !vid.url ? 'unavailable' : 'pending',
        mimeType: vid.mimetype || 'video/mp4',
        fileSize: Number(vid.fileLength || 0) || undefined,
        durationSec: Number(vid.seconds || 0) || undefined,
        isGif: Boolean(vid.gifPlayback),
      };
    } else if (content.audioMessage) {
      const aud = content.audioMessage;
      const isPtt = Boolean(aud.ptt);
      messageType = isPtt ? 'voice' : 'audio';
      rawMessageKind = isPtt ? 'voiceMessage' : 'audioMessage';
      media = {
        status: source === 'history_sync' && !aud.directPath && !aud.url ? 'unavailable' : 'pending',
        mimeType: aud.mimetype || 'audio/ogg; codecs=opus',
        fileSize: Number(aud.fileLength || 0) || undefined,
        durationSec: Number(aud.seconds || 0) || undefined,
        isPtt,
      };
    } else if (content.stickerMessage) {
      const stk = content.stickerMessage;
      messageType = 'sticker';
      rawMessageKind = 'stickerMessage';
      media = {
        status: source === 'history_sync' && !stk.directPath && !stk.url ? 'unavailable' : 'pending',
        mimeType: stk.mimetype || 'image/webp',
        fileSize: Number(stk.fileLength || 0) || undefined,
        isAnimated: Boolean(stk.isAnimated || stk.isLottie),
      };
    } else if (content.documentMessage) {
      const doc = content.documentMessage;
      messageType = 'document';
      rawMessageKind = 'documentMessage';
      text = String(doc.caption || '');
      media = {
        status: source === 'history_sync' && !doc.directPath && !doc.url ? 'unavailable' : 'pending',
        mimeType: doc.mimetype || 'application/octet-stream',
        fileName: doc.fileName || doc.title || 'Document',
        fileSize: Number(doc.fileLength || 0) || undefined,
      };
    } else if (content.locationMessage) {
      const loc = content.locationMessage;
      messageType = 'location';
      rawMessageKind = 'locationMessage';
      location = {
        latitude: Number(loc.degreesLatitude || 0),
        longitude: Number(loc.degreesLongitude || 0),
        name: loc.name || undefined,
        address: loc.address || undefined,
        url: typeof loc.url === 'string' && /^https?:\/\//i.test(loc.url) ? loc.url : undefined,
      };
      text = [loc.name, loc.address].filter(Boolean).join(' — ');
    } else if (content.contactMessage) {
      messageType = 'contact';
      rawMessageKind = 'contactMessage';
      const parsed = parseVCard(content.contactMessage.vcard, content.contactMessage.displayName);
      contacts = [parsed];
      text = parsed.displayName;
    } else if (content.contactsArrayMessage?.contacts) {
      messageType = 'contact';
      rawMessageKind = 'contactsArrayMessage';
      contacts = (content.contactsArrayMessage.contacts as any[])
        .slice(0, 20)
        .map((c) => parseVCard(c.vcard, c.displayName));
      text = contacts.map((c) => c.displayName).join(', ');
    } else if (content.reactionMessage) {
      continue;
    } else {
      continue;
    }

    const records = loadChatMessages(chatId);
    const existing = records.find((r) => r.id === messageId);
    if (existing) {
      if (isEdited && text && text !== existing.text) {
        existing.text = text;
        existing.editedAt = Date.now();
        scheduleSaveChatMessages(chatId);
        const summary = updatePrivateChatSummary(chatId);
        emitInboxEvent({
          type: 'private_inbox:message_updated',
          chatId,
          message: existing,
          chatSummary: summary,
          timestamp: Date.now(),
        });
      }
      continue;
    }

    const senderJid = fromMe ? sock?.user?.id || 'BOT' : chatId;
    const senderPhone = fromMe ? cleanJidUser(sock?.user?.id) || 'BOT' : chatInfo.phone;
    const senderName = fromMe ? sock?.user?.name || 'Bot Account' : chatInfo.name;

    const record: PrivateMessageRecord = {
      id: messageId,
      chatId,
      chatName: chatInfo.name,
      senderJid,
      senderAltJid: chatInfo.altJid,
      senderPhone,
      senderName,
      fromMe,
      timestamp,
      messageType,
      rawMessageKind,
      text,
      quotedMessage,
      media,
      location,
      contacts,
      isDeleted: false,
      editedAt: isEdited ? Date.now() : undefined,
      source,
    };

    insertOrdered(records, record);
    trimChatIfOverCap(records);
    scheduleSaveChatMessages(chatId);

    const summary = updatePrivateChatSummary(
      chatId,
      {
        phone: chatInfo.phone,
        name: chatInfo.name,
        altJid: chatInfo.altJid,
      },
      { incrementUnread: source === 'live' && !fromMe }
    );

    emitInboxEvent({
      type: 'private_inbox:message_new',
      chatId,
      message: record,
      chatSummary: summary,
      timestamp: Date.now(),
    });

    if (sock && media && media.status === 'pending') {
      enqueuePrivateMediaDownload({
        sock,
        waMsg: msg,
        chatId,
        messageId,
        messageType,
        mimeType: media.mimeType,
        fileName: media.fileName,
        declaredSize: media.fileSize,
      });
    }

    if (sock) {
      const aKey = resolveSenderAvatarKey(chatInfo.phone, chatId, chatInfo.altJid);
      if (aKey) {
        enqueueSenderAvatarFetches(sock, [
          {
            key: aKey,
            jids: [chatId, chatInfo.altJid, /^\d{8,15}$/.test(chatInfo.phone) ? `${chatInfo.phone}@s.whatsapp.net` : ''].filter(Boolean) as string[],
          },
        ]);
      }
    }
  }
}

export function captureBotOutgoingPrivateMessage(params: {
  chatId: string;
  messageId?: string;
  senderJid?: string;
  text: string;
  quotedMessage?: InboxQuotedPreview;
  source?: 'bot_outgoing' | 'dashboard_outgoing';
}) {
  const { chatId: rawChatId, messageId, senderJid, text, quotedMessage, source } = params;
  if (!rawChatId || !isDirectPrivateJid(rawChatId) || !text.trim()) return;
  loadPrivateIndex();
  const chatInfo = resolveCanonicalPrivateChat(rawChatId, undefined, undefined, true);
  const chatId = chatInfo.chatId;
  const id = messageId || `bot_dm_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const records = loadChatMessages(chatId);
  if (records.some((r) => r.id === id)) return;

  const record: PrivateMessageRecord = {
    id,
    chatId,
    chatName: chatInfo.name,
    senderJid: senderJid || 'BOT',
    senderPhone: cleanJidUser(senderJid) || 'BOT',
    senderName: 'Bot Account',
    fromMe: true,
    timestamp: Date.now(),
    messageType: 'text',
    rawMessageKind: 'botOutgoingPrivate',
    text: text.trim(),
    ...(quotedMessage ? { quotedMessage } : {}),
    isDeleted: false,
    source: source || 'bot_outgoing',
  };

  insertOrdered(records, record);
  trimChatIfOverCap(records);
  scheduleSaveChatMessages(chatId);
  const summary = updatePrivateChatSummary(chatId, {
    phone: chatInfo.phone,
    name: chatInfo.name,
  });

  emitInboxEvent({
    type: 'private_inbox:message_new',
    chatId,
    message: record,
    chatSummary: summary,
    timestamp: Date.now(),
  });
}

export async function markPrivateMessageDeleted(
  rawChatId: string,
  messageId: string,
  deletedBy: string,
  deletionReason: string
) {
  if (!rawChatId || !messageId) return;
  loadPrivateIndex();
  const chatId = resolveCanonicalPrivateChat(rawChatId).chatId;
  const records = loadChatMessages(chatId);
  const target = records.find((r) => r.id === messageId);
  if (!target) return;
  if (target.isDeleted) return;

  target.isDeleted = true;
  target.deletedAt = Date.now();
  target.deletedBy = deletedBy;
  target.deletionReason = deletionReason;

  scheduleSaveChatMessages(chatId);
  const summary = updatePrivateChatSummary(chatId);
  emitInboxEvent({
    type: 'private_inbox:message_updated',
    chatId,
    message: target,
    chatSummary: summary,
    timestamp: Date.now(),
  });
}

export function markPrivateChatRead(chatId: string) {
  loadPrivateIndex();
  const chat = privateIndex.chats[chatId];
  if (!chat || chat.unreadCount === 0) return;
  const updated = updatePrivateChatSummary(chatId, { unreadCount: 0 });
  emitInboxEvent({
    type: 'private_inbox:chat_updated',
    chatId,
    chatSummary: updated,
    timestamp: Date.now(),
  });
}

export function getPrivateChatsList(): PrivateChatSummary[] {
  loadPrivateIndex();
  const list = Object.keys(privateIndex.chats).map((cid) =>
    updatePrivateChatSummary(cid, undefined, { persist: false })
  );
  list.sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0));
  return list;
}

export function queryPrivateChatMessages(params: {
  chatId: string;
  limit?: number;
  beforeTimestamp?: number;
  beforeId?: string;
  query?: string;
}): {
  chat: PrivateChatSummary | null;
  messages: PrivateMessageRecord[];
  hasMore: boolean;
  totalMatching: number;
  nextCursor: { beforeTimestamp: number; beforeId: string } | null;
} {
  loadPrivateIndex();
  const { chatId } = params;
  const limit = Math.max(1, Math.min(100, Number(params.limit || 40)));
  const all = loadChatMessages(chatId);
  const chat = privateIndex.chats[chatId]
    ? updatePrivateChatSummary(chatId, undefined, { persist: false })
    : null;

  const needle = (params.query || '').trim().toLowerCase();
  const filtered = needle
    ? all.filter((m) =>
        [m.text, m.senderName, m.senderPhone, m.media?.fileName || '']
          .join(' ')
          .toLowerCase()
          .includes(needle)
      )
    : all;

  const totalMatching = filtered.length;
  let sliceEnd = filtered.length;
  if (params.beforeTimestamp) {
    const bt = Number(params.beforeTimestamp);
    const bid = params.beforeId || '';
    sliceEnd = 0;
    for (let i = 0; i < filtered.length; i++) {
      const item = filtered[i];
      if (item.timestamp < bt || (item.timestamp === bt && bid && item.id === bid)) {
        if (item.id === bid && item.timestamp === bt) break;
        sliceEnd = i + 1;
      } else {
        break;
      }
    }
  }

  const startIdx = Math.max(0, sliceEnd - limit);
  const pageItems = filtered.slice(startIdx, sliceEnd);
  const hasMore = startIdx > 0;
  const oldest = pageItems[0];

  return {
    chat,
    messages: pageItems,
    hasMore,
    totalMatching,
    nextCursor: hasMore && oldest ? { beforeTimestamp: oldest.timestamp, beforeId: oldest.id } : null,
  };
}

export function getPrivateMessageById(chatId: string, messageId: string): PrivateMessageRecord | null {
  if (!chatId || !messageId) return null;
  loadPrivateIndex();
  const records = loadChatMessages(chatId);
  return records.find((r) => r.id === messageId) || null;
}

export async function removePrivateMessageFromHistory(chatId: string, messageId: string): Promise<boolean> {
  if (!chatId || !messageId) return false;
  loadPrivateIndex();
  const records = loadChatMessages(chatId);
  const idx = records.findIndex((r) => r.id === messageId);
  if (idx < 0) return false;
  const [removed] = records.splice(idx, 1);

  if (removed?.media?.relPath) {
    try {
      const base = path.resolve(PRIVATE_INBOX_MEDIA_DIR);
      const full = path.resolve(base, removed.media.relPath);
      if (full.startsWith(base + path.sep) && fs.existsSync(full)) {
        await fs.promises.unlink(full).catch(() => {});
      }
    } catch {}
  }

  scheduleSaveChatMessages(chatId);
  const summary = updatePrivateChatSummary(chatId);
  emitInboxEvent({
    type: 'private_inbox:message_removed',
    chatId,
    messageId,
    chatSummary: summary,
    timestamp: Date.now(),
  });
  return true;
}

export function resolveSafePrivateMediaFile(
  chatId: string,
  messageId: string
): { filePath: string; record: PrivateMessageRecord } | null {
  if (!chatId || !messageId) return null;
  const records = loadChatMessages(chatId);
  const record = records.find((r) => r.id === messageId);
  if (!record?.media?.relPath || record.media.status !== 'saved') return null;

  const baseDir = path.resolve(PRIVATE_INBOX_MEDIA_DIR);
  const resolved = path.resolve(baseDir, record.media.relPath);
  if (!resolved.startsWith(baseDir + path.sep)) return null;
  if (!fs.existsSync(resolved)) return null;
  return { filePath: resolved, record };
}

export function enqueuePrivateInboxAvatars(sock: WASocket | null, force = false) {
  if (!sock || !sock.authState?.creds?.registered) return;
  loadPrivateIndex();
  const batch: Array<{ key: string; jids: string[] }> = [];
  for (const chat of Object.values(privateIndex.chats)) {
    const key = resolveSenderAvatarKey(chat.phone, chat.id, chat.altJid);
    if (!key) continue;
    const jids = [chat.id, chat.altJid, /^\d{7,16}$/.test(chat.phone) ? `${chat.phone}@s.whatsapp.net` : ''].filter(
      Boolean
    ) as string[];
    if (jids.length > 0) batch.push({ key, jids });
  }
  enqueueSenderAvatarFetches(sock, batch, force);
}

export async function enforcePrivateInboxMediaLimit(targetMaxBytesOverride?: number): Promise<{
  filesRemoved: number;
  bytesFreed: number;
}> {
  loadPrivateIndex();
  const baseDir = path.resolve(PRIVATE_INBOX_MEDIA_DIR);
  if (!fs.existsSync(baseDir)) return { filesRemoved: 0, bytesFreed: 0 };

  let totalBytes = 0;
  const candidates: Array<{ chatId: string; record: PrivateMessageRecord; fullPath: string; size: number }> = [];

  for (const cid of Object.keys(privateIndex.chats)) {
    const recs = loadChatMessages(cid);
    for (const rec of recs) {
      if (rec.media?.status === 'saved' && rec.media.relPath) {
        const full = path.resolve(baseDir, rec.media.relPath);
        if (!full.startsWith(baseDir + path.sep) || !fs.existsSync(full)) continue;
        const sz = fs.statSync(full).size;
        totalBytes += sz;
        candidates.push({ chatId: cid, record: rec, fullPath: full, size: sz });
      }
    }
  }

  const maxLimit = targetMaxBytesOverride !== undefined ? Math.max(0, targetMaxBytesOverride) : MAX_PRIVATE_MEDIA_DIR_BYTES;
  if (totalBytes <= maxLimit) return { filesRemoved: 0, bytesFreed: 0 };

  candidates.sort((a, b) => a.record.timestamp - b.record.timestamp);
  let filesRemoved = 0;
  let bytesFreed = 0;
  const affected = new Set<string>();

  for (const item of candidates) {
    if (totalBytes <= maxLimit) break;
    try {
      await fs.promises.unlink(item.fullPath);
      totalBytes = Math.max(0, totalBytes - item.size);
      bytesFreed += item.size;
      filesRemoved++;
      item.record.media = {
        ...item.record.media!,
        status: 'pruned_for_space',
        relPath: undefined,
        unavailableReason: 'স্টোরেজ লিমিট রক্ষায় পুরোনো মিডিয়া পরিষ্কার করা হয়েছে।',
      };
      affected.add(item.chatId);
    } catch {}
  }

  for (const cid of affected) {
    scheduleSaveChatMessages(cid);
    updatePrivateChatSummary(cid);
  }
  return { filesRemoved, bytesFreed };
}
