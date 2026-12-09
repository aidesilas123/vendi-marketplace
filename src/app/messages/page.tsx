"use client";
// src/app/messages/page.tsx

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useIsCurrentPage } from '@/shared/Navigation/IsCurrentPageContext';
import { useRouter } from 'next/navigation';
import useSWR, { mutate as globalMutate } from 'swr';
import { Haptics, ImpactStyle } from '@capacitor/haptics';
import { supabase } from '@/lib/supabase';
import { ensureActivityChannel, subscribeActivity } from '@/lib/realtime';
import { getCachedInbox, putCachedInbox } from '@/lib/localCache';
import { Avatar } from '@/shared/Avatar';
import IonIcon from '@/shared/Icon/Icon';
import { PullSpinner } from '@/shared/Loaders/PullSpinner';
import { MessagesSkeleton } from '@/shared/Skeleton/RouteSkeleton';
import { showGlobalToast } from '@/shared/Toast/Toast';
import { useSessionUserId } from '@/features/wallet/useWallet';
import { Badge } from '@/shared/Badge/Badge';
import { ImageViewer } from '@/shared/ImageViewer/ImageViewer';
import {
  searchOutline,
  micOutline,
  checkmarkDoneOutline,
  checkmarkOutline,
  imageOutline,
  closeOutline,
  playOutline,
  chatbubblesOutline,
  bagOutline,
} from 'ionicons/icons';

const parseImages = (raw: unknown): string[] => {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [raw];
    } catch {
      return [raw];
    }
  }
  return [];
};

type ChatPreview = {
  // The room ref: a transaction reference for deal chats, the
  // admin_threads id for admin threads. The room opens with this ref
  // and decides the mode from it (a uuid ref is a thread).
  transaction_ref: string;
  // The thread id for admin-thread chats, null for deal chats.
  admin_thread_id: string | null;
  partner: any;
  latestMessage: any;
  unreadCount: number;
  product?: { id: string; title: string; image: string };
};

/** Attach sender/receiver display profiles from public_profiles.
    The users table is locked down (column-only SELECT, no table-level
    grant), so the old sender:sender_id(...) / receiver:receiver_id(...)
    embeds 401 with PostgREST 42501 "permission denied for table users".
    The view exposes exactly the public columns (no whatsapp). Rows
    whose profile is missing keep sender/receiver as null, and the
    inbox UI falls back to "Vendi User" for those. */
async function withMessageProfiles<T extends Record<string, any>>(msgs: T[]): Promise<T[]> {
  if (msgs.length === 0) return msgs;
  const ids = [...new Set(msgs.flatMap((m) => [m.sender_id, m.receiver_id]).filter((id): id is string => !!id))];
  if (ids.length === 0) return msgs;
  const { data, error } = await supabase.from('public_profiles').select('id, full_name, avatar_url, is_verified').in('id', ids);
  if (error) throw error;
  const byId = new Map((data ?? []).map((r: any) => [String(r.id), r]));
  return msgs.map((m) => ({
    ...m,
    sender: byId.get(String(m.sender_id)) ?? null,
    receiver: byId.get(String(m.receiver_id)) ?? null,
  }));
}

