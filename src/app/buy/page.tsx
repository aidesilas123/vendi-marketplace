// src/app/buy/page.tsx
"use client";

import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useIsCurrentPage } from '@/shared/Navigation/IsCurrentPageContext';
import { useSearchParams, useRouter } from 'next/navigation';
import { safeBack } from '@/shared/safeBack';
import useSWR, { useSWRConfig } from 'swr';
import { supabase } from '@/lib/supabase';
import { usePlatformSettings } from '@/shared/hooks/usePlatformSettings';
import { notify } from '@/lib/notify';
import { calcFees, naira } from '@/lib/pricing';
import { loadFlutterwaveScript, payWithFlutterwave, closeFlutterwaveCheckout } from '@/lib/flutterwave';
import { isWalletSetUp } from '@/features/wallet/useWallet';
import { registerBackHandler } from '@/shared/HardwareBackButton';
import { Skeleton } from '@/shared/Skeleton/Skeleton';
import { BuySkeleton } from '@/shared/Skeleton/RouteSkeleton';
import { Avatar } from '@/shared/Avatar';
import { Badge } from '@/shared/Badge';
import { Button } from '@/shared/Button';
import { Toast, useToast } from '@/shared/Toast/Toast';
import { CheckoutBottomSheet } from '@/shared/Checkout/CheckoutBottomSheet';
import { PinPadModal } from '@/shared/Checkout/PinPadModal';
import IonIcon from '@/shared/Icon/Icon';
import {
  chevronBackOutline, shieldCheckmarkOutline, alertCircleOutline,
  lockClosedOutline, timerOutline, refreshCircleOutline, documentTextOutline, star, imageOutline,
  bookmarkOutline, warningOutline
} from 'ionicons/icons';

/* ------------------------------------------------------------------ */
/*  SWR keys                                                          */
/*  'current-user-id', ['product', id] and ['product-seller', id]     */
/*  are shared with the product details page and hold the SAME data   */
/*  shape there, so opening checkout from a listing you just viewed   */
/*  is instant. Fee settings come from the shared usePlatformSettings */
/*  hook (institution-scoped key ['platform-settings', slug]).        */
/* ------------------------------------------------------------------ */

const USER_KEY = 'current-user-id';

// Online payment provider for the checkout sheet: Flutterwave is the
// only online provider.
type OnlineProvider = 'flutterwave';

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

// Reads the session from local storage. Edge functions and RLS enforce identity on the server.
async function fetchCurrentUserId(): Promise<string | null> {
  const { data } = await supabase.auth.getSession();
  return data.session?.user?.id ?? null;
}

// Resolves to null when the listing doesn't exist, and throws on network/server errors.
async function fetchProduct(id: string) {
  const { data, error } = await supabase.from('products').select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  if (!data) return null;
  return { ...data, images: parseImages(data.images) };
}

async function fetchSeller(sellerId: string) {
  // Public profile only: the users table is locked to the owner's own row,
  // so another seller's row must come from the public_profiles view.
  const { data, error } = await supabase.from('public_profiles').select('id, username, full_name, avatar_url, is_verified, is_admin, average_rating, total_reviews').eq('id', sellerId).maybeSingle();
  if (error) throw error;
  return data ?? null;
}

// Fetches the wallet, creating one the first time this user checks out.
async function fetchWallet(userId: string) {
  const { data, error } = await supabase.from('wallets').select('*').eq('user_id', userId).maybeSingle();
  if (error) throw error;
  if (data) return data;

  // create-wallet authenticates the caller by JWT — a raw user id is
  // rejected, so pass the session access token, not the user id.
  const { data: { session } } = await supabase.auth.getSession();
  if (!session?.access_token) return null;
  const res = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/create-wallet`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${session.access_token}`, 'Content-Type': 'application/json' }
  });
  if (!res.ok) return null;
  return await res.json();
}

