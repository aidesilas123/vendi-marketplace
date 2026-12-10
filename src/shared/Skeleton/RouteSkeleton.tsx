// src/shared/Skeleton/RouteSkeleton.tsx
import React from 'react';
import { Skeleton } from './Skeleton';

/**
 * Route-level placeholders, shown in two places for the SAME shape:
 *
 *  1. By AppShell (PageEntry) while a freshly navigated page's slide
 *     animation plays — the real page mounts right after the animation
 *     ends, so the animation runs against plain divs instead of a full
 *     page render.
 *  2. By each page's own loading branch while its data loads — the page
 *     imports its named skeleton below and renders it instead of a
 *     spinner. Because both phases render the same component, there is
 *     no shape change between "navigating" and "loading": one skeleton,
 *     same sizes, same positions.
 *
 * Rules every layout here follows:
 *  - Plain divs only: no images, no data, no hooks, no effects.
 *  - Content area only. The app top bar and bottom nav are outside the
 *    page; the page's own in-page header IS part of the skeleton.
 *  - Each layout mirrors its real page element by element (see the
 *    per-page specs): same heights, widths, grid, gaps, rounded corners.
 *  - Visibility comes from the Skeleton block itself (pulse + shimmer
 *    sweep in globals.css), not from extra decoration here.
 *  - Routes without a dedicated layout get GenericSkeleton.
 *
 * Do NOT add spinners here. A full-page spinner was the old loading
 * state; skeletons replaced it. Button-level and action-overlay spinners
 * (submit, upload, payment processing) live in the pages and stay.
 */

// --- shared bits ----------------------------------------------------------

const FeedCardSkeleton = () => (
  <div className="flex flex-col gap-2 rounded-2xl p-2.5">
    <div className="flex items-center gap-2">
      <Skeleton className="h-6 w-6 rounded-full" />
      <Skeleton className="h-2.5 w-16 rounded-full" />
    </div>
    <Skeleton className="aspect-square w-full rounded-xl" />
    <Skeleton className="h-3 w-full rounded-full" />
    <Skeleton className="h-5 w-2/3 rounded-full" />
    <div className="flex gap-2">
      <Skeleton className="h-2 w-12 rounded-full" />
      <Skeleton className="h-2 w-10 rounded-full" />
    </div>
    <div className="flex justify-between">
      <Skeleton className="h-2.5 w-8 rounded-full" />
      <Skeleton className="h-2.5 w-8 rounded-full" />
    </div>
  </div>
);

// --- feed -----------------------------------------------------------------

export const FeedSkeleton = () => (
  <div>
    {/* app header: logo + wordmark left, avatar right. No skeleton
        circles for the refresh and notification buttons — the real
        header shows them, but the skeleton does not need placeholders
        for them. The real header is in-page (h-12, edge-to-edge via
        -mx-4), so the skeleton starts with it too — otherwise the header
        area is blank during the slide-in and pops in when the real feed
        mounts. */}
    <div className="-mx-4 flex h-12 items-center justify-between px-4 md:-mx-8">
      <div className="flex items-center gap-2">
        <Skeleton className="h-6 w-6 rounded-md" />
        <Skeleton className="h-4 w-16 rounded-full" />
      </div>
      <div className="flex items-center gap-1">
        <Skeleton className="h-10 w-10 rounded-full" />
      </div>
    </div>
    {/* search row: h-9 bar + w-9 camera circle */}
    <div className="mb-2 flex items-center gap-2 pt-3">
      <Skeleton className="h-9 flex-1 rounded-full" />
      <Skeleton className="h-9 w-9 flex-shrink-0 rounded-full" />
    </div>
    {/* category pills */}
    <div className="mb-4 flex gap-2 overflow-hidden py-2">
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <Skeleton key={i} className="h-8 w-20 flex-shrink-0 rounded-full" />
      ))}
    </div>
    {/* same grid as the feed, 12 cards like the page's own skeleton */}
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 md:grid-cols-4 md:gap-5 lg:grid-cols-5 lg:gap-6 xl:grid-cols-6">
      {Array.from({ length: 12 }, (_, i) => (
        <FeedCardSkeleton key={i} />
      ))}
    </div>
  </div>
);

// --- product --------------------------------------------------------------

export const ProductSkeleton = () => (
  <div>
    {/* Top bar space: the real page has a sticky 64px top bar (back /
        share / save). No skeleton circles for those icons — this empty
        spacer only reserves the bar's height, so the image below lands
        at the same distance from the top as the real product image
        (64px bar + 16px gallery margin = 80px). Without it the image
        jumps when the skeleton is replaced by the real page. */}
    <div className="h-16" />
    {/* Product image (real gallery has mt-4) */}
    <Skeleton className="mt-4 aspect-[4/3] w-full rounded-3xl" />
    {/* Title + price, then one line per meta item like the real page's
        vertical list (university, location, delivery, posted, views).
        No divider line. */}
    <div className="pb-2 pt-6">
      <Skeleton className="h-6 w-24 rounded-full" />
      <div className="mt-2.5">
        <Skeleton className="h-8 w-28 rounded-full" />
      </div>
      <div className="mt-4 flex flex-col gap-3">
        <div className="flex items-center gap-1.5">
          <Skeleton className="h-4 w-4 rounded-full" />
          <Skeleton className="h-3 w-10 rounded-full" />
        </div>
        <div className="flex items-center gap-1.5">
          <Skeleton className="h-4 w-4 rounded-full" />
          <Skeleton className="h-3 w-12 rounded-full" />
        </div>
        <div className="flex items-center gap-1.5">
          <Skeleton className="h-4 w-4 rounded-full" />
          <Skeleton className="h-3 w-20 rounded-full" />
        </div>
        <div className="flex items-center gap-1.5">
          <Skeleton className="h-4 w-4 rounded-full" />
          <Skeleton className="h-3 w-24 rounded-full" />
        </div>
        <div className="flex items-center gap-1.5">
          <Skeleton className="h-4 w-4 rounded-full" />
          <Skeleton className="h-3 w-14 rounded-full" />
        </div>
      </div>
    </div>
    {/* Description: heading + text lines, not one big box */}
    <div className="py-4">
      <Skeleton className="mb-2 h-2.5 w-20 rounded-full" />
      <Skeleton className="mb-2 h-3.5 w-40 rounded-full" />
      <Skeleton className="h-3.5 w-24 rounded-full" />
    </div>
    {/* Seller: heading + avatar row + one short line per stat
        (rating / reviews / sales / disputes), not a big box. No divider. */}
    <div className="mt-2 py-6">
      <Skeleton className="mb-4 h-2.5 w-28 rounded-full" />
      <div className="mb-6 flex items-center gap-3">
        <Skeleton className="h-12 w-12 rounded-full" />
        <div className="space-y-2">
          <Skeleton className="h-4 w-32 rounded-full" />
          <Skeleton className="h-3 w-24 rounded-full" />
        </div>
      </div>
      <div className="flex gap-6">
        <Skeleton className="h-3 w-10 rounded-full" />
        <Skeleton className="h-3 w-10 rounded-full" />
        <Skeleton className="h-3 w-10 rounded-full" />
        <Skeleton className="h-3 w-10 rounded-full" />
      </div>
    </div>
    {/* Q&A: heading + ask box. No divider. */}
    <div className="space-y-3 pt-5">
      <Skeleton className="h-5 w-24 rounded-full" />
      <Skeleton className="h-10 w-full rounded-2xl" />
    </div>
    {/* Buy Now CTA (in-flow on the real page) */}
    <Skeleton className="mt-6 h-14 w-full rounded-full" />
  </div>
);

