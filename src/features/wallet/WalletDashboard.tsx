"use client";
// src/features/wallet/WalletDashboard.tsx

// src/features/wallet/WalletDashboard.tsx
//
// Wallet home. Data comes from SWR (useWallet), pull-to-refresh from <PullToRefresh> (only the
// spinner moves), alerts from the shared toast. Everything that opens on top of the page
// (top-up sheet, all transactions, withdraw, receipt) is a SIBLING of the scroller.
//
// Funding is by Flutterwave checkout: the sheet takes an amount, calls
// flutterwave-wallet-fund-initialize, opens the Flutterwave Inline modal,
// then reconciles with flutterwave-wallet-fund-reconcile. There is no
// virtual account number anywhere in this flow.
//
// Spacing knobs are the constants right below the imports.

import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useIsCurrentPage } from '@/shared/Navigation/IsCurrentPageContext';
import { useRouter, useSearchParams } from 'next/navigation';
import IonIcon from '@/shared/Icon/Icon';
import {
  eyeOutline,
  eyeOffOutline,
  arrowDownOutline,
  arrowUpOutline,
  wifiOutline,
  callOutline,
  checkmarkOutline,
  refreshOutline,
} from 'ionicons/icons';
import { PullToRefresh } from '@/shared/PullToRefresh/PullToRefresh';
import { showGlobalToast } from '@/shared/Toast/Toast';
import { useWallet } from './useWallet';
import { callEdge, friendlyError } from './walletApi';
import { formatNaira, type WalletTx } from './txUtils';
import { TransactionList } from './TransactionList';
import { WalletSkeleton } from '@/shared/Skeleton/RouteSkeleton';
import AllTransactionsPage from './AllTransactionsPage';
import WithdrawPage from './WithdrawPage';
import TransactionReceiptPage from './TransactionReceipt';
import { registerBackHandler } from '@/shared/HardwareBackButton';
import { loadFlutterwaveScript, payWithFlutterwave } from '@/lib/flutterwave';

type View = 'none' | 'topup' | 'allTx' | 'withdraw';

// `!` = Tailwind important modifier. The app's global <button> styles would otherwise win over
// padding / height / background utilities, which is what made buttons look squeezed.
const FLAT = 'bg-transparent! border-0! shadow-none! p-0!';
const ICON_BTN = `flex h-10 min-h-10 w-10 items-center justify-center rounded-full! ${FLAT} text-gray-500 dark:text-gray-400`;
const PRIMARY_BTN =
  'h-12! min-h-12! min-w-32 rounded-full! bg-orange-500! px-8! py-0! text-sm! font-bold! text-white! border-0! shadow-none!';

// No safe-area padding here: the app shell already pads the status bar.
const HEADER_SPACE = 'pb-6';

// Smallest / largest amount the fund sheet accepts. The server still
// validates; keep in sync with flutterwave-wallet-fund-initialize.
const MIN_FUND_AMOUNT = 100;
const MAX_FUND_AMOUNT = 1000000;
const FUND_PRESETS = [500, 1000, 5000, 10000];

// Fund sheet phases: idle (enter an amount) -> starting (script +
// initialize) -> confirming (modal closed, waiting on the server /
// webhook) -> success (balance went up). The Flutterwave modal itself
// opens between starting and confirming.
type FundPhase = 'idle' | 'starting' | 'confirming' | 'success';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function Spinner({ className = 'h-6 w-6' }: { className?: string }) {
  return (
    <span
      role="status"
      aria-label="Loading"
      className={`inline-block shrink-0 animate-spin rounded-full border-[3px] border-orange-500 border-t-transparent ${className}`}
    />
  );
}

// Wrapper to prevent Next.js hydration errors from Ionicons injecting classes/roles
function ClientIcon({ icon, className }: { icon: string; className?: string }) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  if (!mounted) {
    return <span className={className} style={{ width: '1em', height: '1em', display: 'inline-block' }} />;
  }
  return <IonIcon icon={icon} className={className} />;
}

