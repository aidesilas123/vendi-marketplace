"use client";
// src/shared/Navigation/PausedSWR.tsx

import { useMemo, type ReactNode } from 'react';
import { SWRConfig } from 'swr';

/**
 * Quiets SWR for a kept (hidden) page.
 *
 * AppShell keeps the previous page mounted at depth 1 (display:none) so
 * going back reveals it already painted. But a mounted page's SWR hooks
 * keep revalidating — and the global config has revalidateOnReconnect:
 * true, so every hotspot drop/reconnect revalidates every mounted page
 * at once. The 2026-11-15 DevTools trace caught that burst pattern:
 * 41% main-thread busy over a minute of scrolling, 40 long tasks, and
 * 50-120ms blocks landing mid-fling (a 120Hz fling needs a frame every
 * 8ms). Suppressing focus/reconnect revalidation on hidden pages
 * removes their share of the churn.
 *
 * Why NOT isPaused (the 2026-11-15 first version): isPaused() also
 * blocks the FIRST fetch, and SWR's mount effect only re-runs when the
 * key changes — so a page that mounted while hidden never fetched,
 * even after becoming current again. That stranded /messages and
 * /chats on a slow load (the room's history also waits on partyOk, so
 * its first fetch had no other starter). Suppressing only
 * revalidateOnFocus / revalidateOnReconnect kills the reconnect burst
 * and can never block a first fetch: a hidden page that mounts still
 * fetches immediately, and a kept page restored later shows its cached
 * data, exactly like before this wrapper. Realtime-triggered refreshes
 * (an inbox mutate on a new message) still land — that is one fetch
 * per message, the behaviour the inbox preview relies on, not a burst.
 *
 * The shell's own hooks (unread badge, presence, delivery sweep) live
 * outside the entries and are unaffected. Realtime channels stay
 * subscribed on purpose: unsubscribing a hidden chat room could miss
 * messages, and a realtime-triggered update costs a cache write, not
 * a fetch, when no revalidation is due.
 */
export function PausedSWR({ active, children }: { active: boolean; children: ReactNode }) {
  const value = useMemo(
    () =>
      active
        ? {}
        : { revalidateOnFocus: false, revalidateOnReconnect: false },
    [active]
  );
  return <SWRConfig value={value}>{children}</SWRConfig>;
}