// --- buy ------------------------------------------------------------------

export const BuySkeleton = () => (
  <div className="mx-auto w-full max-w-xl space-y-6 pt-3">
    {/* header row */}
    <div className="flex items-center justify-between">
      <Skeleton className="h-10 w-10 rounded-full" />
      <Skeleton className="h-4 w-32 rounded-full" />
      <Skeleton className="h-10 w-10 rounded-full" />
    </div>
    {/* safety verification */}
    <div className="pt-2">
      <Skeleton className="mb-3 h-2.5 w-24 rounded-full" />
      <div className="flex items-center gap-3">
        <Skeleton className="h-10 w-10 rounded-full" />
        <div className="flex-1 space-y-2">
          <Skeleton className="h-4 w-32 rounded-full" />
          <Skeleton className="h-3 w-24 rounded-full" />
        </div>
        <Skeleton className="h-6 w-16 rounded-full" />
      </div>
    </div>
    {/* order summary */}
    <div className="space-y-3 border-t pt-4">
      <Skeleton className="h-2.5 w-24 rounded-full" />
      <div className="flex gap-3">
        <Skeleton className="h-16 w-16 flex-shrink-0 rounded-2xl" />
        <div className="flex-1 space-y-2">
          <Skeleton className="h-4 w-full rounded-full" />
          <Skeleton className="h-3 w-2/3 rounded-full" />
        </div>
      </div>
      <div className="flex justify-between pt-1">
        <Skeleton className="h-3 w-24 rounded-full" />
        <Skeleton className="h-3 w-16 rounded-full" />
      </div>
      <div className="flex justify-between">
        <Skeleton className="h-3 w-28 rounded-full" />
        <Skeleton className="h-3 w-16 rounded-full" />
      </div>
      <div className="flex justify-between border-t pt-3">
        <Skeleton className="h-4 w-28 rounded-full" />
        <Skeleton className="h-6 w-24 rounded-full" />
      </div>
    </div>
    {/* how you are protected */}
    <div className="space-y-4 border-t pt-4">
      <Skeleton className="h-2.5 w-32 rounded-full" />
      {[0, 1].map((i) => (
        <div key={i} className="flex gap-3">
          <Skeleton className="h-5 w-5 flex-shrink-0 rounded-md" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-3 w-full rounded-full" />
            <Skeleton className="h-3 w-3/4 rounded-full" />
          </div>
        </div>
      ))}
    </div>
    {/* fixed bottom CTA bar */}
    <Skeleton className="h-14 w-full rounded-full" />
  </div>
);

// --- buy success ----------------------------------------------------------

export const BuySuccessSkeleton = () => (
  <div className="mx-auto flex w-full max-w-sm flex-col items-center px-5 pt-10">
    <Skeleton className="h-32 w-32 rounded-full" />
    <Skeleton className="mt-5 h-8 w-3/4 rounded-full" />
    <Skeleton className="mt-2 h-4 w-full rounded-full" />
    <Skeleton className="mt-1 h-4 w-2/3 rounded-full" />
    <Skeleton className="mt-6 h-20 w-full rounded-2xl" />
    <div className="mt-10 w-full space-y-3">
      <Skeleton className="h-12 w-full rounded-full" />
      <Skeleton className="h-12 w-full rounded-full" />
    </div>
  </div>
);

// --- wallet ---------------------------------------------------------------

export const WalletSkeleton = () => (
  <div className="pt-3">
    {/* balance card */}
    <WalletBalanceSkeleton />
    {/* 4 action buttons: circle + label */}
    <div className="mt-10 grid grid-cols-4 gap-3">
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="flex flex-col items-center gap-2">
          <Skeleton className="h-14 w-14 rounded-full" />
          <Skeleton className="h-3 w-10 rounded-full" />
        </div>
      ))}
    </div>
    <WalletTxSkeleton />
  </div>
);

// --- transactions ---------------------------------------------------------

/** Transaction rows only. The transactions page renders its real sticky
 * header and filter pills unconditionally above the loading branch, so
 * the branch renders just the rows (the full TransactionsSkeleton would
 * duplicate the header + pills). */
export const TransactionsRowsSkeleton = () => (
  <div className="mx-auto w-full max-w-2xl">
    {Array.from({ length: 7 }, (_, i) => (
      <div key={i} className="flex gap-3 px-4 py-2.5">
        <Skeleton className="h-9 w-9 flex-shrink-0 rounded-full" />
        <div className="flex-1 space-y-2">
          <Skeleton className="h-3 w-2/5 rounded-full" />
          <Skeleton className="h-2.5 w-1/3 rounded-full" />
        </div>
        <div className="space-y-2">
          <Skeleton className="h-3 w-16 rounded-full" />
          <Skeleton className="ml-auto h-2.5 w-12 rounded-full" />
        </div>
      </div>
    ))}
  </div>
);

export const TransactionsSkeleton = () => (
  <div className="pt-3">
    {/* header row */}
    <div className="flex h-12 items-center gap-3 px-4">
      <Skeleton className="h-10 w-10 rounded-full" />
      <Skeleton className="h-4 w-28 rounded-full" />
    </div>
    {/* 5 filter pills */}
    <div className="flex gap-2 overflow-hidden px-4 pb-3 pt-1">
      <Skeleton className="h-[33px] w-16 flex-shrink-0 rounded-full" />
      <Skeleton className="h-[33px] w-20 flex-shrink-0 rounded-full" />
      <Skeleton className="h-[33px] w-24 flex-shrink-0 rounded-full" />
      <Skeleton className="h-[33px] w-24 flex-shrink-0 rounded-full" />
      <Skeleton className="h-[33px] w-28 flex-shrink-0 rounded-full" />
    </div>
    <TransactionsRowsSkeleton />
  </div>
);

