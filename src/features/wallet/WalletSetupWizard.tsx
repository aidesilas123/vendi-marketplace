// src/features/wallet/WalletSetupWizard.tsx
//
// Guided wallet setup: the wallet is NOT set up at signup and never gates
// browsing. It is only needed when the user wants to pay with the wallet
// or receive money, so the wizard runs on demand from the wallet page
// (or from the buy page, which deep-links here with ?setup=1).
//
// Steps (only the ones still missing are shown; the list is frozen on
// first render so a completed step never shifts the steps under the user):
//   1. intro: what setup gives you
//   2. NIN: 11 digits, sent once to flutterwave-virtual-account-create
//   3. bank: your own bank account, for payouts and withdrawals
//   4. PIN: first-time 4-digit PIN set, with the email OTP from manage-pin
//   5. done: your permanent account number, bank name and copy button
//
// The steps slide exactly like the verification page steps (180ms ease-out,
// current step slides out, next slides in, written straight to the
// element's style so the slide doesn't re-render on every frame).
//
// The NIN is sent once to Flutterwave and never stored, never logged and
// never returned: the input is cleared on success and on close, and the
// create function keeps it only in that one request (see
// flutterwave-virtual-account-create). Only NIN is collected, never BVN.
//
// The bank details are saved by the save-payout-bank edge function, never
// by a client write: wallets has SELECT-only RLS (no client writes of any
// kind), so the client cannot update the row itself. The saved account is
// then the prefilled recipient on the withdraw page.
//
// The PIN step reuses the WithdrawPage first-time PIN set flow exactly:
// create, confirm, email OTP (Supabase signInWithOtp to the user's own
// email), then manage-pin 'set' with the PIN and the code. No new PIN flow.

"use client";

import React, { useEffect, useRef, useState } from 'react';
import useSWR from 'swr';
import { useRouter } from 'next/navigation';
import IonIcon from '@/shared/Icon/Icon';
import { checkmarkOutline, copyOutline } from 'ionicons/icons';
import { FullScreenPage } from './FullScreenPage';
import { useBanks, type Bank, type Wallet } from './useWallet';
import { callEdge, friendlyError } from './walletApi';
import { formatNaira } from './txUtils';
import { showGlobalToast } from '@/shared/Toast/Toast';
import { supabase } from '@/lib/supabase';
import { BankPicker, PinPad } from './WithdrawPage';

const OTP_RESEND_SECONDS = 60; // Supabase enforces a 60s resend cooldown; the button mirrors it
const OTP_MIN_DIGITS = 6; // Supabase email codes are 6 digits, but accept up to 8

type StepId = 'intro' | 'nin' | 'bank' | 'pin' | 'done';
type PinMode = 'create' | 'confirm';

const FLAT = 'bg-transparent! border-0! shadow-none! p-0!';
const PRIMARY_BTN =
  'h-12! min-h-12! min-w-32 rounded-full! bg-orange-500! px-8! py-0! text-sm! font-bold! text-white! border-0! shadow-none!';

function buildSteps(wallet: Wallet): StepId[] {
  const steps: StepId[] = ['intro'];
  if (!wallet.virtual_account_number) steps.push('nin');
  if (!wallet.payout_account_number) steps.push('bank');
  if (wallet.pin_set !== true) steps.push('pin');
  steps.push('done');
  return steps;
}