/* ------------------------------------------------------------------ */
/*  Inbox fetcher: latest message per transaction_ref + unread counts  */
/* ------------------------------------------------------------------ */
// Fresh inbox from the network (the old fetchInbox body). Writes the result
// to the local cache before returning, so the next open is instant. Called
// by the cache-first wrapper below.
async function fetchInboxFresh(userId: string): Promise<ChatPreview[]> {
  // Batch 1 — four independent reads in parallel. The old code awaited
  // six round trips one after another before first paint (messages,
  // transactions, products, user transactions, admin threads, unread
  // counts); on a slow hotspot that was seconds of spinner for a list
  // the cache would have shown instantly. Only the messages read is
  // load-bearing: if it fails the inbox errors (Retry button), exactly
  // as before. The other three fail soft to empty lists, exactly as
  // their try/catch blocks did.
  const [msgsRes, userTxsRes, myThreadsRes, unreadRes] = await Promise.all([
    supabase
      .from('messages')
      .select('*')
      .or(`sender_id.eq.${userId},receiver_id.eq.${userId}`)
      .order('created_at', { ascending: false })
      .limit(200),
    supabase
      .from('transactions')
      .select('reference')
      .or(`user_id.eq.${userId},seller_id.eq.${userId}`)
      .order('created_at', { ascending: false })
      .limit(50)
      .then((r) => r, () => ({ data: null })),
    supabase
      .from('admin_threads')
      .select('id')
      .or(`admin_id.eq.${userId},user_id.eq.${userId}`)
      .order('created_at', { ascending: false })
      .limit(50)
      .then((r) => r, () => ({ data: null })),
    supabase
      .from('messages')
      .select('transaction_ref, admin_thread_id')
      .eq('receiver_id', userId)
      .neq('status', 'read')
      .then((r) => r, () => ({ data: null })),
  ]);

  const { data: msgs, error } = msgsRes as any;
  if (error) throw error;
  const msgsWithProfiles = await withMessageProfiles(msgs ?? []);

  // Mark incoming messages as delivered when loaded by receiver.
  // The update is scoped to receiver_id == me: a broadcast alone never
  // marks anything delivered, only rows the database says are mine.
  const undelivered = msgsWithProfiles.filter(
    (m: any) => m.receiver_id === userId && m.status === 'sent'
  );
  if (undelivered.length > 0) {
    const ids = undelivered.map((m: any) => m.id);
    supabase.from('messages').update({ status: 'delivered' }).in('id', ids).eq('receiver_id', userId).then(() => {
      // Room ref: the thread id for admin-thread messages, the
      // transaction reference for deal messages — the room listens on
      // `chat_<ref>` in both modes.
      const refs = Array.from(new Set(undelivered.map((m: any) => m.admin_thread_id ?? m.transaction_ref)));
      refs.forEach((ref) => {
        supabase.channel(`chat_${ref}`).send({
          type: 'broadcast',
          event: 'messages_delivered',
          payload: { ids }
        }).catch(() => {});
      });
    });
  }

  // Refs for the product lookup (batch 2): every transaction reference
  // in the latest messages.
  const allRefs = Array.from(new Set(msgsWithProfiles.map((m: any) => m.transaction_ref).filter(Boolean)));

  const chatMap = new Map<string, ChatPreview>();
  const unreadByRef = new Map<string, number>();

  for (const msg of msgsWithProfiles) {
    // Room ref: the thread id for admin-thread messages, the transaction
    // reference for deal messages. Threads have no product.
    const roomRef = msg.admin_thread_id ?? msg.transaction_ref;
    if (msg.receiver_id === userId && msg.status !== 'read') {
      unreadByRef.set(roomRef, (unreadByRef.get(roomRef) ?? 0) + 1);
    }
    if (!chatMap.has(roomRef)) {
      chatMap.set(roomRef, {
        transaction_ref: roomRef,
        admin_thread_id: msg.admin_thread_id ?? null,
        partner: msg.sender_id === userId ? msg.receiver : msg.sender,
        latestMessage: msg,
        unreadCount: 0,
        // Product is patched in after batch 2 (the lookup runs in
        // parallel with the follow-ups below, not before them).
        product: undefined,
      });
    }
  }

  // Preserve all conversations: check if user has other transactions not in the latest 200 msgs
  const missingRefs = ((userTxsRes as any).data ?? [])
    .map((t: any) => t.reference)
    .filter((ref: string) => ref && !chatMap.has(ref));

  // Preserve admin-thread conversations the same way: a thread whose
  // messages are all older than the latest 200 would otherwise vanish
  // from the list. Threads are not transactions, so they need their own
  // lookup (threads the viewer is a party to, then their messages).
  const threadIds = ((myThreadsRes as any).data ?? [])
    .map((t: any) => t.id)
    .filter((id: string) => id && !chatMap.has(id));

  // Batch 2 — the three follow-ups in parallel (was: three more
  // sequential trips). Products come back embedded
  // (product:product_id — the same join the disputes/saved pages use),
  // so the old transactions-then-products two-step is one trip.
  const [txsRes, olderMsgsRes, threadMsgsRes]: any[] = await Promise.all([
    allRefs.length > 0
      ? supabase
          .from('transactions')
          .select('reference, product:product_id(id, title, images)')
          .in('reference', allRefs)
          .then((r) => r, (e) => {
            console.warn('[messages] failed to fetch products for inbox items:', e);
            return { data: null };
          })
      : Promise.resolve({ data: null }),
    missingRefs.length > 0
      ? supabase
          .from('messages')
          .select('*')
          .in('transaction_ref', missingRefs)
          .order('created_at', { ascending: false })
          .then((r) => r, () => ({ data: null }))
      : Promise.resolve({ data: null }),
    threadIds.length > 0
      ? supabase
          .from('messages')
          .select('*')
          .in('admin_thread_id', threadIds)
          .order('created_at', { ascending: false })
          .then((r) => r, () => ({ data: null }))
      : Promise.resolve({ data: null }),
  ]);

  // Attach sender/receiver profiles to the follow-up batches (best
  // effort: these queries are fail-soft, so a failed lookup must not
  // drop conversations they already saved).
  const olderMsgs = await withMessageProfiles((olderMsgsRes.data ?? []) as any[]).catch(() => (olderMsgsRes.data ?? []) as any[]);
  const threadMsgs = await withMessageProfiles((threadMsgsRes.data ?? []) as any[]).catch(() => (threadMsgsRes.data ?? []) as any[]);

  // Products from batch 2, then patch them onto the rows built above
  // (they were built before batch 2 ran, so their product was empty).
  const productByRef = new Map<string, { id: string; title: string; image: string }>();
  for (const t of (txsRes.data ?? []) as any[]) {
    const p = t.product;
    if (p) {
      const imgs = parseImages(p.images);
      productByRef.set(t.reference, {
        id: p.id,
        title: p.title || 'Product',
        image: imgs[0] || '',
      });
    }
  }
  for (const chat of chatMap.values()) {
    if (!chat.product) chat.product = productByRef.get(chat.transaction_ref);
  }

  for (const msg of olderMsgs) {
    const roomRef = msg.admin_thread_id ?? msg.transaction_ref;
    if (!chatMap.has(roomRef)) {
      chatMap.set(roomRef, {
        transaction_ref: roomRef,
        admin_thread_id: msg.admin_thread_id ?? null,
        partner: msg.sender_id === userId ? msg.receiver : msg.sender,
        latestMessage: msg,
        unreadCount: 0,
        product: productByRef.get(roomRef),
      });
    }
  }

  for (const msg of threadMsgs) {
    const roomRef = msg.admin_thread_id ?? msg.transaction_ref;
    if (!chatMap.has(roomRef)) {
      chatMap.set(roomRef, {
        transaction_ref: roomRef,
        admin_thread_id: msg.admin_thread_id ?? null,
        partner: msg.sender_id === userId ? msg.receiver : msg.sender,
        latestMessage: msg,
        unreadCount: 0,
        product: undefined,
      });
    }
  }

  // Fetch full accurate unread counts, from batch 1 (replaces the
  // counts derived from the latest-200 loop above, as before).
  const unreadRows = (unreadRes as any).data;
  if (unreadRows) {
    unreadByRef.clear();
    unreadRows.forEach((r: any) => {
      // Thread messages have no transaction_ref — count them under
      // the thread id, like the grouping above.
      const roomRef = r.admin_thread_id ?? r.transaction_ref;
      unreadByRef.set(roomRef, (unreadByRef.get(roomRef) ?? 0) + 1);
    });
  }

  for (const chat of chatMap.values()) {
    chat.unreadCount = unreadByRef.get(chat.transaction_ref) ?? 0;
  }
  const result = Array.from(chatMap.values());
  void putCachedInbox(userId, result);
  return result;
}