// --- messages (inbox) ------------------------------------------------------

/** Inbox rows only. The inbox sticky header, search bar and filter pills
 * render unconditionally above the loading branch, so the branch renders
 * just the rows (the full MessagesSkeleton would duplicate them). */
export const MessagesRowsSkeleton = () => (
  <>
    {Array.from({ length: 7 }, (_, i) => (
      <div key={i} className="flex items-center gap-3 px-4 py-2.5">
        <Skeleton className="h-12 w-12 flex-shrink-0 rounded-2xl" />
        <div className="flex-1 space-y-2 border-b pb-2.5">
          <Skeleton className="h-4 w-2/5 rounded-full" />
          <Skeleton className="h-3.5 w-3/4 rounded-full" />
        </div>
        <Skeleton className="h-3 w-10 flex-shrink-0 rounded-full" />
      </div>
    ))}
  </>
);

export const MessagesSkeleton = () => (
  <div className="pt-3">
    {/* search pill */}
    <Skeleton className="mb-2 h-11 w-full rounded-full" />
    {/* filter pills */}
    <div className="flex gap-2 pb-2.5">
      <Skeleton className="h-8 w-16 rounded-full" />
      <Skeleton className="h-8 w-20 rounded-full" />
    </div>
    <MessagesRowsSkeleton />
  </div>
);

// --- chat room ------------------------------------------------------------

/** Chat bubbles only. The room header and composer stay mounted outside
 * the feed, so the isOpening branch renders just the bubbles (the full
 * ChatRoomSkeleton would duplicate header + composer inside the feed). */
export const ChatBubblesSkeleton = () => (
  <div className="flex-1 space-y-4 px-3 py-6">
    <div className="max-w-[60%] space-y-2 rounded-[1.25rem] rounded-tl-sm p-1">
      <Skeleton className="h-4 w-full rounded-full" />
      <Skeleton className="h-4 w-2/3 rounded-full" />
    </div>
    <div className="ml-auto max-w-[45%] space-y-2 rounded-[1.25rem] rounded-tr-sm p-1">
      <Skeleton className="h-4 w-full rounded-full" />
      <Skeleton className="h-4 w-3/4 rounded-full" />
    </div>
    <Skeleton className="h-48 w-64 max-w-[72vw] rounded-xl" />
    <div className="max-w-[60%] space-y-2 rounded-[1.25rem] rounded-tl-sm p-1">
      <Skeleton className="h-4 w-full rounded-full" />
      <Skeleton className="h-4 w-1/2 rounded-full" />
    </div>
    <div className="ml-auto max-w-[45%] space-y-2 rounded-[1.25rem] rounded-tr-sm p-1">
      <Skeleton className="h-4 w-full rounded-full" />
    </div>
  </div>
);

export const ChatRoomSkeleton = () => (
  <div className="flex h-full flex-col pt-3">
    {/* header: avatar + name/status + 2 right circles */}
    <div className="flex items-center gap-3 border-b px-2 pb-2">
      <Skeleton className="h-12 w-12 flex-shrink-0 rounded-full" />
      <div className="flex-1 space-y-2">
        <Skeleton className="h-5 w-28 rounded-full" />
        <Skeleton className="h-4 w-20 rounded-full" />
      </div>
      <Skeleton className="h-11 w-11 rounded-full" />
      <Skeleton className="h-12 w-12 rounded-full" />
    </div>
    {/* bubbles */}
    <ChatBubblesSkeleton />
    {/* composer: input pill + send circle */}
    <div className="flex items-center gap-2 px-2.5 pb-3 pt-1">
      <Skeleton className="h-12 flex-1 rounded-[24px]" />
      <Skeleton className="h-12 w-12 flex-shrink-0 rounded-full" />
    </div>
  </div>
);

// --- notification detail --------------------------------------------------

export const NotificationDetailSkeleton = () => (
  <div className="mx-auto w-full max-w-2xl px-5 pt-4">
    <Skeleton className="h-20 w-20 rounded-full" />
    <Skeleton className="mt-4 h-6 w-3/4 rounded-full" />
    <Skeleton className="mt-2 h-4 w-full rounded-full" />
    <Skeleton className="mt-1 h-4 w-11/12 rounded-full" />
    <Skeleton className="mt-3 h-3 w-20 rounded-full" />
    <div className="mt-8 divide-y">
      {Array.from({ length: 5 }, (_, i) => (
        <div key={i} className="flex justify-between py-2.5">
          <Skeleton className="h-3 w-16 rounded-full" />
          <Skeleton className="h-3 w-1/3 rounded-full" />
        </div>
      ))}
    </div>
    <Skeleton className="mt-8 h-[52px] w-full rounded-full" />
  </div>
);

// --- notifications list ---------------------------------------------------

export const NotificationsSkeleton = () => (
  <div className="pt-3">
    {/* header: back circle + title + right pill */}
    <div className="flex h-14 items-center justify-between px-2">
      <Skeleton className="h-10 w-10 rounded-full" />
      <Skeleton className="h-4 w-32 rounded-full" />
      <Skeleton className="h-10 w-24 rounded-full" />
    </div>
    {Array.from({ length: 7 }, (_, i) => (
      <div key={i} className="flex items-start gap-3 px-4 py-3.5">
        <Skeleton className="h-10 w-10 flex-shrink-0 rounded-full" />
        <div className="flex-1 space-y-2">
          <Skeleton className="h-4 w-2/3 rounded-full" />
          <Skeleton className="h-3 w-full rounded-full" />
          <Skeleton className="h-3 w-3/4 rounded-full" />
          <Skeleton className="h-3 w-16 rounded-full" />
        </div>
      </div>
    ))}
  </div>
);

// --- profile --------------------------------------------------------------

