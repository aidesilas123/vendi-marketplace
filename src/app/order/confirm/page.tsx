// src/app/order/confirm/page.tsx
"use client";

import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useSearchParams, useRouter } from 'next/navigation';
import { safeBack } from '@/shared/safeBack';
import useSWR from 'swr';
import { keys, fetchAuthUser, refreshAfterOrderWrite } from '@/lib/swr-orders';
import { supabase } from '@/lib/supabase';
import { Button } from '@/shared/Button';
import { Skeleton } from '@/shared/Skeleton/Skeleton';
import IonIcon from '@/shared/Icon/Icon';
import { chevronBackOutline, shieldCheckmarkOutline, timeOutline, chatbubbleEllipsesOutline } from 'ionicons/icons';

// Lightweight fetcher to get just what the Confirm page needs to show
const fetchOrderSlim = async (ref: string) => {
  const { data: transaction, error: txError } = await supabase
    .from('transactions')
    .select('*')
    .eq('reference', ref)
    .maybeSingle();

  if (txError) throw txError;
  if (!transaction) return null;

  const { data: product } = transaction.product_id
    ? await supabase.from('products').select('id,title').eq('id', transaction.product_id).maybeSingle()
    : { data: null };

  return { transaction, product };
};

/** "23h 15m left" / "1m 23s left" / "ends tomorrow, 10:00" for an inspection deadline.
    Seconds show while under an hour, so the countdown visibly ticks — the
    buyer shows this screen to the seller as proof of confirmation. */
function windowLabel(endsAtIso: string): { left: string; ends: string } {
  const ends = new Date(endsAtIso);
  const ms = ends.getTime() - Date.now();
  const endsStr = ends.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
    + ', ' + ends.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (ms <= 0) return { left: 'ended', ends: endsStr };
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  if (h > 0) return { left: `${h}h ${m}m left`, ends: endsStr };
  return { left: `${m}m ${s}s left`, ends: endsStr };
}

