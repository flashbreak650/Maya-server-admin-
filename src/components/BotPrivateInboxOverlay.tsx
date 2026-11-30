import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  CheckCheck,
  Contact2,
  CornerUpLeft,
  Download,
  FileText,
  Inbox,
  Loader2,
  MapPin,
  Mic,
  RefreshCw,
  Search,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import {
  buildApiMediaUrl,
  formatBytesHuman,
  formatFullTimestamp,
  formatShortTime,
  SenderAvatarBadge,
  VoiceAudioPlayer,
  type InboxMediaInfo,
  type InboxMessageType,
} from './GroupInboxPage.tsx';

export interface PrivateChatSummaryView {
  id: string;
  phone: string;
  name: string;
  altJid?: string;
  senderAvatarKey?: string;
  senderAvatarUrl?: string;
  lastMessageId?: string;
  lastMessageText?: string;
  lastMessageType?: InboxMessageType;
  lastMessageFromMe?: boolean;
  lastMessageAt?: number;
  unreadCount: number;
  totalStoredMessages: number;
  mediaCount: number;
}

export interface PrivateMessageView {
  id: string;
  chatId: string;
  chatName: string;
  senderJid: string;
  senderAltJid?: string;
  senderPhone: string;
  senderName: string;
  senderAvatarKey?: string;
  senderAvatarUrl?: string;
  fromMe: boolean;
  timestamp: number;
  messageType: InboxMessageType;
  rawMessageKind: string;
  text: string;
  quotedMessage?: {
    id?: string;
    senderName?: string;
    senderPhone?: string;
    text?: string;
    messageType?: string;
  };
  media?: InboxMediaInfo;
  location?: {
    latitude: number;
    longitude: number;
    name?: string;
    address?: string;
    url?: string;
    isLive?: boolean;
  };
  contacts?: Array<{
    displayName: string;
    phone?: string;
    org?: string;
  }>;
  isDeleted: boolean;
  deletedAt?: number;
  deletedBy?: string;
  deletionReason?: string;
  editedAt?: number;
  source: 'live' | 'history_sync' | 'bot_outgoing' | 'dashboard_outgoing';
}

interface BotPrivateInboxOverlayProps {
  isOpen: boolean;
  isBn: boolean;
  apiBaseUrl: string;
  adminToken: string;
  callApi: (path: string, method?: string, body?: any) => Promise<any>;
  showNotification: (msg: string) => void;
  onClose: () => void;
}

