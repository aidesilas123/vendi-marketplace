// src/app/product/page.tsx
"use client";
// src/app/product/page.tsx

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import useSWR, { useSWRConfig } from 'swr';
import { supabase } from '@/lib/supabase';
import { usePlatformSettings } from '@/shared/hooks/usePlatformSettings';
import { useInstitutions } from '@/shared/hooks/useInstitutions';
import { getUniversityShortName, normalizeUniversityId } from '@/constants/universities';
import { notify } from '@/lib/notify';
import { calcFees, naira } from '@/lib/pricing';
import { optimizeImageUrl } from '@/lib/images';
import { BuyerProductCard } from '@/shared/Card/BuyerProductCard';
import { Avatar } from '@/shared/Avatar';
import { Badge } from '@/shared/Badge';
import { Skeleton } from '@/shared/Skeleton/Skeleton';
import { Button } from '@/shared/Button';
import { ImageViewer } from '@/shared/ImageViewer/ImageViewer';
import { EscrowBreakdown } from '@/shared/Checkout/EscrowBreakdown';
import { Toast, useToast } from '@/shared/Toast/Toast';
import { useScrollRestore } from '@/shared/hooks/useScrollRestore';
import { IonIcon } from '@ionic/react';
import {
  chevronBackOutline, shareOutline, eyeOutline, bookmarkOutline, bookmark, shieldCheckmarkOutline, star, starOutline,
  schoolOutline, locationOutline, timeOutline, sendOutline, expandOutline, imageOutline, flagOutline,
  chatbubblesOutline, warningOutline, syncOutline, checkmarkCircleOutline, flameOutline
} from 'ionicons/icons';
import { VanIcon } from '@/shared/Icon/VanIcon';

const CONTACT_REGEX = /([a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+\.[a-zA-Z0-9_-]+)|(\d{8,})/;
const NETWORK_MSG = 'Network error. Check your connection and try again.';
const PAGE_SIZE = 3;

const DELIVERY_AREA_LABELS: Record<string, string> = {
  within_campus: 'Within campus only',
  on_off_campus: 'On or off campus',
  worldwide: 'Worldwide',
};

/* ------------------------------------------------------------------ */
/*  SWR keys                                                          */
/*  Every key is unique to this page's data shape. Never reuse a key  */
/*  with a different shape (that caused the "₦0 fee" bug before).     */
/* ------------------------------------------------------------------ */

// Only holds a string | null, so any page can safely share this key.
const USER_KEY = 'current-user-id';
// Fee settings come from the shared usePlatformSettings hook
// (institution-scoped key ['platform-settings', slug]).

const EMPTY: any[] = []; // stable reference so memo hooks don't re-run every render

// No PostgREST embeds of the users table here: it is locked down
// (column-only SELECT, no table-level grant), so any seller:users,
// buyer:buyer_id or user:user_id embed 401s with PostgREST 42501
// "permission denied for table users". Display profiles come from the
// public_profiles view instead (public columns only, no whatsapp).

// Shown when a listing has no real seller record
const LEGACY_SELLER = {
  id: 'legacy',
  full_name: 'Legacy User',
  is_verified: true,
  average_rating: 0,
  total_reviews: 0,
  created_at: new Date().toISOString()
};

const timeAgo = (dateString: string) => {
  const date = new Date(dateString);
  const now = new Date();
  const seconds = Math.round((now.getTime() - date.getTime()) / 1000);
  const minutes = Math.round(seconds / 60);
  const hours = Math.round(minutes / 60);
  const days = Math.round(hours / 24);

  if (seconds < 60) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (hours < 24) return `${hours}h ago`;
  return `${days}d ago`;
};

// Reads the session from local storage (no extra network round trip like getUser()).
// RLS still enforces identity on the server.
const getUserId = async (): Promise<string | null> => {
  const { data } = await supabase.auth.getSession();
  return data.session?.user?.id ?? null;
};

/* ------------------------------------------------------------------ */
/*  SWR fetchers. All of them THROW on failure so SWR keeps showing    */
/*  the last good data instead of wiping the screen.                   */
/* ------------------------------------------------------------------ */

const parseImages = (raw: unknown): string[] => {
  if (Array.isArray(raw)) return raw as string[];
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); }
    catch { return [raw]; }
  }
  return [];
};

const mapSeller = (p: any) => ({
  ...p,
  seller: {
    id: p.seller?.id,
    username: p.seller?.username || p.seller?.full_name?.split(' ')[0] || 'User',
    avatar_url: p.seller?.avatar_url,
    is_verified: p.seller?.is_verified,
    is_admin: p.seller?.is_admin,
    average_rating: p.seller?.average_rating
  }
});

/** Attach display profiles from public_profiles onto rows, keyed by
    the row's id column (seller_id / buyer_id / user_id) and stored under
    the given key (seller / buyer / user). Rows whose profile is missing
    keep whatever value they already had (usually undefined). */
async function attachProfiles<T extends Record<string, any>>(rows: T[], idKey: string, asKey: string, columns: string): Promise<T[]> {
  if (rows.length === 0) return rows;
  const ids = [...new Set(rows.map((r) => r[idKey]).filter(Boolean))];
  if (ids.length === 0) return rows;
  const { data, error } = await supabase.from('public_profiles').select(columns).in('id', ids);
  if (error) throw error;
  const byId = new Map((data ?? []).map((r: any) => [String(r.id), r]));
  return rows.map((r) => {
    const profile = byId.get(String(r[idKey]));
    return profile ? { ...r, [asKey]: profile } : r;
  });
}

/** Attach each product's full seller display profile from public_profiles
    (id, username, full_name, avatar_url, is_verified, is_admin,
    average_rating). Replaces the old seller:users(...) embed + the
    is_admin-only merge. */
async function withSellerProfiles(products: any[]): Promise<any[]> {
  return attachProfiles(products, 'seller_id', 'seller', 'id, username, full_name, avatar_url, is_verified, is_admin, average_rating');
}

async function fetchCurrentUserId(): Promise<string | null> {
  return getUserId();
}

// Resolves to null when the listing doesn't exist, and throws on network/server errors.
async function fetchProduct(id: string) {
  const { data, error } = await supabase.from('products').select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  if (!data) return null;
  return { ...data, images: parseImages(data.images) };
}

async function fetchViewCount(productId: string) {
  const { count, error } = await supabase
    .from('product_views')
    .select('id', { count: 'exact', head: true })
    .eq('product_id', productId);
  if (error) throw error;
  return count ?? 0;
}

async function fetchIsSaved(userId: string, productId: string) {
  const { data, error } = await supabase
    .from('saved_items')
    .select('id')
    .match({ user_id: userId, product_id: productId })
    .maybeSingle();
  if (error) throw error;
  return !!data;
}

async function fetchSeller(sellerId: string) {
  // Public profile only: the users table is locked to the owner's own row,
  // so another seller's row must come from the public_profiles view.
  const { data, error } = await supabase.from('public_profiles').select('id, username, full_name, avatar_url, is_verified, is_admin, average_rating, total_reviews').eq('id', sellerId).maybeSingle();
  if (error) throw error;
  return (data ?? null) as any;
}

