"use client";
// src/shared/Navigation/AppShell.tsx

import React, { useState, useEffect, useRef, useLayoutEffect, useMemo } from 'react';
import dynamic from 'next/dynamic';
import { usePathname, useRouter } from 'next/navigation';
import { supabase } from '@/lib/supabase';
import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { isBackNavigation } from '@/shared/hooks/useScrollRestore';
import { StackContext } from './StackOverlay';
import { IsCurrentPageContext } from './IsCurrentPageContext';
import { setPageHidden, setActivePage } from './PageSWRScope';
import { PageEntry } from './PageEntry';
import type { EntryHandlers } from './PageEntry';
import { FrozenRoute, useRouteSnapshot } from './FrozenRoute';
import type { RouteSnapshot } from './FrozenRoute';
import type { StackMode } from './StackOverlay';
import { AppHeaderContext } from './AppHeaderContext';
import { BottomNav } from './BottomNav';
import EmailVerificationGate from './EmailVerificationGate';
import { useRubberBand } from '@/shared/hooks/useRubberBand';
import { mutate as globalMutate } from 'swr';
import { ensurePresence, dropPresence, ensureChannel, dropChannel } from '@/lib/realtime';
import { useUnreadNotifications } from '@/shared/hooks/useUnreadNotifications';
import { showGlobalToast } from '@/shared/Toast/Toast';

// Cold-start: these two are not needed for first paint, so they load on
// demand instead of blocking the initial JS parse on a slow phone.
// - Sidebar: closed on first paint (off-screen, pointer-events-none), so
//   rendering nothing until its chunk loads is visually identical. It
//   starts loading on mount, so it is ready long before the user opens it.
//   Splitting it also pulls Modal + Button + localCache out of the initial
//   chunk (nothing else in the shell imports them).
// - PushBanner: renders null until a foreground push arrives. Its listener
//   registers once the chunk loads (right after mount); a push arriving in
//   that first ~100ms window would only miss its banner, never the
//   notification itself.
const Sidebar = dynamic(() => import('./Sidebar').then((m) => m.Sidebar), { ssr: false, loading: () => null });
const PushBanner = dynamic(() => import('./PushBanner').then((m) => m.PushBanner), { ssr: false, loading: () => null });

interface AppShellProps {
  children: React.ReactNode;
}

// Server render has no window: mirror useScrollRestore's iso pattern so the
// stack's scroll effect never warns there.
const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

// One kept page (depth 1): the route the user came from, still mounted so
// going back reveals it already painted instead of remounting it.
//
// `id` identifies one MOUNTED INSTANCE of a route. It is what makes the
// keep-alive safe now that the outgoing page stays on screen after the route
// has changed: a kept page keeps its id (so React moves it instead of
// remounting it), while a page that was dropped and is later visited again
// gets a fresh id (so React mounts it fresh, never resurrecting stale state
// from a leftover hidden copy). Entries are keyed `${pathname}#${id}`.
//
// `route` is the router context the page had while it was current. A page that
// is not current renders under it (FrozenRoute), so it keeps showing ITS route:
// without it, Next's layout router would render the current route inside every
// kept wrapper (see FrozenRoute.tsx for the measurements).
type KeptEntry = { id: number; pathname: string; element: React.ReactNode; route: RouteSnapshot };
type EntryRole = 'current' | 'leaving' | 'kept';
type PageMotion = 'forward' | 'back' | 'tab';
// Everything one navigation needs, computed once in render (guarded by
// prevPathRef) and then only READ: by the render below, the layout effect and
// the DOM-side animationend handler.
type StackTransition = {
  motion: PageMotion;
  // false under prefers-reduced-motion: no overlap, no skeleton, no classes.
  animate: boolean;
  // The page that was current before this navigation (id of its entry).
  leavingId: number;
  // The page that is current now.
  currentId: number;
  // Inline `top` that keeps the outgoing page exactly where the user last saw
  // it, even though main's scroll position has changed for the incoming page.
  // Main's top edge itself never moves: there is no AppShell header any more
  // (the header lives inside the feed page), so no header compensation is
  // needed here.
  leavingTop: string;
  // The incoming page is freshly mounted: show its skeleton during the slide.
  defer: boolean;
  // The outgoing page is NOT kept (back navigation): drop it after its exit.
  dropLeaving: boolean;
  // main's scrollTop for the incoming page (0 on forward, restored on back/tab).
  mainTarget: number;
};

const entryKey = (e: { id: number; pathname: string }) => `${e.pathname}#${e.id}`;

// How many recently visited pages stay mounted (forward cache). The page you
// came from plus the previously kept ones, most recent first. When a new page
// arrives and the list is already full, the oldest is dropped (unmounted), so
// nothing stays mounted forever. Raising this costs memory (each kept page
// holds its DOM); 3 covers the usual feed / product / wallet / messages cycle.
const KEEP_DEPTH = 3;

// A page's identity for reuse: pathname plus its query string, so two
// different products (/product?id=A vs /product?id=B) are different entries
// and never get mixed up. The pathname alone would match the wrong product.
const routeKeyOfEntry = (e: KeptEntry): string => {
  const q = e.route.search ? e.route.search.toString() : '';
  return q ? `${e.pathname}?${q}` : e.pathname;
};
const routeKeyOfTarget = (pathname: string, search: RouteSnapshot['search']): string => {
  const q = search ? search.toString() : '';
  return q ? `${pathname}?${q}` : pathname;
};

// Most-recent-first list, deduped by route key, capped at `max`. The first
// occurrence wins (it is the most recent); the rest are dropped.
const keepRecent = (entries: KeptEntry[], max: number): KeptEntry[] => {
  const seen = new Set<string>();
  const out: KeptEntry[] = [];
  for (const e of entries) {
    const k = routeKeyOfEntry(e);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(e);
    if (out.length >= max) break;
  }
  return out;
};

// A real bottom-nav tab switch is a navigation where BOTH ends are tab
// routes (Feed, Orders, Chats, Wallet, plus the floating Seller button).
// Only those get the 150ms crossfade; every other forward navigation —
// including a forward tap back to a kept non-tab page — slides.
const isTabRoute = (p: string | null | undefined) => p === '/' || p === '/transactions' || p === '/messages' || p === '/wallet' || p === '/seller';

