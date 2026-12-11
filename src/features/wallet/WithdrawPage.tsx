"use client";
// src/features/wallet/WithdrawPage.tsx

// src/features/wallet/WithdrawPage.tsx
//
// OPay-style withdraw flow ("Transfer to Bank Account", with "Transfer"
// changed to "Withdraw" throughout):
//   recipient -> amount (custom keypad) -> reminder sheet -> payment sheet
//   -> PIN pad sheet -> success (Pending, one receipt that updates)
//
// The recipient (bank + account number) is pre-filled from the bank
// account saved in wallet setup, with a Change option. Recents shows the
// last account used first, then other past accounts. History (top right)
// opens the withdrawal history.
//
// The fee the user pays is shown on the amount step and the payment
// sheet, with a "You receive" line. The fee itself is computed and
// enforced on the server (process-withdrawal + initiate_withdrawal);
// the app only displays it. Hybrid rule: balance covers amount + fee ->
// fee from the balance, user receives the full amount; balance covers
// the amount only -> fee from the amount, user receives amount minus fee.
//
// Alerts use the shared toast (showGlobalToast), so <GlobalToastHost /> must be in app/layout.tsx.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useIsCurrentPage } from '@/shared/Navigation/IsCurrentPageContext';
import { registerBackHandler } from '@/shared/HardwareBackButton';
import useSWR from 'swr';
import IonIcon from '@/shared/Icon/Icon';
import {
  arrowBackOutline,
  backspaceOutline,
  checkmarkCircle,
  chevronForwardOutline,
  checkmarkOutline,
  informationCircleOutline,
  receiptOutline,
  searchOutline,
  shareSocialOutline,
  timeOutline,
} from 'ionicons/icons';
import { FullScreenPage } from './FullScreenPage';
import { ReceiptContent, ShareReceiptButton } from './TransactionReceipt';
import TransactionReceiptPage from './TransactionReceipt';
import AllTransactionsPage from './AllTransactionsPage';
import { AmountKeypad } from './AmountKeypad';
import { WalletSheet } from './WalletSheet';
import { useBanks, type Bank, type Wallet } from './useWallet';
import { callEdge, friendlyError } from './walletApi';
import {
  formatNaira,
  recentWithdrawalRecipients,
  withdrawalFeeBreakdown,
  type WalletTx,
} from './txUtils';
import { showGlobalToast } from '@/shared/Toast/Toast';
import { supabase } from '@/lib/supabase';

const MIN_WITHDRAWAL = 100;
const MAX_WITHDRAWAL = 500000; // Aide's number (2026-11-12); keep in sync with process-withdrawal and initiate-withdrawal.sql
const QUICK_AMOUNTS = [500, 1000, 2000, 5000, 10000];
const OTP_RESEND_SECONDS = 60; // Supabase enforces a 60s resend cooldown; the button mirrors it
const OTP_MIN_DIGITS = 6; // Supabase email codes are 6 digits, but accept up to 8

type Step = 'form' | 'pin' | 'success';
type PinMode = 'create' | 'confirm' | 'verify';

// `!` beats the app's global <button>/<input> styles (padding, height, borders, background)
const FLAT_BTN = 'bg-transparent! border-0! shadow-none! p-0!';
// The orange border is gone from every input box on this page: only the
// grey input area is left, with no border and no focus ring either.
// (The bank picker's search bar was the last orange border; it is
// removed below, and the ORANGE_BORDER constant is gone with it.)
const CHIP = 'rounded-full! px-3.5! py-2.5! text-[13px]! font-semibold! shadow-none! border-0! disabled:opacity-40';

/* -------------------------------------------------------------------------- */
/*  PIN keypad                                                                 */
/* -------------------------------------------------------------------------- */

export function PinPad({
  pin,
  onDigit,
  onBackspace,
}: {
  pin: string;
  onDigit: (d: string) => void;
  onBackspace: () => void;
}) {
  const keyClass = `${FLAT_BTN} mx-auto flex h-16 min-h-16 w-16 items-center justify-center rounded-full! text-2xl font-bold active:bg-gray-200/70! dark:active:bg-white/10!`;
  return (
    <>
      <div className="my-12 flex justify-center gap-6">
        {[0, 1, 2, 3].map((i) => (
          <div
            key={i}
            className={`h-4 w-4 rounded-full transition-all duration-200 ${
              i < pin.length ? 'scale-110 bg-orange-500' : 'bg-gray-300 dark:bg-gray-700'
            }`}
          />
        ))}
      </div>
      <div className="mx-auto grid max-w-[300px] grid-cols-3 gap-x-5 gap-y-6">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => (
          <button key={d} type="button" onClick={() => onDigit(d)} className={keyClass}>
            {d}
          </button>
        ))}
        <div />
        <button type="button" onClick={() => onDigit('0')} className={keyClass}>
          0
        </button>
        <button type="button" aria-label="Delete" onClick={onBackspace} className={`${keyClass} text-gray-500`}>
          <IonIcon icon={backspaceOutline} />
        </button>
      </div>
    </>
  );
}

/* -------------------------------------------------------------------------- */
/*  Bank picker (portal, so it is independent of the page's scroll/gestures)   */
/* -------------------------------------------------------------------------- */

