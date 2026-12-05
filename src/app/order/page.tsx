// src/app/order/page.tsx
"use client";

import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useSearchParams, useRouter } from 'next/navigation';
import { safeBack } from '@/shared/safeBack';
import useSWR, { mutate as globalMutate } from 'swr';
import { keys, fetchAuthUser } from '@/lib/swr-orders';
import { supabase } from '@/lib/supabase';
import { getUniversityShortName, normalizeUniversityId } from '@/constants/universities';
import { useInstitutions } from '@/shared/hooks/useInstitutions';
import { Avatar } from '@/shared/Avatar';
import { Badge } from '@/shared/Badge';
import { Skeleton } from '@/shared/Skeleton/Skeleton';
import { Button } from '@/shared/Button';
import { ImageViewer } from '@/shared/ImageViewer/ImageViewer';
import { Toast, useToast } from '@/shared/Toast/Toast';
import { effectiveTxStatus } from '@/lib/txStatus';
import { IonIcon } from '@/shared/Icon/Icon';
import { Haptics, ImpactStyle } from '@capacitor/haptics';
import {
  chevronBackOutline,
  callOutline,
  star,
  schoolOutline,
  locationOutline,
  timeOutline,
  logoWhatsapp,
  chatbubbleEllipsesOutline,
  expandOutline,
  imageOutline,
  receiptOutline,
  checkmarkCircle,
  walletOutline,
  alertCircleOutline
} from 'ionicons/icons';

/* ---------------------------------------------------------------------------
 * Data layer (SWR)
 * Fetchers THROW on error so SWR keeps showing the last good data.
 * ------------------------------------------------------------------------- */

type OrderBundle = { transaction: any; product: any | null; seller: any | null; buyer: any | null; contactWhatsapp: string | null };

// Only the columns this page renders. The transaction keeps '*' because
// effectiveTxStatus() decides the displayed status from fields not visible here.
// whatsapp is NOT in these lists: no client role can SELECT it from the
// users table (column grants). The other party's number comes from the
// get_counterparty_contact() RPC in fetchOrder below — the viewer is one
// party and only ever needs the OTHER party's number.
const PRODUCT_COLUMNS = 'id,title,images,university_id,campus,specific_location,specifications,description';
const SELLER_COLUMNS = 'id,full_name,avatar_url,is_verified,average_rating,total_reviews';
const BUYER_COLUMNS = 'id,full_name,avatar_url,is_verified,average_rating,total_reviews';

const parseImages = (raw: unknown): string[] => {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [raw];
    } catch {
      return [raw];
    }
  }
  return [];
};

/** "18h 23m left" for an inspection deadline (static — re-rendered on revalidate). */
const windowLeftLabel = (endsAtIso: string): string => {
  const ms = new Date(endsAtIso).getTime() - Date.now();
  if (ms <= 0) return 'ended';
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return h > 0 ? `${h}h ${m}m left` : `${m}m left`;
};

// Returns null when the order doesn't exist, throws when the request itself fails
const fetchOrder = async (ref: string): Promise<OrderBundle | null> => {
  const { data: transaction, error: txError } = await supabase
    .from('transactions')
    .select('*')
    .eq('reference', ref)
    .maybeSingle();
  if (txError) throw txError;
  if (!transaction) return null;

  // Product, seller and buyer only depend on the transaction, so fetch them in parallel.
  // The counterparty's WhatsApp number comes from get_counterparty_contact(),
  // which returns the OTHER party's number for this reference (or null when
  // the caller is not a party) — the users table itself never exposes it.
  // Its failure is NOT fatal: the order still loads, the number just shows
  // as unavailable (e.g. before the SQL has been run in the dashboard).
  const buyerId = (transaction as any).buyer_id || (transaction as any).user_id;
  const [productRes, sellerRes, buyerRes, contactRes] = await Promise.all([
    transaction.product_id
      ? supabase.from('products').select(PRODUCT_COLUMNS).eq('id', transaction.product_id).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    transaction.seller_id
      ? supabase.from('users').select(SELLER_COLUMNS).eq('id', transaction.seller_id).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    buyerId
      ? supabase.from('users').select(BUYER_COLUMNS).eq('id', buyerId).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    supabase.rpc('get_counterparty_contact', { p_ref: ref }),
  ]);
  if (productRes.error) throw productRes.error;
  if (sellerRes.error) throw sellerRes.error;
  if (buyerRes.error) throw buyerRes.error;

  return {
    transaction,
    product: productRes.data ? { ...productRes.data, images: parseImages(productRes.data.images) } : null,
    seller: sellerRes.data ?? null,
    buyer: buyerRes.data ?? null,
    contactWhatsapp: contactRes.error ? null : ((contactRes.data as string | null) ?? null),
  };
};