async function fetchSellerStats(sellerId: string) {
  const [salesRes, disputesRes] = await Promise.all([
    // Same param as the profile page: sold listings, not completed transactions.
    supabase.from('products').select('id', { count: 'exact', head: true }).eq('seller_id', sellerId).eq('status', 'SOLD'),
    supabase.from('disputes').select('id', { count: 'exact', head: true }).eq('seller_id', sellerId),
  ]);
  if (salesRes.error) throw salesRes.error;
  if (disputesRes.error) throw disputesRes.error;
  return { sales: salesRes.count ?? 0, disputes: disputesRes.count ?? 0 };
}

async function fetchSellerReviews(sellerId: string) {
  const { data, error } = await supabase
    .from('seller_reviews')
    .select('*')
    .eq('seller_id', sellerId)
    .order('created_at', { ascending: false });
  if (error) throw error;
  return attachProfiles(data ?? [], 'buyer_id', 'buyer', 'id, full_name, avatar_url');
}

async function fetchSellerOtherItems(sellerId: string, productId: string) {
  const { data, error } = await supabase
    .from('products')
    .select('*, product_views(count)')
    .eq('status', 'ACTIVE')
    .eq('seller_id', sellerId)
    .neq('id', productId)
    .limit(4);
  if (error) throw error;
  const rows = await withSellerProfiles(data ?? []);
  return rows.map((p: any) => ({
    ...mapSeller(p),
    views_count: p.product_views?.[0]?.count ?? 0,
  })) as any[];
}

async function fetchSimilarItems(category: string, productId: string) {
  const { data, error } = await supabase
    .from('products')
    .select('*, product_views(count)')
    .eq('status', 'ACTIVE')
    .eq('category', category)
    .neq('id', productId)
    .limit(4);
  if (error) throw error;
  const rows = await withSellerProfiles(data ?? []);
  return rows.map((p: any) => ({
    ...mapSeller(p),
    views_count: p.product_views?.[0]?.count ?? 0,
  })) as any[];
}

async function fetchQuestions(productId: string) {
  const { data, error } = await supabase
    .from('product_reviews')
    .select('*')
    .eq('product_id', productId)
    .order('created_at', { ascending: true });
  if (error) throw error;
  return attachProfiles(data ?? [], 'user_id', 'user', 'id, full_name, avatar_url, username');
}

/* ------------------------------------------------------------------ */
/*  Instant listing swap                                              */
/*  "More from seller" / "Similar" cards already carry the full       */
/*  products row. Drop it into the ['product', id] cache so tapping   */
/*  one renders immediately; SWR still refetches in the background.   */
/*  Never overwrites data that is already cached.                     */
/* ------------------------------------------------------------------ */

type GlobalMutate = ReturnType<typeof useSWRConfig>['mutate'];

function seedProductCache(mutate: GlobalMutate, item: any) {
  if (!item?.id) return;
  const row = { ...item };
  delete row.seller; // the card's joined seller shape is not part of the product record
  mutate(
    ['product', item.id],
    (cached: any) => cached ?? { ...row, images: parseImages(row.images) },
    { revalidate: false }
  );
}

// Cards are re-rendered only when their own item changes.
const MemoProductCard = React.memo(BuyerProductCard);

/* ------------------------------------------------------------------ */
/*  Typing components. Each owns its own state, so a keystroke only    */
/*  re-renders this tiny component instead of the whole page.          */
/* ------------------------------------------------------------------ */

function AutoGrowTextarea({
  value, onChange, placeholder, maxHeight = 140,
}: { value: string; onChange: (v: string) => void; placeholder: string; maxHeight?: number }) {
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
  }, [value, maxHeight]);

  return (
    <textarea
      ref={ref}
      rows={1}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      style={{ maxHeight }}
      className="block w-full resize-none overflow-y-auto bg-transparent text-sm leading-5 focus:outline-none"
    />
  );
}

// Inline styles strictly enforce a 44x44 perfect circle, bypassing any flex stretching
function SendButton({ onClick, disabled, busy }: { onClick: () => void; disabled: boolean; busy: boolean }) {
  return (
    <button
      type="button"
      aria-label="Send"
      onClick={onClick}
      disabled={disabled}
      style={{
        width: '44px',
        height: '44px',
        minWidth: '44px',
        minHeight: '44px',
        borderRadius: '50%',
        flexShrink: 0,
        padding: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center'
      }}
      className="bg-orange-500 text-white transition-colors hover:bg-orange-600 disabled:opacity-50 border-none outline-none"
    >
      <IonIcon icon={busy ? syncOutline : sendOutline} className={`text-xl ${busy ? 'animate-spin' : 'pl-0.5'}`} />
    </button>
  );
}

function ComposeBox({
  placeholder, onSubmit, onCancel, allowEmpty = false,
}: {
  placeholder: string;
  onSubmit: (text: string) => Promise<boolean>; // return true to clear the box
  onCancel?: () => void;
  allowEmpty?: boolean;
}) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const canSend = !busy && (allowEmpty || value.trim().length > 0);

  const send = async () => {
    if (!canSend) return;
    setBusy(true);
    let ok = false;
    try { ok = await onSubmit(value.trim()); } finally { setBusy(false); }
    if (ok) setValue('');
  };

  return (
    <div className="flex items-end gap-2">
      <div className="min-h-[44px] min-w-0 flex-1 rounded-3xl border border-orange-500 px-4 py-[11px]">
        <AutoGrowTextarea value={value} onChange={setValue} placeholder={placeholder} />
      </div>
      {onCancel && (
        <button type="button" onClick={onCancel} className="mb-3 shrink-0 text-xs font-bold text-gray-400 transition-colors hover:text-gray-900 dark:hover:text-white">
          Cancel
        </button>
      )}
      <SendButton onClick={send} disabled={!canSend} busy={busy} />
    </div>
  );
}

function RateSeller({
  onSubmit, showToast,
}: {
  onSubmit: (rating: number, text: string) => Promise<boolean>;
  showToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
}) {
  const [rating, setRating] = useState(0);

  const handle = async (text: string) => {
    if (rating === 0) { showToast('Please select a star rating first.', 'error'); return false; }
    const ok = await onSubmit(rating, text);
    if (ok) setRating(0);
    return ok;
  };

  return (
    <div className="border-t border-gray-100 pt-5 dark:border-gray-800">
      <h4 className="mb-3 text-sm font-black">Rate this Seller</h4>
      <div className="mb-3 flex gap-2">
        {[1, 2, 3, 4, 5].map((s) => (
          <IonIcon
            key={s}
            icon={rating >= s ? star : starOutline}
            onClick={() => setRating(s)}
            className={`cursor-pointer text-2xl transition-colors ${rating >= s ? 'text-[#D4AF37]' : 'text-gray-300 hover:text-[#D4AF37]/50 dark:text-gray-600'}`}
          />
        ))}
      </div>
      <ComposeBox placeholder="Write a review (optional)..." onSubmit={handle} allowEmpty />
    </div>
  );
}