export function BankPicker({
  banks,
  loading,
  error,
  selected,
  onSelect,
  onClose,
  onRetry,
}: {
  banks: Bank[] | undefined;
  loading: boolean;
  error: Error | undefined;
  selected: Bank | null;
  onSelect: (bank: Bank) => void;
  onClose: () => void;
  onRetry: () => void;
}) {
  const isCurrentPage = useIsCurrentPage();
  const [query, setQuery] = useState('');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (banks ?? []).filter((b) => b.name.toLowerCase().includes(q));
  }, [banks, query]);

  // System back button: while the picker is open, back closes the picker
  // instead of leaving the withdraw page (or stepping back in the setup
  // wizard, which also uses this picker). The Fix 5 pattern from
  // CheckoutBottomSheet: register only while open + isCurrentPage, and
  // the effect cleanup unregisters on close, so back navigates normally
  // again. Returning true consumes the press. This handler is registered
  // after the page/wizard handlers (the picker mounts on top of them),
  // and HardwareBackButton runs the most recently registered handler
  // first — so the picker, not the page underneath, gets the press.
  // (The picker only renders while open, so "open" is just "mounted".)
  useEffect(() => {
    if (!isCurrentPage) return;
    return registerBackHandler(() => {
      onClose();
      return true;
    });
  }, [isCurrentPage, onClose]);

  if (typeof document === 'undefined' || !isCurrentPage) return null;

  return createPortal(
    <div className="fixed inset-0 z-[130] flex animate-fade-in flex-col bg-gray-50 text-gray-900 dark:bg-background dark:text-white">
      <div className="flex shrink-0 items-center gap-2 px-5 pb-5 pt-[max(var(--sat),20px)]">
        <button
          type="button"
          aria-label="Back"
          onClick={onClose}
          className={`${FLAT_BTN} -ml-2 flex h-11 min-h-11 w-11 items-center justify-center rounded-full!`}
        >
          <IonIcon icon={arrowBackOutline} className="text-2xl" />
        </button>
        <h2 className="text-xl font-black">Select bank</h2>
      </div>

      <div className="shrink-0 px-5 pb-4">
        <div className="flex items-center gap-3 rounded-full bg-gray-200/60 px-4 dark:bg-white/10">
          <IonIcon icon={searchOutline} className="text-lg text-gray-500" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search banks"
            className="h-12 w-full bg-transparent! text-sm font-medium outline-none border-0! shadow-none!"
          />
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-[calc(var(--sab)+48px)]" style={{ overscrollBehaviorY: 'contain' }}>
        {loading && !banks ? (
          <div className="animate-pulse space-y-1">
            {Array.from({ length: 8 }).map((_, i) => (
              <div key={i} className="my-4 h-4 w-3/5 rounded bg-gray-200 dark:bg-white/10" />
            ))}
          </div>
        ) : error && !banks ? (
          <div className="py-14 text-center">
            <p className="text-base font-semibold">Couldn&apos;t load banks</p>
            <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">{friendlyError(error)}</p>
            <button
              type="button"
              onClick={onRetry}
              className="mt-6 h-12! min-h-12! rounded-full! bg-orange-500! px-8! py-0! text-sm! font-bold! text-white! border-0! shadow-none!"
            >
              Try again
            </button>
          </div>
        ) : filtered.length === 0 ? (
          <p className="py-14 text-center text-sm text-gray-500 dark:text-gray-400">No banks found</p>
        ) : (
          filtered.map((bank) => (
            <button
              key={bank.code}
              type="button"
              onClick={() => onSelect(bank)}
              className="flex w-full items-center justify-between rounded-none! bg-transparent! border-0! shadow-none! px-0! py-4! text-left text-sm font-semibold"
            >
              <span className="truncate pr-3">{bank.name}</span>
              {selected?.code === bank.code && <IonIcon icon={checkmarkOutline} className="text-lg text-orange-500" />}
            </button>
          ))
        )}
      </div>
    </div>,
    document.body
  );
}

/* -------------------------------------------------------------------------- */
/*  Page                                                                       */
/* -------------------------------------------------------------------------- */

type WithdrawStep = 'recipient' | 'amount' | 'success' | 'processing';