export default function OrderDetails() {
  const searchParams = useSearchParams();
  const txRef = searchParams.get('ref') || searchParams.get('id');
  const router = useRouter();

  // 1) Who is the user? (global per-session, no need to refetch on every focus)
  const {
    data: currentUser,
    error: authError,
    isLoading: userLoading,
    mutate: mutateAuth,
  } = useSWR(keys.authUser(), fetchAuthUser, { revalidateOnFocus: false });

  // 2) The order. Key is null until the user id and ref are both known, so nothing fetches early.
  const orderKey = keys.orderDetails(currentUser?.id, txRef);
  const {
    data: order,
    error: orderError,
    mutate: mutateOrder,
  } = useSWR(orderKey, () => fetchOrder(txRef!));

  const transaction = order?.transaction ?? null;
  const product = order?.product ?? null;
  const seller = order?.seller ?? null;
  const buyer = order?.buyer ?? null;

  // Institution short name: from the DB list (all institutions, so a stored
  // id still resolves after deactivation); hardcoded list as fallback.
  const { institutions } = useInstitutions();
  const uniShort = institutions.find((u) => u.id === normalizeUniversityId(product?.university_id))?.shortName
    ?? getUniversityShortName(product?.university_id);
  // The OTHER party's WhatsApp number (from the RPC, never from the users
  // table). contactPerson is that same other party, so this is their number.
  const contactWhatsapp = order?.contactWhatsapp ?? null;

  // Role: the seller sees the Sold view (buyer card, no buyer actions);
  // the buyer sees the existing view (confirm receipt, raise dispute).
  const isSeller = !!currentUser && !!transaction && currentUser.id === transaction.seller_id;
  // The "other party" whose contact card this page shows.
  const contactPerson = isSeller ? buyer : seller;
  const buyerFirstName = buyer?.full_name?.split(' ')[0] || 'The buyer';
  // Money math: the buyer paid totalCharge (item + buyer fee); the seller's
  // payout is item_price - seller_fee_owed, snapshotted in the escrow metadata.
  const md = (transaction?.metadata ?? {}) as any;
  const sellerNet =
    md.item_price != null ? Math.max(0, Number(md.item_price) - Number(md.seller_fee_owed ?? 0)) : null;
  const sellerPayout = (sellerNet ?? (transaction ? Math.abs(transaction.amount) : 0)).toLocaleString();
  const sellerFee = Number(md.seller_fee_owed ?? 0);

  // Not signed in -> login
  useEffect(() => {
    if (currentUser === null) router.push('/login');
  }, [currentUser, router]);

  // Portal guard: the bottom action bar renders into <body> (see below),
  // which only exists on the client — never during SSR.
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);

  // Spinner/skeleton only when nothing is cached. `order === undefined` means "never loaded";
  // `null` means "loaded, and the order doesn't exist". Once visited, the page shows instantly
  // from cache and refreshes quietly in the background.
  const showSkeleton =
    order === undefined &&
    !orderError &&
    !authError &&
    (userLoading || currentUser === null || !!orderKey);

  const { toast, showToast, hideToast } = useToast();

  // Party check: only the buyer or the seller of this order may see it —
  // the page shows price, payout and the other party's WhatsApp number.
  // Anyone else is bounced before the details render.
  const partyBouncedRef = useRef(false);
  useEffect(() => {
    if (!currentUser || !transaction || partyBouncedRef.current) return;
    const buyerId = (transaction as any).buyer_id || (transaction as any).user_id;
    if (currentUser.id !== buyerId && currentUser.id !== transaction.seller_id) {
      partyBouncedRef.current = true;
      showToast('You do not have access to this order.', 'error');
      router.replace('/messages');
    }
  }, [currentUser, transaction, router]); // eslint-disable-line react-hooks/exhaustive-deps

  const [currentImageIndex, setCurrentImageIndex] = useState(0);
  const [viewerOpen, setViewerOpen] = useState(false);
  const [viewerIndex, setViewerIndex] = useState(0);

  // Rubber-band bounce. The wrapper only exists once the order has loaded, so `ready`
  // delays attaching the listeners until then. Fixed bars stay outside the wrapper.
  const bounceRef = useRef<HTMLDivElement>(null);

  // The status this order should DISPLAY (refund rows from a cancelled order count as cancelled)
  const status = transaction ? effectiveTxStatus(transaction) : '';
  const isCancelled = status === 'cancelled';
  const isCompleted = status === 'successful' || status === 'completed';
  const contactLocked = isCompleted || isCancelled;

  // The 24-hour inspection window (stamped when the buyer confirms receipt).
  const inspectionEndsAt: string | null = (transaction?.metadata as any)?.inspection_ends_at ?? null;
  // The window has ended when the stamped deadline has passed. The existing
  // once-a-minute tick below re-renders this page, so the label, the banner
  // and the Raise Dispute button flip without a refresh.
  const windowEnded = inspectionEndsAt ? new Date(inspectionEndsAt).getTime() <= Date.now() : false;
  // A sponsorship / verification fee is not a product order: no item, no
  // seller, no delivery. It gets a receipt view, not the order layout.
  const isFeeTx = !!transaction && (/^(MONFEE|VERFEE)-/.test(String(transaction.reference)) || !transaction.product_id);

  // Ticks the "Xh Ym left" label once a minute while the window is running.
  const [, setWindowTick] = useState(0);
  useEffect(() => {
    if (!inspectionEndsAt || status !== 'pending') return;
    const t = window.setInterval(() => setWindowTick((n) => n + 1), 60_000);
    return () => window.clearInterval(t);
  }, [inspectionEndsAt, status]);

  // Handover code: the buyer sees their 6-digit code (created on demand
  // by the RPC) until receipt is confirmed; the seller enters it to
  // confirm the handover, which starts the inspection window.
  const handoverKey = !isSeller && status === 'pending' && !inspectionEndsAt && transaction
    ? ['handover-code', transaction.reference]
    : null;
  const { data: handoverCode } = useSWR(handoverKey, async ([, ref]: [string, string]) => {
    const { data, error } = await supabase.rpc('get_or_create_handover_code', { p_transaction_ref: ref });
    if (error) throw error;
    return data as string | null;
  });

  const [handoverInput, setHandoverInput] = useState('');
  const [confirmingHandover, setConfirmingHandover] = useState(false);
  // H-09: the seller's own handover claim — "I handed over the item".
  // Once claimed, the buyer can no longer self-serve cancel (they must
  // raise a dispute instead). The claim does NOT start the inspection
  // window — only the buyer's code confirm (above) or the buyer's
  // receipt confirm does that.
  const [claimingHandover, setClaimingHandover] = useState(false);
  const handoverClaimed = !!(md as any).seller_handover_claimed_at;

  const handleClaimHandover = async () => {
    if (claimingHandover || !transaction) return;
    setClaimingHandover(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const res = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/claim-handover`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session?.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ transactionRef: transaction.reference }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not record the handover');
      showToast('Handover noted. The buyer can no longer cancel this order — if there is a problem they can raise a dispute.', 'success');
      mutateOrder();
    } catch (error: any) {
      showToast(error.message || 'Could not record the handover', 'error');
    } finally {
      setClaimingHandover(false);
    }
  };

  const handleConfirmHandover = async () => {
    if (confirmingHandover || !transaction) return;
    const code = handoverInput.trim();
    if (code.length !== 6) {
      showToast('Enter the 6-digit code from the buyer', 'error');
      return;
    }
    setConfirmingHandover(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const res = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/confirm-handover`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session?.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ transactionRef: transaction.reference, code }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not confirm the handover');
      showToast('Handover confirmed. The inspection window has started.', 'success');
      setHandoverInput('');
      mutateOrder();
    } catch (error: any) {
      showToast(error.message || 'Could not confirm the handover', 'error');
    } finally {
      setConfirmingHandover(false);
    }
  };

  const images: string[] = product?.images?.length > 0 ? product.images : [];

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) =>
    setCurrentImageIndex(Math.round(e.currentTarget.scrollLeft / e.currentTarget.offsetWidth));

  const openViewer = (index: number) => {
    setViewerIndex(index);
    setViewerOpen(true);
  };

  // Clipboard API can be missing/blocked in webviews, so fall back to execCommand
  const writeToClipboard = async (text: string) => {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* fall through to legacy copy */ }

    try {
      const el = document.createElement('textarea');
      el.value = text;
      el.setAttribute('readonly', '');
      el.style.position = 'fixed';
      el.style.opacity = '0';
      document.body.appendChild(el);
      el.select();
      el.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      document.body.removeChild(el);
      return ok;
    } catch {
      return false;
    }
  };

  const copyPhoneNumber = async () => {
    if (contactLocked || !contactWhatsapp) return;
    const ok = await writeToClipboard(contactWhatsapp);
    if (ok) {
      // Light tap confirms the copy; harmlessly ignored where haptics aren't supported (web)
      Haptics.impact({ style: ImpactStyle.Light }).catch(() => {});
      showToast('Phone number copied');
    }
    else showToast('Could not copy number', 'error');
  };

  const openWhatsApp = () => {
    if (contactLocked || !contactWhatsapp) return;
    const text = isSeller
      ? encodeURIComponent(`Hi ${contactPerson.full_name}, thanks for buying my ${product?.title} on Vendi! When would you like to meet up to inspect it?`)
      : encodeURIComponent(`Hi ${contactPerson.full_name}, I just purchased your ${product?.title} on Vendi. I'd like to arrange a meetup to inspect and pick it up!`);
    const formattedPhone = contactWhatsapp.startsWith('0') ? '234' + contactWhatsapp.slice(1) : contactWhatsapp;
    window.open(`https://wa.me/${formattedPhone}?text=${text}`, '_blank');
  };

  const retry = () => {
    mutateAuth();
    mutateOrder();
  };

  if (showSkeleton) {
    return (
      <div className="w-full min-h-screen bg-gray-50 dark:bg-background pb-32 animate-pulse">
        {/* No pt-safe: the app shell already pads the status bar */}
        <div className="w-full bg-gray-50 dark:bg-background">
          <div className="flex items-center justify-between px-3 py-1.5">
            <div className="flex items-center gap-2">
              <Skeleton className="w-7 h-7 !rounded-full" />
              <div className="space-y-1.5">
                <Skeleton className="w-24 h-3 !rounded-md" />
                <Skeleton className="w-16 h-2 !rounded-md" />
              </div>
            </div>
            <Skeleton className="w-20 h-4 !rounded-full" />
          </div>
        </div>

        <div className="max-w-2xl mx-auto px-4 mt-2 space-y-6">
          <Skeleton className="w-full aspect-[4/3] !rounded-3xl" />
          <div className="space-y-3 px-1">
            <Skeleton className="w-3/4 h-6 !rounded-xl" />
            <Skeleton className="w-1/3 h-7 !rounded-xl" />
            <Skeleton className="w-full h-10 !rounded-2xl mt-4" />
          </div>
          <Skeleton className="w-full h-24 !rounded-2xl" />
        </div>
      </div>
    );
  }

  if (!transaction) {
    // A failed request with nothing cached is different from an order that doesn't exist
    const failed = !!(orderError || authError);
    return (
      <div className="w-full h-screen flex flex-col items-center justify-center text-gray-500 pb-20 px-4 text-center bg-gray-50 dark:bg-background">
        <IonIcon icon={receiptOutline} className="text-5xl mb-4 text-gray-300 dark:text-gray-600" />
        <p className="text-base font-bold text-gray-800 dark:text-gray-200">
          {failed ? "Couldn't load this order." : 'Order Details not found.'}
        </p>
        <p className="text-xs text-gray-400 mt-1 max-w-[240px]">
          {failed
            ? 'Check your connection and try again.'
            : 'This transaction may have been removed or does not exist.'}
        </p>
        {failed && (
          <Button onClick={retry} className="mt-6 px-8 !py-3 !rounded-full">Try Again</Button>
        )}
        <Button onClick={() => router.back()} className={`${failed ? 'mt-3' : 'mt-6'} px-8 !py-3 !rounded-full`}>Go Back</Button>
      </div>
    );
  }

  // Non-parties render nothing while the redirect above lands — the
  // order details (price, payout, phone numbers) must never paint for them.
  const gateBuyerId = (transaction as any)?.buyer_id || (transaction as any)?.user_id;
  if (currentUser && transaction && currentUser.id !== gateBuyerId && currentUser.id !== transaction.seller_id) {
    return null;
  }

  // FEE RECEIPT — a sponsorship or verification fee is not a product order.
  // It gets a simple receipt (no item, no seller, no delivery, no Confirm
  // or Raise buttons) instead of the order layout.
  if (isFeeTx) {
    const feeKind = String(transaction.reference).startsWith('VERFEE-') ? 'Verification fee' : 'Sponsorship fee';
    const feeTitle = String(transaction.title || feeKind);
    const feeStatus = status === 'pending' ? 'Processing' : status === 'successful' || status === 'completed' ? 'Paid' : status;
    return (
      <div className="w-full min-h-screen bg-gray-50 dark:bg-background text-gray-900 dark:text-white pb-32 selection:bg-orange-500/30">
        <Toast {...toast} onClose={hideToast} />
        <header className="sticky top-0 left-0 right-0 z-50 w-full bg-gray-50 dark:bg-background">
          <div className="flex w-full items-center justify-between px-3 py-1.5">
            <div className="flex items-center gap-1 min-w-0">
              <button onClick={() => safeBack(router)} aria-label="Back" className="p-1.5 -ml-1.5 text-gray-900 dark:text-white active:scale-95 transition-transform">
                <IonIcon icon={chevronBackOutline} className="text-2xl block" />
              </button>
              <div className="min-w-0">
                <h1 className="text-[13px] font-bold leading-tight text-gray-900 dark:text-white">Receipt</h1>
                <p className="text-[10px] leading-tight text-gray-500 dark:text-gray-400 font-medium tracking-wide truncate">{transaction.reference}</p>
              </div>
            </div>
            <span className="text-[10px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">
              {feeStatus}
            </span>
          </div>
        </header>

        <div className="max-w-2xl mx-auto w-full px-4 mt-6 space-y-5">
          <div className="px-1">
            <div className="flex items-start gap-3">
              <IonIcon icon={receiptOutline} className="text-4xl text-orange-500 shrink-0 mt-0.5" />
              <div className="min-w-0">
                <h2 className="text-xl font-black tracking-tight text-gray-900 dark:text-white">{feeTitle}</h2>
                <p className="mt-1.5 text-2xl font-black text-orange-500 tracking-tight">₦{Math.abs(transaction.amount).toLocaleString()}</p>
                <p className="text-sm text-gray-600 dark:text-gray-300 mt-2 leading-relaxed">
                  This is a {feeKind.toLowerCase()} — a platform fee, not a product purchase. There is no item to inspect, no seller to meet, and nothing to confirm or dispute.
                </p>
              </div>
            </div>
          </div>

          <div className="px-1 space-y-3">
            <div className="flex items-center justify-between text-sm">
              <span className="text-gray-500 dark:text-gray-400 font-medium">Date</span>
              <span className="font-bold text-gray-900 dark:text-white">{new Date(transaction.created_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}</span>
            </div>
            <div className="flex items-center justify-between text-sm">
              <span className="text-gray-500 dark:text-gray-400 font-medium">Reference</span>
              <span className="font-bold text-gray-900 dark:text-white break-all text-right">{transaction.reference}</span>
            </div>
            <div className="flex items-center justify-between text-sm">
              <span className="text-gray-500 dark:text-gray-400 font-medium">Status</span>
              <span className="font-bold text-gray-900 dark:text-white">{feeStatus}</span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const chatPartnerId = currentUser?.id === transaction.seller_id
    ? (transaction.buyer_id || transaction.user_id)
    : transaction.seller_id;

  const statusColor =
    status === 'pending' ? 'text-orange-500'
    : isCompleted ? 'text-green-500'
    : 'text-red-500';

  // 'successful' is what release-due-escrows stamps — show it as Completed,
  // never the raw status string. While the inspection is running the buyer
  // already has the item, so "Awaiting Delivery" is wrong: the money is
  // what is awaited now.
  const statusLabel =
    isCompleted ? 'Completed'
    : status === 'pending'
      ? inspectionEndsAt
        ? windowEnded
          ? 'Awaiting Release'
          : (isSeller ? 'Payment Secured' : 'In Inspection')
        : (isSeller ? 'Payment Secured' : 'Awaiting Delivery')
      : status === 'disputed' ? 'Disputed'
      : status;
  const isDisputed = status === 'disputed';

  const disabledBtn = 'opacity-40 cursor-not-allowed pointer-events-none';

  return (
    <div className="w-full min-h-screen bg-gray-50 dark:bg-background text-gray-900 dark:text-white pb-40 selection:bg-orange-500/30">

      <Toast {...toast} onClose={hideToast} />

      {/* Shared full-screen viewer (swipe, pinch-zoom, swipe-to-close, back-button safe) */}
      <ImageViewer
        images={images}
        isOpen={viewerOpen}
        initialIndex={viewerIndex}
        onClose={() => setViewerOpen(false)}
      />

      {/* Everything that scrolls bounces together. Fixed elements (the bottom bar) stay outside. */}
      <div ref={bounceRef}>

      {/* HEADER: solid theme colour, flush to the top (no pt-safe, the app shell pads the status bar) */}
      <header className="sticky top-0 left-0 right-0 z-50 w-full bg-gray-50 dark:bg-background">
        <div className="flex w-full items-center justify-between px-3 py-1.5">
          <div className="flex items-center gap-1 min-w-0">
            <button onClick={() => safeBack(router)} aria-label="Back" className="p-1.5 -ml-1.5 text-gray-900 dark:text-white active:scale-95 transition-transform">
              <IonIcon icon={chevronBackOutline} className="text-2xl block" />
            </button>
            <div className="min-w-0">
              <h1 className="text-[13px] font-bold leading-tight text-gray-900 dark:text-white">Order Details</h1>
              <p className="text-[10px] leading-tight text-gray-500 dark:text-gray-400 font-medium tracking-wide truncate">{transaction.reference}</p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 pl-3 shrink-0">
            {status === 'pending' && <span className="w-1.5 h-1.5 rounded-full bg-orange-500 animate-pulse"></span>}
            <span className={`text-[10px] font-bold uppercase tracking-wider ${statusColor}`}>
              {statusLabel}
            </span>
          </div>
        </div>
      </header>

      <div className="max-w-2xl mx-auto w-full px-4 mt-2 space-y-5">

        {/* SELLER HERO — sold / completed / disputed states, buyer never sees this */}
        {isSeller && status === 'pending' && (
          <div className="px-1">
            <div className="flex items-start gap-3">
              <IonIcon icon={checkmarkCircle} className="text-4xl text-green-500 shrink-0 mt-0.5" />
              <div className="min-w-0">
                <h2 className="text-xl font-black tracking-tight text-gray-900 dark:text-white">Your item has been sold!</h2>
                <p className="text-sm text-gray-600 dark:text-gray-300 mt-1 leading-relaxed">
                  {buyerFirstName} has paid — your payout is <span className="font-bold text-gray-900 dark:text-white">₦{sellerPayout}</span>
                  {sellerFee > 0 ? ` (after the ₦${sellerFee.toLocaleString()} Vendi fee)` : ''}, released 2 minutes after they confirm receipt, if no dispute is raised. {/* TEST ONLY — revert to "24 hours" before launch */}
                </p>
              </div>
            </div>
          </div>
        )}

        {isSeller && isCompleted && (
          <div className="px-1">
            <div className="flex items-start gap-3">
              <IonIcon icon={checkmarkCircle} className="text-4xl text-green-500 shrink-0 mt-0.5" />
              <div className="min-w-0">
                <h2 className="text-xl font-black tracking-tight text-gray-900 dark:text-white">Order completed</h2>
                <p className="text-sm text-gray-600 dark:text-gray-300 mt-1 leading-relaxed">
                  <span className="font-bold text-gray-900 dark:text-white">₦{sellerPayout}</span> has been released
                  to your wallet. Nice sale!
                </p>
              </div>
            </div>
          </div>
        )}

        {isDisputed && (
          <div className="px-1">
            <div className="flex items-start gap-3">
              <IonIcon icon={alertCircleOutline} className="text-4xl text-red-500 shrink-0 mt-0.5" />
              <div className="min-w-0 flex-1">
                <h2 className="text-xl font-black tracking-tight text-gray-900 dark:text-white">This order is under dispute</h2>
                <p className="text-sm text-gray-600 dark:text-gray-300 mt-1 leading-relaxed">
                  {isSeller
                    ? 'The funds stay locked in escrow until the dispute is resolved. We\'ll keep you posted.'
                    : 'Your payment stays locked in escrow until the dispute is resolved.'}
                </p>
                <button
                  onClick={() => router.push(`/dispute?ref=${transaction.reference}`)}
                  className="!mt-3 !inline-flex items-center !bg-gray-100 dark:!bg-gray-800 text-gray-900 dark:text-white font-bold !py-2.5 !px-5 !rounded-full text-sm transition-all active:scale-[0.98]"
                >
                  View dispute
                </button>
              </div>
            </div>
          </div>
        )}

        {/* INSPECTION WINDOW — the buyer confirmed; the money releases when it ends */}
        {status === 'pending' && inspectionEndsAt && (
          <div className="px-1">
            <div className="flex gap-3 rounded-2xl p-4 bg-orange-50 dark:bg-orange-900/20">
              <IonIcon icon={timeOutline} className="text-2xl text-orange-500 flex-shrink-0" />
              <div>
                <p className="text-sm font-black text-orange-600 dark:text-orange-400">
                  {windowEnded ? 'Inspection window — ended' : `Inspection window — ${windowLeftLabel(inspectionEndsAt)}`}
                </p>
                <p className="text-xs text-gray-600 dark:text-gray-400 font-medium leading-relaxed mt-1">
                  {windowEnded
                    ? 'The window has ended. The payout releases automatically within 15 minutes.'
                    : isSeller
                      ? 'The buyer confirmed receipt. Your payout releases automatically when the window ends, if no dispute is raised.'
                      : 'You confirmed receipt. The money releases to the seller automatically when the window ends, if you raise no dispute. Something wrong? Raise a dispute before then — the payout freezes while the admin reviews it.'}
                </p>
              </div>
            </div>
          </div>
        )}

        {/* HANDOVER CODE - the buyer sees their code, the seller enters it */}
        {!isSeller && status === 'pending' && !inspectionEndsAt && handoverCode && (
          <div className="px-1">
            <div className="rounded-2xl p-4 bg-orange-50 dark:bg-orange-900/20 text-center">
              <p className="text-[10px] font-bold uppercase tracking-widest text-gray-500 dark:text-gray-400">Your handover code</p>
              <p className="text-4xl font-black tracking-[0.3em] text-gray-900 dark:text-white mt-2">{handoverCode}</p>
              <p className="text-xs text-gray-600 dark:text-gray-400 font-medium leading-relaxed mt-2">Show this code to the seller when you collect your item</p>
            </div>
          </div>
        )}

        {isSeller && status === 'pending' && !inspectionEndsAt && (
          <div className="px-1">
            <div className="rounded-2xl p-4 bg-gray-100 dark:bg-gray-800/60">
              <p className="text-sm font-black text-gray-900 dark:text-white">Confirm handover</p>
              <p className="text-xs text-gray-600 dark:text-gray-400 font-medium leading-relaxed mt-1">Ask the buyer for their 6-digit code and enter it here. This starts the inspection window.</p>
              <div className="flex gap-2 mt-3">
                <input
                  value={handoverInput}
                  onChange={(e) => setHandoverInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  placeholder="000000"
                  aria-label="Handover code"
                  className="flex-1 min-w-0 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-2xl px-4 py-3 text-center text-xl font-black tracking-[0.3em] text-gray-900 dark:text-white placeholder:text-gray-300 dark:placeholder:text-gray-600 outline-none focus:border-orange-500"
                />
                <Button
                  onClick={handleConfirmHandover}
                  disabled={confirmingHandover}
                  className="!bg-green-500 hover:!bg-green-600 !rounded-2xl !px-5 !py-3 text-sm font-bold active:scale-[0.98] disabled:opacity-60"
                >
                  {confirmingHandover ? 'Confirming…' : 'Confirm'}
                </Button>
              </div>
              {/* H-09: the seller's own handover claim — for meetups where
                  the buyer never shows the code. Once claimed, the buyer
                  can no longer self-serve cancel; a dispute stays open
                  if there is a real problem. */}
              {handoverClaimed ? (
                <p className="text-xs text-gray-600 dark:text-gray-400 font-medium leading-relaxed mt-3">
                  You confirmed you handed the item over — the buyer can no longer cancel this order.
                </p>
              ) : (
                <button
                  onClick={handleClaimHandover}
                  disabled={claimingHandover}
                  className="w-full mt-3 !bg-gray-100 dark:!bg-gray-800 text-gray-900 dark:text-white font-bold !py-3 !rounded-2xl text-sm transition-all active:scale-[0.98] disabled:opacity-60"
                >
                  {claimingHandover ? 'Recording…' : 'I handed over the item'}
                </button>
              )}
            </div>
          </div>
        )}

        {/* PRODUCT GALLERY */}
        <div className="relative w-full aspect-[4/3] overflow-hidden rounded-3xl cursor-pointer">
          {images.length > 0 ? (
            <>
              <div className="flex w-full h-full overflow-x-auto snap-x snap-mandatory scrollbar-hide" onScroll={handleScroll}>
                {images.map((img, idx) => (
                  <div key={idx} onClick={() => openViewer(idx)} className="min-w-full h-full snap-center relative flex-shrink-0 flex items-center justify-center">
                    <img src={img} alt="Product" className="w-full h-full object-cover" />
                  </div>
                ))}
              </div>
              {images.length > 1 && (
                <div className="absolute bottom-4 left-0 right-0 flex justify-center gap-2 z-10 pointer-events-none">
                  {images.map((_, idx) => (
                    <div key={idx} className={`h-1.5 rounded-full transition-all duration-300 ${currentImageIndex === idx ? 'w-6 bg-white' : 'w-2 bg-white/50'}`} />
                  ))}
                </div>
              )}
              <button
                onClick={(e) => { e.stopPropagation(); openViewer(currentImageIndex); }}
                aria-label="View full screen"
                className="absolute top-3 right-3 p-2 text-white active:scale-95 transition-transform z-10"
              >
                <IonIcon icon={expandOutline} className="text-2xl block" />
              </button>
            </>
          ) : (
            <div className="w-full h-full flex flex-col items-center justify-center text-gray-400">
              <IonIcon icon={imageOutline} className="text-5xl opacity-40" />
            </div>
          )}
        </div>

        {/* ORDER SUMMARY */}
        <div className="px-1">
          <h2 className="text-xl font-bold leading-snug tracking-tight text-gray-900 dark:text-white">{product?.title || 'Marketplace Item'}</h2>
          <p className="mt-1.5 text-2xl font-black text-orange-500 tracking-tight">₦{isSeller ? sellerPayout : Math.abs(transaction.amount).toLocaleString()}</p>

          <div className="flex flex-wrap items-center gap-y-2 gap-x-5 text-xs font-semibold text-gray-500 dark:text-gray-400 mt-4">
            <div className="flex items-center gap-1.5">
              <IonIcon icon={schoolOutline} className="text-base text-gray-400 dark:text-gray-500" />
              <span className="uppercase tracking-wider">{uniShort || product?.campus || 'Campus'}</span>
            </div>
            <div className="flex items-center gap-1.5">
              <IonIcon icon={locationOutline} className="text-base text-gray-400 dark:text-gray-500" />
              <span>{product?.specific_location || 'Campus Meetup'}</span>
            </div>
            <div className="flex items-center gap-1.5">
              <IonIcon icon={timeOutline} className="text-base text-gray-400 dark:text-gray-500" />
              <span>{new Date(transaction.created_at).toLocaleDateString()}</span>
            </div>
          </div>
        </div>

        {/* WHAT HAPPENS NEXT — seller only, pending orders */}
        {isSeller && status === 'pending' && (
          <div className="px-1">
            <p className="text-[10px] text-gray-500 dark:text-gray-400 font-bold uppercase tracking-widest mb-3">What happens next</p>
            <div className="space-y-4">
              {[
                { icon: chatbubbleEllipsesOutline, title: `Chat ${buyerFirstName}`, sub: 'Arrange inspection and agree on a meetup spot.' },
                { icon: checkmarkCircle, title: 'Buyer confirms receipt', sub: 'They confirm in the app after inspecting the item.' },
                { icon: timeOutline, title: '2-minute inspection window', sub: 'The buyer can still raise a dispute in this time. No dispute? The payout releases on its own.' }, // TEST ONLY — revert to "24-hour" before launch
                { icon: walletOutline, title: 'You get paid', sub: `₦${sellerPayout} is released to your wallet.` },
              ].map((step, i) => (
                <div key={i} className="flex items-start gap-3">
                  <div className="w-9 h-9 rounded-full bg-orange-500/10 flex items-center justify-center shrink-0">
                    <IonIcon icon={step.icon} className="text-xl text-orange-500" />
                  </div>
                  <div className="min-w-0 pt-0.5">
                    <p className="text-sm font-bold text-gray-900 dark:text-white leading-tight">{step.title}</p>
                    <p className="text-[13px] text-gray-500 dark:text-gray-400 mt-0.5 leading-snug">{step.sub}</p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* DESCRIPTION BLOCK */}
        {(product?.specifications || product?.description) && (
          <div className="space-y-4 px-1">
            {product?.specifications && (
              <div>
                <p className="text-[10px] text-gray-500 dark:text-gray-400 font-bold uppercase tracking-widest mb-1.5 flex items-center gap-1.5">
                  <IonIcon icon={receiptOutline} className="text-sm" /> Specifications
                </p>
                <p className="font-medium text-sm leading-relaxed text-gray-800 dark:text-gray-200">{product.specifications}</p>
              </div>
            )}
            {product?.description && (
              <div>
                <p className="text-[10px] text-gray-500 dark:text-gray-400 font-bold uppercase tracking-widest mb-1.5">Description</p>
                <p className="text-gray-600 dark:text-gray-300 text-sm leading-relaxed whitespace-pre-wrap">{product.description}</p>
              </div>
            )}
          </div>
        )}

        {/* CONTACT BLOCK — buyer sees the seller, seller sees the buyer */}
        {contactPerson && (
          <div className="px-1 pt-2">
            <p className="text-[10px] text-gray-500 dark:text-gray-400 font-bold uppercase tracking-widest mb-3">
              {isSeller ? 'Meet The Buyer' : 'Meet The Seller'}
            </p>

            <div
              onClick={() => router.push(`/profile?id=${contactPerson.id}`)}
              className="flex items-center gap-3 mb-4 cursor-pointer active:opacity-70 transition-opacity"
            >
              <Avatar src={contactPerson.avatar_url} name={contactPerson.full_name} size="lg" />
              <div>
                <div className="flex items-center gap-1.5">
                  <h3 className="font-bold text-base text-gray-900 dark:text-white tracking-tight">{contactPerson.full_name}</h3>
                  <Badge isVerified={contactPerson.is_verified} />
                </div>
                <div className="flex items-center gap-1.5 text-xs text-[#D4AF37] font-bold mt-0.5">
                  <IonIcon icon={star} /> {contactPerson.average_rating || 0} <span className="text-gray-400 font-medium">({contactPerson.total_reviews || 0} Reviews)</span>
                </div>
              </div>
            </div>

            {/* CANCELLED: no contact options at all (no Vendi Chat, WhatsApp or phone number) */}
            {isCancelled ? (
              <p className="text-[11px] text-gray-400 text-center mt-3">This order was cancelled, so contact options are turned off.</p>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <button
                    disabled={isCompleted}
                    // Warm the room before the tap lands (see inbox row):
                    // hover / touchstart fires ahead of the click, so the
                    // heavy /chats chunk is already loading when the zoom
                    // starts. Next dedupes repeat prefetches for the URL.
                    onMouseEnter={() => { void router.prefetch(`/chats?seller=${chatPartnerId}&ref=${transaction.reference}`); }}
                    onTouchStart={() => { void router.prefetch(`/chats?seller=${chatPartnerId}&ref=${transaction.reference}`); }}
                    onClick={() => {
                      // Pre-seed the partner header (same as the inbox row)
                      // so the room header shows instantly instead of
                      // waiting on a Supabase fetch; SWR revalidates after.
                      if (chatPartnerId) {
                        void globalMutate(['chat-partner', chatPartnerId], { ...contactPerson, id: chatPartnerId }, false);
                      }
                      router.push(`/chats?seller=${chatPartnerId}&ref=${transaction.reference}`);
                    }}
                    className={`!flex items-center justify-center gap-2 !bg-gray-100 dark:!bg-gray-800 text-gray-900 dark:text-white font-bold !py-3 !rounded-2xl text-sm transition-all active:scale-[0.98] ${isCompleted ? disabledBtn : ''}`}
                  >
                    <IonIcon icon={chatbubbleEllipsesOutline} className="text-xl" /> Vendi Chat
                  </button>
                  <button
                    disabled={isCompleted}
                    onClick={openWhatsApp}
                    className={`!flex items-center justify-center gap-2 !bg-[#25D366]/10 text-[#25D366] font-bold !py-3 !rounded-2xl text-sm transition-all active:scale-[0.98] ${isCompleted ? disabledBtn : ''}`}
                  >
                    <IonIcon icon={logoWhatsapp} className="text-xl" /> WhatsApp
                  </button>
                </div>

                {/* Phone number: only available while the order is still pending */}
                {!isCompleted && (
                  <button
                    onClick={copyPhoneNumber}
                    className="!w-full !flex items-center justify-center gap-2 mt-3 text-gray-600 dark:text-gray-300 font-bold !py-3 !rounded-2xl text-sm transition-all active:scale-[0.98]"
                  >
                    <IonIcon icon={callOutline} className="text-xl" />
                    {contactWhatsapp || 'Number unavailable'}
                  </button>
                )}

                {isCompleted && (
                  <p className="text-[11px] text-gray-400 text-center mt-3">This transaction is complete, so contact options are turned off.</p>
                )}
              </>
            )}
          </div>
        )}

        {/* No counterparty loaded (e.g. the contact lookup has not run yet):
            say so instead of hiding the whole section silently. */}
        {!contactPerson && product && (
          <div className="px-1 pt-2">
            <p className="text-[10px] text-gray-500 dark:text-gray-400 font-bold uppercase tracking-widest mb-3">
              {isSeller ? 'Meet The Buyer' : 'Meet The Seller'}
            </p>
            <p className="text-sm text-gray-500 dark:text-gray-400">Contact details are unavailable right now.</p>
            <button onClick={retry} className="text-sm font-bold text-orange-500 active:opacity-70 transition-opacity mt-2">Try again</button>
          </div>
        )}
      </div>

      </div>

      {/* BOTTOM ACTION NAV — buyer only, pending orders only. The seller never
          confirms receipt or raises disputes. Confirm Receipt shows only
          before the buyer confirms; once the window is running, the bar
          shows the countdown + Raise Dispute. A disputed order has no bar
          (the dispute hero above links to it). Portaled to <body>: AppShell's
          rubber-band wrapper gets a CSS transform during overscroll, and a
          transformed ancestor hijacks `fixed` positioning — that is why
          the bar used to ride up with the page. Safe-area padding is unchanged. */}
      {mounted && !isSeller && status === 'pending' && !isFeeTx && createPortal(
        <div className="fixed bottom-0 left-0 right-0 z-[90] bg-gray-50 dark:bg-background p-4 pt-3 pb-[max(1rem,var(--sab))]">
          <div className="max-w-2xl mx-auto space-y-3">
            {inspectionEndsAt ? (
              <p className="text-center text-xs font-bold text-orange-500">
                {windowEnded
                  ? 'Inspection window ended · the money releases to the seller within 15 minutes'
                  : `Inspection window — ${windowLeftLabel(inspectionEndsAt)} · the money releases automatically if no dispute is raised`}
              </p>
            ) : (
              <Button
                onClick={() => router.push(`/order/confirm?ref=${transaction.reference}`)}
                className="w-full !bg-green-500 hover:!bg-green-600 !rounded-full !py-3.5 !text-base !font-bold transition-all active:scale-[0.98]"
              >
                Confirm Receipt
              </Button>
            )}

            {(!inspectionEndsAt || !windowEnded) && (
              <div className="flex gap-3">
                <button onClick={() => router.push(`/dispute?ref=${transaction.reference}`)} className="flex-1 !bg-gray-100 dark:!bg-gray-800/60 text-gray-600 dark:text-gray-300 font-bold !py-3 !rounded-full text-sm transition-all active:scale-[0.98]">
                  Raise Dispute
                </button>
              </div>
            )}
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}