export default function WalletSetupWizard({
  wallet,
  returnTo,
  onClosed,
  onCompleted,
}: {
  wallet: Wallet;
  /** Where to go after Done (e.g. back to /buy?id=...). Null = just close. */
  returnTo?: string | null;
  onClosed: () => void;
  /** Called after a step saves, so the dashboard refreshes the wallet. */
  onCompleted: () => void;
}) {
  const router = useRouter();

  // Frozen on first render: completing a step refreshes the wallet, and a
  // recomputed list would drop that step and shift every index after it.
  const stepsRef = useRef<StepId[] | null>(null);
  if (!stepsRef.current) stepsRef.current = buildSteps(wallet);
  const steps = stepsRef.current;

  const [step, setStep] = useState(0);
  const current: StepId = steps[step] ?? 'done';

  /* ---------------- Step slide (verification page pattern) ---------------- */
  const SLIDE_MS = 180;
  const contentRef = useRef<HTMLDivElement>(null);
  const slideBusy = useRef(false);
  const slideTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const slideRaf = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      slideTimers.current.forEach(clearTimeout);
      slideTimers.current = [];
      if (slideRaf.current !== null) cancelAnimationFrame(slideRaf.current);
    };
  }, []);
  const setSlideStyle = (x: number, opacity: number, animate: boolean) => {
    const el = contentRef.current;
    if (!el) return;
    el.style.transition = animate
      ? `transform ${SLIDE_MS}ms ease-out, opacity ${SLIDE_MS}ms ease-out`
      : 'none';
    el.style.transform = x === 0 ? '' : `translate3d(${x}px, 0, 0)`;
    el.style.opacity = opacity === 1 ? '' : String(opacity);
  };
  const goToStep = (next: number) => {
    if (next === step || next < 0 || next >= steps.length || slideBusy.current) return;
    const dir = next > step ? 1 : -1;
    const width = contentRef.current?.offsetWidth ?? window.innerWidth;
    slideBusy.current = true;
    // 1) current step slides out
    setSlideStyle(-dir * width, 0, true);
    slideTimers.current.push(
      setTimeout(() => {
        // 2) switch step while invisible, parked just off the opposite side
        setStep(next);
        setSlideStyle(dir * width * 0.35, 0, false);
        // 3) new step slides in
        slideRaf.current = requestAnimationFrame(() => {
          slideRaf.current = requestAnimationFrame(() => {
            setSlideStyle(0, 1, true);
            slideTimers.current.push(
              setTimeout(() => {
                slideBusy.current = false;
              }, SLIDE_MS),
            );
          });
        });
      }, SLIDE_MS),
    );
  };
  const nextStep = () => goToStep(step + 1);
  const prevStep = () => goToStep(step - 1);

  // Hardware back is handled by FullScreenPage (its handler calls the
  // onBack below, which walks the wizard steps and the awaiting-OTP case).
  // No separate handler is needed here — the page's handler runs first
  // and consumes the press, so a handler registered here would never run
  // and would only risk shadowing it.

  const finish = () => {
    if (returnTo) {
      router.push(returnTo);
      return;
    }
    onClosed();
  };

  /* ------------------------------ NIN step ------------------------------ */
  // Sent once to flutterwave-virtual-account-create and never stored: the
  // input is cleared on success (and the component unmounts on close, so
  // the value never survives the wizard either way).
  const [nin, setNin] = useState('');
  const [showWhyNin, setShowWhyNin] = useState(false);
  const [ninBusy, setNinBusy] = useState(false);
  const [ninError, setNinError] = useState('');
  // The account number this wizard just created. The wallet refresh after
  // creation is async, so the done step shows this at once instead of
  // waiting for the refresh to land.
  const [createdAccount, setCreatedAccount] = useState<{
    account_number: string;
    bank_name?: string;
    account_name?: string;
  } | null>(null);

  const submitNin = async () => {
    const digits = nin.replace(/\D/g, '');
    if (digits.length !== 11) {
      setNinError('Your NIN must be 11 digits');
      return;
    }
    if (ninBusy) return;
    setNinBusy(true);
    setNinError('');
    try {
      const res = await callEdge<{
        success: boolean;
        account_number?: string;
        bank_name?: string;
        account_name?: string;
      }>('flutterwave-virtual-account-create', { nin: digits });
      if (res.account_number) {
        setCreatedAccount({
          account_number: res.account_number,
          bank_name: res.bank_name,
          account_name: res.account_name,
        });
      }
      setNin('');
      showGlobalToast('Your account number is ready');
      onCompleted();
      nextStep();
    } catch (e) {
      setNinError(friendlyError(e, 'Could not create your account number'));
    } finally {
      setNinBusy(false);
    }
  };

  /* ----------------------------- bank step ------------------------------ */
  // Same pattern as the withdraw page: pick a bank from the live
  // Flutterwave list, type the 10-digit account number, the name is
  // verified automatically before the details can be saved.
  const { data: banks, error: banksError, isLoading: banksLoading, mutate: reloadBanks } = useBanks();
  const [bank, setBank] = useState<Bank | null>(null);
  const [accountNumber, setAccountNumber] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [bankBusy, setBankBusy] = useState(false);
  const [bankError, setBankError] = useState('');

  const canResolve = !!bank && accountNumber.length === 10;
  const {
    data: resolved,
    error: resolveError,
    isLoading: resolving,
  } = useSWR(canResolve ? ['resolve-account', bank!.code, accountNumber] : null, (key: string[]) =>
    callEdge<{ accountName: string }>('resolve-account', {
      accountNumber: key[2],
      bankCode: key[1],
      provider: 'flutterwave',
    }),
  );
  const resolvedName = resolved?.accountName ?? '';

  useEffect(() => {
    if (resolveError) showGlobalToast(friendlyError(resolveError, 'Could not verify this account'), 'error');
  }, [resolveError]);

  const submitBank = async () => {
    if (!bank || !resolvedName) {
      setBankError('Select a bank and verify the account first');
      return;
    }
    if (bankBusy) return;
    setBankBusy(true);
    setBankError('');
    try {
      await callEdge<{ success: boolean }>('save-payout-bank', {
        bankCode: bank.code,
        bankName: bank.name,
        accountNumber,
        accountName: resolvedName,
      });
      showGlobalToast('Bank account saved');
      onCompleted();
      nextStep();
    } catch (e) {
      setBankError(friendlyError(e, 'Could not save your bank account'));
    } finally {
      setBankBusy(false);
    }
  };

  /* ------------------------------ PIN step ------------------------------ */
  // The WithdrawPage first-time PIN set flow exactly: create, confirm,
  // email OTP, then manage-pin 'set' with the PIN and the code.
  const [pin, setPin] = useState('');
  const [pinMode, setPinMode] = useState<PinMode>('create');
  const [tempPin, setTempPin] = useState('');
  const [awaitingOtp, setAwaitingOtp] = useState(false);
  const [otpCode, setOtpCode] = useState('');
  const [otpEmail, setOtpEmail] = useState('');
  const [resendIn, setResendIn] = useState(0);
  const [pinBusy, setPinBusy] = useState(false);

  useEffect(() => {
    if (resendIn <= 0) return;
    const t = setTimeout(() => setResendIn((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [resendIn]);

  // Sends the first-time PIN email OTP to the signed-in user's own email.
  // Returns true when the code was sent.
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

  const handlePinComplete = async (code: string, mode: PinMode, firstPin: string) => {
    if (mode === 'create') {
      setTempPin(code);
      setPin('');
      setPinMode('confirm');
      return;
    }
    // mode === 'confirm'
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
    setPinBusy(true);
    const sent = await sendPinOtp();
    setPinBusy(false);
    if (!sent) return; // error already shown; stay on the confirm screen
    setOtpCode('');
    setAwaitingOtp(true);
  };

  const pressDigit = (d: string) => {
    if (pinBusy || pin.length >= 4) return;
    const next = pin + d;
    setPin(next);
    if (next.length === 4) {
      const mode = pinMode;
      const first = tempPin;
      setTimeout(() => void handlePinComplete(next, mode, first), 180);
    }
  };

  const handleOtpVerify = async () => {
    const code = otpCode.trim();
    if (code.length < OTP_MIN_DIGITS) {
      showGlobalToast('Enter the code sent to your email', 'error');
      return;
    }
    if (pinBusy || !tempPin) return;
    setPinBusy(true);
    try {
      await callEdge('manage-pin', { action: 'set', pin: tempPin, otp: code });
      setTempPin('');
      setAwaitingOtp(false);
      showGlobalToast('PIN set');
      onCompleted();
      nextStep();
    } catch (e) {
      // callEdge throws the server's own error message (manage-pin 400/429
      // included), so the user sees the real reason, e.g. a wrong code.
      showGlobalToast(friendlyError(e, 'Could not set your PIN. Please try again.'), 'error');
      setOtpCode('');
    } finally {
      setPinBusy(false);
    }
  };

  const handleOtpResend = async () => {
    if (resendIn > 0 || pinBusy) return;
    await sendPinOtp();
  };

  /* --------------------------- done step --------------------------- */
  // Same account-number card as the wallet page: the number, the bank name,
  // a copy button, and the manual transfer check.
  const [vaCopied, setVaCopied] = useState(false);
  const [vaChecking, setVaChecking] = useState(false);

  const copyAccountNumber = async () => {
    const number = createdAccount?.account_number ?? wallet?.virtual_account_number ?? '';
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
        onCompleted();
      } else if (data.credited === true && data.already === true) {
        showGlobalToast('This transfer is already in your wallet');
        onCompleted();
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

  const pinTitle = pinMode === 'create' ? 'Create transaction PIN' : 'Confirm your PIN';
  const pinHint =
    pinMode === 'create'
      ? 'Set a 4-digit PIN to secure your wallet.'
      : 'Enter the same PIN again to confirm.';

  return (
    <>
      <FullScreenPage
        title="Set up wallet"
        onClosed={onClosed}
        onBack={(close) => {
          if (current === 'pin' && awaitingOtp) {
            // Back to the PIN confirm screen; the confirmed PIN is still in tempPin.
            setAwaitingOtp(false);
            setOtpCode('');
            setPin('');
            setPinMode('confirm');
            return;
          }
          if (step > 0) {
            prevStep();
            return;
          }
          close();
        }}
      >
        <div className="mx-auto w-full max-w-md px-5 pb-[calc(var(--sab)+48px)]">
          {/* Step indicators */}
          <div className="flex items-center justify-center gap-1.5 pt-4">
            {steps.map((s, i) => (
              <div
                key={s}
                className={`h-1.5 rounded-full transition-all duration-500 ${
                  i === step ? 'w-8 bg-orange-500' : i < step ? 'w-4 bg-orange-500/50' : 'w-4 bg-gray-200 dark:bg-white/10'
                }`}
              />
            ))}
          </div>

          {/* Step slide container (verification page slide, ref-driven) */}
          <div ref={contentRef} className="will-change-transform">
            {current === 'intro' && (
              <div className="pt-8">
                <h3 className="text-2xl font-black">Set up your wallet</h3>
                <p className="mt-3 text-sm leading-relaxed text-gray-500 dark:text-gray-400">
                  Your wallet is ready when these three things are done. It only takes a minute, and you can keep
                  browsing first. Setup is only needed when you want to pay with your wallet or receive money.
                </p>
                <ul className="mt-8 space-y-5">
                  <li className="flex gap-3">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-orange-500/10 text-sm font-black text-orange-500">1</span>
                    <p className="text-sm leading-relaxed">
                      <span className="font-bold">Your NIN.</span> Flutterwave needs it to create a permanent account
                      number in your name, so you can fund your wallet by bank transfer.
                    </p>
                  </li>
                  <li className="flex gap-3">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-orange-500/10 text-sm font-black text-orange-500">2</span>
                    <p className="text-sm leading-relaxed">
                      <span className="font-bold">Your bank account.</span> This is where your money goes when you
                      withdraw or receive a payout.
                    </p>
                  </li>
                  <li className="flex gap-3">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-orange-500/10 text-sm font-black text-orange-500">3</span>
                    <p className="text-sm leading-relaxed">
                      <span className="font-bold">A 4-digit PIN.</span> You enter it to approve any money leaving
                      your wallet.
                    </p>
                  </li>
                </ul>
                <button type="button" onClick={nextStep} className={`mt-10 w-full ${PRIMARY_BTN}`}>
                  Get started
                </button>
              </div>
            )}

            {current === 'nin' && (
              <div className="pt-8">
                <h3 className="text-2xl font-black">Enter your NIN</h3>
                <p className="mt-3 text-sm leading-relaxed text-gray-500 dark:text-gray-400">
                  Your National Identification Number is 11 digits. You can find it on your NIN slip or dial *346#
                  on your phone.
                </p>
                <div className="mt-8">
                  <label htmlFor="setup-nin" className="text-xs font-medium text-gray-500 dark:text-gray-400">
                    Your NIN (11 digits)
                  </label>
                  <div className="mt-1.5 flex items-center rounded-full bg-gray-200/60 px-4 dark:bg-white/10">
                    <input
                      id="setup-nin"
                      type="text"
                      inputMode="numeric"
                      autoComplete="off"
                      maxLength={14}
                      value={nin}
                      onChange={(e) => {
                        setNin(e.target.value.replace(/\D/g, '').slice(0, 11));
                        setNinError('');
                      }}
                      placeholder="e.g. 12345678901"
                      aria-label="Your NIN"
                      className="h-14 w-full bg-transparent text-xl font-black tabular-nums outline-none placeholder:text-gray-400"
                    />
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setShowWhyNin((v) => !v)}
                  className={`${FLAT} mt-3 px-0! py-1! text-xs font-semibold text-orange-500`}
                >
                  {showWhyNin ? 'Hide why we collect this' : 'Why we collect this'}
                </button>
                {showWhyNin && (
                  <p className="mt-2 rounded-2xl bg-gray-100 p-4 text-sm leading-relaxed text-gray-600 dark:bg-white/5 dark:text-gray-300">
                    Flutterwave needs your NIN to create a permanent account number in your name. The name on the
                    account comes from your NIN, and becomes the name on your Vendi account too. Vendi sends it to
                    Flutterwave once and never stores it.
                  </p>
                )}
                {ninError && <p className="mt-3 text-xs font-semibold text-red-500">{ninError}</p>}
                <button
                  type="button"
                  onClick={() => void submitNin()}
                  disabled={ninBusy || nin.replace(/\D/g, '').length !== 11}
                  className={`mt-8 w-full ${PRIMARY_BTN} disabled:opacity-50`}
                >
                  {ninBusy ? 'Creating…' : 'Continue'}
                </button>
              </div>
            )}

            {current === 'bank' && (
              <div className="pt-8">
                <h3 className="text-2xl font-black">Your bank account</h3>
                <p className="mt-3 text-sm leading-relaxed text-gray-500 dark:text-gray-400">
                  This is the account your money goes to when you withdraw or receive a payout. It must be your own
                  account.
                </p>
                <div className="mt-8 space-y-6">
                  <div>
                    <label className="mb-3 block text-xs font-semibold text-gray-500 dark:text-gray-400">Bank</label>
                    <button
                      type="button"
                      onClick={() => setPickerOpen(true)}
                      className="flex h-16! min-h-16! w-full items-center justify-between rounded-full! bg-gray-200/60! px-4! py-0! text-left text-base font-semibold shadow-none! dark:bg-white/10!"
                    >
                      <span className={`truncate pr-3 ${bank ? '' : 'text-gray-400'}`}>{bank ? bank.name : 'Select bank'}</span>
                      <span className="shrink-0 text-gray-400">›</span>
                    </button>
                  </div>
                  <div>
                    <label htmlFor="setup-account-number" className="mb-3 block text-xs font-semibold text-gray-500 dark:text-gray-400">
                      Account number
                    </label>
                    <div className="flex items-center rounded-full bg-gray-200/60 px-4 dark:bg-white/10">
                      <input
                        id="setup-account-number"
                        type="text"
                        inputMode="numeric"
                        autoComplete="off"
                        maxLength={10}
                        value={accountNumber}
                        onChange={(e) => {
                          setAccountNumber(e.target.value.replace(/\D/g, '').slice(0, 10));
                          setBankError('');
                        }}
                        placeholder="10-digit account number"
                        aria-label="Account number"
                        className="h-16 w-full bg-transparent text-lg font-semibold tabular-nums outline-none placeholder:text-gray-400"
                      />
                    </div>
                    <p className={`mt-2 h-4 text-xs font-medium ${resolvedName ? 'text-green-600 dark:text-green-400' : 'text-gray-400'}`}>
                      {resolving ? 'Checking…' : resolvedName || 'Enter a bank and a 10-digit account number'}
                    </p>
                  </div>
                </div>
                {bankError && <p className="mt-2 text-xs font-semibold text-red-500">{bankError}</p>}
                <button
                  type="button"
                  onClick={() => void submitBank()}
                  disabled={bankBusy || !bank || !resolvedName || resolving}
                  className={`mt-8 w-full ${PRIMARY_BTN} disabled:opacity-50`}
                >
                  {bankBusy ? 'Saving…' : 'Save and continue'}
                </button>
              </div>
            )}

            {current === 'pin' && (
              <div className="pt-8">
                {awaitingOtp ? (
                  // OTP step: same layout as the Change PIN verify page
                  // (title, hint, "Code sent to" line, pill input, verify
                  // button, resend). Only the wording is setup-specific.
                  <div className="flex flex-col items-center text-center">
                    <h3 className="text-lg font-black">Enter the code</h3>
                    <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">
                      We sent a verification code to your email. Enter it to finish setting your PIN.
                    </p>
                    <div className="w-full pt-2">
                      {otpEmail && (
                        <p className="text-sm text-gray-500 dark:text-gray-400">
                          Code sent to <span className="font-bold text-gray-900 dark:text-white">{otpEmail}</span>
                        </p>
                      )}
                      <div className="mt-6 text-left">
                        <label htmlFor="setup-otp" className="mb-3 block text-xs font-semibold text-gray-500 dark:text-gray-400">
                          Verification code
                        </label>
                        {/* Pill input: same as the Change PIN verify page. */}
                        <input
                          id="setup-otp"
                          type="text"
                          inputMode="numeric"
                          pattern="[0-9]*"
                          autoComplete="one-time-code"
                          maxLength={8}
                          value={otpCode}
                          onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 8))}
                          placeholder="000000"
                          aria-label="Verification code"
                          className="h-16 w-full rounded-full bg-gray-200/60 px-5 text-center text-lg font-semibold tracking-[0.5em] outline-none border-0! shadow-none! dark:bg-white/10"
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleOtpVerify()}
                        disabled={pinBusy || otpCode.trim().length < OTP_MIN_DIGITS}
                        className="mt-6 h-16! min-h-16! w-full rounded-full! border-none! bg-orange-500! px-6! py-0! text-lg! font-black! text-white! shadow-[0_8px_30px_rgb(249,115,22,0.3)]! transition-all hover:bg-orange-600! disabled:bg-gray-300! disabled:shadow-none! dark:disabled:bg-gray-800!"
                      >
                        {pinBusy ? 'Checking…' : 'Verify and finish'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleOtpResend()}
                        disabled={resendIn > 0 || pinBusy}
                        className="mt-4 w-full bg-transparent! border-0! shadow-none! px-0! py-2! text-sm font-bold text-orange-500 disabled:opacity-40"
                      >
                        {resendIn > 0 ? `Resend code in ${resendIn}s` : 'Resend code'}
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <h3 className="text-2xl font-black">{pinTitle}</h3>
                    <p className="mt-3 text-center text-sm text-gray-500 dark:text-gray-400">{pinHint}</p>
                    <PinPad pin={pin} onDigit={pressDigit} onBackspace={() => setPin((p) => p.slice(0, -1))} />
                    {pinBusy && <p className="mt-4 text-center text-sm text-gray-500 dark:text-gray-400">Sending the code…</p>}
                  </>
                )}
              </div>
            )}

            {current === 'done' && (
              <div className="pt-8">
                <div className="flex flex-col items-center text-center">
                  <span className="flex h-16 w-16 items-center justify-center rounded-full bg-green-500/10 text-green-600 dark:text-green-400">
                    <IonIcon icon={checkmarkOutline} className="text-3xl" />
                  </span>
                  <h3 className="mt-5 text-2xl font-black">Your wallet is ready</h3>
                  <p className="mt-3 text-sm leading-relaxed text-gray-500 dark:text-gray-400">
                    Send money to this account number from any bank app and it lands in your wallet. You can also pay
                    with your wallet at checkout now.
                  </p>
                </div>
                {createdAccount?.account_number ?? wallet.virtual_account_number ? (
                  <section className="mt-8 rounded-3xl bg-gray-100 p-5 dark:bg-white/5">
                    <p className="text-xs font-semibold text-gray-500 dark:text-gray-400">Your account number</p>
                    <div className="mt-4 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-2xl font-black tracking-wide tabular-nums">
                          {createdAccount?.account_number ?? wallet.virtual_account_number}
                        </p>
                        <p className="mt-1 truncate text-sm font-semibold">
                          {createdAccount?.bank_name ?? wallet.bank_name ?? 'Flutterwave'}
                          {(createdAccount?.account_name ?? wallet.account_name)
                            ? ` · ${createdAccount?.account_name ?? wallet.account_name}`
                            : ''}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void copyAccountNumber()}
                        className="flex h-10 min-h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white! dark:bg-white/10! border-0! shadow-none! p-0! text-gray-500 dark:text-gray-400"
                        aria-label="Copy account number"
                      >
                        <IonIcon icon={vaCopied ? checkmarkOutline : copyOutline} className="text-xl text-orange-500" />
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
                  </section>
                ) : (
                  <p className="mt-8 text-center text-sm text-gray-500 dark:text-gray-400">
                    Your account number is still being created. It will show on your wallet page.
                  </p>
                )}
                <button type="button" onClick={finish} className={`mt-8 w-full ${PRIMARY_BTN}`}>
                  Done
                </button>
              </div>
            )}
          </div>
        </div>
      </FullScreenPage>

      {pickerOpen && (
        <BankPicker
          banks={banks}
          loading={banksLoading}
          error={banksError}
          selected={bank}
          onSelect={(b) => {
            setBank(b);
            setBankError('');
            setPickerOpen(false);
          }}
          onClose={() => setPickerOpen(false)}
          onRetry={() => void reloadBanks()}
        />
      )}
    </>
  );
}