function sanitizeSafeExternalUrl(raw?: string): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function BotPrivateInboxOverlay({
  isOpen,
  isBn,
  apiBaseUrl,
  adminToken,
  callApi,
  showNotification,
  onClose,
}: BotPrivateInboxOverlayProps) {
  const [chats, setChats] = useState<PrivateChatSummaryView[]>([]);
  const [chatsLoading, setChatsLoading] = useState(false);
  const [botPhone, setBotPhone] = useState('');
  const [botName, setBotName] = useState('WAGuard Bot');
  const [botOnline, setBotOnline] = useState(false);

  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  const [chatSearch, setChatSearch] = useState('');

  const [messages, setMessages] = useState<PrivateMessageView[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<{ beforeTimestamp: number; beforeId: string } | null>(null);
  const [messageSearch, setMessageSearch] = useState('');

  const [isRefreshing, setIsRefreshing] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [composerText, setComposerText] = useState('');
  const [sendingMessage, setSendingMessage] = useState(false);
  const [replyTarget, setReplyTarget] = useState<PrivateMessageView | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingMessageId, setDeletingMessageId] = useState<string | null>(null);
  const [unreadBelowCount, setUnreadBelowCount] = useState(0);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const [imageViewer, setImageViewer] = useState<{
    src: string;
    downloadUrl?: string;
    title: string;
    caption?: string;
  } | null>(null);

  const messageStreamRef = useRef<HTMLDivElement | null>(null);
  const composerInputRef = useRef<HTMLInputElement | null>(null);
  const nearBottomRef = useRef(true);
  const selectedChatIdRef = useRef<string | null>(null);
  const callApiRef = useRef(callApi);
  const showNotificationRef = useRef(showNotification);

  useEffect(() => {
    callApiRef.current = callApi;
  }, [callApi]);

  useEffect(() => {
    showNotificationRef.current = showNotification;
  }, [showNotification]);

  useEffect(() => {
    selectedChatIdRef.current = selectedChatId;
  }, [selectedChatId]);

  const scrollStreamToBottom = useCallback(() => {
    const el = messageStreamRef.current;
    if (!el) return;
    requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight;
      nearBottomRef.current = true;
      setUnreadBelowCount(0);
      setShowJumpToBottom(false);
    });
  }, []);

  const loadChats = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setChatsLoading(true);
    try {
      const data = await callApiRef.current('/api/private-inbox/chats');
      if (data?.success && Array.isArray(data.chats)) {
        setChats(data.chats);
        setBotPhone(data.botPhone || '');
        setBotName(data.botName || 'WAGuard Bot');
        setBotOnline(Boolean(data.online));
      }
    } catch (err: any) {
      if (!opts?.silent) {
        showNotificationRef.current(err?.message || (isBn ? 'বট ইনবক্স লোড ব্যর্থ' : 'Failed to load bot inbox'));
      }
    } finally {
      if (!opts?.silent) setChatsLoading(false);
    }
  }, [isBn]);

  const loadMessages = useCallback(
    async (
      chatId: string,
      opts?: {
        appendOlder?: boolean;
        cursor?: { beforeTimestamp: number; beforeId: string } | null;
        forceScrollBottom?: boolean;
        search?: string;
      }
    ) => {
      if (!chatId) return;
      const isAppend = Boolean(opts?.appendOlder);
      if (isAppend) setLoadingOlder(true);
      else setMessagesLoading(true);

      const streamEl = messageStreamRef.current;
      const prevScrollHeight = streamEl?.scrollHeight || 0;
      const prevScrollTop = streamEl?.scrollTop || 0;

      try {
        const params = new URLSearchParams();
        params.set('limit', '40');
        const qVal = (opts?.search !== undefined ? opts.search : messageSearch).trim();
        if (qVal) params.set('query', qVal);
        if (isAppend && opts?.cursor) {
          params.set('beforeTimestamp', String(opts.cursor.beforeTimestamp));
          params.set('beforeId', opts.cursor.beforeId);
        }

        const data = await callApiRef.current(
          `/api/private-inbox/chats/${encodeURIComponent(chatId)}/messages?${params.toString()}`
        );

        if (data?.success && Array.isArray(data.messages)) {
          if (isAppend) {
            setMessages((prev) => {
              const seen = new Set(prev.map((m) => m.id));
              const older = (data.messages as PrivateMessageView[]).filter((m) => !seen.has(m.id));
              return [...older, ...prev];
            });
            requestAnimationFrame(() => {
              const el = messageStreamRef.current;
              if (el) {
                el.scrollTop = Math.max(0, el.scrollHeight - prevScrollHeight + prevScrollTop);
              }
            });
          } else {
            setMessages(data.messages);
            if (opts?.forceScrollBottom !== false) {
              scrollStreamToBottom();
            }
          }
          setHasMore(Boolean(data.hasMore));
          setNextCursor(data.nextCursor || null);
          setChats((prev) =>
            prev.map((c) => (c.id === chatId ? { ...c, ...(data.chat || {}), unreadCount: 0 } : c))
          );
        }
      } catch (err: any) {
        showNotificationRef.current(err?.message || (isBn ? 'চ্যাট মেসেজ লোড ব্যর্থ' : 'Failed to load messages'));
      } finally {
        setMessagesLoading(false);
        setLoadingOlder(false);
      }
    },
    [isBn, messageSearch, scrollStreamToBottom]
  );

  // Initial load when overlay opens
  useEffect(() => {
    if (!isOpen) return;
    setReplyTarget(null);
    setConfirmDeleteId(null);
    loadChats();
  }, [isOpen, loadChats]);

  // Reload messages whenever selected chat or search changes while open
  useEffect(() => {
    if (!isOpen || !selectedChatId) {
      setMessages([]);
      return;
    }
    const timer = setTimeout(() => {
      loadMessages(selectedChatId, { forceScrollBottom: true, search: messageSearch });
    }, messageSearch ? 220 : 0);
    return () => clearTimeout(timer);
  }, [isOpen, selectedChatId, messageSearch, loadMessages]);

  // Close with Escape key
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (imageViewer) setImageViewer(null);
        else onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, imageViewer, onClose]);

  // Real-time WebSocket stream for Private Inbox updates & sender avatars
  useEffect(() => {
    if (!isOpen) return;

    let closedByEffect = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;

    const getWsUrl = (): string => {
      const base = apiBaseUrl.trim().replace(/\/+$/, '');
      if (base) {
        return base.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://') + '/ws/inbox';
      }
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${proto}//${window.location.host}/ws/inbox`;
    };

    const connect = () => {
      if (closedByEffect) return;
      try {
        ws = new WebSocket(getWsUrl());
      } catch {
        setWsConnected(false);
        return;
      }

      ws.onopen = () => {
        if (closedByEffect) return;
        setWsConnected(true);
        if (adminToken) {
          try {
            ws?.send(JSON.stringify({ type: 'auth', token: adminToken }));
          } catch {}
        }
        pingTimer = setInterval(() => {
          if (ws?.readyState === 1) {
            try {
              ws.send(JSON.stringify({ type: 'ping' }));
            } catch {}
          }
        }, 25000);
      };

      ws.onmessage = (evt) => {
        try {
          const data = JSON.parse(String(evt.data || ''));
          if (data?.type === 'private_inbox:chat_updated' && data.chatSummary) {
            const sum = data.chatSummary as PrivateChatSummaryView;
            setChats((prev) => {
              const filtered = prev.filter((c) => c.id !== sum.id);
              const next = [sum, ...filtered];
              next.sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0));
              return next;
            });
          } else if (data?.type === 'private_inbox:new_message' && data.message) {
            const incoming = data.message as PrivateMessageView;
            if (incoming.chatId === selectedChatIdRef.current) {
              setMessages((prev) => {
                if (prev.some((m) => m.id === incoming.id)) return prev;
                return [...prev, incoming];
              });
              if (nearBottomRef.current) {
                scrollStreamToBottom();
              } else {
                setUnreadBelowCount((n) => n + 1);
                setShowJumpToBottom(true);
              }
              callApiRef.current(`/api/private-inbox/chats/${encodeURIComponent(incoming.chatId)}/read`, 'POST').catch(() => {});
            }
          } else if (data?.type === 'private_inbox:message_updated' && data.message) {
            const updated = data.message as PrivateMessageView;
            if (updated.chatId === selectedChatIdRef.current) {
              setMessages((prev) => prev.map((m) => (m.id === updated.id ? updated : m)));
            }
          } else if (data?.type === 'private_inbox:message_deleted' && data.message) {
            const deleted = data.message as PrivateMessageView;
            if (deleted.chatId === selectedChatIdRef.current) {
              setMessages((prev) => prev.map((m) => (m.id === deleted.id ? deleted : m)));
            }
          } else if (data?.type === 'private_inbox:message_removed' && data.messageId) {
            if (data.chatId === selectedChatIdRef.current) {
              setMessages((prev) => prev.filter((m) => m.id !== data.messageId));
            }
          } else if (data?.type === 'inbox:sender_avatar_updated' && data.senderKey && data.senderAvatarUrl) {
            setChats((prev) =>
              prev.map((c) =>
                c.senderAvatarKey === data.senderKey
                  ? { ...c, senderAvatarUrl: data.senderAvatarUrl }
                  : c
              )
            );
            setMessages((prev) =>
              prev.map((m) =>
                m.senderAvatarKey === data.senderKey
                  ? { ...m, senderAvatarUrl: data.senderAvatarUrl }
                  : m
              )
            );
          }
        } catch {}
      };

      ws.onclose = () => {
        setWsConnected(false);
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (!closedByEffect) {
          reconnectTimer = setTimeout(connect, 3000);
        }
      };
    };

    connect();
    return () => {
      closedByEffect = true;
      setWsConnected(false);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (pingTimer) clearInterval(pingTimer);
      try {
        ws?.close();
      } catch {}
    };
  }, [isOpen, apiBaseUrl, adminToken, scrollStreamToBottom]);

  const filteredChats = useMemo(() => {
    const q = chatSearch.trim().toLowerCase();
    if (!q) return chats;
    return chats.filter(
      (c) =>
        (c.name || '').toLowerCase().includes(q) ||
        (c.phone || '').toLowerCase().includes(q) ||
        c.id.toLowerCase().includes(q)
    );
  }, [chats, chatSearch]);

  const selectedChat = useMemo(
    () => chats.find((c) => c.id === selectedChatId) || null,
    [chats, selectedChatId]
  );

  const handleRefresh = async () => {
    if (isRefreshing) return;
    setIsRefreshing(true);
    try {
      const res = await callApiRef.current('/api/private-inbox/refresh', 'POST');
      if (Array.isArray(res?.chats)) {
        setChats(res.chats);
        setBotOnline(Boolean(res.online));
      } else {
        await loadChats({ silent: true });
      }
      if (selectedChatId) {
        await loadMessages(selectedChatId, { forceScrollBottom: false });
      }
      showNotificationRef.current(isBn ? 'বট ইনবক্স আপডেট হয়েছে!' : 'Bot inbox refreshed!');
    } catch (err: any) {
      showNotificationRef.current(err?.message || (isBn ? 'রিফ্রেশ ব্যর্থ হয়েছে' : 'Refresh failed'));
    } finally {
      setIsRefreshing(false);
    }
  };

  const handleStreamScroll = () => {
    const el = messageStreamRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - (el.scrollTop + el.clientHeight);
    const isNear = distanceFromBottom < 80;
    nearBottomRef.current = isNear;
    if (isNear) {
      setUnreadBelowCount(0);
      setShowJumpToBottom(false);
    } else if (distanceFromBottom > 240) {
      setShowJumpToBottom(true);
    }
  };

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = composerText.trim();
    if (!text || !selectedChatId || sendingMessage) return;
    setSendingMessage(true);
    try {
      await callApiRef.current('/api/private-inbox/send', 'POST', {
        chatId: selectedChatId,
        text,
        ...(replyTarget?.id ? { quotedMessageId: replyTarget.id } : {}),
      });
      setComposerText('');
      setReplyTarget(null);
      setTimeout(() => loadMessages(selectedChatId, { forceScrollBottom: true }), 320);
    } catch (err: any) {
      showNotificationRef.current(err?.message || (isBn ? 'মেসেজ পাঠানো যায়নি' : 'Send failed'));
    } finally {
      setSendingMessage(false);
    }
  };

  const handleDeletePrivateMessage = async (msg: PrivateMessageView, mode: 'whatsapp' | 'local_only') => {
    if (!msg?.id || !msg?.chatId || deletingMessageId) return;
    setDeletingMessageId(msg.id);
    try {
      const res = await callApiRef.current('/api/private-inbox/messages/delete', 'POST', {
        chatId: msg.chatId,
        messageId: msg.id,
        mode,
      });
      if (mode === 'local_only') {
        setMessages((prev) => prev.filter((m) => m.id !== msg.id));
        showNotificationRef.current(isBn ? 'তালিকা থেকে মেসেজটি সরানো হয়েছে।' : 'Removed from chat log.');
      } else {
        if (res?.message) {
          setMessages((prev) => prev.map((m) => (m.id === msg.id ? res.message : m)));
        }
        showNotificationRef.current(
          isBn ? 'WhatsApp চ্যাট থেকে মেসেজটি ডিলিট হয়েছে!' : 'Message deleted from WhatsApp chat!'
        );
      }
      setConfirmDeleteId(null);
      loadChats({ silent: true });
    } catch (err: any) {
      showNotificationRef.current(err?.message || (isBn ? 'ডিলিট ব্যর্থ হয়েছে' : 'Delete failed'));
    } finally {
      setDeletingMessageId(null);
    }
  };

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[80] flex bg-[#efeae2] w-screen h-[100dvh] pt-[env(safe-area-inset-top,0px)] pb-[env(safe-area-inset-bottom,0px)] overflow-hidden"
      role="dialog"
      aria-modal="true"
      aria-label={isBn ? 'বট WhatsApp ইনবক্স' : 'Bot WhatsApp Inbox'}
    >
      {/* Left Chats List (Always visible on desktop, visible on mobile when no active chat) */}
      <aside
        className={`${
          selectedChat ? 'hidden lg:flex' : 'flex'
        } flex-col w-full lg:w-80 xl:w-96 shrink-0 bg-white border-r border-slate-200 z-20`}
      >
        <div className="px-3.5 py-3 bg-[#0f3d2e] text-white flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={onClose}
              className="w-10 h-10 rounded-full hover:bg-white/15 flex items-center justify-center text-white cursor-pointer shrink-0"
              title={isBn ? 'বন্ধ করুন' : 'Close'}
              aria-label={isBn ? 'বন্ধ করুন' : 'Close'}
            >
              <X size={18} />
            </button>
            <div className="min-w-0">
              <div className="text-sm font-extrabold truncate">
                {botName || 'WAGuard Bot'}
              </div>
              <div className="text-[11px] text-emerald-100/90 truncate tabular-nums">
                {botPhone ? `+${botPhone}` : isBn ? 'বট প্রাইভেট ইনবক্স' : 'Bot Private Inbox'}
                {' · '}
                {botOnline ? (isBn ? 'অনলাইন' : 'Online') : isBn ? 'অফলাইন' : 'Offline'}
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={handleRefresh}
            disabled={isRefreshing}
            className="w-10 h-10 rounded-full hover:bg-white/15 flex items-center justify-center text-white cursor-pointer shrink-0 disabled:opacity-60"
            title={isBn ? 'ইনবক্স রিফ্রেশ' : 'Refresh inbox'}
          >
            <RefreshCw size={15} className={isRefreshing || chatsLoading ? 'animate-spin' : ''} />
          </button>
        </div>

        <div className="p-2.5 bg-slate-50 border-b border-slate-200">
          <div className="relative">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <input
              type="text"
              value={chatSearch}
              onChange={(e) => setChatSearch(e.target.value)}
              placeholder={isBn ? 'নাম বা নম্বর দিয়ে চ্যাট খুঁজুন...' : 'Search private chats...'}
              className="w-full min-h-[38px] pl-9 pr-8 py-1.5 rounded-xl border border-slate-200 bg-white text-xs text-slate-900 focus:outline-none focus:border-emerald-700"
            />
            {chatSearch && (
              <button
                type="button"
                onClick={() => setChatSearch('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X size={13} />
              </button>
            )}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
          {chatsLoading && chats.length === 0 ? (
            <div className="py-16 text-center text-xs font-bold text-slate-500 flex flex-col items-center gap-2">
              <Loader2 size={24} className="animate-spin text-emerald-700" />
              <span>{isBn ? 'বট চ্যাট লোড হচ্ছে...' : 'Loading private chats...'}</span>
            </div>
          ) : filteredChats.length === 0 ? (
            <div className="py-16 px-6 text-center">
              <Inbox size={32} className="mx-auto text-emerald-800/35 mb-2" />
              <div className="text-xs font-extrabold text-slate-800">
                {isBn ? 'কোনো প্রাইভেট চ্যাট নেই' : 'No private chats yet'}
              </div>
              <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">
                {isBn
                  ? 'বট নম্বরে কেউ সরাসরি মেসেজ দিলে বা বট ইনবক্সে রিপ্লাই দিলে এখানে রিয়েল-টাইমে দেখা যাবে।'
                  : 'Direct WhatsApp messages sent to or from this bot appear here automatically.'}
              </p>
            </div>
          ) : (
            filteredChats.map((chat) => {
              const active = chat.id === selectedChatId;
              return (
                <button
                  key={chat.id}
                  type="button"
                  onClick={() => {
                    setReplyTarget(null);
                    setConfirmDeleteId(null);
                    setSelectedChatId(chat.id);
                  }}
                  className={`w-full text-left px-3.5 py-3 flex items-center gap-3 transition-colors cursor-pointer ${
                    active ? 'bg-emerald-50/90' : 'hover:bg-slate-50'
                  }`}
                >
                  <SenderAvatarBadge
                    name={chat.name || chat.phone}
                    phone={chat.phone}
                    avatarUrl={chat.senderAvatarUrl}
                    apiBaseUrl={apiBaseUrl}
                    sizeClass="w-11 h-11"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-extrabold text-slate-900 truncate">
                        {chat.name || `+${chat.phone}`}
                      </span>
                      <span className="text-[10.5px] text-slate-500 tabular-nums shrink-0">
                        {formatShortTime(chat.lastMessageAt, isBn)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 mt-0.5">
                      <span className="text-[11px] text-slate-600 truncate">
                        {chat.lastMessageFromMe ? (isBn ? 'আপনি: ' : 'You: ') : ''}
                        {chat.lastMessageText || (chat.phone ? `+${chat.phone}` : '')}
                      </span>
                      {chat.unreadCount > 0 && (
                        <span className="min-w-[20px] h-5 px-1.5 rounded-full bg-emerald-600 text-white text-[10px] font-extrabold flex items-center justify-center tabular-nums shrink-0">
                          {chat.unreadCount}
                        </span>
                      )}
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* Right Private Conversation Pane */}
      <div
        className={`${
          selectedChat ? 'flex' : 'hidden lg:flex'
        } flex-1 flex-col min-w-0 bg-[#efeae2] relative overflow-hidden`}
      >
        <div
          className="absolute inset-0 opacity-[0.06] pointer-events-none"
          style={{
            backgroundImage: 'radial-gradient(#000 1px, transparent 1px)',
            backgroundSize: '24px 24px',
          }}
        />

        {!selectedChat ? (
          <div className="flex-1 flex flex-col items-center justify-center p-8 text-center z-10">
            <Inbox size={44} className="text-emerald-800/35 mb-3" />
            <h3 className="text-base font-extrabold text-slate-900">
              {isBn ? 'বটের প্রাইভেট WhatsApp ইনবক্স' : 'Bot WhatsApp Private Inbox'}
            </h3>
            <p className="text-xs text-slate-600 mt-1 max-w-sm leading-relaxed">
              {isBn
                ? 'বাম পাশ থেকে যেকোনো চ্যাট সিলেক্ট করে বটের ইনবক্সের সব মেসেজ দেখুন, রিপ্লাই দিন বা ডিলিট করুন।'
                : 'Select any private conversation to read messages, send quoted replies, or delete from WhatsApp.'}
            </p>
            <button
              type="button"
              onClick={onClose}
              className="mt-4 px-4 py-2 min-h-[40px] rounded-xl bg-white border border-slate-300 text-xs font-extrabold text-slate-800 cursor-pointer"
            >
              {isBn ? 'ইনবক্স বন্ধ করুন' : 'Close Inbox'}
            </button>
          </div>
        ) : (
          <>
            {/* Header */}
            <div className="px-3 py-2.5 bg-[#0f3d2e] text-white flex items-center justify-between gap-2 z-20 shadow-md">
              <div className="flex items-center gap-2.5 min-w-0">
                <button
                  type="button"
                  onClick={() => setSelectedChatId(null)}
                  className="lg:hidden w-10 h-10 rounded-full hover:bg-white/15 flex items-center justify-center text-white cursor-pointer shrink-0"
                  title={isBn ? 'চ্যাট তালিকা' : 'Back to chats'}
                >
                  <ArrowLeft size={18} />
                </button>

                <SenderAvatarBadge
                  name={selectedChat.name || selectedChat.phone}
                  phone={selectedChat.phone}
                  avatarUrl={selectedChat.senderAvatarUrl}
                  apiBaseUrl={apiBaseUrl}
                  sizeClass="w-10 h-10"
                  onPreview={(src, title) => setImageViewer({ src, title })}
                />

                <div className="min-w-0">
                  <h3 className="text-sm font-extrabold text-white truncate">
                    {selectedChat.name || `+${selectedChat.phone}`}
                  </h3>
                  <div className="text-[11px] text-emerald-100/90 truncate tabular-nums">
                    {selectedChat.phone ? `+${selectedChat.phone}` : selectedChat.id} ·{' '}
                    {wsConnected ? (isBn ? 'লাইভ' : 'Live') : 'Syncing'}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={handleRefresh}
                  disabled={isRefreshing}
                  className="w-10 h-10 rounded-full hover:bg-white/15 flex items-center justify-center text-white cursor-pointer disabled:opacity-60"
                  title={isBn ? 'রিফ্রেশ' : 'Refresh'}
                >
                  <RefreshCw size={15} className={isRefreshing || messagesLoading ? 'animate-spin' : ''} />
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="w-10 h-10 rounded-full hover:bg-white/15 flex items-center justify-center text-white cursor-pointer"
                  title={isBn ? 'বন্ধ করুন' : 'Close'}
                >
                  <X size={17} />
                </button>
              </div>
            </div>

            {/* Search Strip */}
            <div className="px-3.5 py-2 bg-[#f8f9fa] border-b border-slate-200 flex items-center justify-between gap-2 z-10">
              <span className="text-[11px] font-semibold text-slate-600 truncate">
                {selectedChat.totalStoredMessages} {isBn ? 'টি মেসেজ সংরক্ষিত' : 'messages stored'}
              </span>
              <div className="relative w-48 sm:w-64 shrink-0">
                <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
                <input
                  type="text"
                  value={messageSearch}
                  onChange={(e) => setMessageSearch(e.target.value)}
                  placeholder={isBn ? 'মেসেজ খুঁজুন...' : 'Search messages...'}
                  className="w-full pl-7 pr-6 py-1 rounded-xl border border-slate-300 bg-white text-[11px] text-slate-800 focus:outline-none focus:border-emerald-700"
                />
                {messageSearch && (
                  <button
                    type="button"
                    onClick={() => setMessageSearch('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            </div>

            {/* Message Stream */}
            <div
              ref={messageStreamRef}
              onScroll={handleStreamScroll}
              className="flex-1 overflow-y-auto p-3 sm:p-4 space-y-3 z-10 relative"
            >
              {hasMore && (
                <div className="flex justify-center pb-2">
                  <button
                    type="button"
                    disabled={loadingOlder}
                    onClick={() => loadMessages(selectedChat.id, { appendOlder: true, cursor: nextCursor })}
                    className="px-3 py-1.5 bg-white border border-slate-300 text-xs font-bold text-emerald-800 rounded-xl shadow-2xs cursor-pointer"
                  >
                    {loadingOlder ? <Loader2 size={12} className="animate-spin inline mr-1" /> : null}
                    {isBn ? 'আরও পুরোনো মেসেজ দেখুন' : 'Load older messages'}
                  </button>
                </div>
              )}

              {messagesLoading && messages.length === 0 ? (
                <div className="py-20 text-center text-xs font-bold text-slate-500 flex flex-col items-center gap-2">
                  <Loader2 size={24} className="animate-spin text-emerald-700" />
                  <span>{isBn ? 'মেসেজ লোড হচ্ছে...' : 'Loading messages...'}</span>
                </div>
              ) : messages.length === 0 ? (
                <div className="py-16 px-4 text-center bg-white/90 rounded-2xl border border-slate-200 max-w-sm mx-auto">
                  <Inbox size={28} className="mx-auto text-emerald-800/40 mb-2" />
                  <div className="text-xs font-extrabold text-slate-900">
                    {isBn ? 'কোনো মেসেজ নেই' : 'No messages yet'}
                  </div>
                </div>
              ) : (
                messages.map((msg) => {
                  const isOut = Boolean(msg.fromMe);
                  const mediaUrl = buildApiMediaUrl(msg.media?.mediaUrl, apiBaseUrl);
                  const downloadUrl = buildApiMediaUrl(msg.media?.downloadUrl, apiBaseUrl);
                  const safeMapUrl = sanitizeSafeExternalUrl(msg.location?.url);

                  return (
                    <div
                      key={msg.id}
                      className={`flex items-end gap-2 ${isOut ? 'justify-end' : 'justify-start'}`}
                    >
                      {!isOut && (
                        <SenderAvatarBadge
                          name={msg.senderName || selectedChat.name}
                          phone={msg.senderPhone}
                          avatarUrl={msg.senderAvatarUrl || selectedChat.senderAvatarUrl}
                          apiBaseUrl={apiBaseUrl}
                          sizeClass="w-8 h-8"
                          onPreview={(src, title) => setImageViewer({ src, title })}
                        />
                      )}

                      <div
                        className={`relative max-w-[82%] sm:max-w-[70%] p-2.5 rounded-2xl shadow-2xs text-xs ${
                          msg.isDeleted
                            ? 'bg-rose-50 border border-rose-200 text-rose-950'
                            : isOut
                            ? 'bg-[#d9fdd3] text-slate-950 rounded-br-xs'
                            : 'bg-white text-slate-950 rounded-bl-xs'
                        }`}
                      >
                        {msg.quotedMessage && (
                          <div className="mb-1.5 p-2 rounded-xl bg-black/5 border border-black/10 text-[10.5px] text-slate-700">
                            <div className="font-bold">{msg.quotedMessage.senderName || 'Replied'}</div>
                            <div className="truncate">{msg.quotedMessage.text || '[Media]'}</div>
                          </div>
                        )}

                        {msg.isDeleted && (
                          <div className="mb-1 text-[11px] font-bold text-rose-700 flex items-center gap-1">
                            <Trash2 size={12} />
                            <span>{msg.deletionReason || (isBn ? 'মেসেজ ডিলিট করা হয়েছে' : 'Deleted message')}</span>
                          </div>
                        )}

                        {msg.messageType === 'image' && mediaUrl && (
                          <div className="mb-1.5 rounded-xl overflow-hidden bg-black/10">
                            <button
                              type="button"
                              onClick={() =>
                                setImageViewer({
                                  src: mediaUrl,
                                  downloadUrl,
                                  title: msg.senderName,
                                  caption: msg.text,
                                })
                              }
                              className="block cursor-pointer"
                            >
                              <img
                                src={mediaUrl}
                                alt={msg.senderName || 'Image'}
                                referrerPolicy="no-referrer"
                                className="max-h-64 object-cover w-full"
                              />
                            </button>
                          </div>
                        )}

                        {msg.messageType === 'sticker' && mediaUrl && (
                          <div className="mb-1.5 p-1">
                            <img src={mediaUrl} alt="Sticker" referrerPolicy="no-referrer" className="w-28 h-28 object-contain" />
                          </div>
                        )}

                        {msg.messageType === 'video' && mediaUrl && (
                          <div className="mb-1.5 rounded-xl overflow-hidden bg-black">
                            <video src={mediaUrl} controls preload="metadata" className="max-h-60 w-full" />
                          </div>
                        )}

                        {(msg.messageType === 'voice' || msg.messageType === 'audio') && (
                          <div className="mb-1.5">
                            {mediaUrl ? (
                              <VoiceAudioPlayer
                                src={mediaUrl}
                                downloadUrl={downloadUrl}
                                declaredDurationSec={msg.media?.durationSec}
                                isVoice={msg.messageType === 'voice'}
                                fileName={msg.media?.fileName}
                              />
                            ) : (
                              <div className="p-2.5 rounded-xl bg-black/5 flex items-center gap-2 text-[11px] text-slate-600">
                                <Mic size={14} className="text-emerald-700 shrink-0" />
                                <span>{msg.media?.unavailableReason || (isBn ? 'অডিও পাওয়া যায়নি' : 'Audio unavailable')}</span>
                              </div>
                            )}
                          </div>
                        )}

                        {msg.messageType === 'document' && (
                          <div className="mb-1.5 p-2.5 rounded-xl bg-black/5 flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <FileText size={18} className="text-emerald-700 shrink-0" />
                              <div className="min-w-0">
                                <div className="font-bold truncate">{msg.media?.fileName || 'Document'}</div>
                                <div className="text-[10px] text-slate-500">
                                  {msg.media?.fileSize ? formatBytesHuman(msg.media.fileSize) : ''}
                                </div>
                              </div>
                            </div>
                            {downloadUrl && (
                              <a href={downloadUrl} download className="p-1.5 bg-emerald-600 text-white rounded-lg shrink-0">
                                <Download size={13} />
                              </a>
                            )}
                          </div>
                        )}

                        {msg.messageType === 'location' && msg.location && (
                          <div className="mb-1.5 p-2.5 rounded-xl bg-black/5 flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <MapPin size={16} className="text-rose-600 shrink-0" />
                              <div className="min-w-0">
                                <div className="font-bold truncate">{msg.location.name || 'Location'}</div>
                                <div className="text-[10px] text-slate-500 tabular-nums">
                                  {msg.location.latitude.toFixed(4)}, {msg.location.longitude.toFixed(4)}
                                </div>
                              </div>
                            </div>
                            {safeMapUrl && (
                              <a
                                href={safeMapUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="px-2 py-1 rounded-lg bg-emerald-600 text-white text-[10px] font-bold shrink-0"
                              >
                                Map
                              </a>
                            )}
                          </div>
                        )}

                        {msg.messageType === 'contact' && Array.isArray(msg.contacts) && msg.contacts.length > 0 && (
                          <div className="mb-1.5 space-y-1">
                            {msg.contacts.map((c, idx) => (
                              <div key={idx} className="p-2 rounded-xl bg-black/5 flex items-center gap-2">
                                <Contact2 size={16} className="text-emerald-700 shrink-0" />
                                <div className="min-w-0">
                                  <div className="font-bold truncate">{c.displayName}</div>
                                  {c.phone && <div className="text-[10px] text-slate-600 tabular-nums">{c.phone}</div>}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}

                        {msg.text && (
                          <p className="text-xs leading-relaxed whitespace-pre-wrap break-words">{msg.text}</p>
                        )}

                        <div className="mt-1.5 pt-1 border-t border-black/[0.06] flex items-center justify-between gap-2 text-[9.5px] text-slate-500 tabular-nums">
                          {confirmDeleteId === msg.id ? (
                            <div className="flex items-center gap-1.5 flex-wrap">
                              {isOut && !msg.isDeleted && (
                                <button
                                  type="button"
                                  disabled={deletingMessageId === msg.id}
                                  onClick={() => handleDeletePrivateMessage(msg, 'whatsapp')}
                                  className="px-2 py-0.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[10px] font-extrabold inline-flex items-center gap-1 cursor-pointer disabled:opacity-60"
                                >
                                  {deletingMessageId === msg.id ? <Loader2 size={10} className="animate-spin" /> : <Trash2 size={10} />}
                                  {isBn ? 'WhatsApp থেকে ডিলিট' : 'Delete for All'}
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={deletingMessageId === msg.id}
                                onClick={() => handleDeletePrivateMessage(msg, 'local_only')}
                                className="px-2 py-0.5 rounded-lg bg-slate-700 hover:bg-slate-800 text-white text-[10px] font-extrabold inline-flex items-center gap-1 cursor-pointer disabled:opacity-60"
                              >
                                {deletingMessageId === msg.id ? <Loader2 size={10} className="animate-spin" /> : <Trash2 size={10} />}
                                {isBn ? 'সার্ভার থেকে সরান' : 'Remove Entry'}
                              </button>
                              <button
                                type="button"
                                disabled={deletingMessageId === msg.id}
                                onClick={() => setConfirmDeleteId(null)}
                                className="px-2 py-0.5 rounded-lg bg-slate-200 hover:bg-slate-300 text-slate-700 text-[10px] font-bold cursor-pointer"
                              >
                                {isBn ? 'বাতিল' : 'Cancel'}
                              </button>
                            </div>
                          ) : (
                            <div className="flex items-center gap-1.5">
                              {!msg.isDeleted && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setReplyTarget(msg);
                                    setConfirmDeleteId(null);
                                    setTimeout(() => composerInputRef.current?.focus(), 40);
                                  }}
                                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-emerald-700 hover:text-emerald-900 hover:bg-emerald-50 font-bold transition-colors cursor-pointer"
                                >
                                  <CornerUpLeft size={11} />
                                  <span>{isBn ? 'রিপ্লাই' : 'Reply'}</span>
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(msg.id)}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-rose-600 hover:text-rose-800 hover:bg-rose-50 font-bold transition-colors cursor-pointer"
                              >
                                <Trash2 size={11} />
                                <span>{isBn ? 'ডিলিট' : 'Delete'}</span>
                              </button>
                            </div>
                          )}

                          <div className="flex items-center gap-1 shrink-0">
                            <span>{formatFullTimestamp(msg.timestamp)}</span>
                            {isOut && <CheckCheck size={12} className="text-emerald-600" />}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {showJumpToBottom && (
              <button
                type="button"
                onClick={scrollStreamToBottom}
                className="absolute right-4 bottom-24 z-30 inline-flex items-center gap-1.5 px-3 py-2 rounded-full bg-[#0f3d2e] hover:bg-emerald-900 text-white text-[11px] font-extrabold shadow-lg border border-white/20 cursor-pointer"
              >
                <ArrowDown size={14} />
                <span>
                  {unreadBelowCount > 0
                    ? isBn
                      ? `নিচে যান (${unreadBelowCount})`
                      : `Jump down (${unreadBelowCount})`
                    : isBn
                    ? 'নিচে যান'
                    : 'Latest'}
                </span>
              </button>
            )}

            {replyTarget && (
              <div className="px-3 py-2 bg-[#f0f2f5] border-t border-slate-200 flex items-center justify-between gap-2 z-20">
                <div className="flex-1 min-w-0 pl-2.5 border-l-3 border-emerald-700">
                  <div className="text-[11px] font-extrabold text-emerald-800 truncate">
                    {isBn ? 'রিপ্লাই দিচ্ছেন:' : 'Replying to:'} {replyTarget.senderName}
                  </div>
                  <div className="text-[11px] text-slate-600 truncate">
                    {replyTarget.text || `[${replyTarget.messageType}]`}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setReplyTarget(null)}
                  className="w-8 h-8 rounded-full hover:bg-slate-200 flex items-center justify-center text-slate-500 cursor-pointer shrink-0"
                >
                  <X size={15} />
                </button>
              </div>
            )}

            <form onSubmit={handleSendMessage} className="p-2.5 bg-[#f0f2f5] border-t border-slate-300 flex items-center gap-2 z-20">
              <input
                ref={composerInputRef}
                type="text"
                value={composerText}
                onChange={(e) => setComposerText(e.target.value)}
                placeholder={
                  replyTarget
                    ? isBn
                      ? 'রিপ্লাই মেসেজ লিখুন...'
                      : 'Type your reply...'
                    : isBn
                    ? 'বট থেকে প্রাইভেট মেসেজ পাঠান...'
                    : 'Send a direct message from bot...'
                }
                className="flex-1 min-h-[42px] px-4 py-2 rounded-xl border border-slate-300 bg-white text-xs text-slate-900 focus:outline-none focus:border-emerald-700 shadow-2xs"
              />
              <button
                type="submit"
                disabled={sendingMessage || !composerText.trim()}
                className="w-11 h-11 rounded-full bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white flex items-center justify-center cursor-pointer shrink-0 shadow-sm"
                title={isBn ? 'পাঠান' : 'Send'}
              >
                {sendingMessage ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} className="ml-0.5" />}
              </button>
            </form>
          </>
        )}
      </div>

      {imageViewer && (
        <div className="fixed inset-0 z-[95] bg-black/90 flex flex-col" onClick={() => setImageViewer(null)}>
          <div
            className="p-3 flex justify-between items-center bg-black/60 text-white border-b border-white/10"
            onClick={(e) => e.stopPropagation()}
          >
            <span className="text-xs font-bold">{imageViewer.title}</span>
            <button
              type="button"
              onClick={() => setImageViewer(null)}
              className="w-9 h-9 rounded-lg bg-white/20 flex items-center justify-center cursor-pointer"
            >
              <X size={16} />
            </button>
          </div>
          <div className="flex-1 flex items-center justify-center p-4">
            <img
              src={imageViewer.src}
              alt={imageViewer.title}
              referrerPolicy="no-referrer"
              className="max-h-[85vh] max-w-full object-contain"
            />
          </div>
        </div>
      )}
    </div>
  );
}