export const ProfileSkeleton = () => (
  <div className="mx-auto w-full max-w-2xl px-4 pt-6">
    {/* header row */}
    <div className="flex items-center justify-between py-3">
      <Skeleton className="h-10 w-10 rounded-full" />
      <Skeleton className="h-4 w-28 rounded-full" />
      <Skeleton className="h-10 w-10 rounded-full" />
    </div>
    <div className="flex flex-col items-center gap-4">
      <Skeleton className="h-24 w-24 rounded-full" />
      <Skeleton className="h-7 w-44 rounded-full" />
      <Skeleton className="h-4 w-28 rounded-full" />
      <Skeleton className="h-4 w-52 rounded-full" />
      <Skeleton className="h-4 w-36 rounded-full" />
      {/* about */}
      <div className="w-full space-y-2 pt-2">
        <Skeleton className="h-3 w-16 rounded-full" />
        <Skeleton className="h-4 w-full rounded-full" />
        <Skeleton className="h-4 w-3/4 rounded-full" />
      </div>
      {/* action pills: auto-width like the real buttons */}
      <div className="flex flex-wrap justify-center gap-3">
        <Skeleton className="h-10 w-32 rounded-full" />
        <Skeleton className="h-10 w-28 rounded-full" />
        <Skeleton className="h-10 w-28 rounded-full" />
      </div>
      {/* stats: 5 columns */}
      <div className="flex w-full justify-between py-6">
        {Array.from({ length: 5 }, (_, i) => (
          <div key={i} className="flex flex-col items-center gap-1">
            <Skeleton className="h-3 w-12 rounded-full" />
            <Skeleton className="h-6 w-8 rounded-full" />
          </div>
        ))}
      </div>
      {/* tabs */}
      <div className="flex gap-2">
        <Skeleton className="h-8 w-28 rounded-full" />
        <Skeleton className="h-8 w-28 rounded-full" />
      </div>
      {/* grid */}
      <div className="grid w-full grid-cols-2 gap-3 pt-4 md:grid-cols-3 sm:gap-4">
        {Array.from({ length: 4 }, (_, i) => (
          <Skeleton key={i} className="aspect-square w-full rounded-3xl" />
        ))}
      </div>
    </div>
  </div>
);

// --- profile edit ---------------------------------------------------------

export const ProfileEditSkeleton = () => (
  <div className="mx-auto w-full max-w-xl px-4 pt-8">
    {/* header */}
    <div className="flex items-center justify-between py-3">
      <Skeleton className="h-10 w-10 rounded-full" />
      <Skeleton className="h-4 w-28 rounded-full" />
      <Skeleton className="h-10 w-10 rounded-full" />
    </div>
    {/* avatar */}
    <div className="mb-10 flex flex-col items-center">
      <Skeleton className="h-32 w-32 rounded-full" />
      <Skeleton className="mt-4 h-3 w-32 rounded-full" />
    </div>
    {/* form fields */}
    <div className="mb-10 space-y-5">
      {Array.from({ length: 4 }, (_, i) => (
        <div key={i}>
          <Skeleton className="mb-2 ml-1 h-3 w-20 rounded-full" />
          <Skeleton className="h-[52px] w-full rounded-2xl" />
        </div>
      ))}
    </div>
    {/* security */}
    <div className="mb-12 space-y-5">
      <Skeleton className="mb-4 h-5 w-24 rounded-full" />
      <Skeleton className="h-[52px] w-full rounded-2xl" />
      <Skeleton className="h-[52px] w-full rounded-2xl" />
      <Skeleton className="h-12 w-full rounded-2xl" />
    </div>
  </div>
);

// --- seller dashboard -----------------------------------------------------

/** Listing grid + load-more only. The dashboard sticky header, tabs row
 * and KPI overview stay visible above the list loading branch, so the
 * branch renders just the grid (the full SellerSkeleton would duplicate
 * title + tabs + KPIs). */
export const SellerGridSkeleton = () => (
  <>
    <div className="grid grid-cols-2 gap-3 px-4 pt-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 sm:gap-4 md:gap-6">
      {Array.from({ length: 6 }, (_, i) => (
        <Skeleton key={i} className="aspect-square w-full rounded-3xl" />
      ))}
    </div>
    <div className="flex justify-center pt-6">
      <Skeleton className="h-10 w-32 rounded-full" />
    </div>
  </>
);

export const SellerSkeleton = () => (
  <div className="pt-3">
    {/* title bar */}
    <Skeleton className="mx-4 h-12 w-56 rounded-full" />
    {/* tabs row: pinned big pill + scrollable small pills */}
    <div className="flex gap-2 overflow-hidden px-4 pb-2">
      <Skeleton className="h-10 w-28 flex-shrink-0 rounded-full" />
      <Skeleton className="h-9 w-20 flex-shrink-0 rounded-full" />
      <Skeleton className="h-9 w-24 flex-shrink-0 rounded-full" />
      <Skeleton className="h-9 w-20 flex-shrink-0 rounded-full" />
      <Skeleton className="h-9 w-16 flex-shrink-0 rounded-full" />
    </div>
    {/* KPI strip: 4 columns */}
    <div className="mt-2 grid grid-cols-4 gap-2 px-4">
      {Array.from({ length: 4 }, (_, i) => (
        <div key={i} className="flex flex-col items-center gap-1 py-2">
          <Skeleton className="h-5 w-5 rounded-full" />
          <Skeleton className="h-5 w-10 rounded-full" />
          <Skeleton className="h-2.5 w-12 rounded-full" />
        </div>
      ))}
    </div>
    {/* grid of listing tiles */}
    <SellerGridSkeleton />
  </div>
);

// --- seller product -------------------------------------------------------

export const SellerProductSkeleton = () => (
  <div className="mx-auto w-full max-w-2xl px-4 pt-3">
    {/* header: back + title + Edit pill */}
    <div className="flex items-center gap-3 py-3">
      <Skeleton className="h-10 w-10 flex-shrink-0 rounded-full" />
      <Skeleton className="h-5 w-40 rounded-full" />
      <Skeleton className="ml-auto h-9 w-24 flex-shrink-0 rounded-full" />
    </div>
    <Skeleton className="mx-auto aspect-square w-full max-w-xs rounded-3xl" />
    <div className="mt-6 space-y-2">
      <Skeleton className="h-7 w-3/4 rounded-full" />
      <Skeleton className="h-8 w-1/3 rounded-full" />
      <Skeleton className="h-3 w-24 rounded-full" />
    </div>
    {/* quick actions */}
    <div className="mt-5 flex gap-2">
      <Skeleton className="h-12 flex-1 rounded-2xl" />
      <Skeleton className="h-12 flex-1 rounded-2xl" />
    </div>
    {/* performance */}
    <Skeleton className="mb-4 mt-10 h-5 w-1/3 rounded-full" />
    <div className="mb-6 grid grid-cols-4 gap-2">
      {Array.from({ length: 4 }, (_, i) => (
        <div key={i} className="flex flex-col items-center gap-1">
          <Skeleton className="h-5 w-5 rounded-full" />
          <Skeleton className="h-5 w-10 rounded-full" />
          <Skeleton className="h-2.5 w-12 rounded-full" />
        </div>
      ))}
    </div>
    <Skeleton className="h-28 w-full rounded-2xl" />
    {/* questions */}
    <Skeleton className="mb-4 mt-10 h-5 w-1/3 rounded-full" />
    {Array.from({ length: 2 }, (_, i) => (
      <div key={i} className="mb-6 flex gap-3">
        <Skeleton className="h-9 w-9 flex-shrink-0 rounded-full" />
        <div className="flex-1 space-y-2">
          <Skeleton className="h-4 w-1/3 rounded-full" />
          <Skeleton className="h-4 w-full rounded-full" />
          <Skeleton className="h-4 w-2/3 rounded-full" />
        </div>
      </div>
    ))}
    {/* listing details rows */}
    <Skeleton className="mb-4 mt-10 h-5 w-1/3 rounded-full" />
    {Array.from({ length: 3 }, (_, i) => (
      <div key={i} className="flex justify-between py-2">
        <Skeleton className="h-4 w-24 rounded-full" />
        <Skeleton className="h-4 w-32 rounded-full" />
      </div>
    ))}
  </div>
);