export default function ConfirmReceiptPage() {
  const params = useSearchParams();
  const txRef = params.get('ref');
  const router = useRouter();

  const [agreed, setAgreed] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  // The bottom bar is portaled to document.body (below) — it only exists
  // on the client, so this guards the portal until after mount.
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);
  // Ticks the live countdown every second while the window is running.
  const [, setTick] = useState(0);

  // 1) SWR Auth Fetching
  const { data: currentUser, error: authError, isLoading: userLoading } = useSWR(
    keys.authUser(),
    fetchAuthUser,
    { revalidateOnFocus: false }
  );

  // 2) SWR Order Fetching
  const orderKey = keys.orderDetails(currentUser?.id, txRef);
  const { data: order, error: orderError } = useSWR(orderKey, () => fetchOrderSlim(txRef!));

  const transaction = order?.transaction ?? null;
  const product = order?.product ?? null;

  const showSkeleton =
    order === undefined &&
    !orderError &&
    !authError &&
    (userLoading || currentUser === null || !!orderKey);

  // 3) iOS Rubber-band effect
  const bounceRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (currentUser === null) router.push('/login');
  }, [currentUser, router]);

  // The window this order is in (set once the buyer confirms). null = not confirmed yet.
  const md = (transaction?.metadata ?? {}) as any;
  const inspectionEndsAt: string | null = md.inspection_ends_at ?? null;
  const isDisputed = transaction?.status === 'disputed';
  const isDone = transaction && transaction.status !== 'pending';
  // Released by the sweep: the money has moved, the deal is finished.
  const isReleased = transaction?.status === 'successful' || transaction?.status === 'completed';
  // Only the buyer confirms or disputes; the seller sees this page
  // read-only, as proof the buyer confirmed.
  const buyerId = (transaction as any)?.buyer_id || (transaction as any)?.user_id;
  const isBuyer = !!currentUser && !!transaction && currentUser.id === buyerId;

  useEffect(() => {
    if (!inspectionEndsAt || isDisputed || isReleased) return;
    const t = window.setInterval(() => setTick((n) => n + 1), 1_000);
    return () => window.clearInterval(t);
  }, [inspectionEndsAt, isDisputed, isReleased]);

  // Confirming starts the 24-hour inspection window — it does NOT move
  // any money. The payout releases automatically when the window expires
  // with no dispute (release-due-escrows, cron). The seller is told by
  // push from the function itself.
  const handleConfirm = async () => {
    if (!agreed) return;
    setIsProcessing(true);
    setErrorMsg('');

    try {
      const { data: { session } } = await supabase.auth.getSession();
      const res = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/confirm-receipt`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session?.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ transactionRef: txRef })
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to confirm receipt');

      // Purge the stale cached data for this specific order across the app
      refreshAfterOrderWrite(txRef!);

      // The order page now shows the inspection window counting down.
      router.push(`/order?ref=${txRef}`);
    } catch (error: any) {
      setErrorMsg(error.message);
      setIsProcessing(false);
    }
  };

  if (showSkeleton) {
    return (
      <div className="w-full min-h-screen bg-gray-50 dark:bg-background pb-32 animate-pulse">
        <header className="sticky top-0 left-0 right-0 z-50 w-full bg-gray-50 dark:bg-background">
          <div className="flex w-full items-center px-3 h-12">
            <Skeleton className="w-8 h-8 !rounded-full" />
            <Skeleton className="w-32 h-3 ml-3 !rounded-md" />
          </div>
        </header>
        <div className="max-w-2xl mx-auto px-4 mt-8 space-y-8 flex flex-col items-center">
          <Skeleton className="w-20 h-20 !rounded-full" />
          <Skeleton className="w-3/4 h-6 !rounded-md" />
          <Skeleton className="w-full h-24 !rounded-2xl" />
          <Skeleton className="w-full h-16 !rounded-2xl mt-4" />
        </div>
      </div>
    );
  }

  if (!transaction) {
    return (
      <div className="w-full h-screen flex flex-col items-center justify-center text-gray-500 pb-20 px-4 text-center bg-gray-50 dark:bg-background">
        <IonIcon icon={shieldCheckmarkOutline} className="text-5xl mb-4 text-gray-300 dark:text-gray-600" />
        <p className="text-base font-bold text-gray-800 dark:text-gray-200">Order not found.</p>
        <Button onClick={() => router.back()} className="mt-6 px-8 !py-3 !rounded-full text-sm">Go Back</Button>
      </div>
    );
  }

  const itemPrice = Math.abs(transaction.amount);

  // Already confirmed: the receipt status screen. It renders for BOTH
  // parties — the buyer shows it to the seller as proof of confirmation —
  // but only the buyer can act on it (Raise Dispute, while the window runs).
  if (inspectionEndsAt && !isDisputed) {
    const { left, ends } = windowLabel(inspectionEndsAt);
    const windowEnded = left === 'ended';
    return (
      <div className="w-full min-h-screen bg-gray-50 dark:bg-background text-gray-900 dark:text-white pb-32">
        <header className="sticky top-0 left-0 right-0 z-50 w-full bg-gray-50 dark:bg-background">
          <div className="flex w-full items-center px-3 h-12 max-w-2xl mx-auto">
            <button onClick={() => safeBack(router)} aria-label="Back" className="p-1.5 -ml-1.5 text-gray-900 dark:text-white active:scale-95 transition-transform rounded-full">
              <IonIcon icon={chevronBackOutline} className="text-2xl block" />
            </button>
            <h1 className="text-[13px] font-black uppercase tracking-widest leading-tight text-gray-900 dark:text-white ml-2">
              Confirm Receipt
            </h1>
          </div>
        </header>

        <div className="max-w-2xl mx-auto px-4 mt-2 space-y-6">
          <div className="p-2 text-center mt-4">
            <IonIcon icon={shieldCheckmarkOutline} className="text-6xl text-green-500 mb-3" />
            <h2 className="text-xl font-black mb-2 text-gray-900 dark:text-white">{isReleased ? 'Transaction completed' : 'Receipt confirmed'}</h2>
            {product?.title && (
              <p className="text-orange-500 font-black text-lg mb-3 leading-snug">
                {product.title} • ₦{itemPrice.toLocaleString()}
              </p>
            )}
            {/* TEST ONLY — revert the "2-minute" wording below to "24-hour" before launch */}
            <p className="text-gray-500 dark:text-gray-400 font-medium text-[13px] leading-relaxed">
              {isReleased
                ? 'The money has been released to the seller. Thank you for using Vendi.'
                : windowEnded
                  ? 'The inspection window has ended. The money releases to the seller automatically within 15 minutes.'
                  : isBuyer
                    ? 'Your 2-minute inspection window is running. The money releases to the seller automatically when it ends, if you do not raise a dispute.'
                    : 'The buyer confirmed receipt. The inspection window is running — your payout releases automatically when it ends, if no dispute is raised.'}
            </p>
          </div>

          {!isReleased && (
            <div className="flex gap-3 rounded-2xl p-4 bg-orange-50 dark:bg-orange-900/20">
              <IonIcon icon={timeOutline} className="text-2xl text-orange-500 flex-shrink-0" />
              <div>
                <p className="text-sm font-black text-orange-600 dark:text-orange-400">{windowEnded ? 'Window ended' : left}</p>
                <p className="text-xs text-gray-600 dark:text-gray-400 font-medium leading-relaxed mt-1">
                  {windowEnded
                    ? `Inspection window ended ${ends}. The payout releases automatically within 15 minutes.`
                    : isBuyer
                      ? `Inspection window ends ${ends}. If something is wrong with the item, raise a dispute before then — the payout freezes while the admin reviews it.`
                      : `Inspection window ends ${ends}. If the buyer raises a dispute before then, the payout freezes while an admin reviews it.`}
                </p>
              </div>
            </div>
          )}

          <div className="px-2 flex gap-3">
            {isBuyer && !windowEnded && !isReleased && (
              <Button
                onClick={() => router.push(`/dispute?ref=${transaction.reference}`)}
                className="flex-1 !bg-gray-100 dark:!bg-gray-800 !text-gray-900 dark:!text-white !py-3.5 !rounded-full text-xs font-bold active:scale-[0.98]"
              >
                Raise Dispute
              </Button>
            )}
            <Button
              onClick={() => router.push(`/order?ref=${transaction.reference}`)}
              className="flex-1 !py-3.5 !rounded-full text-xs font-bold active:scale-[0.98]"
            >
              View Order
            </Button>
          </div>
        </div>
      </div>
    );
  }

  // Disputed (or already processed): confirming makes no sense — point at the dispute.
  if (isDone) {
    return (
      <div className="w-full h-screen flex flex-col items-center justify-center text-gray-500 pb-20 px-4 text-center bg-gray-50 dark:bg-background">
        <IonIcon icon={shieldCheckmarkOutline} className="text-5xl mb-4 text-gray-300 dark:text-gray-600" />
        <p className="text-base font-bold text-gray-800 dark:text-gray-200">
          {isDisputed ? 'This order is under dispute.' : 'This order has already been processed.'}
        </p>
        <p className="text-xs text-gray-400 mt-1 max-w-[260px]">
          {isDisputed
            ? 'The funds stay frozen while the admin reviews it.'
            : 'There is nothing left to confirm on this order.'}
        </p>
        <Button onClick={() => router.push(isDisputed ? `/dispute?ref=${transaction.reference}` : `/order?ref=${transaction.reference}`)} className="mt-6 px-8 !py-3 !rounded-full text-sm">
          {isDisputed ? 'View Dispute' : 'View Order'}
        </Button>
      </div>
    );
  }

  // The seller can open this page before the buyer confirms, but only the
  // buyer can confirm: show a waiting state, not the confirm form.
  if (currentUser && !isBuyer) {
    return (
      <div className="w-full h-screen flex flex-col items-center justify-center text-gray-500 pb-20 px-4 text-center bg-gray-50 dark:bg-background">
        <IonIcon icon={shieldCheckmarkOutline} className="text-5xl mb-4 text-gray-300 dark:text-gray-600" />
        <p className="text-base font-bold text-gray-800 dark:text-gray-200">Waiting for the buyer to confirm receipt.</p>
        <p className="text-xs text-gray-400 mt-1 max-w-[260px]">
          Once the buyer confirms, the inspection window starts and your payout releases automatically when it ends.
        </p>
        <Button onClick={() => router.push(`/order?ref=${transaction.reference}`)} className="mt-6 px-8 !py-3 !rounded-full text-sm">
          View Order
        </Button>
      </div>
    );
  }

  return (
    <div className="w-full min-h-screen bg-gray-50 dark:bg-background text-gray-900 dark:text-white pb-32">

      {/* HEADER: Solid theme colour, flush to the top, h-12 compact size, strictly frozen */}
      <header className="sticky top-0 left-0 right-0 z-50 w-full bg-gray-50 dark:bg-background">
        <div className="flex w-full items-center px-3 h-12 max-w-2xl mx-auto">
          <button onClick={() => safeBack(router)} aria-label="Back" className="p-1.5 -ml-1.5 text-gray-900 dark:text-white active:scale-95 transition-transform rounded-full">
            <IonIcon icon={chevronBackOutline} className="text-2xl block" />
          </button>
          <h1 className="text-[13px] font-black uppercase tracking-widest leading-tight text-gray-900 dark:text-white ml-2">
            Confirm Receipt
          </h1>
        </div>
      </header>

      {/* Main Content wrapped in Rubber Band ref */}
      <div ref={bounceRef} className="w-full h-full">
        <div className="max-w-2xl mx-auto px-4 mt-2 space-y-6">

          {/* FLOATING HEADER (No BG, No Border) */}
          <div className="p-2 text-center mt-4">
            <IonIcon icon={shieldCheckmarkOutline} className="text-6xl text-orange-500 mb-3" />
            <h2 className="text-xl font-black mb-2 text-gray-900 dark:text-white">Confirm Receipt</h2>
            {product?.title && (
              <p className="text-orange-500 font-black text-lg mb-3 leading-snug">
                {product.title} • ₦{itemPrice.toLocaleString()}
              </p>
            )}
            <p className="text-gray-500 dark:text-gray-400 font-medium text-[13px] leading-relaxed">
              By confirming this receipt, you are verifying that you have met with the seller and thoroughly inspected the item.
            </p>
          </div>

          {/* WHAT HAPPENS NEXT — the inspection window, in plain language.
              TEST ONLY: 2 minutes — revert all "2-minute" wording below to "24-hour" before launch. */}
          <div className="px-2 space-y-4">
            <p className="text-[10px] text-gray-500 dark:text-gray-400 font-bold uppercase tracking-widest">What happens next</p>
            {[
              { icon: shieldCheckmarkOutline, title: 'A 2-minute inspection window starts', sub: 'Confirming starts the clock — it does not pay the seller yet.' },
              { icon: timeOutline, title: 'The money releases automatically', sub: 'If you raise no dispute in 2 minutes, the payout goes to the seller on its own. You do not need to do anything else.' },
              { icon: chatbubbleEllipsesOutline, title: 'Something wrong? Raise a dispute', sub: 'You can dispute any time inside the 2 minutes. The payout freezes and an admin reviews it — the money stays held until the admin decides.' },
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

          {/* FLOATING CHECKBOX (No BG, No Border) */}
          <label className="flex items-start gap-3 px-2 py-4 mt-2 cursor-pointer active:opacity-70 transition-opacity">
            <input
              type="checkbox"
              checked={agreed}
              onChange={(e) => setAgreed(e.target.checked)}
              className="w-5 h-5 mt-0.5 rounded-md border-gray-400 text-orange-500 focus:ring-orange-500 bg-transparent"
            />
            <span className="text-xs font-bold text-gray-600 dark:text-gray-300 leading-relaxed">
              I confirm that I have received and inspected the item, and I understand the 2-minute inspection window starts now.
            </span>
          </label>

          {errorMsg && (
            <p className="text-center text-red-500 font-bold text-sm mt-4 p-2">
              {errorMsg}
            </p>
          )}
        </div>
      </div>

      {/* BOTTOM FIXED NAV — portaled to document.body, like the buy and
          order pages. A fixed bar inside the page gets hijacked by the
          page-transition zoom (a transform on an ancestor makes `fixed`
          behave like `absolute`) and by the rubber-band bounce, so it
          rides up with the content and snaps back. Outside the page it
          stays pinned to the viewport. */}
      {mounted && createPortal(
        <div className="fixed bottom-0 left-0 right-0 z-[90] bg-gray-50 dark:bg-background border-t border-gray-200 dark:border-gray-800 p-4 pt-3 pb-[max(1rem,var(--sab))]">
          <div className="max-w-2xl mx-auto flex gap-3">
            <Button onClick={() => router.back()} className="flex-1 !bg-gray-200 dark:!bg-gray-800 !text-gray-900 dark:!text-white !py-3.5 !rounded-full text-xs font-bold active:scale-[0.98]">
              Cancel
            </Button>
            <Button
              onClick={handleConfirm}
              disabled={!agreed || isProcessing}
              className={`flex-[2] !py-3.5 !rounded-full text-xs font-bold transition-all duration-300 ${agreed ? '!bg-orange-500 active:scale-[0.98]' : '!bg-gray-300 dark:!bg-gray-700 !text-gray-500'}`}
            >
              {isProcessing ? 'Processing...' : 'Confirm Receipt'}
            </Button>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
