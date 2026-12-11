"use client";
// src/features/wallet/WalletDashboard.tsx
//
// Wallet home, OPay layout with Vendi orange instead of green.
//   header: avatar + "Hi, FIRSTNAME" (opens the profile/settings page),
//     Help and Notification icons on the right (bell carries an unread badge)
//   balance card: "Available" is the TOTAL (pending + withdrawable), the
//     small line under it is "Withdrawable", eye hides/shows the balance
//   Pending Balance row, then a "Today's Payouts" row
//   four round icons: Withdraw, Data, Airtime, More (Data and Airtime are
//     built after launch — active-looking, but they show "Coming soon")
//   "More" opens a sheet: Add Money, Wallet Settings, Withdrawal History,
//     Help and Support
//   Recent transactions + View all, nothing else below
//
// Data comes from SWR (useWallet), pull-to-refresh from <PullToRefresh>
// (only the spinner moves), alerts from the shared toast. Everything that
// opens on top of the page is a SIBLING of the scroller.
//
// Funding is ONLY by bank transfer to the permanent Flutterwave virtual
// account number. There is no checkout funding from this page. The Add
// Money page (opened from the "+ Add Money" pill on the balance card, or
// from "More") is the funding UI: the permanent account number, Copy
// Number, Share Details, the bank deep links, and the "I sent money"
// check. The old inline account-number card that Top up toggled is gone
// — the Add Money page is its replacement, with the same number, copy
// button and transfer check.
//
// NOT SET UP (isWalletSetUp false): the balance card carries a "Set up
// wallet" button at its bottom, and Withdraw / Data / Airtime are greyed
// out. There is no transactions section at all. The set-up dashboard is
// unchanged (balance card with active actions + transactions).
//
// Spacing knobs are the constants right below the imports.