// --- saved ----------------------------------------------------------------

export const SavedSkeleton = () => (
  <div className="pt-3">
    {/* header */}
    <div className="flex items-center gap-3 px-4 py-3">
      <Skeleton className="h-10 w-10 rounded-full" />
      <div className="space-y-2">
        <Skeleton className="h-5 w-32 rounded-full" />
        <Skeleton className="h-3 w-24 rounded-full" />
      </div>
    </div>
    {/* count row */}
    <div className="mb-4 flex justify-between px-2">
      <Skeleton className="h-4 w-28 rounded-full" />
      <Skeleton className="h-4 w-24 rounded-full" />
    </div>
    <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
      {Array.from({ length: 6 }, (_, i) => (
        <FeedCardSkeleton key={i} />
      ))}
    </div>
  </div>
);

// --- order ----------------------------------------------------------------

export const OrderSkeleton = () => (
  <div className="pb-32 pt-3">
    {/* header */}
    <div className="flex items-center justify-between px-3 py-1.5">
      <div className="flex items-center gap-2">
        <Skeleton className="h-7 w-7 rounded-full" />
        <div className="space-y-1.5">
          <Skeleton className="h-3 w-24 rounded-full" />
          <Skeleton className="h-2 w-16 rounded-full" />
        </div>
      </div>
      <Skeleton className="h-4 w-20 rounded-full" />
    </div>
    <div className="mx-auto mt-2 w-full max-w-2xl space-y-6 px-4">
      {/* status hero */}
      <div className="flex items-start gap-3 px-1">
        <Skeleton className="h-12 w-12 flex-shrink-0 rounded-2xl" />
        <div className="flex-1 space-y-2">
          <Skeleton className="h-6 w-3/4 rounded-full" />
          <Skeleton className="h-4 w-full rounded-full" />
          <Skeleton className="h-4 w-2/3 rounded-full" />
        </div>
      </div>
      {/* inspection banner */}
      <Skeleton className="h-24 w-full rounded-2xl" />
      {/* gallery */}
      <Skeleton className="aspect-[4/3] w-full rounded-3xl" />
      {/* title block */}
      <div className="space-y-3 px-1">
        <Skeleton className="h-6 w-3/4 rounded-full" />
        <Skeleton className="h-7 w-1/3 rounded-full" />
        <Skeleton className="h-4 w-full rounded-full" />
      </div>
      {/* what happens next: 3 steps */}
      <div className="space-y-4 px-1">
        {Array.from({ length: 3 }, (_, i) => (
          <div key={i} className="flex gap-3">
            <Skeleton className="h-9 w-9 flex-shrink-0 rounded-full" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-4 w-1/2 rounded-full" />
              <Skeleton className="h-3 w-full rounded-full" />
            </div>
          </div>
        ))}
      </div>
      {/* contact card */}
      <div className="space-y-4 px-1 pt-2">
        <Skeleton className="h-3 w-24 rounded-full" />
        <div className="flex items-center gap-3">
          <Skeleton className="h-12 w-12 rounded-full" />
          <div className="space-y-2">
            <Skeleton className="h-4 w-32 rounded-full" />
            <Skeleton className="h-3 w-24 rounded-full" />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Skeleton className="h-12 rounded-2xl" />
          <Skeleton className="h-12 rounded-2xl" />
        </div>
      </div>
      {/* bottom bar */}
      <div className="space-y-3">
        <Skeleton className="h-12 w-full rounded-full" />
        <Skeleton className="h-12 w-1/2 rounded-full" />
      </div>
    </div>
  </div>
);

// --- order confirm --------------------------------------------------------

export const OrderConfirmSkeleton = () => (
  <div className="pb-32 pt-3">
    {/* header */}
    <div className="flex h-12 items-center px-3">
      <Skeleton className="h-8 w-8 rounded-full" />
      <Skeleton className="ml-3 h-3 w-32 rounded-full" />
    </div>
    <div className="mx-auto mt-8 flex w-full max-w-2xl flex-col items-center space-y-8 px-4">
      <Skeleton className="h-20 w-20 rounded-full" />
      <Skeleton className="h-6 w-3/4 rounded-full" />
      <Skeleton className="h-24 w-full rounded-2xl" />
      <Skeleton className="mt-4 h-16 w-full rounded-2xl" />
      {/* checkbox row */}
      <div className="flex w-full gap-3 px-2">
        <Skeleton className="h-5 w-5 flex-shrink-0 rounded-md" />
        <Skeleton className="h-4 flex-1 rounded-full" />
      </div>
    </div>
    {/* bottom bar: Cancel + Confirm */}
    <div className="mx-auto flex w-full max-w-2xl gap-3 px-4 pt-8">
      <Skeleton className="h-12 flex-1 rounded-full" />
      <Skeleton className="h-12 flex-[2] rounded-full" />
    </div>
  </div>
);

// --- dispute (raise form) -------------------------------------------------

export const DisputeSkeleton = () => (
  <div className="pb-32 pt-3">
    {/* header */}
    <div className="flex h-12 items-center px-3">
      <Skeleton className="h-8 w-8 rounded-full" />
      <Skeleton className="ml-3 h-3 w-32 rounded-full" />
    </div>
    <div className="mx-auto mt-2 w-full max-w-2xl space-y-6 px-4">
      {/* title block */}
      <div className="space-y-2 px-2 pt-2">
        <Skeleton className="h-6 w-3/4 rounded-full" />
        <Skeleton className="h-7 w-1/3 rounded-full" />
        <Skeleton className="h-3 w-40 rounded-full" />
      </div>
      {/* guidance banner */}
      <Skeleton className="h-24 w-full rounded-2xl" />
      {/* reason chips */}
      <div className="px-2">
        <Skeleton className="mb-2 h-3 w-24 rounded-full" />
        <div className="flex flex-wrap gap-2">
          <Skeleton className="h-10 w-24 rounded-full" />
          <Skeleton className="h-10 w-32 rounded-full" />
          <Skeleton className="h-10 w-20 rounded-full" />
          <Skeleton className="h-10 w-28 rounded-full" />
        </div>
      </div>
      {/* description */}
      <div className="px-2">
        <Skeleton className="mb-2 h-3 w-28 rounded-full" />
        <Skeleton className="h-28 w-full rounded-2xl" />
      </div>
      {/* evidence photos */}
      <div className="px-2">
        <Skeleton className="mb-2 h-3 w-24 rounded-full" />
        <div className="flex gap-2">
          <Skeleton className="h-20 w-20 rounded-2xl" />
          <Skeleton className="h-20 w-20 rounded-2xl" />
        </div>
      </div>
      {/* bottom bar */}
      <Skeleton className="h-12 w-full rounded-full" />
    </div>
  </div>
);

