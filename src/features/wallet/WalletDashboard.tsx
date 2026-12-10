"use client";
// src/features/wallet/WalletDashboard.tsx

// src/features/wallet/WalletDashboard.tsx
//
// Wallet home. Data comes from SWR (useWallet), pull-to-refresh from <PullToRefresh> (only the
// spinner moves), alerts from the shared toast. Everything that opens on top of the page
// (all transactions, withdraw, receipt, wallet setup) is a SIBLING of the scroller.
//
// Funding is ONLY by bank transfer to the permanent Flutterwave virtual
// account number. There is no checkout funding from this page anymore:
// the old "Top up" sheet (amount entry + Flutterwave checkout) is
// removed. The underlying funding functions
// (flutterwave-wallet-fund-initialize, flutterwave-wallet-fund-reconcile)
// stay in the repo, idle, like Monnify — they are not called from here.
//
// The Top up button is back, but it opens no sheet and takes no money:
// tapping it shows the permanent account number card under the balance
// (number, bank name, account name, copy button, "I sent money" check).
// That card is the funding method. Top up is greyed out until the wallet
// is set up (isWalletSetUp) — before that there is no account number yet,
// and the card section instead offers wallet setup.
//
// NOT SET UP (isWalletSetUp false): the dashboard shows ONLY the balance
// card, with Top up, Withdraw, Data and Airtime all greyed out — plus one
// "Set up wallet" button right under the balance card, so a user landing
// here directly can reach setup from this page (the buy page deep-links
// here with ?setup=1 too). No account-number section and no transactions
// section at all. The set-up dashboard is unchanged (balance card with
// active actions + transactions).
//
// A permanent account number is the only way in: the card under the
// balance shows the user's Flutterwave virtual account number, bank name
// and a copy button (like the old Monnify display). A wallet without one
// offers wallet setup (the wizard), which asks for the user's NIN once
// (Flutterwave requires it for a static account — see
// flutterwave-virtual-account-create) and calls that function. Money sent
// to the account is credited by the webhook through
// flutterwave-virtual-account-reconcile, exactly once per payment; the
// "Check for a transfer" button calls the same reconcile by hand for a
// missed or delayed webhook.
//
// Spacing knobs are the constants right below the imports.

import React, { useEffect, useRef, useState } from 'react';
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
  copyOutline,
} from 'ionicons/icons';
import { PullToRefresh } from '@/shared/PullToRefresh/PullToRefresh';
import { showGlobalToast } from '@/shared/Toast/Toast';
import { useWallet, isWalletSetUp } from './useWallet';
import { callEdge, friendlyError } from './walletApi';
import { formatNaira, type WalletTx } from './txUtils';
import { TransactionList } from './TransactionList';
import { WalletSkeleton } from '@/shared/Skeleton/RouteSkeleton';
import AllTransactionsPage from './AllTransactionsPage';
import WithdrawPage from './WithdrawPage';
import WalletSetupWizard from './WalletSetupWizard';
import TransactionReceiptPage from './TransactionReceipt';
import { registerBackHandler } from '@/shared/HardwareBackButton';

type View = 'none' | 'allTx' | 'withdraw' | 'setup';

// `!` = Tailwind important modifier. The app's global <button> styles would otherwise win over
// padding / height / background utilities, which is what made buttons look squeezed.
const FLAT = 'bg-transparent! border-0! shadow-none! p-0!';
const ICON_BTN = `flex h-10 min-h-10 w-10 items-center justify-center rounded-full! ${FLAT} text-gray-500 dark:text-gray-400`;
const PRIMARY_BTN =
  'h-12! min-h-12! min-w-32 rounded-full! bg-orange-500! px-8! py-0! text-sm! font-bold! text-white! border-0! shadow-none!';

