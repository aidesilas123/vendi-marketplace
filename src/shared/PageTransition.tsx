// src/shared/PageTransition.tsx
"use client";

import React, { useContext, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { usePathname } from "next/navigation";
import { isBackNavigation } from "@/shared/hooks/useScrollRestore";
import { StackContext } from "@/shared/Navigation/StackOverlay";

// Same server-safe pattern as the rest of the app: useLayoutEffect warns on the server.
const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

// Fallback if `animationend` never arrives (animations disabled by the OS, a
// backgrounded WebView). Well after the 320ms enter animation; DOM only.
const SAFETY_MS = 700;

export const PageTransition = ({
  children,
  // The route this entry belongs to, set by AppShell. The transition div is keyed
  // by it (NOT by the global pathname): a kept page's key must stay stable
  // across navigations, or React would remount it the moment it becomes kept
  // and the whole keep-alive would be pointless. Outside AppShell this is
  // undefined and the div falls back to key={pathname}, exactly as before.
  pagePath,
}: {
  children: React.ReactNode;
  pagePath?: string;
}) => {
  const pathname = usePathname();
  const stackMode = useContext(StackContext);

  // Back direction is decided once per pathname: isBackNavigation() reads a
  // 2.5s popstate window, so calling it on every render could flip the
  // direction (and skip scroll-to-top) for a forward tap made shortly
  // after a back navigation. It also requires the popped-to path to match
  // this pathname, so a quick forward push after a back is not misread.
  const isBack = useMemo(() => isBackNavigation(pathname), [pathname]);

  const shouldReduceMotion = useMemo(
    () =>
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    []
  );

  // Shell navigations (feed, product, buy, chats, tab switches, back, two-step
  // back...) are animated by AppShell on the page's wrapper, with the one shared
  // motion in globals.css (vendi-page-*). Nothing in this component animates
  // them: this div stays plain, so a page can never animate twice.
  //
  // This component only animates the navigations the stack can't reach: the
  // auth pages (login <-> signup <-> forgot-password...), which AppShell
  // returns bare (stack-none). It plays the SAME enter motion as the shell:
  // 320ms, cubic-bezier(0.22, 1, 0.36, 1), forward from the right and back from
  // the left, on a pathname change that is not the first mount. First mount
  // never animates (the app must not animate its first paint), and
  // same-pathname changes (query params, e.g. switching chat rooms) don't
  // animate either: that is a content change, not a page navigation.
  //
  // No state and no timer-driven re-render: the class goes on straight after
  // the layout commit (before paint, so there is no unanimated first frame),
  // and comes off from `animationend`, with a DOM-only timer as the fallback.
  // The enter keyframes end on `transform: none` and have no fill-mode, so
  // nothing lingers on the element once they finish.
  const divRef = useRef<HTMLDivElement>(null);
  const prevPathRef = useRef<string | null>(null);
  useIsoLayoutEffect(() => {
    const prev = prevPathRef.current;
    prevPathRef.current = pathname;
    if (prev === null || prev === pathname) return;
    if (stackMode !== "stack-none" || shouldReduceMotion) return;
    const el = divRef.current;
    if (!el) return;
    const cls = isBack ? "vendi-page-enter-back" : "vendi-page-enter-forward";
    el.classList.add(cls);
    const done = () => {
      el.classList.remove(cls);
      el.removeEventListener("animationend", onEnd);
      window.clearTimeout(timer);
    };
    const onEnd = (ev: AnimationEvent) => {
      if (ev.target === el) done();
    };
    el.addEventListener("animationend", onEnd);
    const timer = window.setTimeout(done, SAFETY_MS);
    return done;
  }, [pathname]);

  // Scroll to top whenever a NEW page arrives. Back navigations skip this:
  // scroll restore owns the position there.
  // Stack-managed navigations skip it entirely: AppShell owns scroll there
  // (it zeroes on forward, restores the saved position on back reveal), and
  // this effect running from a kept instance would fight it.
  useLayoutEffect(() => {
    if (stackMode !== "stack-none") return;
    if (isBack) return;
    const main = document.getElementById("main-scroll-container");
    if (main) {
      // Direct assignment, not scrollTo: the scroller no longer has
      // scroll-smooth, so there is no smooth-scroll behaviour to override,
      // and the body/document writes were dead (html/body are overflow: clip).
      main.scrollTop = 0;
      main.scrollLeft = 0;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  if (shouldReduceMotion) {
    return <>{children}</>;
  }

  return (
    <div ref={divRef} key={pagePath ?? pathname} className="w-full min-h-full">
      {children}
    </div>
  );
};

export default PageTransition;
