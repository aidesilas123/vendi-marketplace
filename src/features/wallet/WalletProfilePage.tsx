"use client";
// src/features/wallet/WalletProfilePage.tsx
//
// Wallet settings, opened from the dashboard header (avatar + "Hi, ...").
//   profile icon on top, then: Change PIN, Saved bank account (opens the
//   edit page), Withdrawal history, Permanent account number (view and
//   copy), Wallet notifications on/off, Help and support.
//
// Change PIN and Saved bank account render as steps inside this page
// (not separate pages), so back walks back to the settings list first.
// Withdrawal history is the shared All Transactions page with the
// withdrawals filter on.

import React, { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import useSWR from 'swr';
import IonIcon from '@/shared/Icon/Icon';
import {
  cardOutline,
  chevronForwardOutline,
  copyOutline,
  checkmarkOutline,
  helpCircleOutline,
  keyOutline,
  listOutline,
} from 'ionicons/icons';
import { FullScreenPage } from './FullScreenPage';
import { ChangePinPage, type ChangePinBackHandle } from './ChangePinPage';
import { EditPayoutBank } from './EditPayoutBank';
import AllTransactionsPage from './AllTransactionsPage';
import { useWallet, isWalletSetUp, type Wallet } from './useWallet';
import { ToggleSwitch } from '@/shared/ToggleSwitch';
import { formatNaira } from './txUtils';
import { showGlobalToast } from '@/shared/Toast/Toast';
import { supabase } from '@/lib/supabase';

// `!` beats the app's global <button> styles (padding, height, background)
const FLAT = 'bg-transparent! border-0! shadow-none! p-0!';

type ProfileStep = 'main' | 'changePin' | 'editBank' | 'withdrawalHistory';

export default function WalletProfilePage({
  wallet,
  onClosed,
  onCompleted,
}: {
  wallet: Wallet;
  onClosed: () => void;
  /** Called after the saved bank account changes so the dashboard refreshes. */
  onCompleted: () => void;
}) {
  const router = useRouter();
  const { transactions } = useWallet();
  const [step, setStep] = useState<ProfileStep>('main');
  const [vaCopied, setVaCopied] = useState(false);
  // Change PIN walks through its own steps (current -> new -> confirm ->
  // code). Back steps through those first; this handle lets the page's
  // back action ask Change PIN before leaving it for the settings list.
  const changePinBackRef = useRef<ChangePinBackHandle | null>(null);
  // Change PIN needs a wallet that is set up (a PIN must exist to change).
  // Before setup it is disabled, like the other wallet actions.
  const walletSetUp = isWalletSetUp(wallet);

  // The greeting profile (same SWR key as the dashboard, so it is cached).
  const { data: profileData } = useSWR(
    wallet.user_id ? ['wallet-profile', wallet.user_id] : null,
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
  const displayName = (profileData?.full_name ?? profileData?.username ?? '').trim() || 'User';
  const avatarUrl = profileData?.avatar_url ?? null;

  // Wallet notifications: the `wallet` key of notification_preferences
  // (same table the Settings page uses). Missing row = on.
  const { data: notifData, mutate: mutateNotif } = useSWR(
    wallet.user_id ? ['wallet-notif-pref', wallet.user_id] : null,
    async ([, id]: [string, string]) => {
      const { data, error: notifError } = await supabase
        .from('notification_preferences')
        .select('wallet')
        .eq('user_id', id)
        .maybeSingle();
      if (notifError) throw notifError;
      return (data as { wallet: boolean | null } | null)?.wallet ?? true;
    },
    { revalidateOnFocus: false, dedupingInterval: 30_000 }
  );
  const walletNotifOn = notifData ?? true;

  const setWalletNotif = async (value: boolean) => {
    const prev = walletNotifOn;
    void mutateNotif(value, { revalidate: false });
    const { error: upsertError } = await supabase.from('notification_preferences').upsert(
      { user_id: wallet.user_id, wallet: value, updated_at: new Date().toISOString() },
      { onConflict: 'user_id' }
    );
    if (upsertError) {
      void mutateNotif(prev, { revalidate: false });
      showGlobalToast('Could not save that setting', 'error');
    }
  };

  // Hardware back is handled by FullScreenPage (its handler calls the
  // onBack below, which walks the settings steps). No separate handler is
  // needed here — the page's handler runs first and consumes the press.

  const copyAccountNumber = async () => {
    const number = wallet.virtual_account_number ?? '';
    if (!number) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(number);
      } else {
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

  const title =
    step === 'main'
      ? 'Wallet Settings'
      : step === 'changePin'
        ? 'Change PIN'
        : step === 'editBank'
          ? 'Saved bank account'
          : 'Withdrawal history';

  return (
    <>
      <FullScreenPage
        title={title}
        onClosed={onClosed}
        onBack={(close) => {
          if (step === 'changePin') {
            // Back walks through the PIN steps first (code -> confirm ->
            // new -> current). Only when already at the first PIN step
            // does it leave Change PIN for the settings list.
            if (changePinBackRef.current?.goBack()) return;
            setStep('main');
            return;
          }
          if (step !== 'main') {
            setStep('main');
          } else {
            close();
          }
        }}
      >
        {step === 'main' && (
          <div className="mx-auto w-full max-w-md px-5 pb-[calc(var(--sab)+48px)]">
            {/* Profile icon on top */}
            <div className="flex flex-col items-center pt-4 text-center">
              {avatarUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={avatarUrl} alt="" className="h-20 w-20 rounded-full object-cover" />
              ) : (
                <span className="flex h-20 w-20 items-center justify-center rounded-full bg-orange-500 text-3xl font-black text-white">
                  {displayName.trim().charAt(0).toUpperCase()}
                </span>
              )}
              <p className="mt-4 text-lg font-black">{displayName}</p>
              <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                Withdrawable <span className="font-bold text-gray-900 dark:text-white">{formatNaira(wallet.balance)}</span>
              </p>
            </div>

            <div className="mt-10">
              {/* Change PIN is only active once the wallet is set up (a PIN
                  must exist to change). Before setup it is disabled, like
                  the other wallet actions, with a hint saying why. */}
              <SettingRow
                icon={keyOutline}
                label="Change PIN"
                hint={!walletSetUp ? 'Set up your wallet first' : undefined}
                disabled={!walletSetUp}
                onClick={() => setStep('changePin')}
              />
              <SettingRow
                icon={cardOutline}
                label="Saved bank account"
                hint={
                  wallet.payout_account_number
                    ? `${wallet.payout_bank_name ?? ''} · ${wallet.payout_account_number}`.trim()
                    : 'Not set'
                }
                onClick={() => setStep('editBank')}
              />
              <SettingRow icon={listOutline} label="Withdrawal history" onClick={() => setStep('withdrawalHistory')} />
              <div className="flex w-full items-center gap-4 rounded-2xl bg-transparent! px-1! py-4!">
                <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-orange-500/10 text-orange-500">
                  <IonIcon icon={cardOutline} className="text-xl" />
                </span>
                <span className="min-w-0 flex-1 text-left">
                  <span className="block text-base font-bold">Permanent account number</span>
                  <span className="block truncate text-sm text-gray-500 dark:text-gray-400">
                    {wallet.virtual_account_number ?? 'Not set up yet'}
                  </span>
                </span>
                {wallet.virtual_account_number && (
                  <button
                    type="button"
                    aria-label="Copy account number"
                    onClick={() => void copyAccountNumber()}
                    className={`${FLAT} flex h-10 min-h-10 w-10 shrink-0 items-center justify-center rounded-full! text-orange-500`}
                  >
                    <IonIcon icon={vaCopied ? checkmarkOutline : copyOutline} className="text-xl" />
                  </button>
                )}
              </div>
              <div className="flex w-full items-center gap-4 rounded-2xl bg-transparent! px-1! py-4!">
                <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-orange-500/10 text-orange-500">
                  <IonIcon icon={helpCircleOutline} className="text-xl" />
                </span>
                <span className="flex-1 text-left text-base font-bold">Wallet notifications</span>
                {/* The shared toggle (same as the Settings page), wired to
                    the notification_preferences `wallet` key. */}
                <ToggleSwitch enabled={walletNotifOn} onChange={(v) => void setWalletNotif(v)} ariaLabel="Wallet notifications" />
              </div>
              <SettingRow
                icon={helpCircleOutline}
                label="Help and support"
                onClick={() => router.push('/support')}
              />
            </div>
          </div>
        )}

        {step === 'changePin' && <ChangePinPage onDone={() => setStep('main')} backHandleRef={changePinBackRef} />}

        {step === 'editBank' && (
          <EditPayoutBank
            wallet={wallet}
            onSaved={() => {
              onCompleted();
              setStep('main');
            }}
          />
        )}
      </FullScreenPage>

      {step === 'withdrawalHistory' && (
        <AllTransactionsPage
          transactions={transactions}
          onSelect={() => {}}
          onRefresh={onCompleted}
          onClosed={() => setStep('main')}
          initialFilter="withdrawals"
          title="Withdrawal history"
        />
      )}
    </>
  );
}

function SettingRow({
  icon,
  label,
  hint,
  disabled,
  onClick,
}: {
  icon: string;
  label: string;
  hint?: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="flex w-full items-center gap-4 rounded-2xl bg-transparent! border-0! shadow-none! px-1! py-4! text-left disabled:opacity-40"
    >
      <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-orange-500/10 text-orange-500">
        <IonIcon icon={icon} className="text-xl" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-base font-bold">{label}</span>
        {hint ? <span className="block truncate text-sm text-gray-500 dark:text-gray-400">{hint}</span> : null}
      </span>
      <IonIcon icon={chevronForwardOutline} className="shrink-0 text-lg text-gray-400" />
    </button>
  );
}
