// src/shared/Skeleton/RouteSkeleton.tsx
import React from 'react';
import { Skeleton } from './Skeleton';

/**
 * Route-level placeholders shown by AppShell (PageEntry) while a freshly
 * navigated page's slide animation plays. The real page mounts right after the
 * animation ends, so the animation runs against a handful of plain divs instead
 * of a full page render, and the content that follows replaces something of
 * the same size rather than popping into an empty screen.
 *
 * Rules every layout here follows:
 *  - Plain divs only: no images, no data, no hooks, no effects. Mounting one
 *    costs well under a millisecond.
 *  - Roughly the height of the real page (the min-h on each root), so the
 *    scroll range does not collapse and then jump when the page mounts, and a
 *    restored scroll position is not clamped to nothing.
 *  - Same horizontal rhythm as the real layout (the entry wrapper already
 *    supplies the page padding), same grid as the feed, same card proportions.
 *  - Routes without a dedicated layout get a generic title + rows placeholder.
 *  - Pulse comes from the existing Skeleton component (animate-pulse). Under
 *    prefers-reduced-motion AppShell does not show these at all (it mounts the
 *    page immediately), so no animation runs for those users.
 */

const FEED_CARDS = 6;
const ROWS = 6;

const Row = ({ avatar = true }: { avatar?: boolean }) => (
  <div className="flex items-center gap-3 py-3">
    {avatar && <Skeleton className="h-12 w-12 flex-shrink-0 rounded-full" />}
    <div className="flex-1 space-y-2">
      <Skeleton className="h-3.5 w-2/5 rounded" />
      <Skeleton className="h-3 w-3/4 rounded" />
    </div>
    <Skeleton className="h-3 w-10 rounded" />
  </div>
);

const Feed = () => (
  <div className="min-h-[calc(100dvh-8rem)] pt-3">
    {/* search / chips row */}
    <Skeleton className="mb-4 h-11 w-full rounded-2xl" />
    <div className="mb-4 flex gap-2 overflow-hidden">
      {[0, 1, 2, 3, 4].map((i) => (
        <Skeleton key={i} className="h-8 w-20 flex-shrink-0 rounded-full" />
      ))}
    </div>
    {/* same grid as the feed */}
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 md:grid-cols-4 md:gap-5 lg:grid-cols-5 lg:gap-6 xl:grid-cols-6">
      {Array.from({ length: FEED_CARDS }, (_, i) => (
        <div key={i} className="space-y-2">
          <Skeleton className="aspect-square w-full rounded-2xl" />
          <Skeleton className="h-3.5 w-4/5 rounded" />
          <Skeleton className="h-3.5 w-1/2 rounded" />
        </div>
      ))}
    </div>
  </div>
);

const Product = () => (
  <div className="min-h-[calc(100dvh-8rem)] pt-3">
    <Skeleton className="aspect-[4/3] w-full rounded-2xl" />
    <div className="mt-4 space-y-3">
      <Skeleton className="h-6 w-3/4 rounded" />
      <Skeleton className="h-7 w-1/3 rounded" />
      <Skeleton className="h-3.5 w-full rounded" />
      <Skeleton className="h-3.5 w-11/12 rounded" />
      <Skeleton className="h-3.5 w-2/3 rounded" />
    </div>
    <div className="mt-6 flex items-center gap-3">
      <Skeleton className="h-12 w-12 rounded-full" />
      <div className="flex-1 space-y-2">
        <Skeleton className="h-3.5 w-1/3 rounded" />
        <Skeleton className="h-3 w-1/2 rounded" />
      </div>
    </div>
  </div>
);

const Buy = () => (
  <div className="min-h-[calc(100dvh-8rem)] pt-3">
    <div className="flex gap-3">
      <Skeleton className="h-20 w-20 flex-shrink-0 rounded-xl" />
      <div className="flex-1 space-y-2">
        <Skeleton className="h-4 w-3/4 rounded" />
        <Skeleton className="h-4 w-1/3 rounded" />
      </div>
    </div>
    <div className="mt-6 space-y-3">
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="flex justify-between">
          <Skeleton className="h-3.5 w-1/3 rounded" />
          <Skeleton className="h-3.5 w-1/5 rounded" />
        </div>
      ))}
    </div>
    <Skeleton className="mt-6 h-24 w-full rounded-2xl" />
  </div>
);

const Wallet = () => (
  <div className="min-h-[calc(100dvh-8rem)] pt-3">
    <Skeleton className="h-40 w-full rounded-3xl" />
    <div className="mt-4 grid grid-cols-3 gap-3">
      {[0, 1, 2].map((i) => (
        <Skeleton key={i} className="h-16 rounded-2xl" />
      ))}
    </div>
    <Skeleton className="mb-1 mt-6 h-4 w-1/4 rounded" />
    {Array.from({ length: 4 }, (_, i) => (
      <Row key={i} />
    ))}
  </div>
);

const Transactions = () => (
  <div className="min-h-[calc(100dvh-8rem)] pt-3">
    <div className="mb-3 flex gap-2">
      {[0, 1, 2].map((i) => (
        <Skeleton key={i} className="h-9 w-24 rounded-full" />
      ))}
    </div>
    {Array.from({ length: ROWS }, (_, i) => (
      <Row key={i} />
    ))}
  </div>
);

const Chats = () => (
  <div className="min-h-[calc(100dvh-8rem)] px-4 pt-3">
    <Skeleton className="mb-3 h-11 w-full rounded-2xl" />
    {Array.from({ length: ROWS + 2 }, (_, i) => (
      <Row key={i} />
    ))}
  </div>
);

const Generic = () => (
  <div className="min-h-[calc(100dvh-8rem)] pt-3">
    <Skeleton className="mb-5 h-7 w-1/2 rounded" />
    {Array.from({ length: 5 }, (_, i) => (
      <Row key={i} avatar={false} />
    ))}
  </div>
);

const LAYOUTS: Record<string, () => React.ReactElement> = {
  '/': Feed,
  '/product': Product,
  '/buy': Buy,
  '/wallet': Wallet,
  '/transactions': Transactions,
  '/chats': Chats,
};

export const RouteSkeleton = ({ path }: { path: string }) => {
  const Layout = LAYOUTS[path] ?? Generic;
  return (
    <div aria-hidden="true" data-route-skeleton="">
      <Layout />
    </div>
  );
};

export default RouteSkeleton;
