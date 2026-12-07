// src/shared/Navigation/StackOverlay.tsx
"use client";

import { createContext } from 'react';

/**
 * Wallet-style page stack — the transition layer.
 *
 * The wallet dashboard feels smooth because its subpages sit over an intact,
 * already-painted dashboard: nothing remounts on the way back. This module
 * gives App Router pages the same treatment, capped at depth 1 (only the
 * immediately previous page is kept). All motion comes from one shared
 * definition in globals.css (vendi-page-*): enter 320ms, exit 200ms, tab
 * crossfade 150ms, all on cubic-bezier(0.22, 1, 0.36, 1).
 *
 *  - Forward: the new page mounts in main and slides/fades in from the right
 *    (vendi-page-enter-forward) while the previous page, still visible,
 *    slides/fades out to the left (vendi-page-exit-forward). The previous page
 *    is then kept hidden (display:none) for the way back.
 *  - Back to a kept page: the kept page is unhidden (already painted, state
 *    intact) and enters from the left (vendi-page-enter-back) while the page
 *    being left exits to the right. The page being left is dropped afterwards.
 *  - Back to a page that isn't kept (two-step back, back to feed after a longer
 *    chain): fresh mount, same back motion, so every back nav moves alike.
 *  - Forward tap to a kept tab: crossfade (vendi-page-fade-in / -fade-out,
 *    150ms), scroll restored. Never an instant cut.
 *  - Anything else (first mount, leaving the shell): PageTransition's own
 *    div, which plays the same enter motion for navigations the stack can't
 *    reach (auth pages) and nothing on the very first paint.
 *
 * Settling: no timer and no React state. AppShell ends every transition from
 * the browser's own `animationend` (plus one DOM-only safety timer that fires
 * after the animations are long over) by editing classes directly on the
 * wrapper elements. A page re-render is never part of a transition.
 *
 * Stacking, all below the bottom nav (z-50) so the nav never blinks:
 *  - current page: relative, z-10, in the flow (sizes main's scroll height).
 *  - leaving page: absolute, z-0, pointer-events none, under the incoming page.
 *  - kept pages: display:none.
 */

export type StackMode = 'stack-none' | 'stack-enter' | 'stack-reveal' | 'stack-back';

export const StackContext = createContext<StackMode>('stack-none');

/** Find the element that actually scrolls a page: the outermost scrollable
 *  descendant of the page wrapper (e.g. the feed's pull-to-refresh scroller,
 *  the transactions page's own scroller), or `fallback` (main) when the page
 *  scrolls in main.
 *
 *  This reads layout (scrollHeight, getComputedStyle) for up to 400 nodes, so
 *  it must NEVER run during render or inside a navigation window: call it only
 *  from event handlers or effects that run outside a transition. AppShell no
 *  longer uses it for navigation (it tracks each page's scroll position from a
 *  passive scroll listener instead); it is kept for callers that need to find a
 *  page's scroller on demand. */
export function findPageScroller(wrapper: HTMLElement | null, fallback: HTMLElement | null): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  if (wrapper) {
    const queue: Element[] = [...wrapper.children];
    let visited = 0;
    while (queue.length > 0 && visited < 400) {
      const el = queue.shift()!;
      visited += 1;
      if (el instanceof HTMLElement) {
        // scrollHeight first (cheap read); computed style only for candidates.
        if (el.scrollHeight > el.clientHeight + 1) {
          const oy = getComputedStyle(el).overflowY;
          if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') return el;
        }
        queue.push(...el.children);
      }
    }
  }
  return fallback;
}