// Shared motion (see globals.css). The two floors keep React work out of the
// first 350ms of a navigation: neither the deferred mount nor the deferred drop
// may run before DEFER_FLOOR_MS has passed since the navigation committed.
const DEFER_FLOOR_MS = 360;
// DOM-only fallback: if `animationend` never arrives (animations disabled by
// the OS, a backgrounded WebView that skipped them, a cancelled animation) the
// outgoing page would otherwise stay on screen. This fires well after every
// animation is over, edits classes directly, and never touches React state.
const SAFETY_MS = 700;

const ENTER_CLASS: Record<PageMotion, string> = {
  forward: 'vendi-page-enter-forward',
  back: 'vendi-page-enter-back',
  tab: 'vendi-page-fade-in',
};
const EXIT_CLASS: Record<PageMotion, string> = {
  forward: 'vendi-page-exit-forward',
  back: 'vendi-page-exit-back',
  tab: 'vendi-page-fade-out',
};
const ENTER_CLASSES = Object.values(ENTER_CLASS);
const MOTION_EXIT_CLASSES = Object.values(EXIT_CLASS);
const MOTION_CLASSES = [...ENTER_CLASSES, ...MOTION_EXIT_CLASSES, 'vendi-page-leaving'];

// Take an element out of the transition and out of view, directly on the DOM.
const hideElement = (el: HTMLElement) => {
  el.classList.remove(...MOTION_CLASSES);
  el.classList.add('vendi-page-hidden');
};

const PAGE_TITLES: Record<string, string> = {
  chats: 'Messages',
  notifications: 'Notifications',
  notification: 'Notification',
  wallet: 'Wallet',
  transactions: 'Transactions',
  saved: 'Saved',
  profile: 'Profile',
  seller: 'Sell',
  settings: 'Settings',
  product: 'Listing',
  buy: 'Checkout',
  order: 'Order',
  dispute: 'Dispute',
  disputes: 'Disputes',
  questions: 'Questions',
  reviews: 'Reviews',
  verification: 'Verification',
  about: 'About',
  support: 'Support',
  safety: 'Safety',
  terms: 'Terms',
  'how-it-works': 'How it works',
  report: 'Report',
  login: 'Log in',
  signup: 'Sign up',
};

