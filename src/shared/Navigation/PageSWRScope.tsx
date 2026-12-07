"use client";
// src/shared/Navigation/PageSWRScope.tsx

import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react';
import { SWRConfig, mutate as globalMutate, unstable_serialize } from 'swr';
import type { Middleware } from 'swr';

/**
 * Replaces PausedSWR. Two jobs, both done WITHOUT React state so a navigation
 * never re-renders a page's SWR hooks:
 *
 *  1. Keep a hidden (kept or leaving) page's SWR hooks quiet.
 *  2. Revalidate only the CURRENT page (plus the shell's own hooks) when the
 *     network comes back, now that the app-wide reconnect default is off.
 *
 * Background. AppShell keeps the previous page mounted at depth 1 so going back
 * reveals it already painted. A mounted page's SWR hooks keep reacting to the
 * window's focus / online events, so a reconnect used to revalidate every
 * mounted page at once (the 2026-11-15 trace: 40 long tasks, 50-120ms blocks
 * landing mid-fling). PausedSWR fixed that by swapping its SWRConfig value
 * between `{}` and `{revalidateOnFocus:false, revalidateOnReconnect:false}`
 * on every navigation. That flip happened in the navigation commit and
 * re-rendered every SWR hook of the outgoing page, right when the transition
 * needs the main thread most. It was also only a default: any hook that set
 * revalidateOnReconnect:true itself (product, buy, transactions, seller, ...)
 * overrode it, so those pages still revalidated while hidden.
 *
 * 1. Hidden pages. SWR decides whether a focus / reconnect event may revalidate
 * a hook by asking `config.isVisible()` at event time; it revalidates only when
 * that returns true. Each page gets ONE SWRConfig whose value is created once
 * (useMemo keyed by the page's stable scopeKey) and whose isVisible() reads a
 * module-level Set. AppShell adds/removes the page's key in that Set during its
 * navigation computation. Because the config object and the function never
 * change identity, React has nothing to re-render and SWR reads the live answer
 * when the event arrives.
 *  - Each hook's own options are untouched: hooks that opt out of reconnect
 *    revalidation (the feed, useInstitutions, sponsorships) still opt out;
 *    hooks that opt in still opt in. The only change is that a HIDDEN page
 *    never answers "visible", which now also covers the hooks that set
 *    revalidateOnReconnect:true themselves.
 *  - A page is visible unless it was explicitly marked hidden, so a hook that
 *    mounts at any moment behaves normally. SWR only consults isVisible() for
 *    focus / reconnect events and the error-retry check, never for the first
 *    fetch, so a page can never be stranded without its data (the trap the old
 *    PausedSWR notes describe).
 *  - Never blocks a first fetch, a manual mutate(), or a realtime-triggered
 *    mutate. A hidden page shows its cached data when revealed, as before.
 *
 * 2. Reconnect. providers.tsx now sets revalidateOnReconnect:false, so SWR no
 * longer wakes every mounted hook on 'online'. A small middleware (recordPageKeys,
 * installed in providers.tsx) notes each hook's key under the scope it renders
 * in: a page's scope, or 'shell' for hooks outside any page (unread badge,
 * bottom nav, sidebar). On the window's 'online' event, revalidateCurrentPage()
 * revalidates exactly the keys of the shell and the current page.
 *  - Hooks that set revalidateOnReconnect:true themselves are NOT recorded: SWR
 *    already revalidates them natively (and isVisible() above keeps that to the
 *    current page), so recording them would fetch twice.
 *  - Infinite lists ($inf$ keys, i.e. the feed) are skipped by mutate()'s own
 *    key filter; they refresh through pull-to-refresh / 'refresh-feed' as before.
 *  - Scope keys are dropped when their page unmounts, so the registry cannot
 *    grow over a long session.
 */

const SHELL_SCOPE = 'shell';

// Which scope the hooks below the nearest page entry belong to.
const ScopeContext = createContext<string>(SHELL_SCOPE);

const hiddenScopes = new Set<string>();
const scopeKeys = new Map<string, Set<string>>();
let activeScope: string | null = null;

/** Mark a page hidden/visible. Plain module state: no React update, no re-render. */
export function setPageHidden(scopeKey: string, hidden: boolean): void {
  if (hidden) hiddenScopes.add(scopeKey);
  else hiddenScopes.delete(scopeKey);
}

/** Tell the registry which page is current (AppShell, during navigation). */
export function setActivePage(scopeKey: string): void {
  activeScope = scopeKey;
}

/** SWR middleware: remember each hook's key under the scope it renders in. */
export const recordPageKeys: Middleware = (useSWRNext) => (key, fetcher, config) => {
  const scope = useContext(ScopeContext);
  // Hooks that opt in to reconnect revalidation are handled by SWR itself.
  if (config.revalidateOnReconnect !== true) {
    try {
      const serialized = unstable_serialize(key);
      if (serialized) {
        let keys = scopeKeys.get(scope);
        if (!keys) {
          keys = new Set();
          scopeKeys.set(scope, keys);
        }
        keys.add(serialized);
      }
    } catch { /* an unserialisable key is simply not tracked */ }
  }
  return useSWRNext(key, fetcher, config);
};

/** Revalidate the shell's hooks and the current page's hooks (never hidden pages). */
export function revalidateCurrentPage(): void {
  const wanted = new Set<string>(scopeKeys.get(SHELL_SCOPE));
  if (activeScope) scopeKeys.get(activeScope)?.forEach((k) => wanted.add(k));
  if (wanted.size === 0) return;
  void globalMutate((k: unknown) => {
    try {
      return wanted.has(unstable_serialize(k as never));
    } catch {
      return false;
    }
  });
}

// SWR's own default: a document in a hidden tab is not visible; anything else is.
function documentIsVisible(): boolean {
  if (typeof document === 'undefined') return true;
  const state = document.visibilityState;
  return state === undefined ? true : state !== 'hidden';
}

export function PageSWRScope({ scopeKey, children }: { scopeKey: string; children: ReactNode }) {
  // Created once per page (scopeKey never changes for a mounted entry), so the
  // value handed to SWRConfig is referentially stable for the page's lifetime.
  const value = useMemo(
    () => ({ isVisible: () => !hiddenScopes.has(scopeKey) && documentIsVisible() }),
    [scopeKey]
  );

  // Forget the page when it is dropped so neither registry can grow.
  useEffect(() => () => {
    hiddenScopes.delete(scopeKey);
    scopeKeys.delete(scopeKey);
    if (activeScope === scopeKey) activeScope = null;
  }, [scopeKey]);

  return (
    <ScopeContext.Provider value={scopeKey}>
      <SWRConfig value={value}>{children}</SWRConfig>
    </ScopeContext.Provider>
  );
}