// Cache-first inbox fetcher (Phase 2): the inbox opens instantly from disk,
// even offline or after a restart, and fresh data syncs in the background
// (which updates SWR + refreshes the cache, so the list updates when the
// network catches up). Cache empty (first visit) → fetch fresh now, as before.
async function fetchInbox([_key, userId]: [string, string]): Promise<ChatPreview[]> {
  try {
    const cached = await getCachedInbox(userId);
    if (cached && cached.length > 0) {
      void fetchInboxFresh(userId).then((fresh) => {
        void globalMutate(['inbox', userId], fresh, { revalidate: false });
      }).catch(() => {});
      return cached as ChatPreview[];
    }
  } catch {
    // Cache unavailable — fall through to the network fetch.
  }
  return fetchInboxFresh(userId);
}

/* ------------------------------------------------------------------ */
/*  Relative time: 9:44 PM / Yesterday / Monday / 12/05/2026           */
/* ------------------------------------------------------------------ */
function formatTime(dateString: string) {
  const date = new Date(dateString);
  const now = new Date();
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const daysDiff = Math.round(
    (startOfDay(now).getTime() - startOfDay(date).getTime()) / 86400000
  );
  if (daysDiff <= 0) return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (daysDiff === 1) return 'Yesterday';
  if (daysDiff < 7) return date.toLocaleDateString([], { weekday: 'long' });
  return date.toLocaleDateString([], { day: '2-digit', month: '2-digit', year: 'numeric' });
}

/* ------------------------------------------------------------------ */
/*  Rubber band: the further you pull, the harder it resists          */
/* ------------------------------------------------------------------ */
const rubber = (distance: number) =>
  (1 - 1 / (distance / 600 + 1)) * 600;

const PULL_THRESHOLD = 64; // px of stretch needed to trigger a refresh
const STRIP_REST_H = 52; // strip height while the refresh spinner runs
const MIN_SPIN_MS = 700; // keep the spinner visible at least this long, so a
// fast (cached) refresh never flashes and runs back the moment the finger lifts