export const AppShell = ({ children }: AppShellProps) => {
  const pathname = usePathname();
  const router = useRouter();
  const { unread } = useUnreadNotifications();
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [user, setUser] = useState<{ id?: string; name: string; email: string; avatarUrl?: string; emailConfirmed: boolean } | null>(null);

  // The app Header lives inside the feed page (like the transactions page's
  // header), so it slides with the feed instead of vanishing the moment the
  // user leaves the feed. The feed page cannot call AppShell's setState, so
  // the Header's inputs travel through context. The Sidebar stays in
  // AppShell (a fixed overlay, not part of any page); only the trigger to
  // open it is passed down. Memoised so the provider value only changes
  // when the user or the unread count changes.
  const headerValue = useMemo(() => ({
    user: user ? { name: user.name, avatarUrl: user.avatarUrl } : null,
    unreadNotifications: unread,
    onOpenSidebar: () => setIsSidebarOpen(true),
    onOpenNotifications: () => router.push('/notifications'),
    onRefreshData: async () => {
      window.dispatchEvent(new Event('refresh-feed'));
    },
  }), [user, unread, router]);

  const isAuthPage = pathname === '/login' || pathname === '/signup' || pathname === '/forgot-password' || pathname === '/reset-password' || pathname === '/auth/callback' || pathname === '/complete-profile';
  // /chats uses the same shell mechanism as every other page now: no
  // chat-room bypass. It goes through the stack and PageTransition
  // like feed, product, checkout and transactions do. BottomNav is
  // the exception: it slides down while a room is open (BottomNav).
  const showShell = !isAuthPage;

  // ---- Wallet-style page stack (depth 1) ----
  // Refs only; the transition is computed during render (below, before the
  // early return) so the outgoing page is still in the tree, and the incoming
  // one already carries its enter class, in the SAME commit as the route
  // change — an effect would flash one frame without them. The computation
  // is idempotent (guarded by prevPathRef) so StrictMode's double render
  // can't apply it twice.
  //
  // There is deliberately NO React state in the transition: it is driven by
  // these refs plus classes edited straight on the DOM when the browser fires
  // `animationend`. The old setTimeout + setStackTick settle re-rendered the
  // shell and the whole current page right as the animation class came off,
  // which was the visible hitch just after every transition.
  const stackModeRef = useRef<StackMode>('stack-none');
  // The kept page (depth 1). Persistent: survives until the next navigation.
  const stackEntriesRef = useRef<KeptEntry[]>([]);
  // A page the user went BACK from: still mounted and visible while it animates
  // out, then dropped. Cleared by the next navigation (which unmounts it), never
  // by a timer, so it needs no re-render of the shell.
  const leavingRef = useRef<KeptEntry | null>(null);
  const currentEntryRef = useRef<KeptEntry | null>(null);
  const idCounterRef = useRef(0);
  const transitionRef = useRef<StackTransition | null>(null);
  // When the last transition committed (performance.now()), for the floors.
  const commitAtRef = useRef(0);
  const prevPathRef = useRef<string | null>(null);
  const prevChildrenRef = useRef<React.ReactNode>(null);
  const prevShellRef = useRef(false);
  // Scroll bookkeeping WITHOUT layout reads. A passive scroll listener (see the
  // effect below) records every page's scrollTop as the user scrolls, so a
  // navigation only has to read these refs, never the DOM.
  //  - savedScrollRef: scrollTop of the shared main container, per route.
  //  - savedInnerRef: for pages that scroll in their OWN container (the
  //    pull-to-refresh feed, transactions): that element and its scrollTop.
  //  - mainTopRef: main's live scrollTop, used to keep the outgoing page
  //    visually still while main is reset for the incoming one.
  const savedScrollRef = useRef<Record<string, number>>({});
  const savedInnerRef = useRef<Record<string, { el: HTMLElement; top: number }>>({});
  const mainTopRef = useRef(0);
  // Per-entry DOM wrappers and the release/drop hooks of each PageEntry,
  // both keyed by entryKey. Used by the animationend handler (DOM only).
  const wrapperRefs = useRef(new Map<string, HTMLElement>());
  const handlersRef = useRef(new Map<string, EntryHandlers>());
  // matchMedia is read into a ref (and kept fresh by its change event) so
  // render never asks the browser anything.
  const reduceMotionRef = useRef(false);
  // The live router contexts, and the ones last committed: when a navigation
  // renders, the committed snapshot is still the OUTGOING page's route, which is
  // what that page must keep rendering under (FrozenRoute).
  const liveRoute = useRouteSnapshot();
  const committedRouteRef = useRef<RouteSnapshot>(liveRoute);
  useIsoLayoutEffect(() => {
    committedRouteRef.current = liveRoute;
  }, [liveRoute]);

  // Connection toasts: offline / back online / slow connection. Fires only on
  // transitions (tracked in refs), never on every render, so it can't spam.
  // Note: this is separate from the offline modal (NetworkListener), which
  // only reacts to the browser's online/offline events and misses the
  // bad-but-not-dead network case — the toast covers that gap.
  const netStateRef = useRef({ offline: false, slow: false });

  // Safe-area insets surviving a full page reload: MainActivity bridges
  // --native-sat/--native-sab via an insets listener that only fires on
  // inset CHANGES (plus a forced dispatch in onStart). A full WebView
  // reload (e.g. the error page's Reload button) recreates the document
  // WITHOUT restarting the Activity, so onStart doesn't run, no inset
  // change fires, and the vars reset to 0 — every header then sits under
  // the status bar. Fixed here, not natively: overriding Capacitor's
  // WebViewClient to re-inject on load would break the bridge, so instead
  // persist the last native values this app saw, restore them on mount
  // before paint if native hasn't set them yet, and keep saving whenever
  // native updates them. On a fresh launch native sets the true values
  // (onStart) so the restore is a no-op; on a reload it fills the gap.
  useIsoLayoutEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    const read = (name: string) => getComputedStyle(root).getPropertyValue(name).trim();
    const save = () => {
      try {
        const sat = read('--native-sat');
        const sab = read('--native-sab');
        // Only save real values: an empty/0 top inset means native hasn't
        // reported yet (saving it would persist the broken state). Bottom
        // may legitimately be 0 (gesture nav), so save it whenever present.
        if (sat && sat !== '0px') localStorage.setItem('vendi-native-sat', sat);
        if (sab) localStorage.setItem('vendi-native-sab', sab);
      } catch { /* storage unavailable — native values still apply */ }
    };
    try {
      // Restore before paint if native hasn't set them yet (reload case).
      // Top restores even from a reported 0 (a status bar always exists);
      // bottom restores only when unset (0 is valid for gesture nav).
      if (!read('--native-sat') || read('--native-sat') === '0px') {
        const sat = localStorage.getItem('vendi-native-sat');
        if (sat) root.style.setProperty('--native-sat', sat);
      }
      if (!read('--native-sab')) {
        const sab = localStorage.getItem('vendi-native-sab');
        if (sab) root.style.setProperty('--native-sab', sab);
      }
    } catch { /* ignore */ }
    save();
    // Keep stored values fresh whenever native updates them (rotation,
    // nav-mode switch): native writes via inline style on documentElement.
    const observer = new MutationObserver(save);
    observer.observe(root, { attributes: true, attributeFilter: ['style'] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const isSlow = () => {
      const et = (navigator as Navigator & { connection?: { effectiveType?: string } }).connection?.effectiveType;
      return et === 'slow-2g' || et === '2g';
    };
    const syncSlow = (announce: boolean) => {
      const slow = isSlow();
      if (slow && !netStateRef.current.slow && announce) {
        showGlobalToast('Slow connection — things may take longer to load', 'info');
      }
      netStateRef.current.slow = slow;
    };
    const goOffline = () => {
      if (!netStateRef.current.offline) showGlobalToast('No internet connection', 'error');
      netStateRef.current.offline = true;
    };
    const goOnline = () => {
      if (netStateRef.current.offline) showGlobalToast('Back online', 'success');
      netStateRef.current.offline = false;
      syncSlow(true);
    };
    const onConnChange = () => syncSlow(true);
    if (!navigator.onLine) {
      netStateRef.current.offline = true;
      showGlobalToast('No internet connection', 'error');
    } else {
      syncSlow(false);
    }
    window.addEventListener('offline', goOffline);
    window.addEventListener('online', goOnline);
    const conn = (navigator as Navigator & { connection?: { addEventListener?: Function; removeEventListener?: Function } }).connection;
    conn?.addEventListener?.('change', onConnChange);
    return () => {
      window.removeEventListener('offline', goOffline);
      window.removeEventListener('online', goOnline);
      conn?.removeEventListener?.('change', onConnChange);
    };
  }, []);

  // One avatar-backfill attempt per app lifetime (see fetchUser below).
  const avatarBackfillTriedRef = useRef(false);

  // Capgo OTA: tell the updater this build is good, once per launch.
  // Without this call Capgo treats the update as failed and rolls it
  // back on the next launch. Native only; a no-op on web.
  // Dynamic import: the updater SDK is not needed for first paint, so it
  // stays out of the initial chunk and loads in parallel after mount.
  // Splash: hide the launch splash as soon as the JS app is ready, instead
  // of waiting for Capgo's update check (sendReadyToJs). On a slow
  // connection the check held the splash up ~4.5s after the bundle was
  // ready, and the feed showed through the fading splash (first-launch
  // flash). Capgo's autoSplashscreen stays on as the fallback, so the
  // splash still hides even if this call fails. capacitor.config.ts is
  // untouched: autoUpdate stays 'atBackground'.
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    import('@capgo/capacitor-updater')
      .then(({ CapacitorUpdater }) => CapacitorUpdater.notifyAppReady())
      .then(() =>
        import('@capacitor/splash-screen')
          .then(({ SplashScreen }) => SplashScreen.hide())
          .catch(() => { /* non-fatal: Capgo auto-hide is the fallback */ }),
      )
      .catch(() => { /* non-fatal */ });
  }, []);

  // Rubber-band bounce for pages that scroll in the shell's main
  // container. Top is off on routes that own their own pull-to-refresh
  // (/messages has its strip, /chats and /notifications use the shared
  // PullToRefresh) — the shell band and the page loader would fight over
  // the same pull. /messages has no bottom bounce of its own either, and
  // a short list must not move at all, so its bottom edge is off too.
  // The hook ignores touches inside nested scrollers (e.g. the
  // transactions page's own container), so they never double-bounce.
  const bounceRef = useRef<HTMLDivElement>(null);
  const ownsPull = pathname === '/messages' || pathname === '/notifications' || pathname === '/chats';
  useRubberBand(bounceRef, { scrollerId: 'main-scroll-container', top: !ownsPull, bottom: pathname !== '/messages', ready: showShell });

  // Browser tab title follows the page. Every page is a client component,
  // so per-page `metadata` exports aren't available — one map covers all.
  useEffect(() => {
    const seg = (pathname ?? '/').split('/')[1] ?? '';
    const label = PAGE_TITLES[seg];
    document.title = label ? `${label} | Vendi` : 'Vendi';
  }, [pathname]);

  useEffect(() => {
    const fetchUser = async () => {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.user) {
        setUser(null);
        return;
      }

      // Query users table for live profile avatar & name
      const { data: profile } = await supabase
        .from('users')
        .select('id, full_name, avatar_url')
        .eq('id', session.user.id)
        .maybeSingle();

      // Display value: the row first, then the auth metadata (Google's
      // picture). The row is what cards, the sidebar and the profile page
      // read, so when it has no avatar, copy the metadata photo into it —
      // the creation trigger does not always do this for Google sign-ins.
      // Only ever fills a missing avatar, never overwrites one the user chose.
      const avatarUrl =
        profile?.avatar_url ||
        session.user.user_metadata?.avatar_url ||
        session.user.user_metadata?.picture;
      if (!profile?.avatar_url && avatarUrl && !avatarBackfillTriedRef.current) {
        avatarBackfillTriedRef.current = true;
        await supabase
          .from('users')
          .update({ avatar_url: avatarUrl })
          .eq('id', session.user.id);
      }

      setUser({
        id: session.user.id,
        name: profile?.full_name || session.user.user_metadata?.full_name || "Campus Student",
        email: session.user.email || "",
        avatarUrl,
        // Email verification gate: null means the email was never
        // confirmed. A session can exist without it when "Confirm
        // email" was off in Supabase at signup time — the gate below
        // blocks those sessions from the app until they confirm.
        emailConfirmed: !!session.user.email_confirmed_at,
      });
    };

    fetchUser();

    // Pick up a fresh avatar after returning from the profile edit page, on focus, and on auth change
    const handleProfileRefresh = () => { void fetchUser(); };
    window.addEventListener('refresh-profile', handleProfileRefresh);
    window.addEventListener('focus', handleProfileRefresh);

    const { data: authListener } = supabase.auth.onAuthStateChange(() => {
      void fetchUser();
    });

    return () => {
      window.removeEventListener('refresh-profile', handleProfileRefresh);
      window.removeEventListener('focus', handleProfileRefresh);
      authListener?.subscription?.unsubscribe();
    };
  }, []);

  // Global Presence & WhatsApp-style Delivery on App Open.
  //
  // Two rules (violating either silently breaks realtime):
  //  1. ONE owner per channel topic — `supabase.channel(topic)` returns the same object
  //     everywhere, and `.on()` after `.subscribe()` throws. All channels go through
  //     src/lib/realtime.ts, which creates + subscribes each topic exactly once.
  //  2. Never `.send()` on a channel that was never `.subscribe()`d — the broadcast
  //     falls back to a deprecated REST endpoint. Delivery ticks propagate through
  //     the messages table instead: open chat rooms already listen to postgres_changes
  //     on it, so a DB status write is enough.
  useEffect(() => {
    if (!user?.id) return;
    const userId = user.id;

    // 0. Push: register this device's FCM token (native only, no-op on web).
    //    Tapping a notification deep-links via the payload's `route`.
    //    Dynamic import: push registration is post-mount work, so the
    //    push-notifications SDK stays out of the initial chunk.
    void import('@/lib/push')
      .then(({ registerPushToken }) => registerPushToken((route) => router.push(route)))
      .catch(() => { /* non-fatal */ });

    // 1. This device owns global presence: the user appears online app-wide,
    //    from the moment the app opens (not only inside a chat room).
    ensurePresence(userId);

    // 2. Mark pending messages 'delivered' — the user has the app open.
    //    Open chat rooms pick the status change up via their postgres_changes
    //    subscription on the messages table, so no broadcast is needed.
    const deliverPending = async () => {
      try {
        const { data: undelivered } = await supabase
          .from('messages')
          .select('id')
          .eq('receiver_id', userId)
          .eq('status', 'sent');

        if (undelivered && undelivered.length > 0) {
          const ids = undelivered.map((m: any) => m.id);
          await supabase.from('messages').update({ status: 'delivered' }).in('id', ids);
        }
      } catch (err) {
        console.warn('[AppShell] deliverPending:', err);
      }
    };
    void deliverPending();

    // Resilience: broadcasts are ephemeral with no replay, so a message sent
    // while this device's socket was down stays 'sent' until something marks it
    // delivered. Sweep periodically and on reconnect / returning to the app —
    // not just on mount.
    const deliverInterval = setInterval(() => { void deliverPending(); }, 30000);
    const onVisible = () => { if (document.visibilityState === 'visible') void deliverPending(); };
    const onOnline = () => { void deliverPending(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);

    // 3. Personal inbox: a live new_message for ANY chat → mark it delivered.
    //    Never downgrade a message an open room already marked 'read'.
    //    The broadcast is only a hint: the update touches the row only if
    //    it really exists, is still 'sent', and was addressed to me.
    ensureChannel(`user_inbox_${userId}`, (ch: any) => {
      ch.on('broadcast', { event: 'new_message' }, async (payload: any) => {
        const msg = payload?.payload;
        if (!msg?.id) return;
        try {
          await supabase.from('messages').update({ status: 'delivered' }).eq('id', msg.id).eq('receiver_id', userId).eq('status', 'sent');
        } catch {}
        void globalMutate((key: any) => Array.isArray(key) && key[0] === 'inbox');
      });
    });

    return () => {
      clearInterval(deliverInterval);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
      dropPresence();
      dropChannel(`user_inbox_${userId}`);
    };
  }, [user?.id]);

  // Closing the sidebar on navigation only: scroll-to-top belongs to
  // PageTransition (which owns #main-scroll-container). The old
  // window.scrollTo here was a no-op anyway — html/body are overflow: clip.
  useEffect(() => {
    setIsSidebarOpen(false);
  }, [pathname]);

  // Native deep-link return (Google sign-in, Flutterwave payment): the OS
  // reopens the app with com.vendi.app://... — forward it to the right page.
  // Auth returns go to /auth/callback (code → session); a payment return
  // goes to /buy, which reconciles the Flutterwave payment. Skipped on web.
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    let removed = false;
    let handle: { remove: () => Promise<void> } | undefined;
    CapacitorApp.addListener('appUrlOpen', ({ url }) => {
      // Strict deep-link validation: only com.vendi.app://,
      // https://vendi.com.ng/ and https://vendi-ng.vercel.app/ URLs
      // whose path is exactly auth/callback, reset-password,
      // payment-return, product or profile are accepted (no substring
      // matching, no other paths). The old vercel.app prefix stays so
      // links shared before the domain switch still open in the app.
      // The fragment is
      // dropped entirely — it is NEVER copied into query params, so a
      // crafted link cannot smuggle recovery tokens into the app.
      // Only the named query params each route needs are forwarded.
      const prefixes = ['com.vendi.app://', 'https://vendi.com.ng/', 'https://vendi-ng.vercel.app/'];
      let rest: string | null = null;
      for (const p of prefixes) {
        if (url.startsWith(p)) { rest = url.slice(p.length); break; }
      }
      if (rest === null) return;
      const [pathAndQuery] = rest.split('#');
      const [rawPath, rawQuery] = pathAndQuery.split('?');
      const path = rawPath.replace(/^\/+/, '').replace(/\/+$/, '');
      const params = new URLSearchParams(rawQuery ?? '');
      if (path === 'auth/callback') {
        // PKCE code, plus OAuth's own error params (never tokens).
        const forward = new URLSearchParams();
        for (const key of ['code', 'error', 'error_description']) {
          const v = params.get(key);
          if (v) forward.set(key, v);
        }
        const qs = forward.toString();
        router.push(qs ? `/auth/callback?${qs}` : '/auth/callback');
      } else if (path === 'reset-password') {
        // Recovery only via the PKCE ?code= exchange — raw tokens are
        // never accepted (see /reset-password).
        const code = params.get('code');
        router.push(code ? `/reset-password?code=${encodeURIComponent(code)}` : '/reset-password');
      } else if (path === 'payment-return') {
        // Flutterwave checkout return: the OS reopened the app after payment.
        // Forward to the buy page, which reconciles the payment (idempotent)
        // once the product has loaded. The modal's onClose reconcile is the
        // fallback if this event is missed.
        const productId = params.get('productId') ?? '';
        const paymentReference = params.get('paymentReference') ?? '';
        if (productId && paymentReference) {
          router.push(`/buy?id=${encodeURIComponent(productId)}&paymentReference=${encodeURIComponent(paymentReference)}`);
        }
      } else if (path === 'product') {
        // Shared listing link (https://vendi.com.ng/product?id=... — old
        // links use https://vendi-ng.vercel.app/...):
        // the OS opened the app instead of the browser (App Link), so go
        // to the in-app product page. Only the id is forwarded.
        const id = params.get('id') ?? '';
        if (id) router.push(`/product?id=${encodeURIComponent(id)}`);
      } else if (path === 'profile') {
        // Shared profile link (https://vendi.com.ng/profile?id=... — old
        // links use https://vendi-ng.vercel.app/...):
        // same as product — open the in-app profile page for that seller.
        // Only the id is forwarded.
        const id = params.get('id') ?? '';
        if (id) router.push(`/profile?id=${encodeURIComponent(id)}`);
      }
      // Any other deep-link path is ignored.
    }).then((l) => {
      if (removed) void l.remove();
      else handle = l;
    });
    return () => {
      removed = true;
      void handle?.remove();
    };
  }, [router]);

  // ---- Transition plumbing: DOM only, no React state ----

  // prefers-reduced-motion, read into a ref (JS level; globals.css handles the
  // CSS level). Under it the shell does no overlap, no skeleton, no classes.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => { reduceMotionRef.current = mq.matches; };
    sync();
    mq.addEventListener?.('change', sync);
    return () => mq.removeEventListener?.('change', sync);
  }, []);

  // Scroll tracking: replaces the layout reads the shell used to do during
  // render (getComputedStyle + scrollHeight over up to 400 nodes, on every
  // navigation). A passive capture listener on main sees the scroll events of
  // main itself AND of every nested scroller (scroll events don't bubble, but
  // they do pass through the capture phase), and records them in refs. A
  // navigation then only reads refs.
  useEffect(() => {
    if (!showShell) return;
    const main = document.getElementById('main-scroll-container');
    if (!main) return;
    const lastTop = new WeakMap<Element, number>();
    const onScroll = (ev: Event) => {
      const target = ev.target;
      const path = prevPathRef.current ?? '';
      if (target === main) {
        const top = main.scrollTop;
        mainTopRef.current = top;
        savedScrollRef.current[path] = top;
        return;
      }
      if (!(target instanceof HTMLElement)) return;
      const top = target.scrollTop;
      const last = lastTop.get(target) ?? 0;
      lastTop.set(target, top);
      // Horizontal carousels also fire scroll events; their scrollTop never moves.
      if (top === last) return;
      const wrapper = target.closest<HTMLElement>('[data-page-path]');
      if (!wrapper) return;
      const wpath = wrapper.dataset.pagePath ?? '';
      // A scroller nested inside the page's own scroller (a list in a sheet)
      // must not replace it.
      const rec = savedInnerRef.current[wpath];
      if (rec && rec.el !== target && rec.el.isConnected && rec.el.contains(target)) return;
      savedInnerRef.current[wpath] = { el: target, top };
    };
    main.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => main.removeEventListener('scroll', onScroll, { capture: true } as EventListenerOptions);
  }, [showShell]);

  // Stack-managed scroll. PageTransition's own scroll-to-top is gated off in
  // stack modes, so this owns it — layout effect, before paint, no flash. Kept
  // pages never remount, so their useScrollRestore hooks don't re-run and can't
  // fight this. It only WRITES, and only when the value differs from what the
  // scroll tracker already knows, so the common forward-from-top case touches
  // nothing and cannot force a layout.
  useIsoLayoutEffect(() => {
    commitAtRef.current = performance.now();
    const t = transitionRef.current;
    if (!t || stackModeRef.current === 'stack-none') return;
    const main = document.getElementById('main-scroll-container');
    if (!main) return;
    if (mainTopRef.current !== t.mainTarget) {
      main.scrollTop = t.mainTarget;
      mainTopRef.current = t.mainTarget;
    }
    if (t.motion !== 'forward') {
      const inner = savedInnerRef.current[pathname ?? ''];
      if (inner && inner.top > 0 && inner.el.isConnected) inner.el.scrollTop = inner.top;
    }
  }, [pathname]);

  // Mount the incoming page / drop the outgoing one, outside the first 350ms.
  // Both go through the entry's own local state (PageEntry), so neither
  // re-renders the shell or the current page.
  const afterFloor = (run: () => void) => {
    const wait = Math.max(0, DEFER_FLOOR_MS - (performance.now() - commitAtRef.current));
    window.setTimeout(run, wait);
  };
  const scheduleRelease = (key: string) => {
    afterFloor(() => {
      // Two frames: the last animation frame is on screen before heavy work starts.
      requestAnimationFrame(() => requestAnimationFrame(() => handlersRef.current.get(key)?.release()));
    });
  };
  const scheduleDrop = (key: string) => {
    afterFloor(() => {
      // Only if this page is still the one being dropped: a newer navigation
      // has already unmounted it otherwise.
      if (!leavingRef.current || entryKey(leavingRef.current) !== key) return;
      const run = () => handlersRef.current.get(key)?.drop();
      const ric = (window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
      if (ric) ric(run, { timeout: 400 });
      else window.setTimeout(run, 0);
    });
  };

  // End of one page's animation, straight on the DOM. An exiting page is taken
  // out of view (display:none); an entering page just loses its class, which
  // also drops will-change. No setState: nothing re-renders.
  const settleWrapper = (el: HTMLElement) => {
    const key = el.dataset.pageKey ?? '';
    const classes = el.classList;
    if (MOTION_EXIT_CLASSES.some((c) => classes.contains(c))) {
      hideElement(el);
      if (leavingRef.current && entryKey(leavingRef.current) === key) scheduleDrop(key);
    } else if (ENTER_CLASSES.some((c) => classes.contains(c))) {
      classes.remove(...ENTER_CLASSES);
      if (transitionRef.current?.defer && key.endsWith(`#${transitionRef.current.currentId}`)) scheduleRelease(key);
    }
  };
  const handleAnimationEnd = (ev: React.AnimationEvent<HTMLDivElement>) => {
    const el = ev.target;
    // Only the page wrappers' own page animations: pages run their own
    // keyframes inside (spinners, pops) and those bubble through here too.
    if (!(el instanceof HTMLElement) || !el.dataset.pageKey) return;
    if (!ev.animationName.startsWith('vendi-page-')) return;
    settleWrapper(el);
  };

  // Safety net for a missed animationend. DOM only, well after every animation.
  useEffect(() => {
    const t = transitionRef.current;
    if (!t || !t.animate) return;
    const id = window.setTimeout(() => {
      wrapperRefs.current.forEach((el) => {
        if (!el.isConnected) return;
        const c = el.classList;
        if (MOTION_EXIT_CLASSES.some((x) => c.contains(x)) || ENTER_CLASSES.some((x) => c.contains(x))) settleWrapper(el);
      });
      // Only if the skeleton is still up: a page that already mounted must not
      // be poked again (a no-op setState still costs a render pass).
      const cur = currentEntryRef.current;
      if (t.defer && cur && wrapperRefs.current.get(entryKey(cur))?.querySelector('[data-route-skeleton]')) {
        handlersRef.current.get(entryKey(cur))?.release();
      }
    }, SAFETY_MS);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  // react-hooks/refs is switched off for this block ON PURPOSE. The rule flags
  // any ref read during render, and this computation is exactly that by design:
  // it must run in the SAME render as the route change (an effect would paint
  // one frame without the outgoing page or the enter class), and it is made
  // safe by prevPathRef, which makes it idempotent under StrictMode's double
  // render and under discarded concurrent renders (each navigation is applied
  // exactly once, whatever the number of renders). Nothing here reads the DOM.
  /* eslint-disable react-hooks/refs */
  // ---- Page-stack transition, computed during render ----
  // Shell-to-shell navigations only; anything else clears the stack and
  // falls back to PageTransition's plain div (never stuck).
  // Note: query-only changes (?receipt=, ?topup=) don't change pathname, so
  // they skip this entirely — the wallet's own overlay markers are untouched.
  //
  // Nothing in here touches the DOM or asks the browser anything: scroll
  // positions come from the refs the scroll listener fills, and the mutations
  // are to refs and to module state (PageSWRScope), both idempotent so a
  // StrictMode double render (guarded by prevPathRef) can't apply them twice.
  let stackMode: StackMode;
  let renderKept: KeptEntry[];
  let renderLeaving: KeptEntry | null;
  let renderCurrent: KeptEntry;
  let transition: StackTransition | null;
  if (pathname !== prevPathRef.current) {
    const from = prevPathRef.current;
    const fromEl = prevChildrenRef.current;
    const fromShell = prevShellRef.current;
    const fromEntry: KeptEntry | null =
      from && fromEl && fromShell && currentEntryRef.current
        ? { id: currentEntryRef.current.id, pathname: from, element: fromEl, route: committedRouteRef.current }
        : null;
    const toPath = pathname ?? '';
    const freshEntry = (): KeptEntry => ({ id: ++idCounterRef.current, pathname: toPath, element: children, route: liveRoute });
    if (fromEntry && showShell) {
      const targetKey = routeKeyOfTarget(toPath, liveRoute.search);
      const keptMatch = stackEntriesRef.current.find((e) => routeKeyOfEntry(e) === targetKey);
      const back = isBackNavigation(pathname);
      // A kept page only crossfades on a real tab switch (tab -> tab). A
      // forward tap back to a kept page slides exactly like a fresh forward
      // navigation — the old 'keptMatch ? tab' rule crossfaded most forward
      // taps and let the outgoing feed's header/pills overlap the incoming
      // page during the fade (the reported "tabs flash").
      const isTabSwitch = !!keptMatch && isTabRoute(toPath) && isTabRoute(from);
      const motion: PageMotion = back ? 'back' : isTabSwitch ? 'tab' : 'forward';
      let fresh = false;
      if (keptMatch && back) {
        // Back to a kept page: it is already mounted and painted, so it just
        // slides in from the left while the page being left slides out to the
        // right. The page being left stays mounted (kept) instead of being
        // dropped, and the other kept pages stay too (up to 3 total), so a
        // forward revisit to any of them is instant as well.
        stackMode = 'stack-back';
        renderKept = keepRecent(
          [fromEntry, ...stackEntriesRef.current.filter((e) => routeKeyOfEntry(e) !== targetKey)],
          KEEP_DEPTH
        );
        renderLeaving = null;
        renderCurrent = keptMatch;
      } else if (keptMatch && isTabSwitch) {
        // Real tab switch (tab -> tab): crossfade (150ms), scroll restored.
        // The outgoing page is kept for the way back, and the other kept
        // pages stay too (up to 3 total).
        stackMode = 'stack-reveal';
        renderKept = keepRecent(
          [fromEntry, ...stackEntriesRef.current.filter((e) => routeKeyOfEntry(e) !== targetKey)],
          KEEP_DEPTH
        );
        renderLeaving = null;
        renderCurrent = keptMatch;
      } else if (keptMatch) {
        // Forward tap back to a kept page that is NOT a tab switch: slide
        // exactly like a fresh forward navigation (stack-enter, motion
        // 'forward', scroll to top — see the motion/scroll handling below),
        // but REUSE the already-mounted instance instead of mounting fresh
        // (fresh stays false, so no RouteSkeleton). The outgoing page is
        // kept for the way back, and the other kept pages stay too
        // (up to 3 total).
        stackMode = 'stack-enter';
        renderKept = keepRecent(
          [fromEntry, ...stackEntriesRef.current.filter((e) => routeKeyOfEntry(e) !== targetKey)],
          KEEP_DEPTH
        );
        renderLeaving = null;
        renderCurrent = keptMatch;
      } else if (back) {
        // Back to a page that isn't kept (two-step back, or back to feed after
        // a longer chain dropped it): fresh mount, same back motion, so every
        // back navigation moves alike. Scroll restores from the last saved
        // position for this route (or top if never visited). The page being
        // left is kept (up to 3 total) instead of dropped, so a forward
        // revisit to it is instant.
        stackMode = 'stack-back';
        renderKept = keepRecent([fromEntry, ...stackEntriesRef.current], KEEP_DEPTH);
        renderLeaving = null;
        renderCurrent = freshEntry();
        fresh = true;
      } else {
        // Forward to a new page: keep the 3 most recently visited pages (the
        // page we came from plus the previously kept ones), so a forward
        // revisit to any of them reuses the mounted instance instead of
        // mounting fresh. The oldest is dropped when a 4th arrives, so
        // nothing stays mounted forever. The outgoing page stays visible
        // while it slides out, then is hidden by the browser's animationend
        // (see settleWrapper).
        stackMode = 'stack-enter';
        renderKept = keepRecent([fromEntry, ...stackEntriesRef.current], KEEP_DEPTH);
        renderLeaving = null;
        renderCurrent = freshEntry();
        fresh = true;
      }
      // Where the incoming page's scroll goes, and what that does to the
      // outgoing page. On forward the new page starts at the top (and a stale
      // saved position is forgotten); on back / tab the saved one is restored.
      if (motion === 'forward') {
        savedScrollRef.current[toPath] = 0;
        delete savedInnerRef.current[toPath];
      }
      const mainTarget = motion === 'forward' ? 0 : savedScrollRef.current[toPath] ?? 0;
      // The outgoing page leaves the flow (position:absolute) so the incoming
      // one lays out alone. To stay exactly where the user last saw it, it is
      // offset by how far main's scroll moves. There is no header term any
      // more: the app header is an overlay (see below), so main's top edge
      // never moves on any navigation and nothing else shifts the page.
      const reduce = reduceMotionRef.current;
      transition = {
        motion,
        animate: !reduce,
        leavingId: fromEntry.id,
        currentId: renderCurrent.id,
        leavingTop: `calc(${mainTarget - mainTopRef.current}px)`,
        defer: fresh && !reduce,
        dropLeaving: renderLeaving !== null,
        mainTarget,
      };
    } else {
      // First mount, or a shell boundary (auth only): no stack.
      stackMode = 'stack-none';
      renderKept = [];
      renderLeaving = null;
      renderCurrent = freshEntry();
      transition = null;
    }
    stackEntriesRef.current = renderKept;
    leavingRef.current = renderLeaving;
    currentEntryRef.current = renderCurrent;
    stackModeRef.current = stackMode;
    transitionRef.current = transition;
    prevPathRef.current = pathname;
    prevChildrenRef.current = children;
    prevShellRef.current = showShell;
    // Hidden pages stay quiet on focus / reconnect; the current one is live.
    renderKept.forEach((e) => setPageHidden(entryKey(e), true));
    if (renderLeaving) setPageHidden(entryKey(renderLeaving), true);
    setPageHidden(entryKey(renderCurrent), false);
    setActivePage(entryKey(renderCurrent));
  } else {
    stackMode = stackModeRef.current;
    renderKept = stackEntriesRef.current;
    renderLeaving = leavingRef.current;
    renderCurrent = currentEntryRef.current ?? { id: 0, pathname: pathname ?? '', element: children, route: liveRoute };
    transition = transitionRef.current;
  }

  // Every mounted page, in a stable order (by id, which never changes for a
  // mounted instance). Keyed by instance, so React moves (never remounts) an
  // entry when it goes from current to kept and back, and never has to reorder
  // the DOM (a reorder would detach a page and reset its scroll). Each entry is
  // cloned with its own pagePath so PageTransition keeps a stable key per entry
  // — keying it by the global pathname would remount the page on every
  // navigation and defeat the keep-alive. Under reduced motion the page being
  // left is not rendered at all (nothing to animate out).
  const showLeaving = !!transition?.animate;
  const renderEntries: { entry: KeptEntry; role: EntryRole }[] = [
    ...renderKept.map((entry) => ({ entry, role: (showLeaving && transition?.leavingId === entry.id ? 'leaving' : 'kept') as EntryRole })),
    ...(renderLeaving && showLeaving ? [{ entry: renderLeaving, role: 'leaving' as EntryRole }] : []),
    { entry: renderCurrent, role: 'current' as EntryRole },
  ].sort((a, b) => a.entry.id - b.entry.id);

  // Classes are decided here, in render, from refs that only a navigation
  // changes — so a re-render for any other reason produces the same string and
  // React leaves the DOM alone. That is what lets animationend edit classList
  // directly without React ever putting the animation classes back.
  const classFor = (e: KeptEntry, role: EntryRole): string => {
    const pad = e.pathname === '/chats' ? 'w-full px-0' : 'w-full px-4 md:px-8';
    // Every page is opaque (the app background). Without this the incoming
    // page is transparent during the slide, so the outgoing page shows
    // through it: the slide reads as a fade, and the route skeleton's blocks
    // look painted on the page underneath instead of sliding in with the
    // page. The colour matches the shell root exactly, so nothing changes
    // when there is no transition.
    const bg = 'bg-gray-50 dark:bg-background';
    if (role === 'current') {
      const enter = transition?.animate && transition.currentId === e.id ? ` ${ENTER_CLASS[transition.motion]}` : '';
      return `${pad} relative z-10 ${bg}${enter}`;
    }
    if (role === 'leaving' && transition) return `${pad} z-0 vendi-page-leaving ${bg} ${EXIT_CLASS[transition.motion]}`;
    return `${pad} relative z-0 vendi-page-hidden`;
  };
  /* eslint-enable react-hooks/refs */

  if (!showShell) return <>{children}</>;

  // Email verification gate: a signed-in session whose email is not
  // confirmed sees only the verify screen — no feed, no chats, no
  // buying — until the email is confirmed. Auth pages are exempt
  // (they render above via showShell), so /auth/callback can always
  // run its exchange and the gate clears when the fresh session
  // arrives through onAuthStateChange.
  if (user && !user.emailConfirmed) {
    return <EmailVerificationGate email={user.email} />;
  }

  return (
    <div className="fixed inset-0 w-full h-full bg-gray-50 dark:bg-background text-gray-900 dark:text-white flex flex-col font-sans antialiased overflow-hidden pt-safe">
      {/* No AppShell header any more. The app Header lives inside the feed
          page (like the transactions page's header), so it slides with the
          feed instead of vanishing the moment the user leaves the feed.
          Its callbacks reach the feed through AppHeaderContext (see below);
          the Sidebar stays here because it is a fixed overlay, not part of
          any page. */}
      <Sidebar isOpen={isSidebarOpen} onClose={() => setIsSidebarOpen(false)} user={user} />

      {/* Content clearance = nav height + bottom inset, so the last row never
          hides behind the bottom nav on 3-button phones (larger inset) while
          gesture-nav phones keep the tighter spacing. /chats is the one
          exception: its nav slides down while the room is open, so it
          needs only the bottom inset — the room fills the rest. */}
      {/* The feed page renders the app Header (in-page, like the transactions
          page's header). Its callbacks come from this provider. */}
      <AppHeaderContext.Provider value={headerValue}>
      <main
        id="main-scroll-container"
        className={`flex-1 w-full ${pathname === '/chats' ? 'overflow-hidden' : 'overflow-y-auto overflow-x-clip overscroll-y-contain'} relative`}
        style={{ paddingBottom: pathname === '/chats' ? 'calc(var(--sab))' : 'calc(6rem + var(--sab))' }}
      >
        {/* Bounce wrapper: the rubber-band transform applies here, around page
            content only. Fixed elements (bottom nav, modals, toasts) live
            outside it so a transform never breaks their positioning. */}
        <div ref={bounceRef}>
          {/* onAnimationEnd bubbles up from the page wrappers: it is how a
              transition ends (classes edited on the DOM, no state). */}
          {/* eslint-disable react-hooks/refs -- the two Maps are created once and
              only handed down; PageEntry reads/writes them in effects and
              ref callbacks, never during its render. */}
          <div className="max-w-[1600px] mx-auto w-full relative" onAnimationEnd={handleAnimationEnd}>
            <StackContext.Provider value={stackMode}>
              {renderEntries.map(({ entry: e, role }) => {
                const key = entryKey(e);
                return (
                  <IsCurrentPageContext.Provider key={key} value={role === 'current'}>
                  <PageEntry
                    key={key}
                    entryKey={key}
                    pathname={e.pathname}
                    className={classFor(e, role)}
                    top={role === 'leaving' && transition ? transition.leavingTop : undefined}
                    defer={!!transition?.defer && transition.currentId === e.id}
                    handlers={handlersRef.current}
                    wrappers={wrapperRefs.current}
                  >
                    {/* Current page: live router. Any other: the route it had. Same
                        wrapper either way, so a switch never remounts the page. */}
                    <FrozenRoute snapshot={role === 'current' ? liveRoute : e.route}>
                      {React.isValidElement(e.element)
                        ? React.cloneElement(e.element as React.ReactElement<{ pagePath?: string }>, { pagePath: e.pathname })
                        : e.element}
                    </FrozenRoute>
                  </PageEntry>
                  </IsCurrentPageContext.Provider>
                );
              })}
            </StackContext.Provider>
          </div>
          {/* eslint-enable react-hooks/refs */}
        </div>
      </main>
      </AppHeaderContext.Provider>

      <div className="absolute bottom-0 left-0 right-0 w-full z-50 pointer-events-none">
        <div className="pointer-events-auto">
          <BottomNav />
        </div>
      </div>

      {/* In-app banner for foreground pushes (tap deep-links). */}
      <PushBanner />

    </div>
  );
};