import React, { useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import useSWR from 'swr';
import IonIcon from '@/shared/Icon/Icon';
import {
  addOutline,
  arrowUpOutline,
  chevronForwardOutline,
  ellipsisHorizontalOutline,
  eyeOffOutline,
  eyeOutline,
  helpCircleOutline,
  listOutline,
  notificationsOutline,
  settingsOutline,
  wifiOutline,
  callOutline,
} from 'ionicons/icons';
import { PullToRefresh } from '@/shared/PullToRefresh/PullToRefresh';
import { showGlobalToast } from '@/shared/Toast/Toast';
import { useWallet, isWalletSetUp } from './useWallet';
import { friendlyError } from './walletApi';
import {
  formatNaira,
  pendingPayoutTotal,
  todaysPayoutsTotal,
  type WalletTx,
} from './txUtils';
import { TransactionList } from './TransactionList';
import { WalletSkeleton } from '@/shared/Skeleton/RouteSkeleton';
import AllTransactionsPage from './AllTransactionsPage';
import WithdrawPage from './WithdrawPage';
import WalletSetupWizard from './WalletSetupWizard';
import TransactionReceiptPage from './TransactionReceipt';
import AddMoneyPage from './AddMoneyPage';
import WalletProfilePage from './WalletProfilePage';
import PendingPayoutsPage from './PendingPayoutsPage';
import { WalletSheet } from './WalletSheet';
import { registerBackHandler } from '@/shared/HardwareBackButton';
import { supabase } from '@/lib/supabase';

type View = 'none' | 'allTx' | 'withdraw' | 'setup' | 'addMoney' | 'profile' | 'pending';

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
  const [allTxFilter, setAllTxFilter] = useState<'all' | 'withdrawals'>('all');
  const [receiptTx, setReceiptTx] = useState<WalletTx | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  // Tapping the refresh icon (or Retry) reloads the wallet and shows a spinner where the balance
  // is. It never touches the page-level pull-to-refresh.
  const [reloading, setReloading] = useState(false);
  const lastErrorRef = useRef('');

  // The greeting: the user's own profile (full name + avatar) from the
  // public_profiles view — the same query the profile page uses.
  const { data: profileData } = useSWR(
    userId ? ['wallet-profile', userId] : null,
    async ([, id]: [string, string]) => {
      const { data, error: profileError } = await supabase
        .from('public_profiles')
        .select('full_name, username, avatar_url')
        .eq('id', id)
        .single();
      if (profileError) throw profileError;
      return data as { full_name: string | null; username: string | null; avatar_url: string | null };
    },
    { revalidateOnFocus: false, dedupingInterval: 60_000 }
  );
  const firstName = (() => {
    const full = (profileData?.full_name ?? '').trim();
    if (full) return full.split(/\s+/)[0].toUpperCase();
    const user = (profileData?.username ?? '').trim();
    if (user) return user.toUpperCase();
    return 'USER';
  })();
  const avatarUrl = profileData?.avatar_url ?? null;

  // Unread notification count for the bell badge. A head-count query only
  // (no rows), revalidated when the page is pulled to refresh.
  const { data: unreadCount = 0 } = useSWR(
    userId ? ['wallet-unread', userId] : null,
    async ([, id]: [string, string]) => {
      const { count, error: countError } = await supabase
        .from('notifications')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', id)
        .eq('is_read', false);
      if (countError) throw countError;
      return count ?? 0;
    },
    { revalidateOnFocus: false, dedupingInterval: 30_000 }
  );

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
  // The "More" sheet is a portaled layer above the dashboard, so it gets its own handler (registered later, runs first).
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

  // The "More" sheet is a portaled layer with its own hardware-back
  // handler (WalletSheet registers it and slides the sheet down). No
  // handler is needed here — the sheet's runs first and consumes the
  // press, so back closes the sheet instead of the dashboard.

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
  const withdrawableBalance = Number(wallet?.balance ?? 0);
  const pendingBalance = Number(wallet?.pending_balance ?? 0);
  // The one switch for the not-set-up dashboard: false means balance
  // card only, all actions greyed, no transactions (see below).
  const walletSetUp = isWalletSetUp(wallet);
  const balanceText = showBalance ? formatNaira(totalBalance) : '₦ ••••••';
  const withdrawableText = showBalance ? formatNaira(withdrawableBalance) : '₦ ••••••';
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

  const pendingTotal = pendingPayoutTotal(transactions);
  const todaysPayouts = todaysPayoutsTotal(transactions);

  const openAllTx = () => {
    setAllTxFilter('all');
    openView('allTx');
  };
  const openWithdrawalHistory = () => {
    setMoreOpen(false);
    setAllTxFilter('withdrawals');
    openView('allTx');
  };
  const openAddMoney = () => {
    setMoreOpen(false);
    openView('addMoney');
  };
  const openProfile = () => {
    setMoreOpen(false);
    openView('profile');
  };

  return (
    <>
      <PullToRefresh onRefresh={refresh} className="h-[100dvh]" contentClassName="text-gray-900 dark:text-white">
        <div className="mx-auto w-full max-w-md px-5 pb-40">
          {/* Header: avatar + greeting on the left, Help and Notifications
              on the right. The greeting opens the profile/settings page. */}
          <header className={`sticky top-0 z-10 -mx-5 bg-gray-50 px-5 dark:bg-background ${HEADER_SPACE}`}>
            {/* h-14 row, like the notifications page: the avatar and the
                greeting sit centred with breathing room above them, instead
                of starting at the very top edge of the page. */}
            <div className="flex h-14 items-center justify-between">
              <button
                type="button"
                onClick={() => openView('profile')}
                className={`flex min-w-0 items-center gap-3 ${FLAT} text-left`}
                aria-label="Wallet settings"
              >
                {avatarUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={avatarUrl}
                    alt=""
                    className="h-11 w-11 shrink-0 rounded-full object-cover"
                  />
                ) : (
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-orange-500 text-lg font-black text-white">
                    {firstName.charAt(0)}
                  </span>
                )}
                <span className="truncate text-xl font-black">Hi, {firstName}</span>
              </button>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  aria-label="Help and support"
                  onClick={() => router.push('/support')}
                  className={`${ICON_BTN} text-gray-900 dark:text-white`}
                >
                  <ClientIcon icon={helpCircleOutline} className="text-2xl" />
                </button>
                <button
                  type="button"
                  aria-label="Notifications"
                  onClick={() => router.push('/notifications')}
                  className={`${ICON_BTN} relative text-gray-900 dark:text-white`}
                >
                  <ClientIcon icon={notificationsOutline} className="text-2xl" />
                  {unreadCount > 0 && (
                    <span className="absolute right-1 top-1 flex h-5 min-w-5 items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-black text-white">
                      {unreadCount > 99 ? '99+' : unreadCount}
                    </span>
                  )}
                </button>
              </div>
            </div>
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
            <section className="relative overflow-hidden rounded-3xl bg-orange-500 p-5 text-white shadow-[0_8px_30px_rgb(249,115,22,0.35)]">
              <div className="pointer-events-none absolute -right-12 -top-12 h-40 w-40 rounded-full bg-white/15 blur-3xl" />
              <div className="relative">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1">
                    <p className="text-xs font-semibold text-white/80">Available</p>
                    <button
                      type="button"
                      aria-label={showBalance ? 'Hide balance' : 'Show balance'}
                      onClick={toggleBalance}
                      className="flex h-10 min-h-10 w-10 items-center justify-center rounded-full bg-transparent! border-0! shadow-none! p-0! text-white"
                    >
                      <ClientIcon icon={showBalance ? eyeOutline : eyeOffOutline} className="text-2xl" />
                    </button>
                  </div>
                  {/* "+ Add Money" pill on the balance card, like OPay.
                      Opens the Add Money page. Greyed out until the wallet
                      is set up, since the permanent account number does not
                      exist yet. */}
                  <button
                    type="button"
                    onClick={openAddMoney}
                    disabled={!walletSetUp}
                    className={`flex h-10 min-h-10 items-center gap-1 rounded-full border border-white/60 bg-transparent px-4 text-sm font-bold text-white ${!walletSetUp ? 'opacity-40' : 'active:scale-95'}`}
                  >
                    <ClientIcon icon={addOutline} className="text-lg" />
                    Add Money
                  </button>
                </div>

                <div className="mt-1 flex h-11 items-center">
                  {reloading ? (
                    <Spinner className="h-6 w-6 border-white/40 border-t-transparent" />
                  ) : (
                    <h2 className="text-3xl font-black leading-tight tracking-tight tabular-nums">{balanceText}</h2>
                  )}
                </div>

                <p className="mt-2 text-sm font-medium text-white/85">
                  Withdrawable <span className="font-bold text-white">{withdrawableText}</span>
                </p>

                {/* Not set up yet: the entry point to the wallet setup
                    wizard from this page, at the bottom of the balance
                    card. The actions below are greyed out until setup is
                    done, so without this button a user landing here
                    directly would have no way to set up the wallet. Opens
                    the same wizard the buy page deep-links to with
                    ?setup=1. */}
                {!walletSetUp && wallet && (
                  <button
                    type="button"
                    onClick={() => openView('setup')}
                    className="mt-5 h-12! min-h-12! w-full rounded-full! border-0! bg-white! px-8! py-0! text-sm! font-black! text-orange-600! shadow-none!"
                  >
                    Set up wallet
                  </button>
                )}
              </div>
            </section>
          )}

          {/* ------------------------- Balance rows ------------------------- */}
          {walletSetUp && (
            <div className="mt-4 space-y-1">
              <button
                type="button"
                onClick={() => openView('pending')}
                className="flex w-full items-center justify-between rounded-2xl bg-transparent! border-0! shadow-none! px-1! py-3! text-left"
              >
                <span className="text-sm font-semibold text-gray-700 dark:text-gray-200">Pending Balance</span>
                <span className="flex items-center gap-1 text-sm font-bold">
                  {showBalance ? formatNaira(pendingBalance) : '₦ ••••••'}
                  <IonIcon icon={chevronForwardOutline} className="text-base text-gray-400" />
                </span>
              </button>
              <div className="flex w-full items-center justify-between rounded-2xl bg-transparent! px-1! py-3!">
                <span className="text-sm font-semibold text-gray-700 dark:text-gray-200">Today&apos;s Payouts</span>
                <span className="text-sm font-bold">{showBalance ? formatNaira(todaysPayouts) : '₦ ••••••'}</span>
              </div>
            </div>
          )}

          {/* ------------------------------ Actions ------------------------------ */}
          {/* Four round icons. Data and Airtime are built after launch: the
              icons look active, but tapping them shows "Coming soon". When
              the wallet is not set up, Withdraw / Data / Airtime are
              greyed out (disabled) — there is nothing to withdraw or
              spend yet. */}
          <div className="mt-8 grid grid-cols-4 gap-3">
            <ActionButton
              label="Withdraw"
              icon={arrowUpOutline}
              onClick={openWhenReady('withdraw')}
              disabled={!walletSetUp}
            />
            <ActionButton
              label="Data"
              icon={wifiOutline}
              onClick={() => showGlobalToast('Data top-up is coming soon')}
              disabled={!walletSetUp}
            />
            <ActionButton
              label="Airtime"
              icon={callOutline}
              onClick={() => showGlobalToast('Airtime top-up is coming soon')}
              disabled={!walletSetUp}
            />
            <ActionButton label="More" icon={ellipsisHorizontalOutline} onClick={() => setMoreOpen(true)} />
          </div>

          {/* ---------------------------- Transactions --------------------------- */}
          {/* Only once the wallet is set up. Before that there is no
              transactions section at all — not even an empty one. */}
          {walletSetUp && (
            <section className="mt-12">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-bold">Recent transactions</h3>
                <button
                  type="button"
                  onClick={openAllTx}
                  className="bg-transparent! border-0! shadow-none! px-0! py-2! text-xs font-semibold text-orange-500"
                >
                  View all
                </button>
              </div>
              <div className="mt-2">
                {hasError ? (
                  <p className="py-6 text-center text-xs text-gray-400">Could not load transactions</p>
                ) : (
                  <TransactionList txs={transactions} limit={3} onSelect={openReceipt} />
                )}
              </div>
            </section>
          )}
        </div>
      </PullToRefresh>

      {/* ------------------------------ More sheet ------------------------------ */}
      {moreOpen && (
        <WalletSheet title="More" onClose={() => setMoreOpen(false)}>
          <div className="pb-4 pt-2">
            <SheetRow icon={addOutline} label="Add Money" onClick={openAddMoney} />
            <SheetRow icon={settingsOutline} label="Wallet Settings" onClick={openProfile} />
            <SheetRow icon={listOutline} label="Withdrawal History" onClick={openWithdrawalHistory} />
            <SheetRow
              icon={helpCircleOutline}
              label="Help and Support"
              onClick={() => {
                setMoreOpen(false);
                router.push('/support');
              }}
            />
          </div>
        </WalletSheet>
      )}

      {/* ------------------------ Full-screen pages ------------------------ */}
      {view === 'allTx' && (
        <AllTransactionsPage
          transactions={transactions}
          onSelect={openReceipt}
          onRefresh={refresh}
          onClosed={closeView}
          initialFilter={allTxFilter}
        />
      )}

      {view === 'withdraw' && wallet && (
        <WithdrawPage wallet={wallet} transactions={transactions} onClosed={closeView} onCompleted={() => void refresh()} />
      )}

      {view === 'setup' && wallet && (
        <WalletSetupWizard
          wallet={wallet}
          returnTo={setupReturnTo}
          onClosed={closeView}
          onCompleted={() => void refresh()}
        />
      )}

      {view === 'addMoney' && wallet && (
        <AddMoneyPage wallet={wallet} onClosed={closeView} onCompleted={() => void refresh()} />
      )}

      {view === 'profile' && wallet && (
        <WalletProfilePage wallet={wallet} onClosed={closeView} onCompleted={() => void refresh()} />
      )}

      {view === 'pending' && wallet && (
        <PendingPayoutsPage
          transactions={transactions}
          pendingTotal={pendingTotal}
          onSelect={openReceipt}
          onClosed={closeView}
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
  onClick,
  disabled,
}: {
  label: string;
  icon: string;
  onClick?: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`flex flex-col items-center gap-2.5 ${FLAT} ${disabled ? 'opacity-40' : 'active:scale-95'}`}
    >
      <span className="flex h-14 w-14 items-center justify-center rounded-full bg-orange-500 text-white shadow-[0_6px_20px_rgb(249,115,22,0.3)]">
        <ClientIcon icon={icon} className="text-2xl" />
      </span>
      <span className="text-xs font-semibold text-gray-700 dark:text-gray-300">{label}</span>
    </button>
  );
}

function SheetRow({
  icon,
  label,
  onClick,
}: {
  icon: string;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-4 rounded-2xl bg-transparent! border-0! shadow-none! px-1! py-4! text-left"
    >
      <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-orange-500/10 text-orange-500">
        <ClientIcon icon={icon} className="text-xl" />
      </span>
      <span className="flex-1 text-base font-bold">{label}</span>
      <IonIcon icon={chevronForwardOutline} className="text-lg text-gray-400" />
    </button>
  );
}