// --- disputes list --------------------------------------------------------

export const DisputesSkeleton = () => (
  <div className="pt-3">
    {/* header */}
    <div className="flex items-center gap-3 px-4 py-3">
      <Skeleton className="h-10 w-10 rounded-full" />
      <div className="space-y-2">
        <Skeleton className="h-5 w-28 rounded-full" />
        <Skeleton className="h-3 w-24 rounded-full" />
      </div>
    </div>
    <div className="mx-auto w-full max-w-2xl space-y-8 px-4 py-6">
      {[0, 1].map((s) => (
        <div key={s}>
          <Skeleton className="mb-1 h-3 w-40 rounded-full" />
          {Array.from({ length: 2 }, (_, i) => (
            <div key={i} className="flex gap-3 py-4">
              <Skeleton className="h-16 w-16 flex-shrink-0 rounded-2xl" />
              <div className="flex-1 space-y-2">
                <div className="flex items-center gap-2">
                  <Skeleton className="h-4 w-3/4 rounded-full" />
                  <Skeleton className="h-4 w-16 flex-shrink-0 rounded-full" />
                </div>
                <Skeleton className="h-3 w-1/2 rounded-full" />
                <Skeleton className="h-3 w-2/3 rounded-full" />
                <Skeleton className="h-3 w-1/3 rounded-full" />
              </div>
            </div>
          ))}
        </div>
      ))}
    </div>
  </div>
);

// --- reviews --------------------------------------------------------------

export const ReviewsSkeleton = () => (
  <div className="pt-3">
    {/* header */}
    <div className="flex items-center gap-3 px-4 py-3">
      <Skeleton className="h-10 w-10 rounded-full" />
      <div className="space-y-2">
        <Skeleton className="h-5 w-28 rounded-full" />
        <Skeleton className="h-3 w-24 rounded-full" />
      </div>
    </div>
    <div className="mx-auto w-full max-w-2xl px-4 py-6">
      {/* overall rating */}
      <Skeleton className="mb-3 h-3 w-28 rounded-full" />
      <div className="mb-5 flex items-end gap-3">
        <Skeleton className="h-12 w-16 rounded-xl" />
        <div className="space-y-2 pb-1">
          <div className="flex gap-1">
            {Array.from({ length: 5 }, (_, i) => (
              <Skeleton key={i} className="h-4 w-4 rounded-full" />
            ))}
          </div>
          <Skeleton className="h-3 w-32 rounded-full" />
        </div>
      </div>
      {/* breakdown bars */}
      <div className="flex flex-col gap-1.5">
        {Array.from({ length: 5 }, (_, i) => (
          <div key={i} className="flex items-center gap-2">
            <Skeleton className="h-3 w-3 rounded-full" />
            <Skeleton className="h-3 w-3 rounded-full" />
            <Skeleton className="h-1.5 flex-1 rounded-full" />
            <Skeleton className="h-3 w-6 rounded-full" />
          </div>
        ))}
      </div>
      {/* recent reviews */}
      <Skeleton className="mb-6 mt-10 h-3 w-32 rounded-full" />
      <div className="flex flex-col gap-8">
        {Array.from({ length: 3 }, (_, i) => (
          <div key={i}>
            <div className="mb-2 flex items-start justify-between">
              <div className="flex items-center gap-3">
                <Skeleton className="h-10 w-10 rounded-full" />
                <div className="space-y-2">
                  <Skeleton className="h-4 w-32 rounded-full" />
                  <Skeleton className="h-3 w-20 rounded-full" />
                </div>
              </div>
              <Skeleton className="h-3 w-14 rounded-full" />
            </div>
            <Skeleton className="h-4 w-full rounded-full" />
            <Skeleton className="mt-1 h-4 w-2/3 rounded-full" />
          </div>
        ))}
      </div>
    </div>
  </div>
);

// --- verification ---------------------------------------------------------

export const VerificationSkeleton = () => (
  <div className="mx-auto w-full max-w-xl px-4 py-8 pt-3">
    {/* header */}
    <div className="flex items-center gap-3 py-3">
      <Skeleton className="h-10 w-10 rounded-full" />
      <Skeleton className="h-5 w-40 rounded-full" />
    </div>
    {/* step dots */}
    <div className="mb-8 flex justify-center gap-2">
      <Skeleton className="h-1.5 w-8 rounded-full" />
      <Skeleton className="h-1.5 w-4 rounded-full" />
      <Skeleton className="h-1.5 w-4 rounded-full" />
      <Skeleton className="h-1.5 w-4 rounded-full" />
    </div>
    <Skeleton className="mb-2 h-7 w-2/3 rounded-full" />
    <Skeleton className="mb-6 h-4 w-full rounded-full" />
    {/* image area */}
    <Skeleton className="mb-8 h-56 w-full rounded-[2rem]" />
    {/* fee box */}
    <Skeleton className="mb-6 h-16 w-full rounded-2xl" />
    {/* nav row */}
    <div className="flex gap-4">
      <Skeleton className="h-12 flex-1 rounded-full" />
      <Skeleton className="h-12 flex-[2] rounded-full" />
    </div>
  </div>
);

// --- sponsorships ---------------------------------------------------------