export default function WalletDashboard() {
  const isCurrentPage = useIsCurrentPage();
  const router = useRouter();
  const { wallet, transactions, error, isLoading, isValidating, isRetrying, userId, refresh } = useWallet();

  const [showBalance, setShowBalance] = useState(false);
  const [view, setView] = useState<View>('none');
  const [receiptTx, setReceiptTx] = useState<WalletTx | null>(null);
  // Tapping the refresh icon (or Retry) reloads the wallet and shows a spinner where the balance
  // is. It never touches the page-level pull-to-refresh.
  const [reloading, setReloading] = useState(false);
  const lastErrorRef = useRef('');

  // Fund sheet state (Flutterwave checkout, see the sheet below).
  const [fundAmount, setFundAmount] = useState('');
  const [fundPhase, setFundPhase] = useState<FundPhase>('idle');
  const [fundBusy, setFundBusy] = useState(false);
  const [checkingFund, setCheckingFund] = useState(false);
  const [pendingFundRef, setPendingFundRef] = useState<string | null>(null);
  const [fundedAmount, setFundedAmount] = useState(0);
  // Balance before the fund started: the success panel shows once the
  // balance has gone up by the funded amount (webhook or reconcile).
  const fundBalanceBeforeRef = useRef(0);

  // If the user is definitely signed out, route to login once auth resolution settles
  useEffect(() => {
    if (userId === null) {
      router.replace('/login?redirect=/wallet');
    }
  }, [userId, router]);

  useEffect(() => {
    try {
      const stored = localStorage.getItem('vendi_show_balance');
      if (stored !== null) setShowBalance(stored === 'true');
    } catch {
      /* storage unavailable or blocked */
    }
  }, []);

  const [topupDragY, setTopupDragY] = useState(0);
  // Mounted guard for the portaled fund sheet (below): portals need
  // document, so the sheet renders only after mount (matching the server
  // render of nothing). The sheet is closed initially anyway, so the
  // first-frame difference is invisible.
  const [sheetMounted, setSheetMounted] = useState(false);
  useEffect(() => { setSheetMounted(true); }, []);
  const topupTouchStartY = useRef<number | null>(null);

  const receiptTxRef = useRef<WalletTx | null>(null);
  receiptTxRef.current = receiptTx;
  const viewRef = useRef<View>('none');
  viewRef.current = view;

  // Flag choreography: the flag means "a close already issued
  // history.back() and its popstate echo is still in flight". It is SET by
  // closeView/closeReceipt and CONSUMED by handlePopState — never reset by
  // a close. (The old code reset it in the close, so the following popstate
  // re-closed the underlying view — over-close — and popstate set it
  // without consuming, so the next close skipped history.back() and
  // stranded its marker: one silent press, the back "hook".) A double tap
  // is safe: the second close sees the flag and skips the second back().
  const isPoppedByHistory = useRef(false);

  // Overlay history stays exactly one entry deep: opening an overlay over
  // another replaces the marker instead of stacking a second one, so the
  // back button can never need several presses to get out of the dashboard.
  // (Before this, every open pushed: allTx then receipt meant two presses
  // just to reach the dashboard, plus a silent press whenever a marker
  // survived a route change — see the mount effect below.)
  const pushOverlayState = (patch: Record<string, unknown>) => {
    if (typeof window === 'undefined') return;
    if (window.history.state?.__vendiWalletOverlay) {
      window.history.replaceState({ ...window.history.state, ...patch }, '');
    } else {
      window.history.pushState({ ...window.history.state, __vendiWalletOverlay: true, ...patch }, '');
    }
  };

  const openView = (target: View) => {
    pushOverlayState({ view: target });
    setView(target);
  };

  const closeView = () => {
    // A finished fund resets so reopening the sheet starts fresh.
    if (viewRef.current === 'topup' && fundPhase === 'success') {
      setFundPhase('idle');
      setFundAmount('');
      setFundedAmount(0);
    }
    if (!isPoppedByHistory.current && typeof window !== 'undefined' && window.history.state?.__vendiWalletOverlay) {
      isPoppedByHistory.current = true;
      window.history.back();
    }
    setView('none');
  };

  const openReceipt = (tx: WalletTx) => {
    pushOverlayState({ receiptId: tx.id });
    setReceiptTx(tx);
  };

  const closeReceipt = () => {
    if (!isPoppedByHistory.current && typeof window !== 'undefined' && window.history.state?.__vendiWalletOverlay) {
      isPoppedByHistory.current = true;
      window.history.back();
    }
    setReceiptTx(null);
  };

  // Clear a stale overlay marker left by a previous visit: if the user left
  // the wallet while an overlay was open and later returns to that history
  // entry, the marker is still on top but no overlay is open — pressing back
  // would then pop a silent entry (nothing visibly happens) before the next
  // press finally leaves. Strip it on mount so back always does something
  // visible. Param flows (?topup/?receipt below) push fresh markers after
  // this runs, so they are unaffected.
  useEffect(() => {
    if (typeof window !== 'undefined' && window.history.state?.__vendiWalletOverlay) {
      const next = { ...window.history.state };
      delete next.__vendiWalletOverlay;
      delete next.view;
      delete next.receiptId;
      window.history.replaceState(next, '');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Deep link from a wallet notification: /wallet?receipt=<reference> opens
  // that exact transaction's receipt once the transactions have loaded.
  const searchParams = useSearchParams();
  const receiptParamHandled = useRef(false);
  useEffect(() => {
    const ref = searchParams.get('receipt');
    if (!ref || receiptParamHandled.current || !transactions?.length) return;
    const tx = transactions.find((t) => t.reference === ref || t.id === ref);
    if (!tx) return;
    receiptParamHandled.current = true;
    openReceipt(tx);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, transactions]);

  // Deep link from the buy page: /wallet?topup=1 opens the fund-wallet sheet
  // once the wallet itself has loaded, so the sheet never opens on a failed
  // load. Handled once per mount so closing the sheet doesn't reopen it.
  const topupParamHandled = useRef(false);
  useEffect(() => {
    const t = searchParams.get('topup');
    if (t !== '1' || topupParamHandled.current || !wallet) return;
    topupParamHandled.current = true;
    openView('topup');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, wallet]);

  // 1. Hardware Back Button (Capacitor Android native app):
  // When receipt or a subview is open, closing it intercepts the hardware back button instead of leaving the wallet.
  useEffect(() => {
    return registerBackHandler(() => {
      if (receiptTxRef.current) {
        closeReceipt();
        return true;
      }
      if (viewRef.current !== 'none') {
        closeView();
        return true;
      }
      return false;
    });
  }, []);

  // 2. Browser History (popstate) for Web / PWA / Swipe-back:
  useEffect(() => {
    const handlePopState = () => {
      // If a close already issued history.back(), this popstate is its
      // echo: that close already closed the layer, so consume the flag and
      // do NOT close another layer (that was the over-close). Only a
      // genuine browser/swipe back (flag clear) sync-closes the top layer.
      if (isPoppedByHistory.current) {
        isPoppedByHistory.current = false;
        return;
      }
      if (receiptTxRef.current) {
        setReceiptTx(null);
      } else if (viewRef.current !== 'none') {
        setView('none');
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  useEffect(() => {
    if (view === 'none') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeView();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [view]);

  const onTopupTouchStart = (e: React.TouchEvent) => {
    topupTouchStartY.current = e.touches[0].clientY;
  };

  const onTopupTouchMove = (e: React.TouchEvent) => {
    if (topupTouchStartY.current === null) return;
    const diff = e.touches[0].clientY - topupTouchStartY.current;
    if (diff > 0) setTopupDragY(diff);
  };

  const onTopupTouchEnd = () => {
    if (topupDragY > 80) {
      closeView();
    }
    setTopupDragY(0);
    topupTouchStartY.current = null;
  };

  // One toast per distinct error (no repeat spam while the same failure persists)
  useEffect(() => {
    if (!error) {
      lastErrorRef.current = '';
      return;
    }
    // Still retrying (SWR bounded retries): don't toast yet — the retry
    // may succeed a second later, and a premature error toast is what made
    // a blip feel like being offline. Clear the dedupe flag so the toast
    // still fires once if retries exhaust with the same message.
    if (isValidating || isRetrying) {
      lastErrorRef.current = '';
      return;
    }
    const message = friendlyError(error, 'Could not sync your wallet');
    if (message === lastErrorRef.current) return;
    lastErrorRef.current = message;
    showGlobalToast(message, 'error');
  }, [error, isValidating, isRetrying]);

  const reload = async () => {
    if (reloading) return;
    setReloading(true);
    try {
      await Promise.all([refresh(), sleep(700)]);
    } catch {
      /* the error toast above handles it */
    } finally {
      setReloading(false);
    }
  };

  // A transient failure on a cold load (e.g. arriving from /buy with no cached
  // wallet, where there is nothing to fall back on) must not sit on the error
  // panel until the user finds Retry: retry once automatically. Guarded by a
  // ref so a persistent failure never loops; the Retry button stays as the
  // fallback for anything the single retry doesn't fix. Gated on
  // !(isValidating || isRetrying) so this is a true attempt AFTER SWR's retries
  // exhaust — firing during SWR retries would just duplicate them.
  const autoRetriedRef = useRef(false);
  useEffect(() => {
    if (wallet || isLoading || isValidating || isRetrying || !error || autoRetriedRef.current) return;
    autoRetriedRef.current = true;
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallet, isLoading, error, isValidating, isRetrying]);

  const toggleBalance = () => {
    const next = !showBalance;
    setShowBalance(next);
    try {
      localStorage.setItem('vendi_show_balance', String(next));
    } catch {
      /* storage unavailable or blocked */
    }
  };

  /* ------------------------- Flutterwave fund flow ------------------------ */
  // Same pattern as the buy page: the server quotes the payment and records
  // the pending row, then the Flutterwave Inline modal opens over the app.
  // payWithFlutterwave resolves when the modal closes — completed means the
  // buyer paid, anything else means they closed it without paying — and the
  // payment is then reconciled with Flutterwave on the server. The webhook
  // usually credits the wallet first; the reconcile is the safety net that
  // also covers a missed webhook. No redirect: the buyer never leaves Vendi.

  // Reconcile response shape (flutterwave-wallet-fund-reconcile):
  // { success, paid, credited, funding_amount, already, cancelled,
  //   dead, not_started, paymentStatus, credit_pending, failed, error }.
  // credited === true is the only success: the money is in the wallet.
  // cancelled / dead means the payment will never complete and no money
  // moved. Everything else non-terminal (not started yet, still pending,
  // credit pending, a failed:true answer with success:false, or a
  // transient 500/409) stays on the pending panel: the reconcile marks
  // those answers non-terminal on purpose, so the webhook keeps retrying
  // and a late payment can still credit the wallet. Treating failed:true
  // as done here would reset the sheet while the money was still landing.
  const reconcileFund = async (
    paymentReference: string,
    flutterwaveTransactionId: string | null,
    cancelled: boolean,
  ) => {
    setFundPhase('confirming');
    setCheckingFund(true);
    try {
      const data = await callEdge<{
        success: boolean;
        paid?: boolean;
        credited?: boolean;
        funding_amount?: number;
        already?: boolean;
        cancelled?: boolean;
        dead?: boolean;
        not_started?: boolean;
        paymentStatus?: string;
        credit_pending?: boolean;
        failed?: boolean;
        error?: string;
      }>('flutterwave-wallet-fund-reconcile', {
        paymentReference,
        flutterwaveTransactionId,
        cancelled,
      });
      if (data.credited === true) {
        // Credited (funding_amount is what actually landed — a partial
        // payment credits less than the amount entered).
        if (Number(data.funding_amount) > 0) setFundedAmount(Number(data.funding_amount));
        setPendingFundRef(null);
        setFundPhase('success');
        void refresh();
        return;
      }
      if (data.cancelled === true) {
        // Closed without paying: the server closes the row, no money moved.
        setPendingFundRef(null);
        setFundPhase('idle');
        return;
      }
      if (data.dead === true) {
        showGlobalToast('The payment failed. No money was taken from you, please try again.', 'error');
        setPendingFundRef(null);
        setFundPhase('idle');
        return;
      }
      // A failed:true answer with success:false is NON-terminal by the
      // reconcile's contract (a late payment may still be settling, or
      // another run may be crediting): stay on the pending panel, do not
      // reset the sheet. The webhook keeps retrying the same row.
      setFundPhase('confirming');
    } catch (e) {
      // Reconcile hiccup (network blip, slow server, 500/409 from a
      // concurrent run): the payment may still be confirming, so stay on
      // the pending panel instead of failing the fund — the user can
      // check again from there.
      console.warn('[wallet] fund reconcile failed, staying on pending panel:', e);
      setFundPhase('confirming');
    } finally {
      setCheckingFund(false);
    }
  };

  const handleFund = async () => {
    const amount = Number(fundAmount.replace(/\D/g, ''));
    if (!amount || amount < MIN_FUND_AMOUNT) {
      showGlobalToast(`Enter at least ${formatNaira(MIN_FUND_AMOUNT)} to fund your wallet`, 'error');
      return;
    }
    if (amount > MAX_FUND_AMOUNT) {
      showGlobalToast(`The most you can fund at once is ${formatNaira(MAX_FUND_AMOUNT)}`, 'error');
      return;
    }
    const publicKey = process.env.NEXT_PUBLIC_FLUTTERWAVE_PUBLIC_KEY ?? '';
    if (!publicKey) {
      showGlobalToast('Wallet funding is not set up yet. Please try again later.', 'error');
      return;
    }
    if (fundBusy) return;
    setFundBusy(true);
    setFundPhase('starting');
    try {
      // Load + verify the Flutterwave script BEFORE starting the payment
      // on the server. Initialising first would leave an orphaned pending
      // row when the script fails to load on a slow connection.
      await loadFlutterwaveScript();
      if (typeof window === 'undefined' || typeof window.FlutterwaveCheckout !== 'function') {
        throw new Error('Could not load the Flutterwave checkout. Check your connection and try again.');
      }
      fundBalanceBeforeRef.current = Number(wallet?.balance ?? 0);
      const init = await callEdge<{
        success: boolean;
        paymentReference: string;
        gatewayTotal: number;
        gatewayFee?: number;
        gatewayVat?: number;
        customerName?: string;
        customerEmail?: string;
      }>('flutterwave-wallet-fund-initialize', { amount });
      const paymentReference: string = init.paymentReference;
      const gatewayTotal: number = Number(init.gatewayTotal);
      if (!paymentReference || !gatewayTotal) throw new Error('Could not start the wallet funding');
      setPendingFundRef(paymentReference);
      setFundedAmount(amount);
      setFundBusy(false);

      const result = await payWithFlutterwave({
        publicKey,
        txRef: paymentReference,
        amount: gatewayTotal,
        customerName: init.customerName ?? 'Vendi user',
        customerEmail: init.customerEmail ?? '',
      });
      // Modal closed — a payment may have started, now check it. A paid
      // payment that was closed before completing still counts — the
      // reconcile finds out.
      await reconcileFund(paymentReference, result.transactionId ?? null, !result.completed);
    } catch (e) {
      showGlobalToast(friendlyError(e, 'Could not start the wallet funding'), 'error');
      setFundPhase('idle');
      setFundBusy(false);
    }
  };

  // The balance went up by the funded amount while a fund was confirming:
  // the webhook credited the wallet, so show the success panel.
  useEffect(() => {
    if (fundPhase !== 'confirming' || !wallet || !fundedAmount) return;
    if (Number(wallet.balance ?? 0) >= fundBalanceBeforeRef.current + fundedAmount) {
      setPendingFundRef(null);
      setFundPhase('success');
    }
  }, [fundPhase, wallet, fundedAmount]);

  // A fund is already running for this wallet — check it instead of
  // starting (and charging) a second one.
  const checkPendingFund = () => {
    if (!pendingFundRef || checkingFund) return;
    void reconcileFund(pendingFundRef, null, false);
  };

  // Top up / Withdraw stay tappable even before the wallet exists: tapping tries to load it
  const openWhenReady = (target: View) => () => {
    if (wallet) {
      openView(target);
      return;
    }
    showGlobalToast('Setting up your wallet…');
    void reload();
  };

  const totalBalance = Number(wallet?.balance ?? 0) + Number(wallet?.pending_balance ?? 0);
  const pendingBalance = Number(wallet?.pending_balance ?? 0);
  const balanceText = showBalance ? formatNaira(totalBalance) : '₦ ••••••';
  // Skeleton while loading, reloading, validating, or during pending retries.
  // The error panel ONLY appears when loading and retries have completely exhausted
  // AND an actual error was caught.
  const showSkeleton = (isLoading || reloading || isValidating || isRetrying) && !wallet;
  const hasError = !wallet && !showSkeleton && Boolean(error);
  const fundAmountNumber = Number(fundAmount.replace(/\D/g, '') || 0);

  // Single skeleton: while the wallet loads, render the same full
  // WalletSkeleton the navigation shows (RouteSkeleton), instead of the
  // real header/actions plus a plain pulse block. Two different loading
  // looks in a row read as a double skeleton. showSkeleton is only true
  // while there is no wallet data yet (first load), so this never hides
  // the actions on a refresh.
  if (showSkeleton) return <WalletSkeleton />;

  return (
    <>
      <PullToRefresh onRefresh={refresh} className="h-[100dvh]" contentClassName="text-gray-900 dark:text-white">
        <div className="mx-auto w-full max-w-md px-5 pb-40">
          {/* Header: z-10 allows the spinner to smoothly glide over it */}
          <header className={`sticky top-0 z-10 -mx-5 bg-gray-50 px-5 dark:bg-background ${HEADER_SPACE}`}>
            <h1 className="text-xl font-black">
              My <span className="text-orange-500">Wallet</span>
            </h1>
          </header>

          {/* ------------------------------ Balance ------------------------------ */}
          {hasError ? (
            <div className="rounded-3xl bg-orange-50 px-6 py-12 text-center dark:bg-orange-500/10">
              <p className="text-base font-bold">We couldn&apos;t load your wallet</p>
              <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">Check your connection and try again.</p>
              <button type="button" onClick={() => void reload()} className={`mt-6 ${PRIMARY_BTN}`}>
                Retry
              </button>
            </div>
          ) : (
            <section className="relative overflow-hidden rounded-3xl bg-orange-50 p-5 dark:bg-orange-500/10">
              <div className="pointer-events-none absolute -right-12 -top-12 h-40 w-40 rounded-full bg-orange-500/15 blur-3xl" />
              <div className="relative">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-semibold text-gray-500 dark:text-gray-400">Total balance</p>
                  <button
                    type="button"
                    aria-label="Refresh balance"
                    disabled={reloading}
                    onClick={() => void reload()}
                    className={`${ICON_BTN} -mr-2`}
                  >
                    <ClientIcon icon={refreshOutline} className={`text-xl ${reloading ? 'animate-spin' : ''}`} />
                  </button>
                </div>

                <div className="mt-1.5 flex h-10 items-center gap-2">
                  <div className="flex h-10 min-w-[7rem] items-center">
                    {reloading ? (
                      <Spinner className="h-6 w-6" />
                    ) : (
                      <h2 className="text-2xl font-black leading-tight tracking-tight tabular-nums">
                        {balanceText}
                      </h2>
                    )}
                  </div>
                  <button
                    type="button"
                    aria-label={showBalance ? 'Hide balance' : 'Show balance'}
                    onClick={toggleBalance}
                    className={ICON_BTN}
                  >
                    <ClientIcon icon={showBalance ? eyeOutline : eyeOffOutline} className="text-xl" />
                  </button>
                </div>

                <div className="mt-5">
                  <p className="text-xs font-medium text-gray-500 dark:text-gray-400">Withdrawable</p>
                  <div className="mt-1.5 flex h-7 items-center">
                    {reloading ? (
                      <Spinner className="h-5 w-5" />
                    ) : (
                      <p className="text-lg font-bold tabular-nums text-green-600 dark:text-green-400">
                        {showBalance ? formatNaira(wallet?.balance ?? 0) : '₦ ••••••'}
                      </p>
                    )}
                  </div>
                </div>

                {pendingBalance > 0 && (
                  <div className="mt-5">
                    <p className="text-xs font-medium text-gray-500 dark:text-gray-400">Pending</p>
                    <div className="mt-1.5 flex h-7 items-center">
                      {reloading ? (
                        <Spinner className="h-5 w-5" />
                      ) : (
                        <p className="text-lg font-bold tabular-nums text-amber-600 dark:text-amber-400">
                          {showBalance ? formatNaira(pendingBalance) : '₦ ••••••'}
                        </p>
                      )}
                    </div>
                    <p className="mt-1 text-[11px] leading-relaxed text-gray-500 dark:text-gray-400">
                      From sales, waiting for the buyer&apos;s payment to clear with the bank. It moves to Withdrawable once it settles.
                    </p>
                  </div>
                )}
              </div>
            </section>
          )}

          {/* ------------------------------ Actions ------------------------------ */}
          <div className="mt-10 grid grid-cols-4 gap-3">
            <ActionButton
              label="Top up"
              icon={arrowDownOutline}
              tint="bg-green-500/10 text-green-600 dark:text-green-400"
              onClick={openWhenReady('topup')}
            />
            <ActionButton
              label="Withdraw"
              icon={arrowUpOutline}
              tint="bg-red-500/10 text-red-500"
              onClick={openWhenReady('withdraw')}
            />
            <ActionButton label="Data" icon={wifiOutline} tint="bg-blue-500/10 text-blue-500" disabled soon />
            <ActionButton label="Airtime" icon={callOutline} tint="bg-purple-500/10 text-purple-500" disabled soon />
          </div>

          {/* ---------------------------- Transactions --------------------------- */}
          <section className="mt-14">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold">Recent transactions</h3>
              <button
                type="button"
                onClick={() => openView('allTx')}
                className="bg-transparent! border-0! shadow-none! px-0! py-2! text-xs font-semibold text-orange-500"
              >
                See all
              </button>
            </div>
            <div className="mt-2">
              {hasError ? (
                <p className="text-center py-6 text-xs text-gray-400">Could not load transactions</p>
              ) : (
                <TransactionList txs={transactions} limit={3} onSelect={openReceipt} />
              )}
            </div>
          </section>
        </div>
      </PullToRefresh>

      {/* ----------------------------- Top-up sheet ---------------------------- */}
      {/* Portaled to <body> so the sheet always covers everything (bars,
          nav, and any transformed page wrapper): in-page `fixed` gets
          trapped short of the viewport and loses to portaled bars, the
          same failure the buy sheet and PIN modal had. */}
      {isCurrentPage && sheetMounted && createPortal(
        <>
      <div
        role="button"
        tabIndex={view === 'topup' ? 0 : -1}
        aria-label="Close fund wallet sheet"
        onClick={closeView}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === 'Escape') closeView(); }}
        className={`fixed inset-0 z-[200] bg-black/50 transition-opacity duration-300 ${
          view === 'topup' ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Fund wallet"
        onTouchStart={onTopupTouchStart}
        onTouchMove={onTopupTouchMove}
        onTouchEnd={onTopupTouchEnd}
        style={{
          transform: view === 'topup' ? `translateY(${topupDragY > 0 ? topupDragY : 0}px)` : 'translateY(100%)',
          transition: topupDragY > 0 ? 'none' : 'transform 300ms ease-out',
        }}
        className="fixed inset-x-0 bottom-0 z-[210] rounded-t-3xl bg-white text-gray-900 dark:bg-[#171717] dark:text-white"
      >
        <div className="mx-auto max-w-md px-6 pb-[calc(var(--sab)+40px)] pt-3">
          <div className="mx-auto mb-7 h-1.5 w-12 cursor-grab rounded-full bg-gray-300 active:cursor-grabbing dark:bg-gray-700" />
          <h3 className="text-xl font-black">Fund wallet</h3>

          {fundPhase === 'success' ? (
            <>
              <div className="mt-8 flex flex-col items-center text-center">
                <span className="flex h-16 w-16 items-center justify-center rounded-full bg-green-500/10 text-green-600 dark:text-green-400">
                  <ClientIcon icon={checkmarkOutline} className="text-3xl" />
                </span>
                <p className="mt-5 text-lg font-black">{formatNaira(fundedAmount)} added to your wallet</p>
                <p className="mt-2 text-sm leading-relaxed text-gray-500 dark:text-gray-400">
                  Your withdrawable balance is now {formatNaira(wallet?.balance ?? 0)}.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setFundPhase('idle');
                  setFundAmount('');
                  setFundedAmount(0);
                  closeView();
                }}
                className={`mt-8 w-full ${PRIMARY_BTN}`}
              >
                Done
              </button>
            </>
          ) : fundPhase === 'confirming' ? (
            <>
              <div className="mt-8 flex flex-col items-center text-center">
                <Spinner className="h-10 w-10" />
                <p className="mt-5 text-base font-bold">Confirming your payment</p>
                <p className="mt-2 text-sm leading-relaxed text-gray-500 dark:text-gray-400">
                  This can take a few seconds. Your balance updates automatically once the payment clears.
                </p>
                {fundedAmount > 0 && (
                  <p className="mt-4 text-sm font-semibold tabular-nums">{formatNaira(fundedAmount)} on the way</p>
                )}
              </div>
              <button
                type="button"
                onClick={checkPendingFund}
                disabled={checkingFund}
                className={`mt-8 w-full ${PRIMARY_BTN} disabled:opacity-50`}
              >
                {checkingFund ? 'Checking…' : 'Check payment'}
              </button>
              <button
                type="button"
                onClick={closeView}
                className={`mt-3 w-full ${FLAT} h-12! min-h-12! rounded-full! text-sm! font-bold! text-gray-500 dark:text-gray-400`}
              >
                Close
              </button>
            </>
          ) : fundPhase === 'starting' ? (
            <div className="mt-8 flex flex-col items-center py-10 text-center">
              <Spinner className="h-10 w-10" />
              <p className="mt-5 text-base font-bold">Opening secure payment</p>
              <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">Please wait a moment.</p>
            </div>
          ) : (
            <>
              <p className="mt-2 text-sm leading-relaxed text-gray-500 dark:text-gray-400">
                Add money to your wallet with card or bank transfer through Flutterwave. A small Flutterwave fee is added on top of the amount and shown before you pay.
              </p>

              <div className="mt-8">
                <label htmlFor="fund-amount" className="text-xs font-medium text-gray-500 dark:text-gray-400">
                  Amount
                </label>
                <div className="mt-1.5 flex items-center gap-2 rounded-2xl bg-gray-100 px-4 dark:bg-white/10">
                  <span className="text-2xl font-black">₦</span>
                  <input
                    id="fund-amount"
                    type="text"
                    inputMode="numeric"
                    autoComplete="off"
                    value={fundAmountNumber ? fundAmountNumber.toLocaleString('en-NG') : ''}
                    onChange={(e) => setFundAmount(e.target.value.replace(/\D/g, ''))}
                    placeholder="0"
                    aria-label="Amount to fund"
                    className="h-14 w-full bg-transparent text-2xl font-black tabular-nums outline-none placeholder:text-gray-400"
                  />
                </div>
              </div>

              <div className="mt-4 flex flex-wrap gap-2">
                {FUND_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setFundAmount(String(preset))}
                    className={`h-9! min-h-9! rounded-full! border! px-4! text-sm! font-bold! ${
                      fundAmountNumber === preset
                        ? 'border-orange-500! bg-orange-500/10! text-orange-500!'
                        : 'border-gray-200! bg-transparent! text-gray-600! dark:border-gray-700! dark:text-gray-300!'
                    }`}
                  >
                    {formatNaira(preset)}
                  </button>
                ))}
              </div>

              <button
                type="button"
                onClick={() => void handleFund()}
                disabled={fundBusy || fundAmountNumber < MIN_FUND_AMOUNT}
                className={`mt-8 w-full ${PRIMARY_BTN} disabled:opacity-50`}
              >
                {fundBusy ? 'Starting…' : `Fund ${fundAmountNumber >= MIN_FUND_AMOUNT ? formatNaira(fundAmountNumber) : 'wallet'}`}
              </button>
            </>
          )}
        </div>
      </div>
        </>,
        document.body,
      )}

      {/* ------------------------ Full-screen pages ------------------------ */}
      {view === 'allTx' && (
        <AllTransactionsPage
          transactions={transactions}
          onSelect={openReceipt}
          onRefresh={refresh}
          onClosed={closeView}
        />
      )}

      {view === 'withdraw' && wallet && (
        <WithdrawPage wallet={wallet} onClosed={closeView} onCompleted={() => void refresh()} />
      )}

      {receiptTx && <TransactionReceiptPage tx={receiptTx} onClose={closeReceipt} />}
    </>
  );
}

/* -------------------------------------------------------------------------- */

function ActionButton({
  label,
  icon,
  tint,
  onClick,
  disabled,
  soon,
}: {
  label: string;
  icon: string;
  tint: string;
  onClick?: () => void;
  disabled?: boolean;
  soon?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`flex flex-col items-center gap-2.5 ${FLAT} ${disabled ? 'opacity-50' : 'active:scale-95'}`}
    >
      <span className={`flex h-14 w-14 items-center justify-center rounded-full ${tint}`}>
        <ClientIcon icon={icon} className="text-2xl" />
      </span>
      <span className="text-xs font-semibold text-gray-700 dark:text-gray-300">
        {label}
        {soon ? <span className="mt-0.5 block text-[10px] font-medium text-gray-400">Soon</span> : null}
      </span>
    </button>
  );
}
