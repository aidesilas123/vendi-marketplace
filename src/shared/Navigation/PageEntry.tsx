"use client";
// src/shared/Navigation/PageEntry.tsx

import React, { startTransition, useEffect, useState } from 'react';
import { PageSWRScope } from './PageSWRScope';
import { RouteSkeleton } from '@/shared/Skeleton/RouteSkeleton';

/**
 * One page in AppShell's stack: the wrapper div plus the two bits of state that
 * must live next to the page and NOT in AppShell.
 *
 * Why a component of its own. The old shell settled every transition with a
 * 300ms setTimeout + setStackTick, which re-rendered AppShell and, through it,
 * the whole current page right as the animation class came off. Everything that
 * still needs React in a transition lives here instead, as LOCAL state of one
 * entry: when it changes, only this entry's own render runs. AppShell and the
 * other pages never see it (their element props are the same objects, so React
 * bails out of them).
 *
 *  - released (deferred mount). A freshly navigated page is not mounted in the
 *    navigation commit. The commit carries a plain-div skeleton, so the slide
 *    starts on the very next frame and runs against a nearly empty tree; the
 *    real page mounts (in a transition, so React can yield) once the animation
 *    has ended. AppShell calls release() from `animationend`, after a floor that
 *    keeps it outside the first 350ms; the timer below is the fallback if that
 *    event never arrives. A page that is already mounted (kept pages, first
 *    paint, reduced motion) starts released and never shows a skeleton.
 *
 *  - dropped (deferred unmount). A page the user went BACK from is not kept, so
 *    it must go. It stays mounted, invisible and inert, until its exit animation
 *    is over and the incoming page has settled, then AppShell calls drop() when
 *    the browser is idle. Unmounting a heavy page (the feed) is real work; doing
 *    it in the navigation commit was part of the freeze.
 *    One consequence: that page's effect cleanups now run ~400ms after the
 *    navigation instead of inside it, so for those ~400ms a freshly mounted page
 *    and the page being dropped are both mounted. Nothing in the app shares a
 *    singleton between two page instances (useWallet's channel is only used by
 *    one dashboard), but keep this in mind if a page ever starts to.
 *
 * The page's SWR hooks are wrapped in PageSWRScope so a hidden page stays quiet
 * on focus / reconnect without any config change (see PageSWRScope.tsx).
 */

export type EntryHandlers = { release: () => void; drop: () => void };

// Mount the real page even if `animationend` never reached AppShell (animations
// disabled by the OS, a backgrounded WebView). Well after any animation is over.
const RELEASE_FALLBACK_MS = 900;

export function PageEntry({
  entryKey,
  pathname,
  className,
  top,
  defer,
  handlers,
  wrappers,
  children,
}: {
  entryKey: string;
  pathname: string;
  className: string;
  /** Inline `top` for a page that is leaving (see AppShell), undefined otherwise. */
  top: string | undefined;
  /** Show the route skeleton first and mount `children` on release(). */
  defer: boolean;
  handlers: Map<string, EntryHandlers>;
  wrappers: Map<string, HTMLElement>;
  children: React.ReactNode;
}) {
  const [released, setReleased] = useState(!defer);
  const [dropped, setDropped] = useState(false);

  useEffect(() => {
    handlers.set(entryKey, {
      release: () => startTransition(() => setReleased(true)),
      drop: () => startTransition(() => setDropped(true)),
    });
    return () => {
      handlers.delete(entryKey);
    };
  }, [entryKey, handlers]);

  useEffect(() => {
    if (released) return;
    const id = setTimeout(() => setReleased(true), RELEASE_FALLBACK_MS);
    return () => clearTimeout(id);
  }, [released]);

  if (dropped) return null;

  return (
    <div
      ref={(el) => {
        if (el) wrappers.set(entryKey, el);
        else wrappers.delete(entryKey);
      }}
      data-page-path={pathname}
      data-page-key={entryKey}
      className={className}
      style={top === undefined ? undefined : { top }}
    >
      {released ? (
        <PageSWRScope scopeKey={entryKey}>{children}</PageSWRScope>
      ) : (
        <RouteSkeleton path={pathname} />
      )}
    </div>
  );
}