export const SponsorshipsSkeleton = () => (
  <div className="mx-auto w-full max-w-2xl px-4 pb-8 pt-4">
    {/* header + subtitle */}
    <div className="mb-1 flex items-center gap-2">
      <Skeleton className="h-10 w-10 rounded-full" />
      <Skeleton className="h-7 w-40 rounded-full" />
    </div>
    <Skeleton className="mb-2 h-4 w-2/3 rounded-full" />
    {/* info box */}
    <Skeleton className="mb-4 h-16 w-full rounded-2xl" />
    {/* fee rows */}
    <div className="mb-4 flex justify-between">
      <Skeleton className="h-4 w-32 rounded-full" />
      <Skeleton className="h-4 w-16 rounded-full" />
    </div>
    <div className="mb-6 flex justify-between">
      <Skeleton className="h-4 w-40 rounded-full" />
      <Skeleton className="h-4 w-16 rounded-full" />
    </div>
    {/* pay buttons + divider */}
    <Skeleton className="h-[60px] w-full rounded-full" />
    <div className="mb-4 mt-6 flex items-center gap-3">
      <Skeleton className="h-px flex-1 rounded-full" />
      <Skeleton className="h-3 w-24 rounded-full" />
      <Skeleton className="h-px flex-1 rounded-full" />
    </div>
    <Skeleton className="h-[60px] w-full rounded-full" />
    <Skeleton className="mb-6 mt-3 h-3 w-2/3 rounded-full" />
    {/* listing cards */}
    <div className="flex flex-col gap-3">
      {Array.from({ length: 3 }, (_, i) => (
        <div key={i} className="flex gap-3 rounded-2xl border p-3">
          <Skeleton className="h-20 w-20 flex-shrink-0 rounded-xl" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-4 w-3/4 rounded-full" />
            <Skeleton className="h-4 w-1/4 rounded-full" />
            <Skeleton className="h-3 w-1/2 rounded-full" />
            <Skeleton className="mt-2 h-8 w-full rounded-full" />
          </div>
        </div>
      ))}
    </div>
    {/* boost history */}
    <Skeleton className="mb-4 mt-10 h-5 w-32 rounded-full" />
    {Array.from({ length: 2 }, (_, i) => (
      <div key={i} className="mb-3 flex gap-3">
        <Skeleton className="h-16 w-16 flex-shrink-0 rounded-xl" />
        <div className="flex-1 space-y-2">
          <Skeleton className="h-4 w-3/4 rounded-full" />
          <Skeleton className="h-3 w-1/3 rounded-full" />
          <Skeleton className="h-3 w-1/2 rounded-full" />
        </div>
      </div>
    ))}
  </div>
);

// --- questions ------------------------------------------------------------

export const QuestionsSkeleton = () => (
  <div className="pt-3">
    {/* filter pills */}
    <div className="mb-6 flex gap-2">
      <Skeleton className="h-9 w-20 rounded-full" />
      <Skeleton className="h-9 w-24 rounded-full" />
    </div>
    <div className="space-y-8">
      {Array.from({ length: 3 }, (_, i) => (
        <div key={i}>
          {/* listing context row */}
          <div className="mb-2.5 flex items-center gap-3">
            <Skeleton className="h-10 w-10 rounded-xl" />
            <Skeleton className="h-3 w-40 rounded-full" />
          </div>
          {/* asker row */}
          <div className="flex items-center gap-3">
            <Skeleton className="h-9 w-9 rounded-full" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-4 w-1/3 rounded-full" />
              <Skeleton className="h-4 w-full rounded-full" />
              <Skeleton className="h-4 w-2/3 rounded-full" />
            </div>
          </div>
          {/* indented reply + reply link */}
          <Skeleton className="ml-12 mt-2 h-3 w-1/2 rounded-full" />
          <Skeleton className="ml-12 mt-2 h-4 w-16 rounded-full" />
        </div>
      ))}
    </div>
  </div>
);

// --- settings -------------------------------------------------------------

export const SettingsSkeleton = () => (
  <div className="pt-3">
    {[
      { header: 'w-24', rows: 3, right: 'button' },
      { header: 'w-32', rows: 9, right: 'toggle' },
      { header: 'w-28', rows: 2, right: 'chevron' },
      { header: 'w-20', rows: 1, right: 'chevron' },
    ].map((section, s) => (
      <div key={s}>
        <Skeleton className={`mb-2 mt-10 h-3 ${section.header} rounded-full`} />
        {section.header === 'w-24' ? (
          <div className="flex gap-2">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-14 flex-1 rounded-2xl" />
            ))}
          </div>
        ) : (
          Array.from({ length: section.rows }, (_, i) => (
            <div key={i} className="flex items-center justify-between px-2 py-4">
              <div className="flex items-center gap-4">
                <Skeleton className="h-10 w-10 rounded-full" />
                <div className="space-y-2">
                  <Skeleton className="h-4 w-32 rounded-full" />
                  <Skeleton className="h-3 w-48 rounded-full" />
                </div>
              </div>
              {section.right === 'toggle' ? (
                <Skeleton className="h-7 w-12 rounded-full" />
              ) : (
                <Skeleton className="h-4 w-4 rounded-full" />
              )}
            </div>
          ))
        )}
      </div>
    ))}
  </div>
);

// --- report ---------------------------------------------------------------

export const ReportSkeleton = () => (
  <div className="pt-3">
    {/* header */}
    <div className="flex items-center gap-3 py-3">
      <Skeleton className="h-10 w-10 rounded-full" />
      <div className="space-y-2">
        <Skeleton className="h-5 w-32 rounded-full" />
        <Skeleton className="h-3 w-24 rounded-full" />
      </div>
    </div>
    {/* alert box */}
    <Skeleton className="h-20 w-full rounded-3xl" />
    {/* optional username input */}
    <div className="mt-6">
      <Skeleton className="mb-4 h-3 w-40 rounded-full" />
      <Skeleton className="h-14 w-full rounded-2xl" />
    </div>
    {/* reason options */}
    <div className="mt-6">
      <Skeleton className="mb-4 h-3 w-32 rounded-full" />
      {Array.from({ length: 4 }, (_, i) => (
        <div key={i} className="mb-2 flex gap-4 rounded-2xl p-4">
          <Skeleton className="h-[22px] w-[22px] flex-shrink-0 rounded-full" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-4 w-1/2 rounded-full" />
            <Skeleton className="h-3 w-3/4 rounded-full" />
          </div>
        </div>
      ))}
    </div>
    {/* details */}
    <div className="mt-6">
      <Skeleton className="mb-4 h-3 w-40 rounded-full" />
      <Skeleton className="h-36 w-full rounded-3xl" />
    </div>
    {/* submit */}
    <Skeleton className="mb-12 mt-6 h-14 w-full rounded-full" />
  </div>
);

// --- reset password (checking branch) -------------------------------------

export const ResetPasswordSkeleton = () => (
  <div className="mx-auto flex w-full max-w-md flex-col items-center px-6 pt-8">
    <Skeleton className="mb-8 h-20 w-20 rounded-full" />
    <Skeleton className="mb-2 h-8 w-56 rounded-full" />
    <Skeleton className="mb-8 h-4 w-72 rounded-full" />
    <Skeleton className="mb-4 h-14 w-full rounded-2xl" />
    <Skeleton className="mb-4 h-14 w-full rounded-2xl" />
    <Skeleton className="h-14 w-full rounded-2xl" />
  </div>
);

// --- auth callback (transient redirect) -----------------------------------