// Message preview for one inbox row (module-level so the memoized row can
// use it without closing over page state).
function renderMessagePreview(msg: any, userId: string | null | undefined) {
  const isMe = msg.sender_id === userId;

  // WhatsApp-style ticks: single grey = sent, double grey = delivered, double orange = read
  const tickIcon = isMe ? (
    <IonIcon
      icon={msg.status === 'sent' ? checkmarkOutline : checkmarkDoneOutline}
      className={`text-[16px] mr-1 shrink-0 ${
        msg.status === 'read' ? 'text-orange-500' : 'text-gray-400'
      }`}
    />
  ) : null;

  if (msg.is_deleted) {
    return (
      <div className="flex items-center text-gray-400 text-sm italic">
        <IonIcon icon={closeOutline} className="text-[15px] mr-1 shrink-0" />
        <span className="truncate">This message was deleted</span>
      </div>
    );
  }

  if (msg.message_type === 'audio') {
    return (
      <div className="flex items-center text-gray-500 dark:text-gray-400 text-sm">
        {tickIcon}
        <IonIcon icon={micOutline} className="text-orange-500 text-[15px] mr-1 shrink-0" />
        <span className="truncate">Voice message</span>
      </div>
    );
  }

  if (msg.message_type === 'image') {
    return (
      <div className="flex items-center text-gray-500 dark:text-gray-400 text-sm">
        {tickIcon}
        <IonIcon icon={imageOutline} className="text-[15px] mr-1 shrink-0" />
        <span className="truncate">Photo</span>
      </div>
    );
  }

  if (msg.message_type === 'video') {
    return (
      <div className="flex items-center text-gray-500 dark:text-gray-400 text-sm">
        {tickIcon}
        <IonIcon icon={playOutline} className="text-[15px] mr-1 shrink-0" />
        <span className="truncate">Video</span>
      </div>
    );
  }

  return (
    <div className="flex items-center text-gray-500 dark:text-gray-400 text-sm w-full">
      {tickIcon}
      <span className="truncate">{msg.content}</span>
    </div>
  );
}

type ChatRowProps = {
  chat: any;
  userId: string | null | undefined;
  activity?: 'typing' | 'recording';
  onOpen: (chat: any) => void;
  onPrefetch: (chat: any) => void;
  onViewImage: (image: string) => void;
};

// One inbox row, memoized: typing in the search box re-renders the page,
// but a row only re-renders when its own chat object (or activity) changes,
// so keystrokes stay cheap even with a long list.
const ChatRow = React.memo(function ChatRow({ chat, userId, activity, onOpen, onPrefetch, onViewImage }: ChatRowProps) {
  return (
    <div
      // Warm the room before the tap lands: hover (desktop) /
      // touchstart (mobile) fires ahead of the click, so the heavy
      // /chats chunk is already loading when the user taps and the
      // zoom starts with the page ready. Next dedupes repeat
      // prefetches for the same URL, so no guard is needed.
      onMouseEnter={() => onPrefetch(chat)}
      onTouchStart={() => onPrefetch(chat)}
      onClick={() => onOpen(chat)}
      className="w-full flex items-center gap-3 px-4 py-2.5 text-left active:bg-gray-100 dark:active:bg-white/5 transition-colors cursor-pointer"
    >
      {/* Admin threads have no product, so they show the admin's profile
          avatar — never the shopping-bag fallback. Deal chats keep the
          product thumbnail (tap it to view the product image). */}
      {chat.admin_thread_id ? (
        <div className="flex-shrink-0 active:scale-95 transition-transform">
          <Avatar
            src={chat.partner?.avatar_url}
            name={chat.partner?.full_name || "Vendi User"}
            size="md"
          />
        </div>
      ) : (
        <div
          onClick={(e) => {
            e.stopPropagation();
            if (chat.product?.image) {
              onViewImage(chat.product.image);
            }
          }}
          className="w-12 h-12 rounded-2xl overflow-hidden bg-gray-100 dark:bg-gray-800 flex-shrink-0 cursor-pointer active:scale-95 transition-transform border border-gray-200 dark:border-gray-700/60 shadow-sm relative flex items-center justify-center"
        >
          {chat.product?.image ? (
            <img
              src={chat.product.image}
              alt={chat.product.title || "Product"}
              className="w-full h-full object-cover"
            />
          ) : (
            <div className="w-full h-full flex items-center justify-center bg-orange-500/10 dark:bg-orange-500/20 text-orange-500">
              <IonIcon icon={bagOutline} className="text-xl" />
            </div>
          )}
        </div>
      )}

      <div className="flex-1 min-w-0 border-b border-gray-100 dark:border-white/5 pb-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0 truncate">
            <h3 className="text-[15px] font-semibold text-gray-900 dark:text-white truncate">
              {chat.partner?.full_name || 'Vendi User'}
            </h3>
            <Badge isVerified={!!chat.partner?.is_verified} size={15} className="shrink-0" />
          </div>
          <span
            className={`text-[12px] shrink-0 ${
              chat.unreadCount > 0
                ? 'text-orange-500 font-bold'
                : 'text-gray-400 font-medium'
            }`}
          >
            {formatTime(chat.latestMessage.created_at)}
          </span>
        </div>

        <div className="flex items-center justify-between gap-2 mt-0.5">
          <div className="flex-1 min-w-0">
            {activity === 'typing' ? (
              <span className="text-[13px] font-bold text-orange-500 animate-pulse tracking-wide">
                typing...
              </span>
            ) : activity === 'recording' ? (
              <span className="text-[13px] font-bold text-orange-500 animate-pulse flex items-center gap-1 tracking-wide">
                <IonIcon icon={micOutline} className="text-sm shrink-0" /> recording voice note...
              </span>
            ) : (
              renderMessagePreview(chat.latestMessage, userId)
            )}
          </div>
          {chat.unreadCount > 0 && (
            <span className="shrink-0 min-w-[20px] h-5 px-1.5 rounded-full bg-orange-500 text-white text-[11px] font-bold flex items-center justify-center shadow-sm">
              {chat.unreadCount}
            </span>
          )}
        </div>
      </div>
    </div>
  );
});