// No safe-area padding here: the app shell already pads the status bar.
const HEADER_SPACE = 'pb-6';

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
  const router = useRouter();
  const { wallet, transactions, error, isLoading, isValidating, isRetrying, userId, refresh } = useWallet();

  const [showBalance, setShowBalance] = useState(false);
  const [view, setView] = useState<View>('none');
  const [receiptTx, setReceiptTx] = useState<WalletTx | null>(null);
  // Tapping the refresh icon (or Retry) reloads the wallet and shows a spinner where the balance
  // is. It never touches the page-level pull-to-refresh.
  const [reloading, setReloading] = useState(false);
  const lastErrorRef = useRef('');

  // Permanent virtual account number (Flutterwave, see the card below
  // the balance). The NIN is typed once in the setup wizard, sent to
  // Flutterwave, and never stored — the wizard clears the input on
  // success and on close.
  const [vaCopied, setVaCopied] = useState(false);
  const [vaChecking, setVaChecking] = useState(false);
  // The account-number card is hidden until Top up is tapped: Top up is
  // the way to see it (and the only funding method). Tapping Top up
  // again hides it. The card scrolls into view when it opens, so the
  // tap always shows something.
  const [showVaCard, setShowVaCard] = useState(false);
  const vaCardRef = useRef<HTMLElement | null>(null);

  const toggleVaCard = () => {
    if (!isWalletSetUp(wallet)) return;
    const next = !showVaCard;
    setShowVaCard(next);
    if (next) {
      // Let the card render first, then bring it into view (only if it
      // is off-screen — block: 'nearest' never scrolls needlessly).
      requestAnimationFrame(() => {
        vaCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
    }
  };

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
  // visible. Param flows (?setup/?receipt below) push fresh markers after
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

  // Deep link from the buy page: /wallet?setup=1 opens the wallet setup
  // wizard once the wallet itself has loaded. ?return=/buy?id=... sends
  // the user back there when setup finishes. Handled once per mount so
  // closing the wizard doesn't reopen it. The return path must be an
  // in-app path (starts with a single slash), never an outside URL.
  const [setupReturnTo, setSetupReturnTo] = useState<string | null>(null);
  const setupParamHandled = useRef(false);
  useEffect(() => {
    const s = searchParams.get('setup');
    if (s !== '1' || setupParamHandled.current || !wallet) return;
    setupParamHandled.current = true;
    const ret = searchParams.get('return') ?? '';
    if (ret.startsWith('/') && !ret.startsWith('//')) setSetupReturnTo(ret);
    openView('setup');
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

  /* ----------------- Permanent virtual account number ----------------- */
  const copyAccountNumber = async () => {
    const number = wallet?.virtual_account_number ?? '';
    if (!number) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(number);
      } else {
        // Old WebView without the async clipboard API.
        const ta = document.createElement('textarea');
        ta.value = number;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setVaCopied(true);
      showGlobalToast('Account number copied');
      setTimeout(() => setVaCopied(false), 2000);
    } catch {
      showGlobalToast('Could not copy. Long-press the number to copy it.', 'error');
    }
  };

  // A transfer to the account is normally credited by the webhook
  // within seconds. If it has not landed, this asks the server to check
  // Flutterwave directly — the same reconcile the webhook calls.
  const checkVirtualAccountTransfer = async () => {
    const ref = wallet?.virtual_account_ref;
    if (!ref || vaChecking) return;
    setVaChecking(true);
    try {
      const data = await callEdge<{
        success: boolean;
        credited?: boolean;
        credited_amount?: number;
        already?: boolean;
        not_started?: boolean;
        paymentStatus?: string;
        error?: string;
      }>('flutterwave-virtual-account-reconcile', { virtualAccountRef: ref });
      if (data.credited === true && Number(data.credited_amount) > 0) {
        showGlobalToast(`${formatNaira(Number(data.credited_amount))} added to your wallet`);
        await refresh();
      } else if (data.credited === true && data.already === true) {
        showGlobalToast('This transfer is already in your wallet');
        await refresh();
      } else if (data.not_started === true) {
        showGlobalToast('No transfer to this account yet');
      } else {
        showGlobalToast('Your transfer is still on the way. Check again in a moment.');
      }
    } catch (e) {
      showGlobalToast(friendlyError(e, 'Could not check for your transfer'), 'error');
    } finally {
      setVaChecking(false);
    }
  };

  // Withdraw stays tappable even before the wallet exists: tapping tries to load it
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
  // The one switch for the not-set-up dashboard: false means balance
  // card only, all four actions greyed, no transactions (see below).
  const walletSetUp = isWalletSetUp(wallet);
  const balanceText = showBalance ? formatNaira(totalBalance) : '₦ ••••••';
  // Skeleton while loading, reloading, validating, or during pending retries.
  // The error panel ONLY appears when loading and retries have completely exhausted
  // AND an actual error was caught.
  const showSkeleton = (isLoading || reloading || isValidating || isRetrying) && !wallet;
  const hasError = !wallet && !showSkeleton && Boolean(error);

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
                      Waiting for the payment to clear with the bank. It moves to Withdrawable once it settles.
                    </p>
                  </div>
                )}
              </div>
            </section>
          )}

          {/* Not set up yet: the entry point to the wallet setup wizard
              from this page. The four actions below are greyed out until
              setup is done, so without this button a user landing here
              directly would have no way to set up the wallet. Opens the
              same wizard the buy page deep-links to with ?setup=1. */}
          {!walletSetUp && wallet && (
            <button
              type="button"
              onClick={() => openView('setup')}
              className={`mt-6 w-full ${PRIMARY_BTN}`}
            >
              Set up wallet
            </button>
          )}

          {/* --------------------- Permanent account number --------------------- */}
          {/* Like the old Monnify display: the number never expires, so the
              user can transfer to it from any bank app at any time. This is
              now the only way to fund the wallet. The card itself is
              hidden until Top up is tapped; with no account number yet,
              this spot instead offers wallet setup. None of this renders
              until the wallet is set up — before that, the dashboard is
              the balance card only (see the actions + transactions below). */}
          {walletSetUp && wallet && !wallet.virtual_account_number && (
            <section className="mt-6 rounded-3xl bg-gray-100 p-5 dark:bg-white/5">
              <p className="text-xs font-semibold text-gray-500 dark:text-gray-400">Your account number</p>
              <p className="mt-2 text-sm leading-relaxed text-gray-500 dark:text-gray-400">
                Set up your wallet to get a permanent account number, so you can fund it by bank transfer
                instead of card. It never expires and never changes.
              </p>
              <button
                type="button"
                onClick={() => openView('setup')}
                className={`mt-4 w-full ${PRIMARY_BTN}`}
              >
                Set up wallet
              </button>
            </section>
          )}
          {walletSetUp && wallet?.virtual_account_number && showVaCard && (
            <section ref={vaCardRef} className="mt-6 rounded-3xl bg-gray-100 p-5 dark:bg-white/5">
              <p className="text-xs font-semibold text-gray-500 dark:text-gray-400">Your account number</p>
              <>
                  <p className="mt-2 text-sm leading-relaxed text-gray-500 dark:text-gray-400">
                    Transfer money to this account from any bank app — it lands in your wallet.
                  </p>
                  <div className="mt-4 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-2xl font-black tracking-wide tabular-nums">
                        {wallet.virtual_account_number}
                      </p>
                      <p className="mt-1 truncate text-sm font-semibold">
                        {wallet.bank_name ?? 'Flutterwave'}
                        {wallet.account_name ? ` · ${wallet.account_name}` : ''}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void copyAccountNumber()}
                      className={`${ICON_BTN} shrink-0 bg-white! dark:bg-white/10!`}
                      aria-label="Copy account number"
                    >
                      <ClientIcon icon={vaCopied ? checkmarkOutline : copyOutline} className="text-xl text-orange-500" />
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => void checkVirtualAccountTransfer()}
                    disabled={vaChecking || !wallet.virtual_account_ref}
                    className="mt-4 bg-transparent! border-0! shadow-none! px-0! py-2! text-xs font-semibold text-orange-500 disabled:opacity-50"
                  >
                    {vaChecking ? 'Checking…' : 'I sent money - check for my transfer'}
                  </button>
              </>
            </section>
          )}

          {/* The old "Finish setting up your wallet" button lived here. It
              is removed: it could only ever show while the wallet was not
              set up, and the not-set-up dashboard is now the balance card
              only — with the "Set up wallet" button right under it instead.
              Setup is also reachable from the buy page, which deep-links
              here with ?setup=1. */}

          {/* ------------------------------ Actions ------------------------------ */}
          {/* Top up is first again, as in the old Monnify layout (same icon
              and tint). It shows the account-number card above — no sheet,
              no checkout. When the wallet is not set up, ALL FOUR actions
              are greyed out (disabled): there is nothing to top up from,
              withdraw, or spend yet. Data/Airtime are always disabled
              (coming soon). */}
          <div className="mt-10 grid grid-cols-4 gap-3">
            <ActionButton
              label="Top up"
              icon={arrowDownOutline}
              tint="bg-green-500/10 text-green-600 dark:text-green-400"
              onClick={toggleVaCard}
              disabled={!walletSetUp}
            />
            <ActionButton
              label="Withdraw"
              icon={arrowUpOutline}
              tint="bg-red-500/10 text-red-500"
              onClick={openWhenReady('withdraw')}
              disabled={!walletSetUp}
            />
            <ActionButton label="Data" icon={wifiOutline} tint="bg-blue-500/10 text-blue-500" disabled soon />
            <ActionButton label="Airtime" icon={callOutline} tint="bg-purple-500/10 text-purple-500" disabled soon />
          </div>

          {/* ---------------------------- Transactions --------------------------- */}
          {/* Only once the wallet is set up. Before that there is no
              transactions section at all — not even an empty one. */}
          {walletSetUp && (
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
          )}
        </div>
      </PullToRefresh>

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

      {view === 'setup' && wallet && (
        <WalletSetupWizard
          wallet={wallet}
          returnTo={setupReturnTo}
          onClosed={closeView}
          onCompleted={() => void refresh()}
        />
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