export const AuthCallbackSkeleton = () => (
  <div className="flex min-h-[50dvh] flex-col items-center justify-center gap-4 px-6">
    <Skeleton className="h-20 w-20 rounded-full" />
    <Skeleton className="h-4 w-48 rounded-full" />
  </div>
);

// --- generic --------------------------------------------------------------

export const GenericSkeleton = () => (
  <div className="pt-3">
    <Skeleton className="mb-5 h-7 w-1/2 rounded-full" />
    {Array.from({ length: 5 }, (_, i) => (
      <div key={i} className="flex items-center gap-3 py-3">
        <div className="flex-1 space-y-2">
          <Skeleton className="h-3.5 w-2/5 rounded-full" />
          <Skeleton className="h-3 w-3/4 rounded-full" />
        </div>
        <Skeleton className="h-3 w-10 rounded-full" />
      </div>
    ))}
  </div>
);

// --- content-only parts (for pages whose shell stays mounted while loading) ---

/** Feed card grid only. The feed page renders its search bar and pills
 * outside the loading branch, so the branch renders just this. */
export const FeedGridSkeleton = () => (
  <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 md:grid-cols-4 md:gap-5 lg:grid-cols-5 lg:gap-6 xl:grid-cols-6">
    {Array.from({ length: 12 }, (_, i) => (
      <FeedCardSkeleton key={i} />
    ))}
  </div>
);

/** Wallet balance card only. The wallet header and action buttons render
 * immediately, so the loading branch renders this plus WalletTxSkeleton. */
export const WalletBalanceSkeleton = () => (
  <div className="rounded-3xl bg-orange-50 p-5 dark:bg-orange-500/10">
    <Skeleton className="h-3 w-24 rounded-full" />
    <Skeleton className="mt-1.5 h-10 w-1/2 rounded-full" />
    <Skeleton className="mt-5 h-3 w-20 rounded-full" />
    <Skeleton className="mt-1 h-7 w-1/3 rounded-full" />
  </div>
);

/** Wallet transactions list only (header + 3 rows). */
export const WalletTxSkeleton = () => (
  <>
    <Skeleton className="mb-1 mt-14 h-4 w-1/4 rounded-full" />
    {Array.from({ length: 3 }, (_, i) => (
      <div key={i} className="flex items-center gap-4 py-4">
        <Skeleton className="h-11 w-11 flex-shrink-0 rounded-full" />
        <div className="flex-1 space-y-2">
          <Skeleton className="h-3 w-2/5 rounded-full" />
          <Skeleton className="h-2.5 w-1/4 rounded-full" />
        </div>
        <Skeleton className="h-3 w-16 rounded-full" />
      </div>
    ))}
  </>
);

/** Sponsorships listing list + boost history only. The page shell (header,
 * fee box, pay buttons) renders immediately, so only this block loads. */
export const SponsorshipListSkeleton = () => (
  <>
    <div className="flex flex-col gap-3">
      {Array.from({ length: 3 }, (_, i) => (
        <div key={i} className="flex gap-3 rounded-2xl border p-3">
          <Skeleton className="h-20 w-20 flex-shrink-0 rounded-xl" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-4 w-3/4 rounded-full" />
            <Skeleton className="h-4 w-1/4 rounded-full" />
            <Skeleton className="h-3 w-1/2 rounded-full" />
            <Skeleton className="mt-2 h-8 w-full rounded-full" />
          </div>
        </div>
      ))}
    </div>
    <Skeleton className="mb-4 mt-10 h-5 w-32 rounded-full" />
    {Array.from({ length: 2 }, (_, i) => (
      <div key={i} className="mb-3 flex gap-3">
        <Skeleton className="h-16 w-16 flex-shrink-0 rounded-xl" />
        <div className="flex-1 space-y-2">
          <Skeleton className="h-4 w-3/4 rounded-full" />
          <Skeleton className="h-3 w-1/3 rounded-full" />
          <Skeleton className="h-3 w-1/2 rounded-full" />
        </div>
      </div>
    ))}
  </>
);

// --- route map ------------------------------------------------------------

const LAYOUTS: Record<string, () => React.ReactElement> = {
  '/': FeedSkeleton,
  '/product': ProductSkeleton,
  '/buy': BuySkeleton,
  '/buy/success': BuySuccessSkeleton,
  '/wallet': WalletSkeleton,
  '/transactions': TransactionsSkeleton,
  '/messages': MessagesSkeleton,
  '/chats': ChatRoomSkeleton,
  '/notification': NotificationDetailSkeleton,
  '/notifications': NotificationsSkeleton,
  '/profile': ProfileSkeleton,
  '/profile/edit': ProfileEditSkeleton,
  '/seller': SellerSkeleton,
  '/seller/product': SellerProductSkeleton,
  '/saved': SavedSkeleton,
  '/order': OrderSkeleton,
  '/order/confirm': OrderConfirmSkeleton,
  '/dispute': DisputeSkeleton,
  '/disputes': DisputesSkeleton,
  '/reviews': ReviewsSkeleton,
  '/verification': VerificationSkeleton,
  '/sponsorships': SponsorshipsSkeleton,
  '/questions': QuestionsSkeleton,
  '/settings': SettingsSkeleton,
  '/report': ReportSkeleton,
  '/reset-password': ResetPasswordSkeleton,
  '/auth/callback': AuthCallbackSkeleton,
};

// Container each page's own loading branch wraps its skeleton in. RouteSkeleton
// must use the SAME container, or the navigation skeleton renders wider than
// the page's own skeleton and the handoff snaps from big to small. Only
// /product and /buy constrain their skeleton to a narrow centered column
// (product: max-w-2xl, buy: max-w-xl); every other page renders its skeleton
// bare (full width of the page wrapper), so they need no container here.
// The class strings are copied exactly from each page's loading branch, so
// the two phases are pixel-identical. Product has NO top padding here: the
// skeleton reserves the real page's 64px top bar with an empty spacer, so
// the image lands at the same 80px from the top as the real image.
const CONTAINERS: Record<string, string> = {
  '/product': 'mx-auto w-full max-w-2xl px-4 md:px-0 pb-10',
  '/buy': 'w-full max-w-xl mx-auto p-4 space-y-6 pt-10',
};

export const RouteSkeleton = ({ path }: { path: string }) => {
  const Layout = LAYOUTS[path] ?? GenericSkeleton;
  const container = CONTAINERS[path];
  return (
    <div aria-hidden="true" data-route-skeleton="">
      <div className="min-h-[calc(100dvh-8rem)]">
        {container ? (
          <div className={container}>
            <Layout />
          </div>
        ) : (
          <Layout />
        )}
      </div>
    </div>
  );
};

export default RouteSkeleton;