export default function MessagesList() {
  const isCurrentPage = useIsCurrentPage();
  const router = useRouter();
  // undefined = session still checking, null = signed out, string = signed in
  const userId = useSessionUserId();

  const [activeFilter, setActiveFilter] = useState<'all' | 'unread'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [activityMap, setActivityMap] = useState<Record<string, 'typing' | 'recording'>>({});
  const [viewingImages, setViewingImages] = useState<string[]>([]);
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);
  const activityTimersRef = useRef<Record<string, NodeJS.Timeout>>({});

  // Rubber-band pull-to-refresh: ONLY the list body stretches — the sticky
  // header never moves. The strip grows in-flow above the list, pushing it
  // down elastically; nothing ever slides up behind the header.
  const pullZoneRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const dragRef = useRef<{ startY: number; h: number } | null>(null);
  const refreshingRef = useRef(false);
  const lastTouchEndRef = useRef(0);

  const {
    data: chats,
    error,
    isLoading,
    mutate,
  } = useSWR(userId ? ['inbox', userId] : null, fetchInbox, {
    revalidateOnFocus: true,
    revalidateOnMount: true,
    dedupingInterval: 500,
    shouldRetryOnError: false,
  });

  // Signed out → login
  useEffect(() => {
    if (userId === null) router.replace('/login');
  }, [userId, router]);

  // Immediately refresh inbox on mount and whenever returning to this tab/window
  useEffect(() => {
    if (userId) void mutate();
    const handleVisible = () => {
      if (document.visibilityState === 'visible' && userId) void mutate();
    };
    document.addEventListener('visibilitychange', handleVisible);
    window.addEventListener('focus', handleVisible);
    return () => {
      document.removeEventListener('visibilitychange', handleVisible);
      window.removeEventListener('focus', handleVisible);
    };
  }, [userId, mutate]);

  // Prefetch the room chunk for the top conversations on inbox mount, so
  // tapping a row doesn't wait on a cold chunk. Hover/touchstart already
  // prefetches the tapped row; this warms the top 2 before any tap.
  // Each ref is prefetched once (the Set guards repeat inbox refetches).
  const prefetchedRefsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!chats || chats.length === 0) return;
    for (const chat of chats.slice(0, 2)) {
      const ref = chat?.transaction_ref;
      const pid = chat?.partner?.id;
      if (!ref || !pid || prefetchedRefsRef.current.has(ref)) continue;
      prefetchedRefsRef.current.add(ref);
      void router.prefetch(`/chats?seller=${pid}&ref=${ref}`);
    }
  }, [chats, router]);

  const mutateRef = useRef(mutate);
  mutateRef.current = mutate;

  // Realtime: any message change refreshes the inbox.
  // Channel names are unique per mount: supabase-js reuses channels by
  // topic name, and cleanup removes them asynchronously, so a fast remount
  // (Fast Refresh in dev, quick back-and-forth in prod) used to hand the
  // new effect a still-subscribed channel and .on() threw ("cannot add
  // postgres_changes callbacks after subscribe()"), killing live updates.
  // A fresh name per mount can never collide with a lingering channel;
  // removeChannel stays as best-effort cleanup.
  useEffect(() => {
    if (!userId) return;
    const mountTag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const channel = supabase
      .channel(`inbox_${userId}_${mountTag}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'messages' }, (payload: any) => {
        // Optimistic preview: update the cached inbox NOW from the payload
        // so a new message shows instantly in the preview. The refetch
        // below returns the stale cache first and takes seconds to sync
        // fresh on a slow network — that's why the inbox kept previewing
        // old messages even when new ones had arrived.
        const m = payload?.new;
        // Room ref: thread messages carry admin_thread_id, deal messages
        // transaction_ref. A message with neither is ignored here (the
        // refetch below still picks it up).
        const previewRef = m?.admin_thread_id ?? m?.transaction_ref;
        if (m && (m.sender_id === userId || m.receiver_id === userId) && previewRef) {
          const isIncoming = m.receiver_id === userId && m.sender_id !== userId;
          const preview = m.content || (m.message_type === 'audio' ? 'Voice note' : m.message_type === 'image' ? 'Photo' : m.message_type === 'video' ? 'Video' : 'Attachment');
          const apply = (list: any[]) => list.map((c: any) => {
            if (c?.transaction_ref !== previewRef) return c;
            return {
              ...c,
              latestMessage: { ...(c.latestMessage || {}), content: preview, created_at: m.created_at, sender_id: m.sender_id },
              unreadCount: isIncoming && m.status !== 'read' ? (c.unreadCount || 0) + 1 : c.unreadCount,
            };
          });
          void globalMutate(
            (key: any) => Array.isArray(key) && key[0] === 'inbox',
            (prev: any) => (Array.isArray(prev) ? apply(prev) : prev),
            { revalidate: false }
          );
          void (async () => {
            try {
              const cached = await getCachedInbox(userId);
              if (cached) await putCachedInbox(userId, apply(cached));
            } catch {}
          })();
        }
        void mutateRef.current();
      })
      .subscribe((status, err) => {
        if (status === 'CHANNEL_ERROR') {
          console.warn('[Inbox] Realtime channel warning:', err);
        }
      });

    return () => {
      void supabase.removeChannel(channel);
    };
  }, [userId]);

  // Typing/recording: the shared activity channel (realtime.ts) — the
  // same mechanism the room now uses. One stable channel per login,
  // never torn down on navigation; the 6s timeout clears a stale
  // indicator if broadcasts stop arriving.
  useEffect(() => {
    if (!userId) return;
    ensureActivityChannel(userId);
    const unsubscribe = subscribeActivity((txRef, _senderId, activity) => {
      if (activityTimersRef.current[txRef]) {
        clearTimeout(activityTimersRef.current[txRef]);
      }
      if (activity) {
        setActivityMap((prev) => ({ ...prev, [txRef]: activity }));
        activityTimersRef.current[txRef] = setTimeout(() => {
          setActivityMap((prev) => {
            const next = { ...prev };
            delete next[txRef];
            return next;
          });
        }, 6000);
      } else {
        setActivityMap((prev) => {
          const next = { ...prev };
          delete next[txRef];
          return next;
        });
      }
    });
    return () => {
      unsubscribe();
      Object.values(activityTimersRef.current).forEach(clearTimeout);
    };
  }, [userId]);

  // Toast on load failure
  useEffect(() => {
    if (error && !chats) showGlobalToast('Could not load chats. Please try again.', 'error');
  }, [error, chats]);

  const doRefresh = useCallback(async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    if (stripRef.current) {
      stripRef.current.style.height = `${STRIP_REST_H}px`;
    }
    try {
      await Haptics.impact({ style: ImpactStyle.Light });
    } catch {
      /* haptics unavailable on web */
    }
    const started = Date.now();
    try {
      await mutate();
    } finally {
      // Hold the spinner at rest height for at least MIN_SPIN_MS: the inbox
      // usually resolves from cache in milliseconds, and without the hold
      // the strip retracts the instant the finger lifts — it looks like the
      // refresh never ran.
      const elapsed = Date.now() - started;
      if (elapsed < MIN_SPIN_MS) {
        await new Promise((r) => setTimeout(r, MIN_SPIN_MS - elapsed));
      }
      refreshingRef.current = false;
      setRefreshing(false);
      if (stripRef.current) {
        stripRef.current.style.transition = 'height 0.3s cubic-bezier(0.22, 1, 0.36, 1)';
        stripRef.current.style.height = '0px';
      }
    }
  }, [mutate]);

  // Pull-to-refresh: finger on the list, drag down while the page is at
  // the top → the spinner draws down from the viewport top (portaled, over
  // the header). The list itself never moves, so a single row can never
  // scroll away or hide. Mouse events mirror the same logic so the pull
  // can be tested on desktop.
  useEffect(() => {
    const zone = pullZoneRef.current;
    if (!zone) return;

    const begin = (clientY: number) => {
      if (refreshingRef.current || dragRef.current) return false;
      const scroller = document.getElementById('main-scroll-container');
      if (scroller && scroller.scrollTop > 0) return false; // mid-list → native scroll
      dragRef.current = { startY: clientY, h: 0 };
      return true;
    };

    const move = (clientY: number) => {
      const d = dragRef.current;
      if (!d || refreshingRef.current) return;
      const dy = clientY - d.startY;
      if (dy <= 0) {
        if (d.h > 0) {
          d.h = 0;
          if (stripRef.current) { stripRef.current.style.height = "0px"; }
        }
        return;
      }
      setDragging(true);
      d.h = rubber(dy);
      if (stripRef.current) { stripRef.current.style.height = `${d.h}px`; stripRef.current.style.transition = "none"; }
    };

    const end = () => {
      const d = dragRef.current;
      dragRef.current = null;
      setDragging(false);
      if (!d || refreshingRef.current) return;
      if (d.h >= PULL_THRESHOLD) void doRefresh();
      else if (stripRef.current) { stripRef.current.style.height = "0px"; }
    };

    const onTouchStart = (e: TouchEvent) => {
      begin(e.touches[0].clientY);
    };
    const onTouchMove = (e: TouchEvent) => {
      if (!dragRef.current || refreshingRef.current) return;
      if (e.cancelable) e.preventDefault(); // take over from native scroll/overscroll
      move(e.touches[0].clientY);
    };
    const onTouchEnd = () => {
      lastTouchEndRef.current = Date.now();
      end();
    };

    const onMouseDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      // Ignore the synthetic mouse events a touch sequence emits afterwards
      if (Date.now() - lastTouchEndRef.current < 800) return;
      if (!begin(e.clientY)) return;
      const onMouseMove = (ev: MouseEvent) => move(ev.clientY);
      const onMouseUp = () => {
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
        end();
      };
      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    };

    zone.addEventListener('touchstart', onTouchStart, { passive: true });
    zone.addEventListener('touchmove', onTouchMove, { passive: false });
    zone.addEventListener('touchend', onTouchEnd);
    zone.addEventListener('touchcancel', onTouchEnd);
    zone.addEventListener('mousedown', onMouseDown);
    return () => {
      zone.removeEventListener('touchstart', onTouchStart);
      zone.removeEventListener('touchmove', onTouchMove);
      zone.removeEventListener('touchend', onTouchEnd);
      zone.removeEventListener('touchcancel', onTouchEnd);
      zone.removeEventListener('mousedown', onMouseDown);
    };
  }, [doRefresh]);

  const filteredChats = useMemo(() => {
    const list = chats ?? [];
    const query = searchQuery.trim().toLowerCase();
    return list.filter((c) => {
      if (activeFilter === 'unread' && c.unreadCount === 0) return false;
      if (query) {
        const partnerName = (c.partner?.full_name || '').toLowerCase();
        const lastMsg = (c.latestMessage?.content || '').toLowerCase();
        if (!partnerName.includes(query) && !lastMsg.includes(query)) return false;
      }
      return true;
    });
  }, [chats, activeFilter, searchQuery]);

  // Stable row callbacks — the memoized rows only re-render when their own
  // chat object changes, so typing in the search box stays cheap.
  const handlePrefetchChat = useCallback((chat: any) => {
    void router.prefetch(`/chats?seller=${chat.partner?.id}&ref=${chat.transaction_ref}`);
  }, [router]);

  const handleOpenChat = useCallback((chat: any) => {
    if (chat.partner?.id) {
      void globalMutate(['chat-partner', chat.partner.id], chat.partner, false);
    }
    router.push(`/chats?seller=${chat.partner?.id}&ref=${chat.transaction_ref}`);
  }, [router]);

  const handleViewImage = useCallback((image: string) => {
    setViewingImages([image]);
  }, []);

  // Single skeleton: while the inbox loads, render the same full
  // MessagesSkeleton the navigation shows (RouteSkeleton), instead of the
  // real header/search/pills plus a rows-only skeleton. Two different
  // loading looks in a row read as a double skeleton. isLoading is only
  // true on the first load (no cached inbox); filtering is local, so this
  // never hides the header while the user is filtering.
  if (userId === undefined || isLoading) return <MessagesSkeleton />;

  // No pt-safe on the root: the app shell already pads the status bar.
  return (
    <div className="min-h-screen bg-gray-50 dark:bg-background text-gray-900 dark:text-white pb-24 -mx-4 md:-mx-8">
      {/* HEADER — solid, opaque background matching the body color so it blends seamlessly and covers scrolling items */}
      <div className="sticky top-0 z-40 bg-gray-50 dark:bg-background">
        <div className="max-w-md mx-auto px-4 pt-2 pb-1.5 flex items-center justify-between">
          <h1 className="text-lg font-bold tracking-tight text-gray-900 dark:text-white">
            Vendi Chats
          </h1>
        </div>

        {/* SEARCH */}
        <div className="max-w-md mx-auto px-4 pb-2">
          <div className="bg-white dark:bg-white/5 border border-gray-200/80 dark:border-white/10 rounded-full flex items-center px-3.5 py-2 shadow-xs">
            <IonIcon icon={searchOutline} className="text-gray-400 text-lg mr-2.5 shrink-0" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search chats..."
              className="bg-transparent border-none outline-none text-sm w-full text-gray-900 dark:text-white placeholder:text-gray-400"
            />
          </div>
        </div>

        {/* FILTER PILLS — refined compact pill style */}
        <div className="max-w-md mx-auto flex gap-2 px-4 pb-2.5">
          {(['all', 'unread'] as const).map((f) => (
            <button
              key={f}
              onClick={() => setActiveFilter(f)}
              className={`whitespace-nowrap flex-shrink-0 px-3.5 py-1.5 rounded-full text-xs font-semibold transition-all shadow-sm active:scale-95 outline-none border-0 ${
                activeFilter === f
                  ? 'bg-orange-500 text-white'
                  : 'bg-orange-100 text-gray-700 dark:bg-orange-500/20 dark:text-gray-200'
              }`}
            >
              {f === 'all' ? 'All' : 'Unread'}
            </button>
          ))}
        </div>
      </div>

      {/* CHAT LIST — the pull zone. Only this body stretches on pull-down;
          the sticky header above never moves, so rows can never slide
          visibly behind the tabs or search bar. min-h keeps the empty
          area below a short list pullable too. */}
      <div ref={pullZoneRef} data-pull-zone className="max-w-md mx-auto min-h-[50dvh]">
        {/* Refresh spinner: portaled to the viewport top so it draws down
            from the top of the page, over the header — never under it, and
            the list itself never moves. */}
        {isCurrentPage && mounted && createPortal(
          <div
            ref={stripRef}
            className="fixed inset-x-0 top-0 z-[70] overflow-hidden flex items-center justify-center pointer-events-none"
            style={{
              height: refreshing ? STRIP_REST_H : 0,
              // No height animation while refreshing: on release the strip
              // would shrink from the pulled height to rest height with the
              // 0.3s transition, so the spinner visibly runs back the moment
              // the finger lifts. It holds at rest height, then retracts
              // smoothly once the refresh finishes.
              transition: dragging || refreshing ? 'none' : 'height 0.3s cubic-bezier(0.22, 1, 0.36, 1)',
            }}
          >
            <PullSpinner spinning={refreshing} progress={1} size={28} />
          </div>,
          document.body
        )}
        {error && !chats ? (
          <div className="flex flex-col items-center justify-center pt-24 px-6 text-center">
            <p className="text-[15px] font-semibold text-gray-900 dark:text-white">
              Couldn't load chats
            </p>
            <p className="text-sm text-gray-400 mt-1 mb-4">Check your connection and try again.</p>
            <button
              onClick={() => void mutate()}
              className="px-6 py-2.5 rounded-full bg-orange-500 text-white text-sm font-bold shadow-md shadow-orange-500/30 active:scale-95 transition-transform"
            >
              Retry
            </button>
          </div>
        ) : filteredChats.length > 0 ? (
          filteredChats.map((chat) => (
            <ChatRow
              key={chat.transaction_ref}
              chat={chat}
              userId={userId}
              activity={activityMap[chat.transaction_ref]}
              onOpen={handleOpenChat}
              onPrefetch={handlePrefetchChat}
              onViewImage={handleViewImage}
            />
          ))
        ) : (
          <div className="flex flex-col items-center justify-center pt-24 px-6 text-center">
            <span className="w-16 h-16 rounded-full bg-orange-500/10 flex items-center justify-center mb-4">
              <IonIcon icon={chatbubblesOutline} className="text-3xl text-orange-500" />
            </span>
            <p className="text-[15px] font-semibold text-gray-900 dark:text-white">
              {searchQuery ? 'No chats match your search' : 'No chats yet'}
            </p>
            <p className="text-sm text-gray-400 mt-1">
              {searchQuery
                ? 'Try a different name or message.'
                : 'Your conversations with buyers and sellers will show up here.'}
            </p>
          </div>
        )}
      </div>

      {/* Fullscreen Image Viewer for tapped product pictures */}
      <ImageViewer
        images={viewingImages}
        isOpen={viewingImages.length > 0}
        onClose={() => setViewingImages([])}
        initialIndex={0}
      />
    </div>
  );
}
