// src/lib/swr-orders.ts
import { mutate as globalMutate } from 'swr';
import { supabase } from '@/lib/supabase';

// Cache keys. The first segment is unique per page shape, so keys can never collide.
// A `null` key means "don't fetch yet" (user still resolving, or no ref in the URL).
export const keys = {
  authUser: () => ['auth-user'] as const,
  orderDetails: (uid?: string, ref?: string | null) =>
    uid && ref ? (['order-details', uid, ref] as const) : null,
};

// Throws on real failures so SWR keeps the last good user. "No session" is a normal answer (null).
export const fetchAuthUser = async () => {
  const { data, error } = await supabase.auth.getUser();
  if (error && error.name !== 'AuthSessionMissingError') throw error;
  return data?.user ?? null;
};

/**
 * Call after any write that changes an order (confirm, dispute).
 * - Cached copies of that order are dropped, so the next visit loads fresh instead of
 *   flashing the old status (e.g. a "Confirm Receipt" button on an order already released).
 *   Pass `keep` for the page you're currently on and have already patched yourself.
 * - The purge REVALIDATES (refetches) instead of just dropping the cache.
 *   Dropping with revalidate:false left the kept order/confirm pages stuck on
 *   their skeleton forever: the cache was set to undefined, the kept page's
 *   SWR hook never refetched (it was already mounted), and showSkeleton
 *   stayed true with no fetch to clear it. Revalidating makes the kept
 *   pages fetch the fresh order and render it.
 * - Lists refetch quietly in the background. Add other related keys here (wallet, orders list).
 */
export function refreshAfterOrderWrite(ref: string, opts: { keep?: 'order-details' } = {}) {
  globalMutate(
    (k: unknown) =>
      Array.isArray(k) &&
      k[0] === 'order-details' &&
      k[0] !== opts.keep &&
      k[2] === ref,
    undefined,
    { revalidate: true }
  );
  globalMutate('activity');
}