export default function WithdrawPage({
  wallet,
  transactions = [],
  onClosed,
  onCompleted,
}: {
  wallet: Wallet;
  /** The dashboard's loaded transactions, for the Recents list. Empty when not passed. */
  transactions?: WalletTx[];
  onClosed: () => void;
  /** Called right after a successful request so the dashboard can refresh balance + history. */
  onCompleted: () => void;
}) {
  const isCurrentPage = useIsCurrentPage();
  const balance = Number(wallet.balance || 0);

  const [step, setStep] = useState<WithdrawStep>('recipient');
  const [bank, setBank] = useState<Bank | null>(null);
  const [accountNumber, setAccountNumber] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [amount, setAmount] = useState('');
  const [reminderOpen, setReminderOpen] = useState(false);
  const [paymentOpen, setPaymentOpen] = useState(false);
  const [pinSheetOpen, setPinSheetOpen] = useState(false);
  const [pin, setPin] = useState('');
  const [pinMode, setPinMode] = useState<PinMode>(wallet.pin_set ? 'verify' : 'create');
  const [tempPin, setTempPin] = useState('');
  const [processing, setProcessing] = useState(false);
  const [receipt, setReceipt] = useState<WalletTx | null>(null);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);

  // First-time PIN set only: the server (manage-pin 'set' with no existing
  // PIN) also needs an email OTP on top of the JWT. The confirmed new PIN
  // waits in tempPin while the code is entered; PIN change and PIN verify
  // never touch this state.
  const [awaitingOtp, setAwaitingOtp] = useState(false);
  const [otpCode, setOtpCode] = useState('');
  const [otpEmail, setOtpEmail] = useState('');
  const [resendIn, setResendIn] = useState(0);

  // Resend countdown: ticks down once a second until it reaches 0.
  useEffect(() => {
    if (resendIn <= 0) return;
    const t = setTimeout(() => setResendIn((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [resendIn]);

  // Idempotency key for the current withdrawal attempt. One key per attempt
  // (amount + account + bank): a retried submit sends the same key, so the
  // server returns the original row instead of taking the money twice.
  // It resets when the details change or the withdrawal succeeds, so a new
  // withdrawal always gets a fresh key.
  const idempotencyKeyRef = useRef('');
  const getIdempotencyKey = () => {
    if (!idempotencyKeyRef.current) idempotencyKeyRef.current = crypto.randomUUID();
    return idempotencyKeyRef.current;
  };
  useEffect(() => {
    idempotencyKeyRef.current = '';
  }, [amount, accountNumber, bank]);

  const { data: banks, error: banksError, isLoading: banksLoading, mutate: reloadBanks } = useBanks();

  // Prefill the recipient from the bank account saved in wallet setup, so
  // a user who already gave their account does not type it again. Once
  // only, and only while the user has not picked anything yet: a later
  // edit by the user is never clobbered.
  const payoutPrefilledRef = useRef(false);
  useEffect(() => {
    if (payoutPrefilledRef.current || !banks?.length) return;
    if (!wallet.payout_account_number || !wallet.payout_bank_code) return;
    if (bank || accountNumber) return;
    payoutPrefilledRef.current = true;
    setBank(
      banks.find((b) => b.code === wallet.payout_bank_code) ?? {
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

  // The saved payout account, for the "pre-filled" hint and the Change button.
  const isSavedRecipient =
    !!wallet.payout_account_number &&
    !!wallet.payout_bank_code &&
    accountNumber === wallet.payout_account_number &&
    bank?.code === wallet.payout_bank_code;

  const handleChangeRecipient = () => {
    setBank(null);
    setAccountNumber('');
  };

  // Recents: past withdrawal recipients, last used first.
  const recents = useMemo(() => recentWithdrawalRecipients(transactions), [transactions]);
  const handlePickRecent = (r: { bankCode: string; bankName: string | null; accountNumber: string }) => {
    const picked =
      banks?.find((b) => b.code === r.bankCode) ?? { code: r.bankCode, name: r.bankName ?? r.bankCode };
    setBank(picked);
    setAccountNumber(r.accountNumber);
  };

  const amountNum = Number(amount) || 0;
  // Shown with thousands separators (70,000); `amount` itself stays the raw digits
  const displayAmount = (() => {
    if (!amount) return '';
    const [whole, dec] = amount.split('.');
    const wholeFmt = whole ? Number(whole).toLocaleString('en-NG') : '0';
    return dec !== undefined ? `${wholeFmt}.${dec}` : wholeFmt;
  })();

  // The fee preview: what the user pays and what they receive. Display
  // only — the server computes and enforces the same rule.
  const feeBreakdown = amountNum >= MIN_WITHDRAWAL ? withdrawalFeeBreakdown(amountNum, balance) : null;

  const amountHint =
    amount && amountNum < MIN_WITHDRAWAL
      ? `Minimum withdrawal is ${formatNaira(MIN_WITHDRAWAL)}`
      : amountNum > MAX_WITHDRAWAL
        ? `Maximum withdrawal is ${formatNaira(MAX_WITHDRAWAL)}`
        : amountNum > balance
          ? 'This is more than your available balance'
          : '';
  const canGoToAmount = !!resolvedName && !resolving;
  const canConfirmAmount =
    amountNum >= MIN_WITHDRAWAL && amountNum <= MAX_WITHDRAWAL && amountNum <= balance;

  /* ----------------------------- step handlers ---------------------------- */

  const handleRecipientContinue = () => {
    if (!navigator.onLine) return showGlobalToast('No internet connection. Check your network and try again.', 'error');
    if (!bank || !resolvedName) return showGlobalToast('Select a bank and verify the account first', 'error');
    setStep('amount');
  };

  const handleAmountConfirm = () => {
    if (!navigator.onLine) return showGlobalToast('No internet connection. Check your network and try again.', 'error');
    if (amountNum < MIN_WITHDRAWAL) return showGlobalToast(`Minimum withdrawal is ${formatNaira(MIN_WITHDRAWAL)}`, 'error');
    if (amountNum > MAX_WITHDRAWAL) return showGlobalToast(`Maximum withdrawal is ${formatNaira(MAX_WITHDRAWAL)}`, 'error');
    if (amountNum > balance) return showGlobalToast('Insufficient withdrawable funds', 'error');
    setReminderOpen(true);
  };

  /* ------------------------------ PIN handlers ---------------------------- */

  // Sends the first-time PIN email OTP to the signed-in user's own email.
  // Returns true when the code was sent. Shows the error and returns false
  // when there is no email on the account or the send fails, so the caller
  // never reaches manage-pin without a code to check.
  const sendPinOtp = async (): Promise<boolean> => {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const email = session?.user?.email;
    if (!email) {
      showGlobalToast('We could not find the email on your account. Sign out and sign in again, then try again.', 'error');
      return false;
    }
    const { error } = await supabase.auth.signInWithOtp({ email, options: { shouldCreateUser: false } });
    if (error) {
      showGlobalToast(error.message || 'Could not send the verification code. Try again.', 'error');
      return false;
    }
    setOtpEmail(email);
    setResendIn(OTP_RESEND_SECONDS);
    return true;
  };

  const submitWithdrawal = async (code: string, isNewPin: boolean, otp?: string) => {
    if (!bank) return;
    setProcessing(true);
    try {
      if (isNewPin) {
        // First-time PIN set: the server also checks the email OTP. `otp`
        // is undefined for a PIN change, and JSON.stringify drops it, so
        // the call stays exactly as before in that case.
        await callEdge('manage-pin', { action: 'set', pin: code, otp });
        setPinMode('verify'); // PIN now exists; any retry should verify instead of create
        setTempPin('');
        setAwaitingOtp(false);
      }
      // The PIN is verified on the server inside process-withdrawal, which
      // also computes the fee and the send amount — the amount sent here is
      // the amount the user entered; the server decides the fee and what
      // the user receives.
      const res = await callEdge<{ transaction: WalletTx; status?: string; duplicate?: boolean }>('process-withdrawal', {
        amount: amountNum,
        accountNumber,
        bankCode: bank.code,
        bankName: bank.name,
        accountName: resolvedName,
        pin: code,
        provider: 'flutterwave',
        idempotencyKey: getIdempotencyKey(),
      });
      // A failed (or cancelled) attempt is OVER — the money was refunded, and
      // the server returns the old transaction as-is for this key. Do not
      // show a success screen for it: reset the key so the next deliberate
      // attempt is a brand-new withdrawal, and tell the user it failed.
      // (A thrown error, e.g. a network drop, keeps the key instead — the
      // server may have created the withdrawal, so a retry must reuse the
      // same key to stay idempotent.)
      const returnedStatus = res.status ?? res.transaction?.status;
      if (returnedStatus === 'failed' || returnedStatus === 'cancelled') {
        idempotencyKeyRef.current = '';
        showGlobalToast('Withdrawal failed. The money was returned to your wallet. Please try again.', 'error');
        setPin('');
        return;
      }
      // A 'pending' DUPLICATE with no transfer id is NOT a success. The
      // retry returned the original row, which never had a transfer created
      // (the first attempt was rejected before Flutterwave made one) — the
      // money is debited and stuck in pending. Showing the success screen
      // for it is what made "retry works" look true when nothing was sent.
      // Show a processing state instead, and KEEP the idempotency key so a
      // retry reuses the same key (no double debit). The success screen is
      // only for a transfer that was actually created (a transfer id on the
      // row) or a status that is already successful.
      const transferId = res.transaction?.metadata?.flutterwave_transfer_id;
      if (res.duplicate === true && returnedStatus === 'pending' && !transferId) {
        setReceipt(res.transaction);
        setReminderOpen(false);
        setPaymentOpen(false);
        setPinSheetOpen(false);
        setStep('processing');
        onCompleted();
        return;
      }
      idempotencyKeyRef.current = ''; // success: the next withdrawal gets a fresh key
      setReceipt(res.transaction);
      setReminderOpen(false);
      setPaymentOpen(false);
      setPinSheetOpen(false);
      setStep('success');
      onCompleted();
    } catch (e) {
      // callEdge throws the server's own error message (manage-pin 400/429
      // included), so the user sees the real reason, e.g. a wrong code.
      showGlobalToast(friendlyError(e, 'Withdrawal failed. Please try again.'), 'error');
      setPin('');
      // A failed OTP stays on the code screen so the user can try again
      // (or resend); a failed PIN verify goes back to the keypad as before.
      if (isNewPin) setOtpCode('');
    } finally {
      setProcessing(false);
    }
  };

  const handlePinComplete = async (code: string, mode: PinMode, firstPin: string) => {
    if (mode === 'create') {
      setTempPin(code);
      setPin('');
      setPinMode('confirm');
      return;
    }
    if (mode === 'confirm') {
      if (code !== firstPin) {
        showGlobalToast('PINs do not match. Please try again.', 'error');
        setPin('');
        setTempPin('');
        setPinMode('create');
        return;
      }
      // First-time PIN: the server needs an email OTP before it will set
      // the PIN. Send the code first; the confirmed PIN waits in tempPin
      // until the user types the code in.
      setProcessing(true);
      const sent = await sendPinOtp();
      setProcessing(false);
      if (!sent) return; // error already shown; stay on the confirm screen
      setOtpCode('');
      setAwaitingOtp(true);
      return;
    }
    // Verify mode: close the PIN pad first, then submit. The processing
    // overlay (z-220) covers the payment sheet underneath, so the sheet
    // is blurred behind the loader while the withdrawal runs.
    setPinSheetOpen(false);
    await submitWithdrawal(code, false);
  };

  // Verifies the email code for a first-time PIN set, then submits the
  // withdrawal with the confirmed PIN from tempPin.
  const handleOtpVerify = async () => {
    const code = otpCode.trim();
    if (code.length < OTP_MIN_DIGITS) {
      showGlobalToast('Enter the code sent to your email', 'error');
      return;
    }
    if (processing || !tempPin) return;
    setPinSheetOpen(false);
    await submitWithdrawal(tempPin, true, code);
  };

  const handleOtpResend = async () => {
    if (resendIn > 0 || processing) return;
    await sendPinOtp();
  };

  const pressDigit = (d: string) => {
    if (processing || pin.length >= 4) return;
    const next = pin + d;
    setPin(next);
    if (next.length === 4) {
      const mode = pinMode;
      const first = tempPin;
      setTimeout(() => void handlePinComplete(next, mode, first), 180);
    }
  };

  /* --------------------------- back-button wiring -------------------------- */
  // Hardware back is owned by the layers themselves, not by this page:
  // FullScreenPage registers a handler that calls the onBack below (the
  // step walk: amount -> recipient -> close), and each WalletSheet
  // registers its own handler that slides it down (the PIN sheet gets an
  // onBack prop so back from the email-code screen returns to the confirm
  // screen instead of closing it). Registering handlers here as well would
  // double-handle the press — the page's handler is registered first and
  // would shadow the sheet's, so back would close the whole page while a
  // sheet was open. The bank picker keeps its own handler (it is a
  // portaled full-screen overlay, not a WalletSheet).

  /* --------------------------------- render ------------------------------- */

  const pinTitle =
    pinMode === 'create' ? 'Create transaction PIN' : pinMode === 'confirm' ? 'Confirm your PIN' : 'Enter transaction PIN';
  const pinHint =
    pinMode === 'create'
      ? 'Set a 4-digit PIN to secure your wallet.'
      : pinMode === 'confirm'
        ? 'Enter the same PIN again to confirm.'
        : 'Enter your 4-digit PIN to authorise this withdrawal.';

  const title = step === 'recipient' ? 'Withdraw' : step === 'amount' ? 'Withdraw' : 'Receipt';
  const receivedAmount = receipt ? Math.abs(Number(receipt.amount ?? 0)) : 0;

  return (
    <>
      <FullScreenPage
        title={title}
        onClosed={onClosed}
        onBack={(close) => {
          if (processing) return;
          if (step === 'amount') {
            setStep('recipient');
          } else {
            close();
          }
        }}
        footer={(close) => {
          if (step === 'recipient') {
            return (
              <div className="mx-auto w-full max-w-md px-5 pb-[calc(var(--sab)+20px)] pt-4">
                <button
                  type="button"
                  onClick={handleRecipientContinue}
                  disabled={!canGoToAmount}
                  className="h-16! min-h-16! w-full rounded-full! border-none! bg-orange-500! px-6! py-0! text-lg! font-black! text-white! shadow-[0_8px_30px_rgb(249,115,22,0.3)]! transition-all hover:bg-orange-600! disabled:bg-gray-300! disabled:shadow-none! dark:disabled:bg-gray-800!"
                >
                  Continue
                </button>
              </div>
            );
          }
          if (step === 'amount') {
            return (
              <div className="mx-auto w-full max-w-md px-5 pb-[calc(var(--sab)+20px)] pt-4">
                <button
                  type="button"
                  onClick={handleAmountConfirm}
                  disabled={!canConfirmAmount}
                  className="h-16! min-h-16! w-full rounded-full! border-none! bg-orange-500! px-6! py-0! text-lg! font-black! text-white! shadow-[0_8px_30px_rgb(249,115,22,0.3)]! transition-all hover:bg-orange-600! disabled:bg-gray-300! disabled:shadow-none! dark:disabled:bg-gray-800!"
                >
                  Confirm
                </button>
              </div>
            );
          }
          if (step === 'success' && receipt) {
            return (
              <div className="mx-auto w-full max-w-md space-y-3 px-6 pb-[calc(var(--sab)+20px)] pt-4">
                <ShareReceiptButton tx={receipt} hideFee />
                <button
                  type="button"
                  onClick={() => setReceiptOpen(true)}
                  className="flex h-14! min-h-14! w-full items-center justify-center gap-2 rounded-full! bg-gray-200/70! px-6! py-0! text-base! font-bold text-gray-900 shadow-none! border-0! dark:bg-white/10! dark:text-white"
                >
                  <IonIcon icon={receiptOutline} className="text-xl" />
                  View details
                </button>
                <button
                  type="button"
                  onClick={close}
                  className="h-14! min-h-14! w-full rounded-full! bg-transparent! px-6! py-0! text-base! font-bold text-gray-900 shadow-none! border-0! dark:text-white"
                >
                  Done
                </button>
              </div>
            );
          }
          if (step === 'processing' && receipt) {
            return (
              <div className="mx-auto w-full max-w-md space-y-3 px-6 pb-[calc(var(--sab)+20px)] pt-4">
                <button
                  type="button"
                  onClick={() => setHistoryOpen(true)}
                  className="flex h-14! min-h-14! w-full items-center justify-center gap-2 rounded-full! bg-orange-500! px-6! py-0! text-base! font-bold! text-white! shadow-none! border-0!"
                >
                  View Withdrawal History
                </button>
                <button
                  type="button"
                  onClick={close}
                  className="h-14! min-h-14! w-full rounded-full! bg-transparent! px-6! py-0! text-base! font-bold text-gray-900 shadow-none! border-0! dark:text-white"
                >
                  Done
                </button>
              </div>
            );
          }
          return null;
        }}
      >
        {step === 'recipient' && (
          <div className="mx-auto w-full max-w-md px-5 pb-[calc(var(--sab)+48px)]">
            {/* History, top right */}
            <div className="flex justify-end pt-2">
              <button
                type="button"
                onClick={() => setHistoryOpen(true)}
                className={`${FLAT_BTN} text-sm font-bold text-orange-500`}
              >
                History
              </button>
            </div>

            {/* Vendi notice: withdrawals are reviewed, not instant. */}
            <div className="mt-4 flex items-start gap-3 rounded-2xl bg-orange-500/10 px-4 py-4">
              <IonIcon icon={informationCircleOutline} className="mt-0.5 shrink-0 text-xl text-orange-500" />
              <p className="text-sm leading-relaxed text-gray-700 dark:text-gray-200">
                <span className="font-black text-orange-500">Vendi</span> - Withdrawals are reviewed and released within
                10 to 30 minutes.
              </p>
            </div>

            {/* Recents: last account used first */}
            {recents.length > 0 && (
              <div className="mt-8">
                <p className="mb-3 text-xs font-semibold text-gray-500 dark:text-gray-400">Recents</p>
                <div className="space-y-1">
                  {recents.slice(0, 3).map((r) => {
                    const active = bank?.code === r.bankCode && accountNumber === r.accountNumber;
                    return (
                      <button
                        key={`${r.bankCode}|${r.accountNumber}`}
                        type="button"
                        onClick={() => handlePickRecent(r)}
                        className={`flex w-full items-center gap-3 rounded-2xl px-3 py-3 text-left shadow-none! border-0! ${
                          active ? 'bg-orange-500/10' : 'bg-transparent!'
                        }`}
                      >
                        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-orange-500/15 text-sm font-black text-orange-500">
                          {(r.bankName ?? r.bankCode).trim().charAt(0).toUpperCase()}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-bold">{r.accountName ?? r.bankName ?? r.bankCode}</span>
                          <span className="block truncate text-xs text-gray-500 dark:text-gray-400">
                            {r.bankName ?? r.bankCode} · {r.accountNumber}
                          </span>
                        </span>
                        {active && <IonIcon icon={checkmarkOutline} className="shrink-0 text-lg text-orange-500" />}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Recipient form */}
            <div className="mt-8 space-y-9">
              <div>
                <div className="mb-3 flex items-center justify-between">
                  <label className="text-xs font-semibold text-gray-500 dark:text-gray-400">Bank</label>
                  {isSavedRecipient && (
                    <button type="button" onClick={handleChangeRecipient} className={`${FLAT_BTN} text-xs font-bold text-orange-500`}>
                      Change
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setPickerOpen(true)}
                  className={`flex h-16! min-h-16! w-full items-center justify-between rounded-full! bg-gray-200/60! px-4! py-0! text-left text-base font-semibold shadow-none! dark:bg-white/10!`}
                >
                  <span className={`truncate pr-3 ${bank ? '' : 'text-gray-400'}`}>{bank ? bank.name : 'Select bank'}</span>
                  <IonIcon icon={chevronForwardOutline} className="shrink-0 text-gray-400" />
                </button>
                {isSavedRecipient && (
                  <p className="mt-2 px-1 text-xs text-gray-500 dark:text-gray-400">Pre-filled from your saved bank account</p>
                )}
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
          </div>
        )}

        {step === 'amount' && (
          <div className="mx-auto flex w-full max-w-md flex-col px-5 pb-[calc(var(--sab)+48px)]">
            {/* Withdrawable balance + recipient summary */}
            <div className="pt-2 text-center">
              <p className="text-sm text-gray-500 dark:text-gray-400">
                Withdrawable balance <span className="font-bold text-gray-900 dark:text-white">{formatNaira(balance)}</span>
              </p>
              <p className="mt-2 text-xs font-semibold text-gray-500 dark:text-gray-400">
                To {resolvedName} · {bank?.name} · {accountNumber}
              </p>
              <p className="mt-6 text-4xl font-black tracking-tight tabular-nums">
                ₦{displayAmount || '0'}
              </p>
              <p className={`mt-2 h-4 text-xs font-medium text-red-500 ${amountHint ? '' : 'invisible'}`}>{amountHint || '.'}</p>
            </div>

            {/* Fee preview, live as the amount is typed */}
            {feeBreakdown && (
              <div className="mx-auto mt-2 w-full max-w-xs space-y-1.5 rounded-2xl bg-gray-200/60 px-4 py-3 text-sm dark:bg-white/10">
                <div className="flex items-center justify-between">
                  <span className="text-gray-500 dark:text-gray-400">Fee</span>
                  <span className="font-bold">{formatNaira(feeBreakdown.fee)}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-gray-500 dark:text-gray-400">You receive</span>
                  <span className="font-black text-orange-500">{formatNaira(feeBreakdown.sendAmount)}</span>
                </div>
              </div>
            )}

            {/* Quick amounts */}
            <div className="mt-6 flex flex-wrap justify-center gap-2.5">
              {QUICK_AMOUNTS.map((q) => (
                <button
                  key={q}
                  type="button"
                  disabled={q > balance}
                  onClick={() => setAmount(String(q))}
                  className={`${CHIP} ${amountNum === q ? 'bg-orange-500! text-white!' : 'bg-gray-200/70! text-gray-700! dark:bg-white/10! dark:text-gray-200!'}`}
                >
                  ₦{q.toLocaleString()}
                </button>
              ))}
            </div>

            {/* Custom keypad (not the system keypad, which would cover the quick amounts) */}
            <div className="mt-8">
              <AmountKeypad value={amount} onChange={setAmount} />
            </div>
          </div>
        )}

        {step === 'success' && receipt && (
          <div className="mx-auto flex w-full max-w-md flex-col items-center px-6 pb-[calc(var(--sab)+48px)] pt-6 text-center">
            <div className="flex h-16 w-16 items-center justify-center rounded-full bg-amber-500/10 text-amber-500">
              <IonIcon icon={timeOutline} className="text-3xl" />
            </div>
            <h3 className="mt-6 text-xl font-black">Withdrawal submitted</h3>
            <p className="mt-3 text-4xl font-black tracking-tight tabular-nums">{formatNaira(receivedAmount)}</p>
            <span className="mt-4 rounded-full bg-amber-500/10 px-4 py-1.5 text-xs font-bold text-amber-500">Pending</span>
            <p className="mt-6 max-w-xs text-sm leading-relaxed text-gray-500 dark:text-gray-400">
              Withdrawal submitted, our team will review it, funds will be released within 10 to 30 minutes.
            </p>
            <p className="mt-4 text-xs text-gray-500 dark:text-gray-400">
              To {receipt.metadata?.beneficiary_name ?? resolvedName} · {receipt.metadata?.bank_name ?? bank?.name} ·{' '}
              {receipt.metadata?.account_number ?? accountNumber}
            </p>
          </div>
        )}

        {/* Processing state: a 'pending' duplicate with no transfer id. The
            money is debited but no transfer was created, so this is NOT a
            success screen — it says plainly that the withdrawal is still
            being processed and has not been sent yet, and points at
            Withdrawal History for its status. */}
        {step === 'processing' && receipt && (
          <div className="mx-auto flex w-full max-w-md flex-col items-center px-6 pb-[calc(var(--sab)+48px)] pt-6 text-center">
            <div className="flex h-16 w-16 animate-pulse items-center justify-center rounded-full bg-amber-500/10 text-amber-500">
              <IonIcon icon={timeOutline} className="text-3xl" />
            </div>
            <h3 className="mt-6 text-xl font-black">Withdrawal processing</h3>
            <p className="mt-3 text-4xl font-black tracking-tight tabular-nums">{formatNaira(receivedAmount)}</p>
            <span className="mt-4 rounded-full bg-amber-500/10 px-4 py-1.5 text-xs font-bold text-amber-500">Pending</span>
            <p className="mt-6 max-w-xs text-sm leading-relaxed text-gray-500 dark:text-gray-400">
              Your withdrawal is still being processed. It has not been sent yet — check Withdrawal History for its status.
            </p>
            <p className="mt-4 text-xs text-gray-500 dark:text-gray-400">
              To {receipt.metadata?.beneficiary_name ?? resolvedName} · {receipt.metadata?.bank_name ?? bank?.name} ·{' '}
              {receipt.metadata?.account_number ?? accountNumber}
            </p>
          </div>
        )}
      </FullScreenPage>

      {/* Reminder sheet: the withdrawal details, then on to the payment sheet. */}
      {reminderOpen && isCurrentPage && (
        <WalletSheet
          title="Check your withdrawal"
          onClose={() => setReminderOpen(false)}
          footer={
            <button
              type="button"
              onClick={() => {
                setReminderOpen(false);
                setPaymentOpen(true);
              }}
              className="h-16! min-h-16! w-full rounded-full! border-none! bg-orange-500! px-6! py-0! text-lg! font-black! text-white! shadow-[0_8px_30px_rgb(249,115,22,0.3)]! hover:bg-orange-600!"
            >
              Continue
            </button>
          }
        >
          <div className="space-y-4 pt-2">
            <div className="flex items-center justify-between text-sm">
              <span className="text-gray-500 dark:text-gray-400">Amount</span>
              <span className="font-bold">{formatNaira(amountNum)}</span>
            </div>
            {feeBreakdown && (
              <div className="flex items-center justify-between text-sm">
                <span className="text-gray-500 dark:text-gray-400">Fee</span>
                <span className="font-bold">{formatNaira(feeBreakdown.fee)}</span>
              </div>
            )}
            <div className="flex items-center justify-between text-sm">
              <span className="text-gray-500 dark:text-gray-400">Recipient</span>
              <span className="max-w-[60%] truncate text-right font-bold">{resolvedName}</span>
            </div>
            <div className="flex items-center justify-between text-sm">
              <span className="text-gray-500 dark:text-gray-400">Account</span>
              <span className="font-bold">
                {bank?.name} · {accountNumber}
              </span>
            </div>
            <div className="flex items-start gap-3 rounded-2xl bg-orange-500/10 px-4 py-4">
              <IonIcon icon={informationCircleOutline} className="mt-0.5 shrink-0 text-xl text-orange-500" />
              <p className="text-sm leading-relaxed text-gray-700 dark:text-gray-200">
                Withdrawals are reviewed and released within 10 to 30 minutes. Make sure the account details above are
                correct - a withdrawal sent to the wrong account cannot be recovered.
              </p>
            </div>
          </div>
        </WalletSheet>
      )}

      {/* Payment sheet: no payment method section (only the withdrawable
          balance), no "Use Payment PIN" — just the details and a Submit
          Withdrawal button that opens the PIN pad. */}
      {paymentOpen && isCurrentPage && (
        <WalletSheet
          title="Confirm payment"
          onClose={() => setPaymentOpen(false)}
          footer={
            <button
              type="button"
              onClick={() => {
                setPin('');
                setTempPin('');
                setAwaitingOtp(false);
                setOtpCode('');
                setPinMode(wallet.pin_set ? 'verify' : 'create');
                setPinSheetOpen(true);
              }}
              className="h-16! min-h-16! w-full rounded-full! border-none! bg-orange-500! px-6! py-0! text-lg! font-black! text-white! shadow-[0_8px_30px_rgb(249,115,22,0.3)]! hover:bg-orange-600!"
            >
              Submit Withdrawal
            </button>
          }
        >
          <div className="space-y-4 pt-2">
            <div className="flex items-center justify-between text-sm">
              <span className="text-gray-500 dark:text-gray-400">Withdrawable balance</span>
              <span className="font-bold">{formatNaira(balance)}</span>
            </div>
            <div className="flex items-center justify-between text-sm">
              <span className="text-gray-500 dark:text-gray-400">Amount</span>
              <span className="font-bold">{formatNaira(amountNum)}</span>
            </div>
            {feeBreakdown && (
              <>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-gray-500 dark:text-gray-400">Fee</span>
                  <span className="font-bold">{formatNaira(feeBreakdown.fee)}</span>
                </div>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-gray-500 dark:text-gray-400">You receive</span>
                  <span className="font-black text-orange-500">{formatNaira(feeBreakdown.sendAmount)}</span>
                </div>
                <div className="flex items-center justify-between border-t border-gray-200 pt-4 text-sm dark:border-white/10">
                  <span className="text-gray-500 dark:text-gray-400">Total debit</span>
                  <span className="font-black">{formatNaira(feeBreakdown.totalDebit)}</span>
                </div>
              </>
            )}
            <div className="flex items-center justify-between text-sm">
              <span className="text-gray-500 dark:text-gray-400">Recipient</span>
              <span className="max-w-[60%] truncate text-right font-bold">{resolvedName}</span>
            </div>
            <div className="flex items-center justify-between text-sm">
              <span className="text-gray-500 dark:text-gray-400">Account</span>
              <span className="font-bold">
                {bank?.name} · {accountNumber}
              </span>
            </div>
          </div>
        </WalletSheet>
      )}

      {/* PIN pad sheet: enter the PIN to authorise the withdrawal. For a
          first-time PIN it becomes the email-code screen instead. */}
      {pinSheetOpen && isCurrentPage && (
        <WalletSheet
          title={awaitingOtp ? 'Check your email' : pinTitle}
          onClose={() => { if (!processing) { setPinSheetOpen(false); setPin(''); } }}
          dismissible={!processing}
          onBack={() => {
            // Back from the email-code screen returns to the confirm-PIN
            // screen instead of closing the sheet; back from the keypad
            // closes the sheet (WalletSheet slides it down).
            if (awaitingOtp) {
              setAwaitingOtp(false);
              setOtpCode('');
              setPin('');
              setPinMode('confirm');
              return true;
            }
            return false;
          }}
        >
          {awaitingOtp ? (
            <div className="pt-2">
              <p className="text-sm text-gray-500 dark:text-gray-400">
                We sent a verification code to <span className="font-bold text-gray-900 dark:text-white">{otpEmail}</span>.
                Enter it to set your PIN.
              </p>
              <div className="mt-6">
                <label className="mb-3 block text-xs font-semibold text-gray-500 dark:text-gray-400">Verification code</label>
                <input
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  value={otpCode}
                  onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 8))}
                  placeholder="000000"
                  aria-label="Verification code"
                  autoComplete="one-time-code"
                  className={`h-16 w-full rounded-full bg-gray-200/60 px-4 text-center text-lg font-semibold tracking-[0.5em] outline-none dark:bg-white/10`}
                />
              </div>
              <button
                type="button"
                onClick={() => void handleOtpVerify()}
                disabled={otpCode.trim().length < OTP_MIN_DIGITS || processing}
                className="mt-6 h-16! min-h-16! w-full rounded-full! border-none! bg-orange-500! px-6! py-0! text-lg! font-black! text-white! shadow-[0_8px_30px_rgb(249,115,22,0.3)]! transition-all hover:bg-orange-600! disabled:bg-gray-300! disabled:shadow-none! dark:disabled:bg-gray-800!"
              >
                Verify and withdraw
              </button>
              <button
                type="button"
                onClick={() => void handleOtpResend()}
                disabled={resendIn > 0 || processing}
                className={`${FLAT_BTN} mt-4 w-full text-center text-sm font-bold text-orange-500 disabled:opacity-40`}
              >
                {resendIn > 0 ? `Resend code in ${resendIn}s` : 'Resend code'}
              </button>
            </div>
          ) : (
            <div className="pt-2 text-center">
              <p className="text-sm text-gray-500 dark:text-gray-400">
                Sending <span className="font-bold text-gray-900 dark:text-white">{feeBreakdown ? formatNaira(feeBreakdown.sendAmount) : formatNaira(amountNum)}</span> to{' '}
                {resolvedName}
              </p>
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                {bank?.name} · {accountNumber}
              </p>
              <p className="mt-4 text-sm text-gray-500 dark:text-gray-400">{pinHint}</p>
              <PinPad pin={pin} onDigit={pressDigit} onBackspace={() => { if (!processing) setPin((p) => p.slice(0, -1)); }} />
            </div>
          )}
        </WalletSheet>
      )}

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

      {historyOpen && (
        <AllTransactionsPage
          transactions={transactions}
          onSelect={() => {}}
          onRefresh={onCompleted}
          onClosed={() => setHistoryOpen(false)}
          initialFilter="withdrawals"
          title="Withdrawal history"
        />
      )}

      {receiptOpen && receipt && (
        <TransactionReceiptPage tx={receipt} hideFee onClose={() => setReceiptOpen(false)} />
      )}

      {/* Processing overlay: z-220, above the sheets (z-210), so the sheet
          underneath is blurred behind the loader while the withdrawal runs.
          Same loader as the buy page. */}
      {processing &&
        isCurrentPage &&
        typeof document !== 'undefined' &&
        createPortal(
          <div role="alertdialog" aria-modal="true" aria-label="Processing withdrawal" className="fixed inset-0 z-[220] flex flex-col items-center justify-center bg-black/50 p-4 backdrop-blur-md">
            <div className="mb-4 h-14 w-14 animate-spin rounded-full border-4 border-orange-500 border-t-transparent" />
            <p className="animate-pulse text-lg font-black tracking-wide text-white">Processing securely…</p>
          </div>,
          document.body
        )}
    </>
  );
}
