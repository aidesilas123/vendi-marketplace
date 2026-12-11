"use client";
// src/features/wallet/FullScreenPage.tsx

// src/features/wallet/FullScreenPage.tsx
//
// Full-screen page that slides in from the right (same position as the old "All Transactions"
// overlay: pinned to the screen, header straight under the status bar, no border or shadow).
// The body is a <PullToRefresh> so every page gets the rubber-band scroll for free.
//
// `children` / `footer` can be a function that receives `close()` so inner buttons
// (Done, Cancel…) can play the slide-out animation before unmounting.
//
// Pass 2: the page now registers its OWN hardware-back handler, so system
// back plays the same slide-out as the on-screen back arrow (it used to
// unmount instantly, because the dashboard's handler set the view to
// 'none' directly). The handler calls the same onBack logic as the arrow
// (so a withdraw page steps back a step, a settings page returns to the
// list), and returns true so the dashboard's handler never runs under it.
// The header is pushed down 8px below the safe area so the wallet pages
// sit at the same level as the transactions and notifications pages.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useIsCurrentPage } from '@/shared/Navigation/IsCurrentPageContext';
import IonIcon from '@/shared/Icon/Icon';
import { arrowBackOutline } from 'ionicons/icons';
import { PullToRefresh } from '@/shared/PullToRefresh/PullToRefresh';
import { registerBackHandler } from '@/shared/HardwareBackButton';

type Renderable = React.ReactNode | ((close: () => void) => React.ReactNode);

type Props = {
  title: string;
  /** Called after the slide-out animation finishes. Unmount the page here. */
  onClosed: () => void;
  /** Override the back arrow (e.g. go back a step). Receives close() for the default behaviour. */
  onBack?: (close: () => void) => void;
  children: Renderable;
  footer?: Renderable;
  /** Enables pull-to-refresh inside the page. Rubber band works either way. */
  onRefresh?: () => Promise<unknown> | unknown;
  zIndex?: number;
};

const ICON_BTN =
  'flex h-10 w-10 items-center justify-center rounded-full bg-transparent! border-0! shadow-none! p-0! text-gray-900 dark:text-white';

export function FullScreenPage({
  title,
  onClosed,
  onBack,
  children,
  footer,
  onRefresh,
  zIndex = 100,
}: Props) {
  const isCurrentPage = useIsCurrentPage();
  const [entered, setEntered] = useState(false);
  const [mounted, setMounted] = useState(false);
  const closingRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    setMounted(true);
    const id = setTimeout(() => setEntered(true), 16);
    return () => {
      clearTimeout(id);
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const close = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setEntered(false);
    timerRef.current = setTimeout(onClosed, 280);
  }, [onClosed]);

  // The back action, always current: the on-screen arrow and the hardware
  // back button must do the same thing (step back, or slide out). Stored
  // in a ref so the hardware handler — registered once — never calls a
  // stale onBack that captured an old step.
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const closeRef = useRef(close);
  closeRef.current = close;

  // Hardware back = on-screen back. Registered after the dashboard's
  // handler, so this runs first and consumes the press; the dashboard's
  // closeView (which unmounts instantly, no slide) never runs under it.
  // Always returns true while mounted, so a second press during the
  // 280ms slide-out cannot fall through and unmount the page mid-slide.
  useEffect(() => {
    if (!isCurrentPage) return;
    return registerBackHandler(() => {
      const back = onBackRef.current;
      if (back) back(closeRef.current);
      else closeRef.current();
      return true;
    });
  }, [isCurrentPage]);

  const render = (node: Renderable) => (typeof node === 'function' ? node(close) : node);

  // Portaled to document.body so it escapes the page-transition transform:
  // a transformed ancestor traps in-page `fixed` and lets the bottom nav,
  // which lives outside that transform, show through underneath the page.
  // (Same rule as the bottom sheets: portal it, or the nav wins.)
  if (!mounted || typeof document === 'undefined' || !isCurrentPage) return null;
  return createPortal(
    <div
      className={`fixed inset-0 flex flex-col bg-gray-50 text-gray-900 transition-transform duration-300 ease-out dark:bg-background dark:text-white ${
        entered ? 'translate-x-0' : 'translate-x-full'
      }`}
      style={{ zIndex }}
    >
      {/* Header: no border, no shadow, safe-area clearance for the status bar.
          This page is `fixed inset-0` (viewport-relative), so the AppShell's
          padding does NOT apply here — the header needs its own top clearance.
          Pushed 8px below the safe area so the wallet pages sit at the same
          level as the transactions and notifications pages (which centre
          their header content in a taller row). */}
      <div className="flex shrink-0 items-center gap-1 px-4 pb-4 pt-[max(calc(var(--sat)+8px),24px)]">
        <button
          type="button"
          aria-label="Back"
          onClick={() => (onBack ? onBack(close) : close())}
          className={`${ICON_BTN} -ml-2`}
        >
          <IonIcon icon={arrowBackOutline} className="text-2xl" />
        </button>
        <h2 className="text-xl font-black">{title}</h2>
      </div>

      <PullToRefresh onRefresh={onRefresh} className="min-h-0 flex-1">
        {render(children)}
      </PullToRefresh>

      {footer ? <div className="shrink-0">{render(footer)}</div> : null}
    </div>,
    document.body
  );
}

export default FullScreenPage;
