"use client";
// src/features/wallet/EditPayoutBank.tsx
//
// Edit the saved bank account (the account withdrawals are paid to).
// Same pattern as the wallet setup wizard's bank step: pick a bank from
// the live Flutterwave list, type the account number, the name is
// verified automatically, then save-payout-bank writes it (the client
// cannot write the wallets row itself — SELECT-only RLS). Renders as
// content inside the profile page's full-screen page (not a page of its
// own), so back walks back to the settings list.

import React, { useEffect, useState } from 'react';
import useSWR from 'swr';
import IonIcon from '@/shared/Icon/Icon';
import { checkmarkCircle, chevronForwardOutline } from 'ionicons/icons';
import { BankPicker } from './WithdrawPage';
import { useBanks, type Bank, type Wallet } from './useWallet';
import { callEdge, friendlyError } from './walletApi';
import { showGlobalToast } from '@/shared/Toast/Toast';

export function EditPayoutBank({
  wallet,
  onSaved,
}: {
  wallet: Wallet;
  /** Called after a successful save so the dashboard refreshes. */
  onSaved: () => void;
}) {
  const [bank, setBank] = useState<Bank | null>(null);
  const [accountNumber, setAccountNumber] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [bankError, setBankError] = useState('');

  const { data: banks, error: banksError, isLoading: banksLoading, mutate: reloadBanks } = useBanks();

  // Prefill with the saved account, so the user edits what they have
  // rather than starting from blank.
  useEffect(() => {
    if (bank || accountNumber) return;
    if (!wallet.payout_account_number || !wallet.payout_bank_code) return;
    setBank(
      banks?.find((b) => b.code === wallet.payout_bank_code) ?? {
        code: wallet.payout_bank_code,
        name: wallet.payout_bank_name ?? wallet.payout_bank_code,
      },
    );
    setAccountNumber(wallet.payout_account_number);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [banks, wallet.payout_account_number, wallet.payout_bank_code]);

  // Verify the account name against the live banking network as soon as bank + 10 digits are set
  const canResolve = !!bank && accountNumber.length === 10;
  const {
    data: resolved,
    error: resolveError,
    isLoading: resolving,
  } = useSWR(
    canResolve ? ['resolve-account', bank!.code, accountNumber] : null,
    (key: string[]) =>
      callEdge<{ accountName: string }>('resolve-account', { accountNumber: key[2], bankCode: key[1], provider: 'flutterwave' }),
    { shouldRetryOnError: false, revalidateOnFocus: false, dedupingInterval: 60_000 }
  );
  const resolvedName = resolved?.accountName ?? '';

  useEffect(() => {
    if (resolveError) showGlobalToast(friendlyError(resolveError, 'Could not verify this account'), 'error');
  }, [resolveError]);

  const canSave = !!bank && !!resolvedName && !resolving && !saving;

  const handleSave = async () => {
    if (!bank || !resolvedName) return;
    setSaving(true);
    setBankError('');
    try {
      await callEdge<{ success: boolean }>('save-payout-bank', {
        bankCode: bank.code,
        bankName: bank.name,
        accountNumber,
        accountName: resolvedName,
      });
      showGlobalToast('Bank account saved');
      onSaved();
    } catch (e) {
      setBankError(friendlyError(e, 'Could not save your bank account'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-md px-5 pb-[calc(var(--sab)+48px)]">
      <p className="pt-2 text-sm leading-relaxed text-gray-500 dark:text-gray-400">
        Withdrawals are paid to this account. Make sure it belongs to you.
      </p>

      <div className="mt-8 space-y-9">
        <div>
          <label className="mb-3 block text-xs font-semibold text-gray-500 dark:text-gray-400">Bank</label>
          <button
            type="button"
            onClick={() => setPickerOpen(true)}
            className={`flex h-16! min-h-16! w-full items-center justify-between rounded-full! bg-gray-200/60! px-4! py-0! text-left text-base font-semibold shadow-none! dark:bg-white/10!`}
          >
            <span className={`truncate pr-3 ${bank ? '' : 'text-gray-400'}`}>{bank ? bank.name : 'Select bank'}</span>
            <IonIcon icon={chevronForwardOutline} className="shrink-0 text-gray-400" />
          </button>
        </div>

        <div>
          <label className="mb-3 block text-xs font-semibold text-gray-500 dark:text-gray-400">Account number</label>
          <input
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            value={accountNumber}
            onChange={(e) => setAccountNumber(e.target.value.replace(/\D/g, '').slice(0, 10))}
            placeholder="0000000000"
            className={`h-16 w-full rounded-full bg-gray-200/60 px-4 text-lg font-semibold tracking-widest outline-none dark:bg-white/10`}
          />
          <div className="mt-4 min-h-6 px-1">
            {canResolve && resolving && (
              <div className="h-4 w-40 animate-pulse rounded bg-gray-200 dark:bg-white/10" />
            )}
            {resolvedName && !resolving && (
              <p className="flex items-center gap-2 text-sm font-bold text-green-600 dark:text-green-400">
                <IonIcon icon={checkmarkCircle} className="text-base" />
                <span className="truncate">{resolvedName}</span>
              </p>
            )}
            {canResolve && !resolving && !resolvedName && resolveError && (
              <p className="text-xs font-medium text-red-500">
                {friendlyError(resolveError, 'Could not verify this account')}
              </p>
            )}
            {!bank && accountNumber.length === 10 && (
              <p className="text-xs text-gray-500 dark:text-gray-400">Select a bank to verify this account</p>
            )}
          </div>
        </div>
      </div>

      {bankError && <p className="mt-4 text-sm font-medium text-red-500">{bankError}</p>}

      <button
        type="button"
        onClick={() => void handleSave()}
        disabled={!canSave}
        className="mt-8 h-16! min-h-16! w-full rounded-full! border-none! bg-orange-500! px-6! py-0! text-lg! font-black! text-white! shadow-[0_8px_30px_rgb(249,115,22,0.3)]! transition-all hover:bg-orange-600! disabled:bg-gray-300! disabled:shadow-none! dark:disabled:bg-gray-800!"
      >
        {saving ? 'Saving…' : 'Save bank account'}
      </button>

      {pickerOpen && (
        <BankPicker
          banks={banks}
          loading={banksLoading}
          error={banksError as Error | undefined}
          selected={bank}
          onRetry={() => void reloadBanks()}
          onClose={() => setPickerOpen(false)}
          onSelect={(b) => {
            setBank(b);
            setPickerOpen(false);
          }}
        />
      )}
    </div>
  );
}

export default EditPayoutBank;
