"use client";
// src/features/wallet/WalletSheet.tsx
//
// Bottom sheet for the wallet pages (dashboard "More" sheet, withdraw
// reminder / payment / PIN sheets). Renders through createPortal to
// document.body with backdrop z-200 and panel z-210. The panel slides up
// on mount via a transform transition (same pattern as the buy sheet).
//
// Pass 2: the sheet now SLIDES DOWN when it closes (it used to vanish
// instantly) and it closes on SWIPE DOWN. Dragging the panel down follows
// the finger; releasing past ~25% of the panel height (or a fast downward
// flick) dismisses it with a slide-down animation, and a small drag snaps
// back. The close runs through requestClose: the slide plays first, then
// onClose fires so the parent unmounts the sheet. The hardware back button
// also closes the sheet (animated) — the sheet registers its own back
// handler, which runs before the page underneath because it mounts later.
// Pass an `onBack` when back should step back INSIDE the sheet first
// (e.g. the PIN sheet's email-code screen goes back to the keypad): return
// true when the press was handled inside the sheet, false to close it.
// The bottom safe area is honoured so the panel content never hides
// behind the Android 3-button navigation bar.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { registerBackHandler } from '@/shared/HardwareBackButton';
import { useIsCurrentPage } from '@/shared/Navigation/IsCurrentPageContext';

// `!` beats the app's global <button> styles (padding, height, background)
const FLAT_BTN = 'bg-transparent! border-0! shadow-none! p-0!';

const CLOSE_MS = 260;
const DRAG_DISMISS_PX = 90;

export function WalletSheet({
  title,
  onClose,
  children,
  footer,
  dismissible = true,
  onBack,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
  /** When false, backdrop tap, drag and hardware back do not close the sheet. */
  dismissible?: boolean;
  /** Back pressed while the sheet is open. Return true when the press was
   *  handled inside the sheet (e.g. stepped back a screen); return false
   *  (or omit) to close the sheet. */
  onBack?: () => boolean | void;
}) {
  const isCurrentPage = useIsCurrentPage();
  const [entered, setEntered] = useState(false);
  const [closing, setClosing] = useState(false);
  const [dragY, setDragY] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragStart = useRef<{ y: number; panelHeight: number } | null>(null);
  const dragYRef = useRef<number | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const dismissibleRef = useRef(dismissible);
  dismissibleRef.current = dismissible;

  useEffect(() => {
    const id = setTimeout(() => setEntered(true), 16);
    return () => {
      clearTimeout(id);
      if (closeTimer.current) clearTimeout(closeTimer.current);
    };
  }, []);

  // Slide down, then tell the parent to unmount. Guarded so a second
  // close (double tap, back pressed twice) cannot queue a second timer.
  const requestClose = useCallback(() => {
    if (!dismissibleRef.current) return;
    setClosing((wasClosing) => {
      if (wasClosing) return wasClosing;
      closeTimer.current = setTimeout(() => {
        onCloseRef.current();
      }, CLOSE_MS);
      return true;
    });
  }, []);

  // Hardware back: step back inside the sheet when the parent says so,
  // otherwise slide the sheet down. This handler is registered after the
  // page's, so it runs first and consumes the press. It returns true even
  // while closing (or while not dismissible), so a second press during the
  // slide cannot fall through to the page and unmount the sheet
  // mid-animation.
  useEffect(() => {
    if (!isCurrentPage) return;
    return registerBackHandler(() => {
      if (onBackRef.current) {
        const handled = onBackRef.current();
        if (handled === true) return true;
      }
      requestClose();
      return true;
    });
  }, [isCurrentPage, requestClose]);

  // --- drag to close (pointer events, works for touch and mouse) ---
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dismissible || closing) return;
    // Only start a drag from a non-interactive part of the panel: a drag
    // that begins on a button, input or link is a tap on that control,
    // not a sheet drag. The handle bar and the panel padding are the
    // natural drag zones.
    const target = e.target as HTMLElement;
    if (target.closest('button, a, input, textarea, select, [data-no-drag]')) return;
    const panel = panelRef.current;
    if (!panel) return;
    dragStart.current = { y: e.clientY, panelHeight: panel.getBoundingClientRect().height };
    dragYRef.current = 0;
    setDragging(true);
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStart.current) return;
    // Only follow downward drags; an upward drag stays at 0.
    const next = Math.max(0, e.clientY - dragStart.current.y);
    dragYRef.current = next;
    setDragY(next);
  };

  const onPointerUp = () => {
    if (!dragStart.current) return;
    const dy = dragYRef.current ?? 0;
    const height = dragStart.current.panelHeight;
    dragStart.current = null;
    setDragging(false);
    if (dy > Math.max(DRAG_DISMISS_PX, height * 0.25)) {
      // Dragged far enough (or flicked): slide the rest of the way down.
      setDragY(height);
      requestClose();
    } else {
      // Small drag: snap back to place.
      setDragY(null);
    }
  };

  const onPointerCancel = () => {
    dragStart.current = null;
    setDragging(false);
    setDragY(null);
  };

  if (typeof document === 'undefined') return null;

  const translateY = closing
    ? 'translateY(105%)'
    : dragY !== null
      ? `translateY(${dragY}px)`
      : entered
        ? 'translateY(0)'
        : 'translateY(100%)';

  return createPortal(
    <div className="fixed inset-0 z-[200]" role="dialog" aria-modal="true" aria-label={title}>
      <button
        type="button"
        aria-label="Close"
        onClick={() => requestClose()}
        className="absolute inset-0 h-full! w-full! cursor-default bg-black/50! p-0! shadow-none! border-0! transition-opacity duration-300"
        style={{ opacity: closing ? 0 : 1 }}
      />
      <div
        ref={panelRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        className="absolute inset-x-0 bottom-0 max-h-[92dvh] overflow-y-auto rounded-t-3xl bg-white text-gray-900 shadow-2xl dark:bg-gray-900 dark:text-white"
        style={{
          zIndex: 210,
          transform: translateY,
          transition: dragging
            ? 'none'
            : `transform ${closing ? CLOSE_MS : 300}ms cubic-bezier(0.32, 0.72, 0.35, 1)`,
          touchAction: 'pan-y',
          // Bottom safe area: the panel content never hides behind the
          // Android 3-button navigation bar.
          paddingBottom: 'max(var(--sab, env(safe-area-inset-bottom, 0px)), 20px)',
        }}
      >
        <div className="mx-auto mt-3 h-1.5 w-10 rounded-full bg-gray-300 dark:bg-gray-700" />
        <div className="flex items-center justify-between px-5 pb-2 pt-4">
          <h3 className="text-lg font-black">{title}</h3>
          <button
            type="button"
            aria-label="Close"
            onClick={() => requestClose()}
            className={`${FLAT_BTN} flex h-10 min-h-10 w-10 items-center justify-center rounded-full! text-xl font-bold text-gray-500`}
          >
            ×
          </button>
        </div>
        <div className="px-5 pb-2">{children}</div>
        {footer ? <div className="px-5 pb-2 pt-3">{footer}</div> : null}
      </div>
    </div>,
    document.body
  );
}

export default WalletSheet;