// Flutterwave's own loading UI: its v3 script shows a full-screen spinner
// (#rve_spinner_container_0999) and injects the checkout iframe
// (#flwpugpaidid) only AFTER an async upgrade-check fetch resolves, so
// between FlutterwaveCheckout() being called and either node appearing the
// screen is bare. Resolves the moment either node is in the DOM — that is
// the handoff point where Flutterwave has taken over the screen — or after
// the timeout, so a checkout that never loads can never leave a loading
// overlay stuck up forever. Never rejects.
function waitForFlutterwaveCheckoutUi(timeoutMs = 20000): Promise<void> {
  return new Promise((resolve) => {
    if (typeof document === 'undefined' || !document.body) {
      resolve();
      return;
    }
    const found = () =>
      !!document.getElementById('rve_spinner_container_0999') ||
      !!document.getElementById('flwpugpaidid');
    if (found()) {
      resolve();
      return;
    }
    let done = false;
    let observer: MutationObserver | null = null;
    let timer: number | undefined; // window.setTimeout returns a number
    const finish = () => {
      if (done) return;
      done = true;
      observer?.disconnect();
      if (timer !== undefined) window.clearTimeout(timer);
      resolve();
    };
    observer = new MutationObserver(() => {
      if (found()) finish();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    timer = window.setTimeout(finish, timeoutMs);
  });
}

/* ------------------------------------------------------------------ */
/*  Page                                                              */
/* ------------------------------------------------------------------ */

export default function BuyPage() {
  const isCurrentPage = useIsCurrentPage();
  const searchParams = useSearchParams();
  const productId = searchParams.get('id');
  const offerQuery = searchParams.get('offer');
  // Deep-link return (com.vendi.app://payment-return): AppShell routes here
  // with ?paymentReference= after Flutterwave sends the buyer back into the
  // app. The reference always carries the FLW- prefix.
  const paymentRefParam = searchParams.get('paymentReference');
  const router = useRouter();
  const { toast, showToast, hideToast } = useToast();

  // Rubber-band bounce for the page content. This ONE wrapper stays mounted in every state.
  // The toast, processing overlay, bottom bar and modals are rendered outside it so their
  // `fixed` positioning isn't affected by the wrapper's transform.
  const bounceRef = useRef<HTMLDivElement>(null);

  const [isProcessingTx, setIsProcessingTx] = useState(false);

  // Blurred overlay while the Flutterwave checkout is opening (see
  // handlePayOnlineFlutterwave): the "Securing Payment..." overlay covers
  // the script load + server initialize, this one covers the gap after
  // that — from the sheet sliding down until Flutterwave's own loading UI
  // appears. False the rest of the time.
  const [isOpeningCheckout, setIsOpeningCheckout] = useState(false);

  // True from the moment the Flutterwave checkout starts opening until
  // its modal closes (paid, closed, or back-closed). While true, the
  // hardware back button closes the checkout instead of leaving the
  // buy page (see the effect below).
  const [isFlwCheckoutOpen, setIsFlwCheckoutOpen] = useState(false);

  // System back button: while the Flutterwave checkout is open, back
  // closes the checkout and stays on the buy page — it must NOT navigate
  // away mid-payment. Gated on isCurrentPage (same as the checkout
  // sheet's handler) so it never swallows back presses on a kept page,
  // and the effect cleanup unregisters it the moment the checkout
  // closes, so back works normally again. closeFlutterwaveCheckout()
  // resolves the checkout promise as cancelled, so the normal reconcile
  // below still runs with cancelled=true, exactly as if the buyer had
  // tapped Flutterwave's own close button.
  useEffect(() => {
    if (!isFlwCheckoutOpen || !isCurrentPage) return;
    return registerBackHandler(() => {
      closeFlutterwaveCheckout();
      return true;
    });
  }, [isFlwCheckoutOpen, isCurrentPage]);

  // Modal & Pin State
  const [activeModal, setActiveModal] = useState<'none' | 'checkout' | 'pin'>('none');
  // Client-only mount flag for the portaled bottom bar (avoids SSR mismatch).
  const [barMounted, setBarMounted] = useState(false);
  useEffect(() => { setBarMounted(true); }, []);
  const [pin, setPin] = useState('');
  // PIN creation never happens on this page: the PIN is set only in the
  // wallet setup wizard (which needs the email OTP for a first-time set).
  // This sheet only ever verifies the existing PIN — see processPin.

  // Flutterwave warning modal: shown before the Flutterwave checkout
  // opens, so the buyer can still choose the cheaper wallet path. It is
  // not a block: "Continue with Flutterwave" carries on as before.
  const [flwWarningOpen, setFlwWarningOpen] = useState(false);

  // Where wallet setup sends the buyer back to: this same checkout,
  // with the offer kept when one was negotiated.
  const setupReturnTo = productId
    ? `/buy?id=${encodeURIComponent(productId)}${offerQuery ? `&offer=${encodeURIComponent(offerQuery)}` : ''}`
    : null;
  const goToWalletSetup = () => {
    if (!setupReturnTo) {
      router.push('/wallet?setup=1');
      return;
    }
    router.push(`/wallet?setup=1&return=${encodeURIComponent(setupReturnTo)}`);
  };

  // "Pay with wallet instead" from the Flutterwave warning: setup first
  // when the wallet is not set up, the PIN flow when it is set up and
  // funded, the wallet page to fund it when it is set up but short.
  const payWithWalletInstead = () => {
    setFlwWarningOpen(false);
    if (!isWalletSetUp(wallet)) {
      goToWalletSetup();
      return;
    }
    if (hasEnoughFunds) {
      handleProceedToPin();
      return;
    }
    router.push('/wallet');
  };

  // System back button: while the Flutterwave warning is open, back
  // closes the warning instead of leaving the buy page. Registered after
  // the sheet's handler, so it runs first (most recent first).
  useEffect(() => {
    if (!flwWarningOpen || !isCurrentPage) return;
    return registerBackHandler(() => {
      setFlwWarningOpen(false);
      return true;
    });
  }, [flwWarningOpen, isCurrentPage]);

  // Escape closes the Flutterwave warning too.
  useEffect(() => {
    if (!flwWarningOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFlwWarningOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [flwWarningOpen]);
  // always carries the FLW- prefix (Flutterwave is the only online provider).
  const [onlinePendingRef, setOnlinePendingRef] = useState<string | null>(null);

  // A payment the server says is still confirming (for example a bank
  // transfer the buyer closed the modal on). Shown as a banner on the
  // page, not just a toast, so the buyer sees it is still being worked
  // on and can re-check it instead of paying again.
  const [pendingPayment, setPendingPayment] = useState<{ reference: string; status: string } | null>(null);

  // M-06: one UUID per checkout attempt, generated once and reused across
  // retries of the same attempt (a dropped initialize response, a re-tap
  // after a failure). The server resumes the pending row carrying this key
  // instead of creating a second payable row. It clears only once the
  // attempt reaches a terminal outcome (paid, refunded, cancelled,
  // expired, never started), so a fresh attempt gets a fresh key.
  const checkoutAttemptIdRef = useRef('');
  const getCheckoutAttemptId = () => {
    if (!checkoutAttemptIdRef.current) checkoutAttemptIdRef.current = crypto.randomUUID();
    return checkoutAttemptIdRef.current;
  };
  const clearCheckoutAttempt = () => {
    checkoutAttemptIdRef.current = '';
  };

  // H-06: the amounts shown after a payment come from the server, never
  // from the local product math (the product the page loaded may be stale
  // — a price change between load and pay is exactly what the server
  // guards against). The checkout functions return the breakdown; if the
  // deployed function predates those fields, the escrow_hold row itself
  // (written server-side) is read instead. Local itemPrice math is never
  // used as a fallback — when neither source has the numbers, the caller
  // navigates to the order page without them.
  const resolveEscrowAmounts = async (reference: string, data: any) => {
    const fromData = (d: any) => {
      const total = Number(d?.total_charge);
      const item = Number(d?.item_price);
      const fee = Number(d?.buyer_fee);
      const net = Number(d?.seller_net);
      if ([total, item, fee, net].every((n) => Number.isFinite(n))) {
        return { totalCharge: total, itemPrice: item, buyerFee: fee, sellerNet: net };
      }
      return null;
    };
    const direct = fromData(data);
    if (direct) return direct;
    const { data: row } = await supabase
      .from('transactions')
      .select('amount, metadata')
      .eq('reference', reference)
      .maybeSingle();
    if (row) {
      const meta: any = (row as any).metadata ?? {};
      const item = Number(meta.item_price ?? 0);
      const fee = Number(meta.buyer_fee_paid ?? 0);
      const net = item - Number(meta.seller_fee_owed ?? 0);
      if (Number.isFinite(item) && item > 0) {
        return { totalCharge: item + fee, itemPrice: item, buyerFee: fee, sellerNet: net };
      }
    }
    return null;
  };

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

  // The listing. undefined = loading, null = not found.
  // Refetched on mount, so a price change or a "sold" status is never stale.
  const { data: product, error: productError, mutate: mutateProduct } = useSWR(
    productId ? (['product', productId] as const) : null,
    ([, id]) => fetchProduct(id),
    { revalidateOnFocus: false, revalidateOnReconnect: true, dedupingInterval: 5000 }
  );

  // Fee settings: from the listing's institution (global row as fallback),
  // cached across visits, refreshed quietly. Sits after the product fetch
  // above because it needs the listing's university_id.
  const { settings: platformSettings, error: settingsError, mutate: mutateSettings, isLoading: settingsLoading } = usePlatformSettings(product?.university_id);

  const sellerId: string | null = product?.seller_id ?? null;
  const { data: seller } = useSWR(
    sellerId ? (['product-seller', sellerId] as const) : null,
    ([, id]) => fetchSeller(id),
    { revalidateOnFocus: false, dedupingInterval: 10000 }
  );

  // The wallet balance decides "Pay" vs "Top up", so it is refetched on mount.
  // That way coming back from the wallet page after a top-up always shows the new balance.
  // NOTE: this key must stay distinct from useWallet's ['wallet', userId].
  // useWallet's fetcher returns { wallet, transactions } while this one
  // returns the wallet row itself; sharing the key let the two shapes
  // overwrite each other in the SWR cache, so a set-up wallet read back
  // as { wallet, transactions } (no .virtual_account_number on it) and
  // isWalletSetUp() returned false, redirecting the buyer to setup even
  // though the wallet was set up. A distinct key keeps the shapes apart.
  const { data: wallet, error: walletError, mutate: mutateWallet } = useSWR(
    userId ? (['buy-wallet', userId] as const) : null,
    ([, uid]) => fetchWallet(uid),
    { revalidateOnFocus: false, revalidateOnReconnect: true, revalidateOnMount: true, dedupingInterval: 2000 }
  );

  /* ------------------------------ guards ------------------------------ */

  useEffect(() => {
    if (!productId) router.push('/');
  }, [productId, router]);

  // Not logged in: tell the user once, then send them to the login page
  const loginRedirected = useRef(false);
  useEffect(() => {
    if (userId !== null || loginRedirected.current) return;
    loginRedirected.current = true;
    showToast('You must be logged in to checkout.', 'error');
    setTimeout(() => router.push('/login'), 2000);
  }, [userId, router]); // eslint-disable-line react-hooks/exhaustive-deps

  // Set once the payment goes through, so the "already sold" guard below doesn't fire
  // when the order itself flips the listing to SOLD.
  const paymentDone = useRef(false);

  // Sold (including while you sit on this page): tell the user and go back
  const soldHandled = useRef(false);
  useEffect(() => {
    if (product?.status !== 'SOLD' || paymentDone.current || soldHandled.current) return;
    soldHandled.current = true;
    showToast('Sorry, this item is already sold.', 'error');
    router.back();
  }, [product?.status, router]); // eslint-disable-line react-hooks/exhaustive-deps

  /* --------------------------- math (pricing logic) --------------------------- */

  const basePrice = Number(product?.base_price || 0);
  const negotiatedOffer = offerQuery ? Number(offerQuery) : null;
  const itemPrice = negotiatedOffer || basePrice;

  const fees = calcFees(itemPrice, platformSettings);
  const totalCharge = fees.total;
  const hasEnoughFunds = wallet ? Number(wallet.balance) >= totalCharge : false;

  // Gateway fee for the online path — the buyer pays it on
  // top of the total, so the escrow amounts (item price, seller net) stay
  // exact. The fee is shown in the sheet before the buyer taps pay.
  // Flutterwave: 2% of the
  // total, rounded UP, plus 7.5% VAT charged ON the fee, also rounded up
  // (e.g. a ₦10,000 total costs ₦200 fee + ₦15 VAT = ₦215 on top).
  // The fee-on-gross rounding (a few naira) is
  // absorbed by Vendi for now. The server re-computes the fee when the
  // payment starts; the client numbers are display-only, never trusted.
  const flutterwaveFee = Math.ceil(totalCharge * 0.02);
  const flutterwaveVat = Math.ceil(flutterwaveFee * 0.075);
  const flutterwaveTotal = totalCharge + flutterwaveFee + flutterwaveVat;
  // The numbers the sheet shows.
  const gatewayFee = flutterwaveFee;
  const gatewayVat = flutterwaveVat;
  const gatewayTotal = flutterwaveTotal;

  // A failed first load (nothing cached) gets a retry screen instead of an endless skeleton
  const loadError =
    (!!productError && product === undefined) ||
    (!!settingsError && !platformSettings) ||
    (!!walletError && wallet === undefined);

  const isLoading =
    !productId ||
    userId === undefined ||
    userId === null ||
    product === undefined ||
    settingsLoading ||
    wallet === undefined;

  const retryLoad = () => {
    mutateProduct();
    mutateSettings();
    mutateWallet();
  };

  // The server refuses the charge when the seller changed the price after
  // this page loaded. Refresh the listing and the fee settings so the
  // buyer sees the new price, and say so in plain words.
  const isPriceChangedError = (message: string) =>
    message.toLowerCase().includes('price of this item changed');
  const handlePriceChanged = () => {
    mutateProduct();
    mutateSettings();
    showToast('The price changed. We updated it to the new price. Check the total and try again.', 'info');
  };

  /* --------------------------------- actions ---------------------------------- */

  // Wallet pay: the wallet must be set up first (account number, PIN,
  // payout bank) — PIN creation never happens here. A wallet that is not
  // set up goes to the setup wizard and back to this checkout; a set up
  // wallet opens the PIN pad to verify the existing PIN.
  const handleProceedToPin = () => {
    if (!isWalletSetUp(wallet)) {
      goToWalletSetup();
      return;
    }
    if (!hasEnoughFunds) {
      router.push('/wallet');
      return;
    }
    setPin('');
    setActiveModal('pin');
  };

  // Online payment (direct escrow), in-app modal: the server quotes the
  // payment and records it, then Flutterwave's modal opens over the app.
  // On completion (or on close) the payment is reconciled with Flutterwave
  // on the server — the webhook usually creates the escrow first; the
  // reconcile is the safety net that also covers a missed webhook. No system
  // browser, no redirect: the buyer never leaves Vendi. Flutterwave is the
  // only online provider.
  const handlePayOnline = async () => {
    if (!product || isProcessingTx) return;

    // A payment is already running for this order — check it instead of
    // starting (and charging) a second one. The warning is only for a
    // NEW payment, so a re-check skips it.
    if (onlinePendingRef) {
      await reconcileOnlinePayment(onlinePendingRef);
      return;
    }

    // First show the warning modal: the buyer may not know the wallet
    // path is cheaper. The modal's Continue button calls the Flutterwave
    // flow below; nothing here starts a payment yet.
    setFlwWarningOpen(true);
  };

  // Online payment with Flutterwave (direct escrow), Inline modal: the
  // server quotes the payment and records it, then the Flutterwave Inline
  // modal opens over the app. payWithFlutterwave resolves when the modal
  // closes — completed means the buyer paid, anything else means they closed
  // it without paying — and the payment is then reconciled with Flutterwave
  // on the server. The public key is a public client credential (like
  // Paystack's public key) and ships in the app bundle. The SECRET key stays
  // only in Supabase secrets and is never used here.
  const handlePayOnlineFlutterwave = async () => {
    if (!product) return;

    const publicKey = process.env.NEXT_PUBLIC_FLUTTERWAVE_PUBLIC_KEY ?? '';
    if (!publicKey) {
      showToast('Online payment is not set up yet. Try the wallet instead.', 'error');
      return;
    }

    setIsProcessingTx(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        showToast('You must be logged in to checkout.', 'error');
        return;
      }
      // N-L2: load + verify the Flutterwave script BEFORE starting the
      // payment on the server. Initialising first would leave an orphaned
      // PENDING row (and a stuck "check my payment" button) when the script
      // fails to load on a slow connection.
      await loadFlutterwaveScript();
      if (typeof window === 'undefined' || typeof window.FlutterwaveCheckout !== 'function') {
        throw new Error('Could not load the Flutterwave checkout. Check your connection and try again.');
      }
      const res = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/flutterwave-checkout-initialize`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
        // expectedPrice is the item price shown to the buyer when they
        // tapped pay (agreed offer, or base price). The server rejects the
        // checkout if the seller changed the price since.
        // clientAttemptId is one UUID per checkout attempt (M-06): a
        // retried initialize reuses it, so the server resumes the pending
        // row instead of creating a second payable one.
        body: JSON.stringify({ productId: product.id, offerPrice: negotiatedOffer, expectedPrice: itemPrice, clientAttemptId: getCheckoutAttemptId() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not start the online payment');
      const paymentReference: string = data.paymentReference;
      const gatewayTotal: number = Number(data.gatewayTotal);
      const customerName: string = data.customerName ?? 'Vendi Buyer';
      const customerEmail: string = data.customerEmail ?? '';
      if (!paymentReference || !gatewayTotal) throw new Error('Could not start the online payment');

      setOnlinePendingRef(paymentReference);
      // Swap overlays: the "Securing Payment..." overlay covered the
      // script load + server initialize. From here until Flutterwave's own
      // loading UI appears, nothing covers the screen — FlutterwaveCheckout
      // first does an async upgrade-check fetch, and only then shows its
      // own spinner and injects the checkout iframe, which itself starts
      // hidden (opacity 0) until the hosted page signals ready. On a slow
      // connection that gap is seconds of idle screen. Keep a blurred
      // overlay up across it; the watcher below drops it the moment
      // Flutterwave's spinner/iframe appears, or after the timeout, so it
      // can never stick if the checkout fails to load.
      setIsProcessingTx(false);
      setIsOpeningCheckout(true);
      // Slide the sheet down: the Flutterwave modal opens over the buy page.
      // Reopening the sheet shows "Check my Flutterwave payment" for this
      // same payment.
      setActiveModal('none');
      // The checkout is opening from here until payWithFlutterwave
      // resolves: back closes it instead of leaving the page.
      setIsFlwCheckoutOpen(true);

      // Fire-and-forget: hide the opening overlay the moment Flutterwave
      // takes over the screen. Never blocks the modal, and never rejects.
      void waitForFlutterwaveCheckoutUi().then(() => setIsOpeningCheckout(false));

      const result = await payWithFlutterwave({
        publicKey,
        txRef: paymentReference,
        amount: gatewayTotal,
        customerName,
        customerEmail,
      });
      // Modal closed (or the checkout failed to open) — the opening
      // overlay is done either way; reconcile shows the processing overlay
      // itself. Back works normally again from here.
      setIsFlwCheckoutOpen(false);
      setIsOpeningCheckout(false);
      // Modal closed — a payment may have started, now check it. A paid
      // payment that was closed before completing still counts — the
      // reconcile finds out.
      await reconcileOnlinePayment(paymentReference, 'flutterwave', result.transactionId ?? null, !result.completed);
    } catch (error: any) {
      if (isPriceChangedError(error?.message ?? '')) {
        handlePriceChanged();
      } else {
        showToast(error.message || 'Could not start the online payment', 'error');
      }
      setIsFlwCheckoutOpen(false);
      setIsOpeningCheckout(false);
      setIsProcessingTx(false);
    }
  };

  // Asks the server to verify the online payment and finish the escrow
  // (or refund). Retries a few times: the webhook usually lands first, but
  // on a slow network the payment can still be confirming when the modal
  // closes. `cancelled` means the buyer closed the modal without paying —
  // the server then closes the row (no money moved, nothing to refund).
  // Flutterwave is the only online provider; the `provider` parameter is
  // kept so existing callers don't change, and it is always 'flutterwave'.
  const reconcileOnlinePayment = async (
    paymentReference: string,
    provider?: OnlineProvider,
    transactionReference?: string | null,
    cancelled?: boolean,
  ) => {
    const resolvedProvider: OnlineProvider = provider ?? 'flutterwave';
    if (resolvedProvider !== 'flutterwave') throw new Error('Unknown payment provider');
    const providerName = 'Flutterwave';
    const endpoint = 'flutterwave-checkout-reconcile';
    setIsProcessingTx(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      for (let attempt = 0; attempt < 3; attempt++) {
        const res = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/${endpoint}`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${session?.access_token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            paymentReference,
            flutterwaveTransactionId: transactionReference ?? null,
            cancelled: cancelled ?? false,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not confirm the payment');

        if (data.success && data.reference) {
          paymentDone.current = true;
          setOnlinePendingRef(null);
          setPendingPayment(null);
          clearCheckoutAttempt();
          setActiveModal('none');

          // Exact numbers from the reconcile (H-06): the server's
          // breakdown, or the escrow_hold row it wrote — never the local
          // math from the product this page loaded.
          const serverAmounts = await resolveEscrowAmounts(data.reference, data);
          const totalChargePaid = serverAmounts?.totalCharge;
          const sellerNet = serverAmounts?.sellerNet;
          const productImage = (product as any)?.images?.[0] || '';

          // Sold -> seller (same words as the wallet path)
          if (product?.seller_id && product.seller_id !== userId && sellerNet != null && totalChargePaid != null) {
            void (async () => {
              let buyerName = 'A buyer';
              try {
                const { data: buyer } = await supabase.from('users').select('full_name').eq('id', userId).maybeSingle();
                if (buyer?.full_name) buyerName = buyer.full_name.split(' ')[0];
              } catch { /* name is a nicety, never block the notification */ }
              await notify({
                userId: product.seller_id,
                type: 'order',
                title: `Your "${product.title}" has been sold!`,
                body: `${buyerName} has paid — your payout of ₦${sellerNet.toLocaleString()} is secured in escrow. Chat them to arrange inspection and delivery; once they confirm receipt, the payout will be released to your wallet.`,
                route: `/order?ref=${data.reference}`,
                data: {
                  amount: String(sellerNet),
                  itemTitle: product.title,
                  counterparty: buyerName,
                  reference: data.reference,
                  transaction_ref: data.reference,
                  detail: `Your payout is ₦${sellerNet.toLocaleString()}`,
                },
                imageUrl: productImage || undefined,
              });
            })();
          }

          // Escrow hold -> buyer (same words as the wallet path).
          // Skipped when the server amounts could not be resolved — the
          // buyer is still taken to the success page, which reads the
          // server's numbers; no local fallback is ever shown.
          if (userId && totalChargePaid != null) {
            void notify({
              userId,
              type: 'wallet',
              title: 'Payment secured in escrow',
              body: `Your ₦${totalChargePaid.toLocaleString()} for "${product?.title}" is held safely. It goes to the seller only after you confirm receipt.`,
              route: `/order?ref=${data.reference}`,
              data: {
                amount: String(totalChargePaid),
                direction: 'debit',
                itemTitle: product?.title ?? '',
                reference: data.reference,
              },
              imageUrl: productImage || undefined,
            });
          }

          globalMutate(['product', product.id]);
          // Success screen first: replace this page with /buy/success
          // (it reads the order by ?ref= and offers View order), so back
          // never returns to the now-sold buy page.
          router.replace(`/buy/success?ref=${data.reference}`);
          return;
        }

        if (data.refunded) {
          setOnlinePendingRef(null);
          setPendingPayment(null);
          clearCheckoutAttempt();
          setActiveModal('none');
          showToast('This item was just sold. Your payment was returned to your wallet.', 'info');
          mutateWallet();
          router.push('/wallet');
          return;
        }

        if (data.cancelled) {
          setOnlinePendingRef(null);
          setPendingPayment(null);
          clearCheckoutAttempt();
          showToast('Payment cancelled.', 'info');
          return;
        }

        if (data.dead) {
          setOnlinePendingRef(null);
          setPendingPayment(null);
          clearCheckoutAttempt();
          showToast('This payment has expired. Start a new one if you still want the item.', 'info');
          return;
        }

        // The provider has no record of this payment — it never started, so
        // there is nothing to wait for. Free the button so the buyer can
        // start a fresh payment instead of re-checking a dead one.
        if (data.not_started) {
          setOnlinePendingRef(null);
          setPendingPayment(null);
          clearCheckoutAttempt();
          showToast('This payment never started. You can start a new one.', 'info');
          return;
        }

        // Not paid (yet) - the payment is still confirming at the provider
        // (a bank transfer takes a while). Show it on the page so the buyer
        // knows it is pending and can re-check it, instead of paying again.
        if (data.paymentStatus) {
          setPendingPayment({ reference: paymentReference, status: String(data.paymentStatus) });
        }
        // Not paid (yet) — wait a moment and try again, in case the provider
        // is still confirming. After the last try, leave the sheet open: the
        // order appears once the webhook lands, and the button re-checks.
        if (attempt < 2) await new Promise((r) => setTimeout(r, 3000));
      }
      setPendingPayment({ reference: paymentReference, status: 'pending' });
      showToast(`Payment not confirmed yet. Your order will appear once ${providerName} confirms it.`, 'info');
    } catch (error: any) {
      // The check itself failed (network dropped after the modal closed):
      // the payment may still be confirming, so keep it visible as pending
      // with a re-check button instead of leaving the buyer unsure.
      setPendingPayment({ reference: paymentReference, status: 'pending' });
      showToast(error.message || 'Could not confirm the payment', 'error');
    } finally {
      setIsProcessingTx(false);
    }
  };

  const handlePinBackspace = () => setPin(prev => prev.slice(0, -1));
  const handlePinPress = (digit: string) => {
    if (pin.length < 4) {
      const newPin = pin + digit;
      setPin(newPin);
      if (newPin.length === 4) setTimeout(() => processPin(newPin), 300);
    }
  };

  // Verify only. The PIN is checked once, at the charge: process-escrow
  // verifies it on the server before it debits anything. A separate
  // verify call here would check the same PIN twice — and burn two failed
  // attempts on one wrong entry. A wrong PIN still comes back as
  // 'Incorrect PIN' from the charge. PIN creation never happens here: a
  // wallet without a PIN is not set up, so the buyer is sent to the
  // wallet setup wizard before this sheet can open.
  const processPin = async (completedPin: string) => {
    setIsProcessingTx(true);
    try {
      const paid = await executeEscrowPayment(completedPin);
      if (!paid) setPin('');
    } catch (error: any) {
      showToast(error.message, 'error');
      setPin('');
    } finally { setIsProcessingTx(false); }
  };

  // Wallet escrow: the PIN the user just entered is sent with the charge —
  // the server verifies it before debiting (a stolen session alone must not
  // be able to spend the wallet). Returns true when the payment went
  // through, false when it did not, so the caller can clear the PIN pad.
  const executeEscrowPayment = async (pin: string): Promise<boolean> => {
    if (!product) return false;
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const res = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/process-escrow`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session?.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ productId: product.id, offerPrice: negotiatedOffer, pin, expectedPrice: itemPrice })
      });
      const data = await res.json();

      if (!res.ok) throw new Error(data.error || 'Failed to secure payment');

      paymentDone.current = true;
      setActiveModal('none');

      // Exact numbers from the escrow function (H-06); the escrow_hold
      // row it wrote is the fallback — never the local math from the
      // product this page loaded.
      const serverAmounts = await resolveEscrowAmounts(data.reference, data);
      const totalCharge = serverAmounts?.totalCharge;
      const sellerNet = serverAmounts?.sellerNet;
      const productImage = (product as any).images?.[0] || '';

      // Sold -> seller (warm and specific; routes to the seller's order view)
      if (product.seller_id && product.seller_id !== userId && sellerNet != null && totalCharge != null) {
        void (async () => {
          let buyerName = 'A buyer';
          try {
            const { data: buyer } = await supabase.from('users').select('full_name').eq('id', userId).maybeSingle();
            if (buyer?.full_name) buyerName = buyer.full_name.split(' ')[0];
          } catch { /* name is a nicety, never block the notification */ }
          await notify({
            userId: product.seller_id,
            type: 'order',
            title: `Your "${product.title}" has been sold!`,
            body: `${buyerName} has paid — your payout of ₦${sellerNet.toLocaleString()} is secured in escrow. Chat them to arrange inspection and delivery; once they confirm receipt, the payout will be released to your wallet.`,
            route: `/order?ref=${data.reference}`,
            data: {
              amount: String(sellerNet),
              itemTitle: product.title,
              counterparty: buyerName,
              reference: data.reference,
              transaction_ref: data.reference,
              detail: `Your payout is ₦${sellerNet.toLocaleString()}`,
            },
            imageUrl: productImage || undefined,
          });
        })();
      }

      // Escrow hold -> buyer (money-movement record for the bell + push).
      // Skipped when the server amounts could not be resolved — the buyer
      // is still taken to the order page, which reads the server's
      // numbers; no local fallback is ever shown.
      if (userId && totalCharge != null) {
        void notify({
          userId,
          type: 'wallet',
          title: 'Payment secured in escrow',
          body: `Your ₦${totalCharge.toLocaleString()} for "${product.title}" is held safely. It goes to the seller only after you confirm receipt.`,
          route: `/order?ref=${data.reference}`,
          data: {
            amount: String(totalCharge),
            direction: 'debit',
            itemTitle: product.title,
            reference: data.reference,
          },
          imageUrl: productImage || undefined,
        });
      }

      // The balance and the listing status just changed: refresh both in the background
      // so the wallet and the rest of the app don't show old numbers.
      mutateWallet();
      globalMutate(['product', product.id]);

      router.push(`/order?ref=${data.reference || 'ESC-63510822'}`);
      return true;

    } catch (error: any) {
      if (isPriceChangedError(error?.message ?? '')) {
        handlePriceChanged();
      } else {
        showToast(error.message, 'error');
      }
      return false;
    }
  };

  /* ---------------- what to show ---------------- */

  const ready = !loadError && !isLoading && !!product;

  // Deep-link return: once the product has loaded, reconcile the payment the
  // deep link carries (idempotent). Runs once per reference — the modal's
  // onClose reconcile covers the case where this event is missed.
  const deepLinkReconciledRef = useRef<string | null>(null);
  useEffect(() => {
    if (!ready || !paymentRefParam) return;
    if (deepLinkReconciledRef.current === paymentRefParam) return;
    deepLinkReconciledRef.current = paymentRefParam;
    setOnlinePendingRef(paymentRefParam);
    void reconcileOnlinePayment(paymentRefParam);
  }, [ready, paymentRefParam]); // eslint-disable-line react-hooks/exhaustive-deps

  let content: React.ReactNode;

  if (product === null) {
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
        <p className="font-bold text-gray-500">We couldn&apos;t load checkout.</p>
        <Button size="sm" onClick={retryLoad}>Try again</Button>
      </div>
    );
  } else if (!ready) {
    content = (
      <div className="w-full max-w-xl mx-auto p-4 space-y-6 pt-10">
        <BuySkeleton />
      </div>
    );
  } else {
    content = (
      <>
        {/* FULL WIDTH HEADER (No Borders, No Shadow) */}
        <div className="sticky top-0 z-[60] -mx-4 md:-mx-8 bg-gray-50 dark:bg-background">
          <div className="h-12 px-4 md:px-8 flex items-center justify-between">
            <button onClick={() => safeBack(router)} className="-ml-2 flex h-10 w-10 items-center justify-center rounded-full text-gray-900 dark:text-white transition-colors">
              <IonIcon icon={chevronBackOutline} className="text-2xl" />
            </button>
            <h1 className="flex-1 text-center text-base font-black pr-8">Secure Checkout</h1>
          </div>
        </div>

        {/* Payment still confirming (bank transfer): a banner, not just a
            toast, so the buyer sees it is pending and can re-check it
            instead of paying again. */}
        {pendingPayment && (
          <div className="max-w-xl mx-auto w-full px-4 mt-4">
            <div className="rounded-2xl border border-orange-500 bg-orange-500/10 p-4">
              <p className="text-sm font-black text-gray-900 dark:text-white">Payment pending</p>
              <p className="mt-1 text-xs text-gray-700 dark:text-gray-300 font-medium leading-relaxed">
                Your transfer is still confirming. We will notify you once it lands. You do not need to pay again.
              </p>
              <div className="mt-3 flex gap-2">
                <button
                  type="button"
                  onClick={() => reconcileOnlinePayment(pendingPayment.reference)}
                  className="rounded-full bg-orange-500 px-4 py-2 text-xs font-black text-white"
                >
                  Check payment
                </button>
                <button
                  type="button"
                  onClick={() => setPendingPayment(null)}
                  className="rounded-full border border-gray-300 dark:border-gray-700 px-4 py-2 text-xs font-bold text-gray-600 dark:text-gray-300"
                >
                  Dismiss
                </button>
              </div>
            </div>
          </div>
        )}

        <div className="max-w-xl mx-auto w-full px-4 mt-2 space-y-6">

          {/* 1. SELLER SAFETY CHECK */}
          <div className="pt-2">
            <h3 className="text-[9px] font-black text-gray-500 uppercase tracking-widest mb-1.5">Safety Verification</h3>
            <div className="bg-transparent flex items-center justify-between py-2">
              {sellerId && seller === undefined ? (
                <div className="flex items-center gap-3">
                  <Skeleton className="h-10 w-10 rounded-full" />
                  <div className="flex flex-col gap-2">
                    <Skeleton className="h-4 w-32 rounded-full" />
                    <Skeleton className="h-3 w-24 rounded-full" />
                  </div>
                </div>
              ) : (
                <div className="flex items-center gap-3">
                  <Avatar src={seller?.avatar_url} name={seller?.full_name || 'Seller'} size="md" />
                  <div>
                    <div className="flex items-center gap-1.5">
                      <p className="font-bold text-sm">{seller?.full_name || 'Verified Seller'}</p>
                      <Badge isVerified={seller?.is_verified} />
                    </div>
                    <div className="flex items-center gap-1 mt-0.5 text-xs font-bold text-gray-500">
                      <IonIcon icon={star} className="text-[#D4AF37]" />
                      <span>{seller?.average_rating || 0} ({seller?.total_reviews || 0} reviews)</span>
                    </div>
                  </div>
                </div>
              )}
              <div className="bg-green-500/10 text-green-500 px-3 py-1 rounded-full flex items-center gap-1 text-[10px] font-black uppercase tracking-wider">
                <IonIcon icon={shieldCheckmarkOutline} className="text-sm" /> Safe
              </div>
            </div>
          </div>

          {/* 2. PRODUCT SUMMARY */}
          <div className="border-t border-gray-200 dark:border-gray-800 pt-4">
            <h3 className="text-[9px] font-black text-gray-500 uppercase tracking-widest mb-2">Order Summary</h3>
            <div className="bg-transparent py-1">
              <div className="flex gap-4 items-center">
                {product?.images?.[0] ? (
                  <img src={product.images[0]} alt="Product" className="w-16 h-16 rounded-2xl object-cover shadow-sm" />
                ) : (
                  <div className="w-16 h-16 bg-gray-200 dark:bg-gray-800 rounded-2xl flex items-center justify-center">
                    <IonIcon icon={imageOutline} className="text-gray-400 text-3xl" />
                  </div>
                )}
                <div className="flex-1">
                  <h4 className="font-bold text-gray-900 dark:text-white leading-tight line-clamp-2 mb-1">{product?.title}</h4>
                  <p className="text-[10px] font-black text-gray-500 uppercase tracking-wider">{product?.condition} • Qty: {product?.quantity || 1}</p>
                </div>
              </div>

              <div className="mt-4 border-t border-gray-100 dark:border-gray-800 pt-4 space-y-3">
                <div className="flex justify-between items-center text-sm font-bold">
                  <span className="text-gray-500">Item Price {negotiatedOffer && '(Agreed Offer)'}</span>
                  <span className="text-gray-900 dark:text-white">{naira(itemPrice)}</span>
                </div>
                <div className="flex justify-between items-center text-sm font-bold">
                  <span className="text-gray-500 flex items-center gap-1">Escrow Security Fee</span>
                  <span className={fees.isPromo ? 'text-green-500' : 'text-gray-900 dark:text-white'}>
                    {fees.isPromo ? 'Free (Promo)' : naira(fees.buyerFee)}
                  </span>
                </div>
                <div className="flex justify-between items-center pt-3 mt-3 border-t border-gray-200 dark:border-gray-800">
                  <span className="font-black text-gray-900 dark:text-white">Total Amount</span>
                  <span className="font-black text-orange-500 text-2xl">{naira(totalCharge)}</span>
                </div>
              </div>
            </div>
          </div>

          {/* 3. ESCROW EDUCATION BLOCK */}
          <div className="border-t border-gray-200 dark:border-gray-800 pt-4">
            <h3 className="text-[9px] font-black text-gray-500 uppercase tracking-widest mb-3">How You Are Protected</h3>
            <div className="bg-transparent py-1 space-y-4">
              <div className="flex gap-3 items-start">
                <IonIcon icon={lockClosedOutline} className="text-orange-500 text-xl flex-shrink-0 mt-0.5" />
                <p className="text-xs text-gray-700 dark:text-gray-300 font-medium leading-relaxed">
                  <strong className="text-gray-900 dark:text-white">Secure Hold:</strong> Your money is safely held and released to the seller <span className="underline decoration-orange-500 font-bold">only</span> when you confirm receipt of the product in good condition.
                </p>
              </div>
              <div className="flex gap-3 items-start">
                <IonIcon icon={alertCircleOutline} className="text-orange-500 text-xl flex-shrink-0 mt-0.5" />
                <p className="text-xs text-gray-700 dark:text-gray-300 font-medium leading-relaxed">
                  <strong className="text-gray-900 dark:text-white">Raise Disputes:</strong> You can quickly raise disputes if the product is defective or doesn't match the description.
                </p>
              </div>
              <div className="flex gap-3 items-start">
                <IonIcon icon={timerOutline} className="text-orange-500 text-xl flex-shrink-0 mt-0.5" />
                <p className="text-xs text-gray-700 dark:text-gray-300 font-medium leading-relaxed">
                  <strong className="text-gray-900 dark:text-white">Auto-Cancellations:</strong> You can automatically cancel the order after 2 days of non-response from the seller.
                </p>
              </div>
              <div className="flex gap-3 items-start">
                <IonIcon icon={refreshCircleOutline} className="text-orange-500 text-xl flex-shrink-0 mt-0.5" />
                <p className="text-xs text-gray-700 dark:text-gray-300 font-medium leading-relaxed">
                  <strong className="text-gray-900 dark:text-white">Full Refunds:</strong> Request an instant refund if you realize the seller sold the product outside the platform.
                </p>
              </div>
              <p className="text-xs text-gray-700 dark:text-gray-300 font-medium leading-relaxed">
                If you get a refund, it goes to your Vendi wallet, not your card.
              </p>

              <div className="mt-6 border-t border-gray-200 dark:border-gray-800 pt-5">
                <p className="text-xs font-bold text-gray-900 dark:text-white flex items-center gap-1.5 mb-3">
                  <IonIcon icon={documentTextOutline} className="text-lg text-orange-500" />
                  Manage all of this directly in your Orders page:
                </p>
                <div className="w-full aspect-video rounded-2xl overflow-hidden bg-gray-200 dark:bg-gray-800 border border-gray-300 dark:border-gray-700 relative shadow-sm">
                  <img src="/orders-guide.png" alt="Orders Guide" className="w-full h-full object-cover" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
                </div>
              </div>
            </div>
          </div>

        </div>
      </>
    );
  }

  return (
    <>
      <Toast {...toast} onClose={hideToast} />

      {/* Payment processing: blurred loading overlay while the PIN is being
          verified / the escrow payment is processing. Portaled to <body> at
          z-220 — the same loader as the Flutterwave opening overlay below
          (same blurred overlay + spinner, same z, same isCurrentPage gate).
          It MUST be portaled at z-220: the old in-page overlay sat at z-200
          while the PIN sheet (PinPadModal) stays open during verification —
          its panel is portaled at z-210, so it painted over the loader and
          the loader was invisible behind the sheet. z-220 sits above the
          PIN panel (z-210) and the checkout sheet panel (z-210), and the
          portal escapes the transformed page wrappers that trap in-page
          `fixed`. Gated by isCurrentPage like the other buy-page portaled
          elements, so it never leaks onto another page. The PIN sheet stays
          mounted underneath (activeModal is still 'pin' while processing);
          this overlay covers it until verification/payment finishes. */}
      {isCurrentPage && isProcessingTx && createPortal(
        <div className="fixed inset-0 z-[220] flex flex-col items-center justify-center p-4 bg-black/60 backdrop-blur-md animate-in fade-in">
          <div className="w-16 h-16 border-4 border-orange-500 border-t-transparent rounded-full animate-spin mb-6 shadow-[0_0_20px_rgba(249,115,22,0.6)]"></div>
          <p className="text-white font-black text-xl animate-pulse tracking-wide">Securing Payment...</p>
          <p className="text-gray-300 text-sm mt-2">Please do not close this app.</p>
        </div>,
        document.body
      )}

      {/* Checkout opening: blurred loading overlay while Flutterwave's own
          UI loads. Portaled to <body> at z-220 (above the checkout sheet's
          z-200) and gated by isCurrentPage, like the other buy-page
          portaled elements, so it never leaks onto another page. Same
          blurred style as the processing overlay above. Hidden the moment
          Flutterwave shows its spinner/iframe, or after the watcher
          timeout — never by the modal closing, so a failed checkout load
          leaves the buyer on a usable page with the error visible. */}
      {isCurrentPage && isOpeningCheckout && createPortal(
        <div className="fixed inset-0 z-[220] flex flex-col items-center justify-center p-4 bg-black/60 backdrop-blur-md animate-in fade-in">
          <div className="w-16 h-16 border-4 border-orange-500 border-t-transparent rounded-full animate-spin mb-6 shadow-[0_0_20px_rgba(249,115,22,0.6)]"></div>
          <p className="text-white font-black text-xl animate-pulse tracking-wide">Opening Flutterwave...</p>
          <p className="text-gray-300 text-sm mt-2">Please do not close this app.</p>
        </div>,
        document.body
      )}

      {/* Rubber-band wrapper: stays mounted in every state so the bounce always has its element */}
      <div ref={bounceRef} className="w-full min-h-full bg-gray-50 dark:bg-background text-gray-900 dark:text-white pb-24 relative">
        {content}
      </div>

      {/* BOTTOM ACTION BAR — portaled to <body> so it escapes AppShell's rubber-band
          wrapper: that wrapper gets a CSS transform during overscroll, and a transformed
          ancestor hijacks `fixed` positioning — that is why the bar used to ride up with
          the page (same fix as the order page's bottom bar). The /buy page keeps its bounce.
          Hidden while the checkout sheet, the PIN modal, or the processing overlay is up:
          the bar is portaled to <body> at z-100, so it paints above in-page sheets and
          would otherwise cover the sheet's bottom buttons (Top Up Wallet). The sheet has
          its own buttons, so the bar is redundant while it is open. */}
      {isCurrentPage && ready && barMounted && activeModal === 'none' && !isProcessingTx && createPortal(
          <div className="fixed bottom-0 left-0 right-0 z-[100] bg-white dark:bg-black border-t border-gray-200 dark:border-gray-800 px-4 pt-4 pb-[max(1.5rem,var(--sab))] shadow-[0_-4px_20px_rgba(0,0,0,0.05)] pointer-events-auto">
            <div className="max-w-xl mx-auto relative z-[110]">
              <button
                type="button"
                onClick={() => setActiveModal('checkout')}
                style={{ borderRadius: '9999px' }}
                className="!w-full !rounded-full !py-4 !text-base !font-black !bg-orange-500 hover:!bg-orange-600 !text-white transition-all cursor-pointer !shadow-none active:scale-[0.98] outline-none border-none flex items-center justify-center"
              >
                Confirm & Pay • {naira(totalCharge)}
              </button>
            </div>
          </div>,
        document.body
      )}

      {/* Flutterwave warning: paying from the wallet costs less and the
          seller can withdraw once the deal is done; paying with
          Flutterwave costs more in fees and can be slower. Portaled to
          <body> at z-220 (above the checkout sheet's z-210 panel) and
          gated by isCurrentPage, like the other buy-page portaled
          elements, so it never leaks onto another page. Dismissing it
          starts no payment. */}
      {isCurrentPage && flwWarningOpen && createPortal(
        <>
          <div
            className="fixed inset-0 z-[220] bg-black/60 backdrop-blur-sm"
            onClick={() => setFlwWarningOpen(false)}
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Paying with Flutterwave costs more"
            className="fixed inset-x-0 bottom-0 z-[230] rounded-t-3xl bg-white text-gray-900 dark:bg-[#171717] dark:text-white"
          >
            <div className="mx-auto max-w-md px-6 pb-[calc(var(--sab)+40px)] pt-3">
              <div className="mx-auto mb-7 h-1.5 w-12 rounded-full bg-gray-300 dark:bg-gray-700" />
              <h3 className="text-xl font-black">Paying with Flutterwave costs more</h3>
              <p className="mt-3 text-sm leading-relaxed text-gray-500 dark:text-gray-400">
                Paying from your wallet costs less and the seller can withdraw once the deal is done. Paying with
                Flutterwave costs more in fees and can be slower.
              </p>
              <button
                type="button"
                onClick={() => {
                  setFlwWarningOpen(false);
                  void handlePayOnlineFlutterwave();
                }}
                className="mt-8 h-12! min-h-12! w-full rounded-full! border-0! bg-orange-500! px-8! py-0! text-sm! font-bold! text-white! shadow-none!"
              >
                Continue with Flutterwave
              </button>
              <button
                type="button"
                onClick={payWithWalletInstead}
                className="mt-3 h-12! min-h-12! w-full rounded-full! bg-transparent! px-8! py-0! text-sm! font-bold! text-gray-500! shadow-none! dark:text-gray-400!"
              >
                Pay with wallet instead
              </button>
            </div>
          </div>
        </>,
        document.body
      )}

      {ready && (
        <>
          {/* Extracted Modals */}
          <CheckoutBottomSheet
            isOpen={activeModal === 'checkout'}
            onClose={() => setActiveModal('none')}
            product={product}
            itemPrice={itemPrice}
            buyerFee={fees.buyerFee}
            totalCharge={fees.total}
            isPromo={fees.isPromo}
            wallet={wallet}
            hasEnoughFunds={hasEnoughFunds}
            walletSetUp={isWalletSetUp(wallet)}
            onSetupWallet={goToWalletSetup}
            onConfirmPayment={handleProceedToPin}
            onTopUp={() => router.push('/wallet')}
            gatewayFee={gatewayFee}
            gatewayVat={gatewayVat}
            gatewayTotal={gatewayTotal}
            onlinePending={onlinePendingRef !== null}
            onlineProcessing={isProcessingTx}
            onPayOnline={handlePayOnline}
          />

          <PinPadModal
            isOpen={activeModal === 'pin'}
            onClose={() => { setActiveModal('checkout'); setPin(''); }}
            pin={pin}
            totalCharge={totalCharge}
            onPinPress={handlePinPress}
            onBackspace={handlePinBackspace}
          />
        </>
      )}
    </>
  );
}
