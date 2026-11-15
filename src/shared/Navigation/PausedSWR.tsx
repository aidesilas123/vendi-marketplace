"use client";
// src/shared/Navigation/PausedSWR.tsx

import { useMemo, type ReactNode } from 'react';
import { SWRConfig } from 'swr';

/**
 * Pauses SWR revalidation for a kept (hidden) page.
 *
 * AppShell keeps the previous page mounted at depth 1 (display:none) so
 * going back reveals it already painted. But a mounted page's SWR hooks
 * keep revalidating — and the global config has revalidateOnReconnect:
 * true, so every hotspot drop/reconnect revalidates every mounted page
 * at once. The 2026-11-15 DevTools trace caught that burst pattern:
 * 41% main-thread busy over a minute of scrolling, 40 long tasks, and
 * 50-120ms blocks landing mid-fling (a 120Hz fling needs a frame every
 * 8ms). Pausing the hidden page removes its share of the churn.
 *
 * Only revalidation is paused — no fetch happens for a hidden page.
 * Cache updates (mutate) still land, so when the page becomes current
 * again it already holds the newest data; pull-to-refresh and the pages'
 * own explicit refreshes work exactly as before.
 *
 * The shell's own hooks (unread badge, presence, delivery sweep) live
 * outside the entries and are unaffected. Realtime channels stay
 * subscribed on purpose: unsubscribing a hidden chat room could miss
 * messages, and with revalidation paused a realtime-triggered update
 * costs a cache write, not a fetch.
 */
export function PausedSWR({ active, children }: { active: boolean; children: ReactNode }) {
  const value = useMemo(() => ({ isPaused: () => !active }), [active]);
  return <SWRConfig value={value}>{children}</SWRConfig>;
}
