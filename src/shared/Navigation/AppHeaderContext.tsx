// src/shared/Navigation/AppHeaderContext.tsx
"use client";

import { createContext, useContext } from 'react';

/**
 * The callbacks and data the app Header needs, owned by AppShell.
 *
 * Why a context. The Header used to live in AppShell (first as an in-flow
 * flex sibling, then as an overlay), so AppShell could hand it its callbacks
 * directly as props. The Header now lives INSIDE the feed page (like the
 * transactions page's header), so it slides with the feed instead of
 * vanishing the moment the user leaves the feed. The feed page cannot call
 * AppShell's setState, so AppShell provides the Header's inputs through
 * this context instead. The Sidebar stays in AppShell (it is a fixed
 * overlay, not part of any page); only the trigger to open it travels
 * through the context. The value is memoised in AppShell, so it only
 * changes when the user or the unread count changes.
 */
export type AppHeaderValue = {
  user: { name: string; avatarUrl?: string } | null;
  unreadNotifications: number;
  onOpenSidebar: () => void;
  onOpenNotifications: () => void;
  onRefreshData: () => Promise<void>;
};

export const AppHeaderContext = createContext<AppHeaderValue | null>(null);

export function useAppHeader(): AppHeaderValue | null {
  return useContext(AppHeaderContext);
}