function ReportSection({ onSubmit }: { onSubmit: (reason: string) => Promise<boolean> }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    let ok = false;
    try { ok = await onSubmit(text.trim()); } finally { setBusy(false); }
    if (ok) { setText(''); setOpen(false); }
  };

  return (
    <div className="flex flex-col items-center border-t border-gray-200 pb-12 pt-8 text-center dark:border-gray-800">
      {!open ? (
        <button onClick={() => setOpen(true)} className="flex items-center gap-1.5 text-xs font-bold text-gray-400 transition-colors hover:text-red-500">
          <IonIcon icon={flagOutline} /> Report this listing
        </button>
      ) : (
        <div className="w-full max-w-sm animate-in fade-in">
          <p className="mb-3 flex items-center justify-center gap-1 text-xs font-bold text-red-500">
            <IonIcon icon={warningOutline} /> Why are you reporting this?
          </p>
          <div className="mb-3 min-h-[80px] rounded-2xl border border-orange-500 px-4 py-3 text-left">
            <AutoGrowTextarea value={text} onChange={setText} placeholder="Spam, inappropriate content, fake item..." maxHeight={200} />
          </div>
          <div className="flex items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => setOpen(false)}
              style={{ borderRadius: 9999 }}
              className="!rounded-full !border !border-gray-300 !px-5 !py-2 text-xs font-bold text-gray-600 transition-colors hover:!bg-gray-100 dark:!border-gray-700 dark:text-gray-300 dark:hover:!bg-white/10"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={submit}
              disabled={busy || !text.trim()}
              style={{ borderRadius: 9999 }}
              className="!rounded-full !bg-red-500 !px-5 !py-2 text-xs font-bold text-white transition-colors hover:!bg-red-600 disabled:opacity-50"
            >
              {busy ? 'Submitting...' : 'Submit Report'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// Offer typing lives here so the page never re-renders while the buyer types an amount.
function NegotiationBox({
  basePrice, lastPrice, settings, onAccepted, showToast,
}: {
  basePrice: number;
  lastPrice: number;
  settings: any;
  onAccepted: (offer: number) => void;
  showToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
}) {
  const [raw, setRaw] = useState('');
  const offer = Number(raw.replace(/,/g, '')) || 0;
  const fees = calcFees(offer, settings);

  const handleChange = (v: string) => {
    const digits = v.replace(/\D/g, '').slice(0, 9);
    setRaw(digits ? Number(digits).toLocaleString('en-US') : '');
  };

  const submit = () => {
    if (offer <= 0) return showToast('Enter the amount you want to offer.', 'error');
    if (offer >= basePrice) return showToast('That matches the asking price. Tap Buy Now instead.', 'error');
    if (offer < lastPrice) return showToast('The seller declined this offer. Try a higher amount.', 'error');
    onAccepted(offer);
  };

  return (
    <div className="mt-6 border-t border-gray-100 pt-5 dark:border-gray-800">
      <h4 className="text-sm font-black">This price is negotiable</h4>
      <p className="mb-3 mt-1 text-xs text-gray-500">Enter the amount you want to pay for the item.</p>

      <div className="relative mb-3">
        <span className="absolute left-4 top-1/2 -translate-y-1/2 text-lg font-black text-orange-500">₦</span>
        <input
          type="text"
          inputMode="numeric"
          value={raw}
          onChange={(e) => handleChange(e.target.value)}
          placeholder="Your offer"
          className="w-full rounded-2xl border border-orange-500 bg-transparent py-3 pl-9 pr-4 text-lg font-black text-gray-900 outline-none dark:text-white"
        />
      </div>

      {offer > 0 && (
        <div className="mb-3">
          <EscrowBreakdown priceLabel="Your offer" price={offer} fees={fees} />
        </div>
      )}

      <button
        type="button"
        onClick={submit}
        style={{ borderRadius: 9999 }}
        className="w-full !rounded-full !border !border-orange-500 !px-6 !py-3 font-black text-orange-500 transition-colors hover:!bg-orange-500 hover:text-white"
      >
        Make Offer
      </button>
    </div>
  );
}

// The slide index lives here, so swiping the gallery re-renders only the gallery
// instead of the whole page (Q&A, reviews, cards...).
const ProductGallery = React.memo(function ProductGallery({
  images, title, condition, quantity, onOpen,
}: {
  images: string[];
  title: string;
  condition?: string;
  quantity?: number | string;
  onOpen: () => void;
}) {
  const [index, setIndex] = useState(0);

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const { scrollLeft, offsetWidth } = e.currentTarget;
    if (offsetWidth > 0) setIndex(Math.round(scrollLeft / offsetWidth));
  };

  return (
    <div className="group relative mt-4 aspect-[4/3] w-full cursor-pointer overflow-hidden rounded-3xl bg-black">
      {images.length > 0 ? (
        <>
          <div className="scrollbar-hide flex h-full w-full snap-x snap-mandatory overflow-x-auto" onScroll={handleScroll}>
            {images.map((img, idx) => (
              <div key={idx} onClick={onOpen} className="relative flex h-full min-w-full flex-shrink-0 snap-center items-center justify-center bg-black">
                <img
                  src={optimizeImageUrl(img, 1200)}
                  alt={`${title} - Image ${idx + 1}`}
                  loading={idx === 0 ? 'eager' : 'lazy'}
                  decoding="async"
                  className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
                />
              </div>
            ))}
          </div>
          {images.length > 1 && (
            <div className="pointer-events-none absolute bottom-4 left-0 right-0 z-10 flex justify-center gap-1.5">
              {images.map((_, idx) => (
                <div key={idx} className={`h-1.5 rounded-full transition-all duration-300 ${index === idx ? 'w-6 bg-orange-500' : 'w-2 bg-white/80'}`} />
              ))}
            </div>
          )}
          <button onClick={(e) => { e.stopPropagation(); onOpen(); }} className="absolute bottom-4 right-4 z-10 flex h-8 w-8 items-center justify-center rounded-full bg-black/70 text-white shadow-lg hover:bg-black/80">
            <IonIcon icon={expandOutline} className="text-lg" />
          </button>
        </>
      ) : (
        <div className="flex h-full w-full flex-col items-center justify-center bg-gray-100 text-gray-400 dark:bg-gray-900">
          <IonIcon icon={imageOutline} className="mb-2 text-5xl opacity-50" />
          <p className="text-sm font-bold">No images provided</p>
        </div>
      )}
      <div className="pointer-events-none absolute left-4 top-4 flex gap-2 rounded-lg bg-black/75 px-3 py-1.5 text-[10px] font-black uppercase tracking-widest text-white">
        <span>{condition}</span>
        {quantity && <span className="border-l border-white/30 pl-2">QTY: {quantity}</span>}
      </div>
    </div>
  );
});

/* ------------------------------------------------------------------ */
/*  Page                                                              */
/* ------------------------------------------------------------------ */

export default function ProductDetails() {
  const searchParams = useSearchParams();
  const productId = searchParams.get('id');
  const router = useRouter();
  const { toast, showToast, hideToast } = useToast();

  // Rubber-band bounce for the whole page. This ONE wrapper stays mounted in every state
  // (loading, error, not found, loaded) so the effect always has the same element.
  // Toast, image viewer and the offer modal are rendered outside it so their `fixed`
  // positioning isn't affected by the wrapper's transform.
  const bounceRef = useRef<HTMLDivElement>(null);

  const [isFullScreenGallery, setIsFullScreenGallery] = useState(false);

  const [replyingTo, setReplyingTo] = useState<string | null>(null);
  const [visibleReviewCount, setVisibleReviewCount] = useState(PAGE_SIZE);
  const [visibleQACount, setVisibleQACount] = useState(PAGE_SIZE);
  const [acceptedOffer, setAcceptedOffer] = useState<number | null>(null);

  const openGallery = useCallback(() => setIsFullScreenGallery(true), []);

  /* ------------------------------ SWR data layer ------------------------------ */

  const { mutate: globalMutate } = useSWRConfig();

  // Who is logged in. undefined = still resolving, null = not logged in.
  const { data: userId } = useSWR(USER_KEY, fetchCurrentUserId, { revalidateOnFocus: false });
  useEffect(() => {
    const { data: sub } = supabase.auth.onAuthStateChange(() => {
      globalMutate(USER_KEY);
    });
    return () => sub.subscription.unsubscribe();
  }, [globalMutate]);

  // The listing itself. undefined = loading, null = not found.
  const { data: product, error: productError, mutate: mutateProduct } = useSWR(
    productId ? (['product', productId] as const) : null,
    ([, id]) => fetchProduct(id),
    { revalidateOnFocus: false, revalidateOnReconnect: true, dedupingInterval: 10000 }
  );

  // Platform settings: from the listing's institution (global row as
  // fallback), cached across visits, refreshed quietly. Sits after the
  // product fetch above because it needs the listing's university_id.
  const { settings, error: settingsError, mutate: mutateSettings, isLoading: settingsLoading } = usePlatformSettings(product?.university_id);

  // Institution short name: from the DB list (all institutions, so a stored
  // id still resolves after deactivation); hardcoded list as fallback.
  const { institutions } = useInstitutions();
  const uniShort = institutions.find((u) => u.id === normalizeUniversityId(product?.university_id))?.shortName
    ?? getUniversityShortName(product?.university_id);

  const { data: viewsCount, mutate: mutateViews } = useSWR(
    productId ? (['product-views', productId] as const) : null,
    ([, id]) => fetchViewCount(id),
    { revalidateOnFocus: false }
  );

  const { data: savedData } = useSWR(
    userId && productId ? (['product-saved', userId, productId] as const) : null,
    ([, uid, pid]) => fetchIsSaved(uid, pid),
    { revalidateOnFocus: false }
  );
  const isSaved = savedData ?? false;

  const sellerId: string | null = product?.seller_id ?? null;

  const { data: sellerData } = useSWR(
    sellerId ? (['product-seller', sellerId] as const) : null,
    ([, id]) => fetchSeller(id),
    { revalidateOnFocus: false, dedupingInterval: 10000 }
  );

  const { data: sellerStats } = useSWR(
    sellerId ? (['product-seller-stats', sellerId] as const) : null,
    ([, id]) => fetchSellerStats(id),
    { revalidateOnFocus: false, dedupingInterval: 10000 }
  );

  const { data: reviewsData, mutate: mutateReviews } = useSWR(
    sellerId ? (['seller-reviews', sellerId] as const) : null,
    ([, id]) => fetchSellerReviews(id),
    { revalidateOnFocus: false, dedupingInterval: 10000 }
  );

  const { data: otherItemsData } = useSWR(
    sellerId && productId ? (['seller-other-items', sellerId, productId] as const) : null,
    ([, sid, pid]) => fetchSellerOtherItems(sid, pid),
    { revalidateOnFocus: false, dedupingInterval: 10000 }
  );

  const { data: similarData } = useSWR(
    product?.category && productId ? (['similar-items', product.category, productId] as const) : null,
    ([, category, pid]) => fetchSimilarItems(category, pid),
    { revalidateOnFocus: false, dedupingInterval: 10000 }
  );

  const { data: questionsData, mutate: mutateQuestions } = useSWR(
    productId ? (['product-questions', productId] as const) : null,
    ([, id]) => fetchQuestions(id),
    { revalidateOnFocus: false, revalidateOnReconnect: true, dedupingInterval: 5000 }
  );

  const reviews = reviewsData ?? EMPTY;
  const productQuestions = questionsData ?? EMPTY;
  const otherItemsBySeller = otherItemsData ?? EMPTY;
  const similarItems = similarData ?? EMPTY;

  // Pre-load the listings shown in the card rows, so tapping one swaps instantly.
  useEffect(() => {
    otherItemsBySeller.forEach((item) => seedProductCache(globalMutate, item));
    similarItems.forEach((item) => seedProductCache(globalMutate, item));
  }, [otherItemsBySeller, similarItems, globalMutate]);

  // Seller: real record, or the legacy placeholder when the listing has none.
  // undefined = the real record is still loading.
  const seller =
    !product ? null
    : !sellerId ? LEGACY_SELLER
    : sellerData === undefined ? undefined
    : sellerData ?? LEGACY_SELLER;

  const topQuestions = useMemo(() => productQuestions.filter((q) => !q.parent_id), [productQuestions]);
  const repliesByParent = useMemo(() => {
    const map: Record<string, any[]> = {};
    productQuestions.forEach((q) => {
      if (q.parent_id) {
        if (!map[q.parent_id]) map[q.parent_id] = [];
        map[q.parent_id].push(q);
      }
    });
    return map;
  }, [productQuestions]);

  // The same page component is reused when you tap a similar listing, so reset the
  // per-listing UI state whenever the id changes. (The gallery slide index and the
  // typing boxes reset on their own: the loaded content is keyed by listing id below.)
  useEffect(() => {
    setIsFullScreenGallery(false);
    setReplyingTo(null);
    setVisibleReviewCount(PAGE_SIZE);
    setVisibleQACount(PAGE_SIZE);
    setAcceptedOffer(null);
  }, [productId]);

  // Count one view per listing per session. Runs once per listing, NOT inside the fetcher,
  // because fetchers re-run on every background refresh and would count repeat views.
  // Anonymous views count too (the user's call, 2026-11-11): a view from a
  // logged-out visitor is recorded with a NULL viewer_id, exactly as
  // before the H6 change. Logged-in views dedupe per (product, viewer,
  // day) in the database; anonymous NULL rows are distinct, so they are
  // never blocked by that dedupe.
  const viewedId = product?.id as string | undefined;
  useEffect(() => {
    if (!viewedId) return;
    const storageKey = `viewed_${viewedId}`;
    try {
      if (sessionStorage.getItem(storageKey)) return;
    } catch {
      // storage unavailable: still count the view
    }
    (async () => {
      try {
        const uid = await getUserId();
        try {
          sessionStorage.setItem(storageKey, 'true');
        } catch {
          // storage unavailable: still count the view
        }
        await supabase.from('product_views').insert({ product_id: viewedId, viewer_id: uid ?? null });
        mutateViews(); // refresh the counter so it includes this view
      } catch {
        // a missed view count isn't worth bothering the buyer
      }
    })();
  }, [viewedId, mutateViews]);

  /* ---------------- derived values ---------------- */

  const images: string[] = product?.images?.length > 0 ? product.images : EMPTY;
  const joinYear = seller?.created_at ? new Date(seller.created_at).getFullYear() : 'N/A';
  const isSold = product?.status === 'SOLD';

  // Price shown to buyers = base_price + platform fee (fee is 0 while the launch promo is active).
  const basePrice = Number(product?.base_price || 0);
  const priceFees = useMemo(() => calcFees(basePrice, settings), [basePrice, settings]);
  const displayPrice = priceFees.total;

  // last_price null/undefined = not negotiable. A value = negotiable, and it is the lowest offer the seller accepts.
  const isNegotiable = product?.last_price !== null && product?.last_price !== undefined;
  const lastPrice = Number(product?.last_price);

  const visibleReviews = reviews.slice(0, visibleReviewCount);
  const visibleQuestions = topQuestions.slice(0, visibleQACount);

  // A failed first load (nothing cached) gets a retry screen instead of an endless skeleton.
  const loadError =
    (!!productError && product === undefined) || (!!settingsError && !settings);
  // The price depends on the fee settings, so wait for both before showing it.
  const isLoading = product === undefined || settingsLoading;

  /* ---------------- scroll position ---------------- */

  // Coming back from /buy (or /profile, or another listing) lands exactly where you left.
  // `ready` waits for the real content, so the page is tall enough to scroll back down.
  const ready = !!productId && !!product && !isLoading && !loadError;
  const { saveScroll } = useScrollRestore(bounceRef, productId, ready);

  // Remember the scroll position, then navigate.
  const goTo = useCallback((href: string) => {
    saveScroll();
    router.push(href);
  }, [saveScroll, router]);

  /* ---------------- handlers ---------------- */

  const handleToggleSave = async () => {
    if (!product) return;
    const uid = userId ?? (await getUserId());
    if (!uid) return showToast('You must log in to save items.', 'error');

    const key = ['product-saved', uid, product.id] as const;
    const next = !isSaved;

    try {
      // Updates the bookmark instantly, rolls back by itself if the request fails
      await globalMutate(
        key,
        async () => {
          if (next) {
            const { error } = await supabase
              .from('saved_items')
              .upsert({ user_id: uid, product_id: product.id }, { onConflict: 'user_id,product_id', ignoreDuplicates: true });
            if (error) throw error;
          } else {
            const { error } = await supabase.from('saved_items').delete().match({ user_id: uid, product_id: product.id });
            if (error) throw error;
          }
          return next;
        },
        { optimisticData: next, rollbackOnError: true, revalidate: false }
      );
    } catch {
      showToast(NETWORK_MSG, 'error');
    }
  };

  const handleShare = async () => {
    // Share the https link, not the in-app URL: window.location inside the
    // app is https://localhost, which does nothing for the person who
    // receives it. The https link opens the app (App Link, verified by
    // assetlinks.json) or the web product page with a download prompt.
    const url = `https://vendi-ng.vercel.app/product?id=${productId}`;
    if (navigator.share) {
      try { await navigator.share({ title: product?.title || 'Campus Marketplace', url }); } catch { /* user dismissed */ }
    } else {
      try {
        await navigator.clipboard.writeText(url);
        showToast('Link copied!');
      } catch {
        showToast('Could not copy the link.', 'error');
      }
    }
  };

  const submitSellerReview = async (rating: number, text: string): Promise<boolean> => {
    if (!product?.seller_id) { showToast('Reviews can only be left for verified sellers.', 'error'); return false; }
    try {
      const uid = await getUserId();
      if (!uid) { showToast('You must be logged in to leave a review.', 'error'); return false; }
      if (uid === product.seller_id) { showToast("You can't review your own listing.", 'error'); return false; }

      // One review per buyer per seller (the UNIQUE constraint below is the backstop)
      const { data: existing } = await supabase
        .from('seller_reviews')
        .select('id')
        .eq('buyer_id', uid)
        .eq('seller_id', product.seller_id)
        .maybeSingle();
      if (existing) { showToast('You have already reviewed this seller.', 'error'); return false; }

      const { error } = await supabase.from('seller_reviews').insert({ seller_id: product.seller_id, buyer_id: uid, rating, review_text: text });
      if (error) {
        showToast(error.code === '23505' ? 'You have already reviewed this seller.' : error.message, 'error');
        return false;
      }

      // Recalculate the seller's rating via the service-role edge function.
      // The old DB trigger did this as the caller and the users
      // privilege-escalation trigger blocked it, failing the whole insert
      // (the "is_admin / is_verified / average_rating / total_reviews"
      // error). The edge function runs as the service role, so the write
      // is allowed. Best-effort: a failed recalc must not fail the review
      // — the rating catches up on the next load. Awaited so the refetch
      // below already sees the new rating.
      try {
        await supabase.functions.invoke('recalc-seller-rating', {
          body: { seller_id: product.seller_id },
        });
      } catch { /* best-effort */ }

      // Refetch the review list and the seller's rating/total.
      await Promise.all([
        mutateReviews(),
        globalMutate(['product-seller', product.seller_id])
      ]);

      // New review -> seller
      void (async () => {
        let buyerName = 'A buyer';
        let buyerAvatar = '';
        try {
          const { data: buyer } = await supabase.from('public_profiles').select('full_name, avatar_url').eq('id', uid).maybeSingle();
          if (buyer?.full_name) buyerName = buyer.full_name.split(' ')[0];
          if (buyer?.avatar_url) buyerAvatar = buyer.avatar_url;
        } catch { /* name is a nicety, never block the notification */ }
        await notify({
          userId: product.seller_id,
          type: 'review',
          title: `You got a ${rating}-star review!`,
          body: text.trim()
            ? `${buyerName} rated you ${rating} stars: "${text.slice(0, 90)}"`
            : `${buyerName} rated you ${rating} stars.`,
          route: '/reviews',
          data: { rating: String(rating), counterparty: buyerName, itemTitle: product.title, product_id: product.id },
          imageUrl: buyerAvatar || undefined,
        });
      })();

      showToast('Thank you for your feedback!');
      return true;
    } catch {
      showToast(NETWORK_MSG, 'error');
      return false;
    }
  };

  const postQuestion = async (text: string, parentId: string | null): Promise<boolean> => {
    if (!product) return false;
    if (CONTACT_REGEX.test(text)) { showToast('Message blocked: contact information detected.', 'error'); return false; }
    try {
      const uid = await getUserId();
      if (!uid) { showToast('You must be logged in to post.', 'error'); return false; }

      const { error } = await supabase.from('product_reviews').insert({ content: text, product_id: product.id, user_id: uid, parent_id: parentId });
      if (error) { showToast(error.message, 'error'); return false; }

      // Notify: new question -> seller; thread reply -> the question asker (unless self).
      try {
        const { data: me } = await supabase.from('public_profiles').select('full_name, username').eq('id', uid).maybeSingle();
        const myName = me?.username || me?.full_name?.split(' ')[0] || 'Someone';
        const productImage = product.images?.[0] || '';
        if (!parentId) {
          if (product.seller_id && product.seller_id !== uid) {
            void notify({
              userId: product.seller_id,
              type: 'question',
              title: `New question on "${product.title}"`,
              body: `${myName} asked: "${text.slice(0, 90)}"`,
              route: '/questions',
              data: { itemTitle: product.title, counterparty: myName, product_id: product.id },
              imageUrl: productImage || undefined,
            });
          }
        } else {
          const { data: parent } = await supabase.from('product_reviews').select('user_id').eq('id', parentId).maybeSingle();
          if (parent?.user_id && parent.user_id !== uid) {
            void notify({
              userId: parent.user_id,
              type: 'question',
              title: 'New reply to your question',
              body: `${myName} replied on "${product.title}": "${text.slice(0, 90)}"`,
              route: `/product?id=${product.id}`,
              data: { itemTitle: product.title, counterparty: myName, product_id: product.id },
              imageUrl: productImage || undefined,
            });
          }
        }
      } catch { /* notification must not fail the post */ }

      await mutateQuestions();
      if (parentId) setReplyingTo(null);
      return true;
    } catch {
      // "TypeError: Failed to fetch" lands here: the request never reached Supabase (offline / blocked / project paused).
      showToast(NETWORK_MSG, 'error');
      return false;
    }
  };

  const reportListing = async (reason: string): Promise<boolean> => {
    if (!product) return false;
    try {
      const uid = await getUserId();
      const { error } = await supabase.from('products_report').insert({ product_id: product.id, reporter_id: uid, reason });
      if (error) {
        console.error('Report failed:', error);
        showToast('Could not submit your report. Please try again.', 'error');
        return false;
      }
      showToast('Report submitted. Thank you.');
      return true;
    } catch {
      showToast(NETWORK_MSG, 'error');
      return false;
    }
  };

  const retryLoad = () => {
    mutateProduct();
    mutateSettings();
  };

  /* ---------------- what to show ---------------- */

  let content: React.ReactNode;

  if (!productId || product === null) {
    content = (
      <div className="flex h-full w-full flex-col items-center justify-center pt-32 font-bold text-gray-500">
        <IonIcon icon={bookmarkOutline} className="mb-4 text-6xl text-gray-300" />
        <p>Product not found or has been removed.</p>
        <button onClick={() => router.push('/')} className="mt-4 text-orange-500 hover:underline">Return to Feed</button>
      </div>
    );
  } else if (loadError) {
    content = (
      <div className="flex w-full flex-col items-center justify-center gap-4 pt-32 text-center">
        <IonIcon icon={warningOutline} className="text-6xl text-gray-300" />
        <p className="font-bold text-gray-500">We couldn&apos;t load this listing.</p>
        <Button size="sm" onClick={retryLoad}>Try again</Button>
      </div>
    );
  } else if (isLoading || !product) {
    content = (
      <div className="mx-auto w-full max-w-2xl px-4 pt-10 md:px-0 pb-10">
        {/* Image & Title */}
        <Skeleton className="mb-6 aspect-[4/3] w-full rounded-3xl" />
        <Skeleton className="mb-3 h-8 w-3/4 rounded-full" />
        <Skeleton className="mb-6 h-10 w-1/3 rounded-full" />

        {/* Badges */}
        <div className="mb-6 flex gap-4 border-b border-gray-100 pb-5 dark:border-gray-800">
          <Skeleton className="h-4 w-20 rounded-full" />
          <Skeleton className="h-4 w-24 rounded-full" />
          <Skeleton className="h-4 w-20 rounded-full" />
        </div>

        {/* Description */}
        <Skeleton className="mb-8 h-32 w-full rounded-2xl" />

        {/* Seller Skeleton */}
        <div className="border-t border-gray-100 py-6 dark:border-gray-800">
          <Skeleton className="mb-4 h-3 w-24 rounded-full" />
          <div className="mb-6 flex items-center gap-3">
            <Skeleton className="h-12 w-12 rounded-full" />
            <div className="flex flex-col gap-2">
              <Skeleton className="h-4 w-32 rounded-full" />
              <Skeleton className="h-3 w-24 rounded-full" />
            </div>
          </div>
          <Skeleton className="h-20 w-full rounded-2xl" />
        </div>
      </div>
    );
  } else {
    content = (
      // key = listing id: swapping to another listing starts every box (offer, reply, rating,
      // question draft) fresh, so nothing typed for one item leaks onto the next.
      <React.Fragment key={product.id}>
        <div className="sticky top-0 z-50 -mx-4 flex items-center justify-between bg-white px-4 py-3 dark:bg-black md:-mx-8 md:px-8">
          <button onClick={() => router.back()} className="flex h-10 w-10 items-center justify-center rounded-full bg-transparent text-gray-900 transition-colors hover:bg-black/5 dark:text-white dark:hover:bg-white/10">
            <IonIcon icon={chevronBackOutline} className="text-2xl" />
          </button>
          <div className="flex gap-1">
            <button onClick={handleShare} className="flex h-10 w-10 items-center justify-center rounded-full bg-transparent text-gray-600 transition-colors hover:bg-black/5 dark:text-gray-300 dark:hover:bg-white/10">
              <IonIcon icon={shareOutline} className="text-xl" />
            </button>
            <button onClick={handleToggleSave} className={`flex h-10 w-10 items-center justify-center rounded-full bg-transparent transition-colors hover:bg-black/5 dark:hover:bg-white/10 ${isSaved ? 'text-orange-500' : 'text-gray-600 dark:text-gray-300'}`}>
              <IonIcon icon={isSaved ? bookmark : bookmarkOutline} className="text-xl" />
            </button>
          </div>
        </div>

        <div className="mx-auto w-full max-w-2xl px-4 md:px-0">
          {/* Gallery */}
          <ProductGallery
            images={images}
            title={product.title}
            condition={product.condition}
            quantity={product.quantity}
            onOpen={openGallery}
          />

          {/* Title + price */}
          <div className="pb-2 pt-6">
            <h1 className="text-lg sm:text-xl font-bold leading-snug text-gray-900 dark:text-white">{product.title}</h1>
            <div className="mt-2.5 flex items-end gap-3">
              <p className="text-2xl font-bold text-orange-500">{naira(displayPrice)}</p>
              {product.slashed_price && Number(product.slashed_price) > displayPrice && (
                <p className="mb-0.5 text-base font-semibold text-gray-400 line-through">{naira(Number(product.slashed_price))}</p>
              )}
            </div>

            <div className="mt-4 flex flex-col items-start gap-x-6 gap-y-3 border-b border-gray-100 pb-5 text-xs font-bold text-gray-500 dark:border-gray-800 sm:flex-row sm:flex-wrap sm:items-center">
              <div className="flex items-center gap-1">
                <IonIcon icon={schoolOutline} className="text-base text-gray-400" />
                <span className="uppercase tracking-wide">{uniShort || product.campus}</span>
              </div>
              <div className="flex items-center gap-1">
                <IonIcon icon={locationOutline} className="text-base text-gray-400" />
                <span>{product.specific_location}</span>
              </div>
              <div className="flex items-center gap-1">
                <VanIcon className="w-4 h-4 text-gray-400" />
                {product.delivery_available ? (
                  <span className="text-green-600 dark:text-green-400">
                    Delivery available{product.delivery_area && DELIVERY_AREA_LABELS[product.delivery_area] ? ` · ${DELIVERY_AREA_LABELS[product.delivery_area]}` : ''}
                  </span>
                ) : (
                  <span>Pickup only</span>
                )}
              </div>
              <div className="flex items-center gap-1">
                <IonIcon icon={timeOutline} className="text-base text-gray-400" />
                <span>Posted {timeAgo(product.created_at)}</span>
              </div>
              <div className="flex items-center gap-1">
                <IonIcon icon={eyeOutline} className="text-base text-gray-400" />
                <span>{viewsCount ?? 0} views</span>
              </div>
            </div>
          </div>

          {/* Specs + description */}
          <div className="space-y-5 py-4">
            {product.specifications && (
              <div className="rounded-2xl border border-[#D4AF37]/20 bg-[#D4AF37]/5 p-4">
                <p className="mb-1.5 text-[10px] font-black uppercase tracking-widest text-[#D4AF37]">Specifications</p>
                <p className="text-sm font-bold leading-relaxed text-gray-900 dark:text-white">{product.specifications}</p>
              </div>
            )}
            <div>
              <p className="mb-2 text-[10px] font-black uppercase tracking-widest text-gray-500">Description</p>
              <p className="whitespace-pre-wrap text-sm leading-relaxed text-gray-700 dark:text-gray-300">{product.description}</p>
            </div>
          </div>

          {/* Seller: profile -> stats -> recent reviews -> rate this seller */}
          <div className="mt-2 border-t border-gray-100 py-6 dark:border-gray-800">
            <p className="mb-4 text-[10px] font-black uppercase tracking-widest text-gray-500">About the Seller</p>

            {seller === undefined && (
              <div>
                <div className="mb-6 flex items-center gap-3">
                  <Skeleton className="h-12 w-12 rounded-full" />
                  <div className="flex flex-col gap-2">
                    <Skeleton className="h-4 w-32 rounded-full" />
                    <Skeleton className="h-3 w-24 rounded-full" />
                  </div>
                </div>
                <Skeleton className="h-20 w-full rounded-2xl" />
              </div>
            )}

            {seller && (
              <div className="bg-transparent p-1">
                <div className="mb-4 flex items-start justify-between">
                  <div className="flex cursor-pointer items-center gap-3" onClick={() => goTo(`/profile?id=${product.seller_id}`)}>
                    <Avatar src={seller.avatar_url} name={seller.full_name} size="lg" />
                    <div>
                      <div className="flex items-center gap-1.5">
                        <h3 className="font-black text-gray-900 hover:underline dark:text-white">{seller.full_name}</h3>
                        <Badge isVerified={seller.is_verified} />
                      </div>
                      {seller.is_admin ? (
                        <p className="mt-1 text-[10px] font-black uppercase tracking-[0.14em] text-orange-500 leading-none">
                          Official Account
                        </p>
                      ) : seller.is_verified ? (
                        <p className="mt-1 text-[10px] font-black uppercase tracking-[0.14em] text-green-600 dark:text-green-400 leading-none">
                          Verified student
                        </p>
                      ) : null}
                      <p className="mt-0.5 text-xs font-bold text-gray-500">
                        @{seller.username || seller.full_name?.split(' ')[0]?.toLowerCase() || 'seller'} • Joined {joinYear}
                      </p>
                    </div>
                  </div>
                </div>

                <div className="scrollbar-hide mb-6 flex items-center gap-4 overflow-x-auto bg-transparent py-2 sm:gap-6">
                  <div>
                    <p className="mb-1 text-[10px] font-black uppercase tracking-widest text-gray-500">Rating</p>
                    <div className="flex items-center gap-1.5">
                      <IonIcon icon={star} className="text-lg text-[#D4AF37]" />
                      <span className="text-lg font-black leading-none text-gray-900 dark:text-white">{seller.average_rating || 0}</span>
                    </div>
                  </div>
                  <div className="h-8 w-px bg-gray-200 dark:bg-gray-700"></div>
                  <div>
                    <p className="mb-1 text-[10px] font-black uppercase tracking-widest text-gray-500">Reviews</p>
                    <span className="text-lg font-black leading-none text-gray-900 dark:text-white">{seller.total_reviews || 0}</span>
                  </div>
                  <div className="h-8 w-px bg-gray-200 dark:bg-gray-700"></div>
                  <div>
                    <p className="mb-1 text-[10px] font-black uppercase tracking-widest text-gray-500">Sales</p>
                    <span className="text-lg font-black leading-none text-gray-900 dark:text-white">{sellerStats?.sales ?? 0}</span>
                  </div>
                  <div className="h-8 w-px bg-gray-200 dark:bg-gray-700"></div>
                  <div>
                    <p className="mb-1 text-[10px] font-black uppercase tracking-widest text-gray-500">Disputes</p>
                    <span className="text-lg font-black leading-none text-gray-900 dark:text-white">{sellerStats?.disputes ?? 0}</span>
                  </div>
                </div>

                {reviews.length > 0 && (
                  <div className="mb-6 border-t border-gray-100 pt-5 dark:border-gray-800">
                    <h4 className="mb-2 text-sm font-black">Recent Reviews</h4>
                    <div className="divide-y divide-gray-100 dark:divide-gray-800">
                      {visibleReviews.map((review) => (
                        <div key={review.id} className="bg-transparent py-3">
                          <div className="mb-2 flex items-center justify-between">
                            <div className="flex items-center gap-2">
                              <Avatar src={review.buyer?.avatar_url} name={review.buyer?.full_name || 'Buyer'} size="sm" />
                              <span className="text-xs font-bold">{review.buyer?.full_name || 'Verified Buyer'}</span>
                            </div>
                            <div className="flex text-xs text-[#D4AF37]">
                              {[...Array(review.rating)].map((_, i) => <IonIcon key={i} icon={star} />)}
                            </div>
                          </div>
                          {review.review_text && <p className="text-sm text-gray-600 dark:text-gray-300">{review.review_text}</p>}
                        </div>
                      ))}
                    </div>
                    {reviews.length > PAGE_SIZE && (
                      visibleReviewCount < reviews.length ? (
                        <button onClick={() => setVisibleReviewCount((c) => c + PAGE_SIZE)} className="mt-2 text-xs font-bold text-orange-500 hover:underline">
                          Show more..
                        </button>
                      ) : (
                        <button onClick={() => setVisibleReviewCount(PAGE_SIZE)} className="mt-2 text-xs font-bold text-orange-500 hover:underline">
                          Show less
                        </button>
                      )
                    )}
                  </div>
                )}

                <RateSeller onSubmit={submitSellerReview} showToast={showToast} />
              </div>
            )}
          </div>

          {/* Product Q&A */}
          <div className="mt-2 border-t border-gray-100 py-6 dark:border-gray-800">
            <div className="bg-transparent p-1">
              <h3 className="mb-2 border-b border-gray-100 pb-3 text-lg font-black text-gray-900 dark:border-gray-800 dark:text-white">Product Q&A</h3>

              {questionsData === undefined ? (
                // still loading: don't flash "No questions yet" while the thread is on its way
                <div className="space-y-3 py-4">
                  <Skeleton className="h-4 w-1/3 rounded-full" />
                  <Skeleton className="h-10 w-full rounded-2xl" />
                </div>
              ) : topQuestions.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-6 text-center">
                  <IonIcon icon={chatbubblesOutline} className="mb-2 text-4xl text-gray-300 dark:text-gray-700" />
                  <p className="text-sm font-bold text-gray-500">No questions yet. Be the first to ask!</p>
                </div>
              ) : (
                <div className="divide-y divide-gray-100 dark:divide-gray-800">
                  {visibleQuestions.map((question) => (
                    <div key={question.id} className="py-3">
                      <div className="mb-1.5 flex items-center gap-2">
                        <Avatar src={question.user?.avatar_url} name={question.user?.full_name || 'User'} size="sm" />
                        <p className="text-xs font-bold text-gray-900 dark:text-white">{question.user?.full_name || 'Buyer'}</p>
                      </div>
                      <p className="ml-8 text-sm text-gray-700 dark:text-gray-300">{question.content}</p>

                      {(repliesByParent[question.id] || []).map((reply) => {
                        const isSellerReply = reply.user_id === product.seller_id;
                        return (
                          <div key={reply.id} className={`ml-8 mt-2 border-l-2 pl-3 ${isSellerReply ? 'border-orange-500' : 'border-gray-300 dark:border-gray-700'}`}>
                            <div className="mb-1 flex items-center gap-2">
                              {isSellerReply ? (
                                <span className="rounded-sm bg-orange-100 px-2 py-0.5 text-[10px] font-black uppercase text-orange-500 dark:bg-orange-500/10">Seller Reply</span>
                              ) : (
                                <span className="text-xs font-bold text-gray-900 dark:text-white">{reply.user?.full_name}</span>
                              )}
                            </div>
                            <p className="text-sm text-gray-600 dark:text-gray-400">{reply.content}</p>
                          </div>
                        );
                      })}

                      <div className="ml-8 mt-2">
                        {replyingTo !== question.id ? (
                          <button onClick={() => setReplyingTo(question.id)} className="text-xs font-bold text-gray-400 transition-colors hover:text-orange-500">Reply to thread</button>
                        ) : (
                          <ComposeBox
                            placeholder="Type your reply..."
                            onSubmit={(text) => postQuestion(text, question.id)}
                            onCancel={() => setReplyingTo(null)}
                          />
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {topQuestions.length > PAGE_SIZE && (
                visibleQACount < topQuestions.length ? (
                  <button onClick={() => setVisibleQACount((c) => c + PAGE_SIZE)} className="mb-4 mt-1 text-xs font-bold text-orange-500 hover:underline">
                    Show more..
                  </button>
                ) : (
                  <button onClick={() => setVisibleQACount(PAGE_SIZE)} className="mb-4 mt-1 text-xs font-bold text-orange-500 hover:underline">
                    Show less
                  </button>
                )
              )}

              <div className="mt-2 border-t border-gray-100 bg-transparent pt-4 dark:border-gray-800">
                <p className="mb-2 text-xs font-bold text-gray-500">Ask the seller a question</p>
                <ComposeBox placeholder="Is the item still available?" onSubmit={(text) => postQuestion(text, null)} />
              </div>
            </div>
          </div>

          {/* Buy Now, with the negotiation block underneath */}
          <div className="-mx-4 mt-2 px-4 py-6 md:mx-0 md:px-0">
            <div className="flex flex-col items-center bg-transparent p-1 text-center">
              <div className={`mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-white shadow-sm dark:bg-gray-900 ${isSold ? 'text-gray-400' : 'text-orange-500'}`}>
                <IonIcon icon={shieldCheckmarkOutline} className="text-2xl" />
              </div>
              <h3 className="mb-1 font-black text-gray-900 dark:text-white">Escrow Protected Payment</h3>
              <p className="mb-5 max-w-sm text-xs text-gray-600 dark:text-gray-400">
                Your money is held safely until you receive and inspect the item.
              </p>
              <Button
                onClick={() => goTo(`/buy?id=${product.id}`)}
                disabled={isSold}
                className={`w-full !rounded-full !py-4 !text-lg !font-black transition-all ${
                  isSold
                    ? 'cursor-not-allowed !bg-gray-300 !text-gray-500 !shadow-none dark:!bg-gray-800'
                    : 'shadow-none hover:!bg-orange-600'
                }`}
              >
                {isSold ? 'Item Sold Out' : `Buy Now • ${naira(displayPrice)}`}
              </Button>
            </div>

            {isNegotiable && !isSold && (
              <NegotiationBox
                basePrice={basePrice}
                lastPrice={lastPrice}
                settings={settings}
                onAccepted={setAcceptedOffer}
                showToast={showToast}
              />
            )}
          </div>

          {otherItemsBySeller.length > 0 && (
            <div className="-mx-4 border-t border-gray-100 py-6 dark:border-gray-800 md:mx-0">
              <div className="mb-4 flex items-center justify-between px-4">
                <h3 className="font-black text-gray-900 dark:text-white">More from {seller?.full_name || 'Seller'}</h3>
                <button onClick={() => goTo(`/profile?id=${product.seller_id || seller?.id}`)} className="text-xs font-bold text-orange-500 hover:underline">
                  View All
                </button>
              </div>
              {/* Capture phase: save the scroll position BEFORE the card navigates */}
              <div onClickCapture={saveScroll} className="scrollbar-hide flex snap-x gap-4 overflow-x-auto px-4 pb-4">
                {otherItemsBySeller.map((item) => (
                  <div key={item.id} className="w-[160px] flex-shrink-0 snap-start md:w-[200px]">
                    <MemoProductCard product={item} />
                  </div>
                ))}
              </div>
            </div>
          )}

          {similarItems.length > 0 && (
            <div className="-mx-4 mb-8 border-t border-gray-100 px-4 py-6 dark:border-gray-800 md:mx-0 md:px-0">
              <h3 className="mb-4 font-black text-gray-900 dark:text-white">Similar Listings</h3>
              <div onClickCapture={saveScroll} className="grid grid-cols-2 gap-3 sm:gap-4 md:grid-cols-3">
                {similarItems.map((item) => (
                  <MemoProductCard key={item.id} product={item} />
                ))}
              </div>
            </div>
          )}

          <ReportSection onSubmit={reportListing} />
        </div>
      </React.Fragment>
    );
  }

  return (
    <>
      <Toast {...toast} onClose={hideToast} />

      <ImageViewer images={images} isOpen={isFullScreenGallery} onClose={() => setIsFullScreenGallery(false)} />

      {/* Rubber-band wrapper: stays mounted in every state so the bounce always has its element */}
      <div ref={bounceRef} className="w-full bg-gray-50 pb-10 text-gray-900 dark:bg-background dark:text-white">
        {content}
      </div>

      {/* "Price accepted by seller" modal */}
      {acceptedOffer !== null && product && (
        <div className="fixed inset-0 z-[250] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm" onClick={() => setAcceptedOffer(null)}>
          <div onClick={(e) => e.stopPropagation()} className="w-full max-w-sm rounded-3xl bg-white p-6 text-center shadow-2xl dark:bg-[#171717]">
            <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-full bg-green-500/10 text-green-500">
              <IonIcon icon={checkmarkCircleOutline} className="text-4xl" />
            </div>
            <h3 className="text-lg font-black">Price accepted by seller</h3>
            <p className="mb-4 mt-1 text-xs text-gray-500">Continue to payment to buy at this price.</p>

            <EscrowBreakdown priceLabel="Agreed price" price={acceptedOffer} fees={calcFees(acceptedOffer, settings)} />

            <button
              type="button"
              onClick={() => goTo(`/buy?id=${product.id}&offer=${acceptedOffer}`)}
              style={{ borderRadius: 9999 }}
              className="mt-4 w-full !rounded-full !bg-orange-500 !py-3.5 font-black text-white transition-colors hover:!bg-orange-600"
            >
              Make Payment
            </button>
            <button
              type="button"
              onClick={() => setAcceptedOffer(null)}
              className="mt-3 text-xs font-bold text-gray-500 hover:underline"
            >
              Not now
            </button>
          </div>
        </div>
      )}
    </>
  );
}