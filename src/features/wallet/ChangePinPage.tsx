"use client";
// src/features/wallet/ChangePinPage.tsx
//
// Change PIN: current PIN, then a new PIN, then confirm it, then an email
// verification code, then the PIN is changed on the server (manage-pin
// 'set' with the current PIN and the code). A stolen session alone cannot
// silently replace the PIN: the current PIN is verified server-side, and
// the email code proves access to the account's email. Reuses the withdraw
// page's PinPad. This renders as content inside the profile page's
// full-screen page (not a page of its own), so back walks back through
// the PIN steps first.
//
// ORDER (pass 3): the current PIN is proven FIRST, before any email is
// sent. The 'current' step verifies the PIN immediately server-side
// (manage-pin 'verify'); a wrong current PIN stops there and no OTP email
// is sent, so a typo does not waste the Brevo email limit. Only after the
// current PIN passes does the flow reach new -> confirm -> send OTP ->
// verify code -> set the new PIN. The OTP is still required and still
// server-verified before the PIN changes; only the order changed.
//
// Pass 2: the email-code step is new. The old flow had no OTP at all —
// the user expected a verification email (the create-PIN flow sends one)
// and none ever arrived, which read as "the email fails to send". The
// code is sent with the same signInWithOtp call the create-PIN flow uses
// (the user's own email, from the session), and the code is entered on a
// screen here before manage-pin runs. The code input is pill-shaped.
// The OTP email itself uses the same Supabase/Brevo sender as the
// create-PIN flow, so if that email arrives, this one does too.

import React, { useEffect, useRef, useState } from 'react';
import { PinPad } from './WithdrawPage';
import { callEdge, friendlyError } from './walletApi';
import { showGlobalToast } from '@/shared/Toast/Toast';
import { supabase } from '@/lib/supabase';

const OTP_RESEND_SECONDS = 60; // Supabase enforces a 60s resend cooldown; the button mirrors it
const OTP_MIN_DIGITS = 6; // Supabase email codes are 6 digits, but accept up to 8

type ChangeStep = 'current' | 'new' | 'confirm' | 'otp';

/** Lets the parent page (profile) ask this step to go back one PIN step.
 *  goBack returns true when it stepped back inside Change PIN, false when
 *  already at the first step (so the parent should leave Change PIN). */
export type ChangePinBackHandle = { goBack: () => boolean };

export function ChangePinPage({
  onDone,
  backHandleRef,
}: {
  onDone: () => void;
  backHandleRef?: React.MutableRefObject<ChangePinBackHandle | null>;
}) {
  const [step, setStep] = useState<ChangeStep>('current');
  const [currentPin, setCurrentPin] = useState('');
  const [newPin, setNewPin] = useState('');
  const [pin, setPin] = useState('');
  const [saving, setSaving] = useState(false);

  // Email-code step state.
  const [otpCode, setOtpCode] = useState('');
  const [otpEmail, setOtpEmail] = useState('');
  const [resendIn, setResendIn] = useState(0);

  // Resend countdown: ticks down once a second until it reaches 0.
  useEffect(() => {
    if (resendIn <= 0) return;
    const t = setTimeout(() => setResendIn((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [resendIn]);

  // Back walks through the PIN steps first (otp -> confirm -> new ->
  // current). The parent reads this through backHandleRef. A step ref
  // keeps goBack current without re-creating it on every keystroke.
  const stepRef = useRef<ChangeStep>('current');
  stepRef.current = step;
  const goBack = (): boolean => {
    if (saving) return true; // busy: swallow the press, do not leave
    const s = stepRef.current;
    setPin('');
    if (s === 'otp') {
      setOtpCode('');
      setStep('confirm');
      return true;
    }
    if (s === 'confirm') {
      setNewPin('');
      setStep('new');
      return true;
    }
    if (s === 'new') {
      setCurrentPin('');
      setStep('current');
      return true;
    }
    return false; // already at 'current': the parent should leave Change PIN
  };
  const goBackRef = useRef(goBack);
  goBackRef.current = goBack;
  useEffect(() => {
    if (!backHandleRef) return;
    backHandleRef.current = { goBack: () => goBackRef.current() };
    return () => {
      backHandleRef.current = null;
    };
  }, [backHandleRef]);

  // Sends the change-PIN email OTP to the signed-in user's own email.
  // Returns true when the code was sent. Shows the error and returns false
  // when there is no email on the account or the send fails, so the caller
  // never reaches manage-pin without a code to check. Same call the
  // create-PIN flow uses (signInWithOtp to the session email).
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

  const pressDigit = (d: string) => {
    if (saving || pin.length >= 4) return;
    const next = pin + d;
    setPin(next);
    if (next.length === 4) {
      const mode = step;
      const first = newPin;
      const current = currentPin;
      setTimeout(() => void handleComplete(next, mode, first, current), 180);
    }
  };

  const handleComplete = async (code: string, mode: ChangeStep, first: string, current: string) => {
    if (mode === 'current') {
      // The current PIN is proven FIRST, before any email is sent. A
      // wrong current PIN stops here with an error and no OTP email is
      // ever sent, so a typo does not waste the Brevo email limit. The
      // server verifies it (manage-pin 'verify'); a wrong code counts
      // toward the lockout, exactly like a wrong PIN anywhere else.
      setSaving(true);
      try {
        await callEdge('manage-pin', { action: 'verify', pin: code });
      } catch (e) {
        showGlobalToast(friendlyError(e, 'Current PIN is incorrect'), 'error');
        setPin('');
        setSaving(false);
        return; // stay on 'current': no email sent, try again
      }
      setSaving(false);
      setCurrentPin(code);
      setPin('');
      setStep('new');
      return;
    }
    if (mode === 'new') {
      setNewPin(code);
      setPin('');
      setStep('confirm');
      return;
    }
    if (mode === 'confirm') {
      if (code !== first) {
        showGlobalToast('PINs do not match. Please try again.', 'error');
        setPin('');
        setNewPin('');
        setStep('new');
        return;
      }
      // New PIN confirmed AND the current PIN was already proven at the
      // 'current' step, so only now is the email code sent. The
      // confirmed PIN waits in newPin until the code is entered.
      setSaving(true);
      const sent = await sendPinOtp();
      setSaving(false);
      if (!sent) return; // error already shown; stay on the confirm screen
      setOtpCode('');
      setStep('otp');
      return;
    }
  };

  // Verifies the email code by changing the PIN with it: manage-pin 'set'
  // checks the current PIN server-side, and the code is the email proof.
  const handleOtpVerify = async () => {
    const code = otpCode.trim();
    if (code.length < OTP_MIN_DIGITS) {
      showGlobalToast('Enter the code sent to your email', 'error');
      return;
    }
    if (saving || !newPin || !currentPin) return;
    setSaving(true);
    try {
      await callEdge('manage-pin', { action: 'set', pin: newPin, currentPin, otp: code });
      showGlobalToast('PIN changed');
      onDone();
    } catch (e) {
      // callEdge throws the server's own error (wrong current PIN, wrong
      // code, lockout). A wrong code stays on the code screen so the user
      // can try again (or resend); a wrong current PIN goes back to the
      // start, as before.
      const message = friendlyError(e, 'Could not change your PIN');
      showGlobalToast(message, 'error');
      setOtpCode('');
      if (/current pin/i.test(message)) {
        setPin('');
        setNewPin('');
        setCurrentPin('');
        setStep('current');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleOtpResend = async () => {
    if (resendIn > 0 || saving) return;
    await sendPinOtp();
  };

  const title =
    step === 'current'
      ? 'Enter your current PIN'
      : step === 'new'
        ? 'Enter a new PIN'
        : step === 'confirm'
          ? 'Confirm your new PIN'
          : 'Check your email';
  const hint =
    step === 'current'
      ? 'Enter the 4-digit PIN you use now.'
      : step === 'new'
        ? 'Choose a new 4-digit PIN.'
        : step === 'confirm'
          ? 'Enter the same new PIN again to confirm.'
          : 'We sent a verification code to your email. Enter it to change your PIN.';

  const backLabel =
    step === 'current' ? null : step === 'new' ? 'Back to current PIN' : step === 'confirm' ? 'Back to new PIN' : 'Back to confirm PIN';
  const handleBack = () => {
    goBack();
  };

  return (
    <div className="mx-auto flex w-full max-w-md flex-col items-center px-5 pb-[calc(var(--sab)+48px)] pt-4 text-center">
      <h3 className="text-lg font-black">{title}</h3>
      <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">{hint}</p>

      {step === 'otp' ? (
        <div className="w-full pt-2">
          {otpEmail && (
            <p className="text-sm text-gray-500 dark:text-gray-400">
              Code sent to <span className="font-bold text-gray-900 dark:text-white">{otpEmail}</span>
            </p>
          )}
          <div className="mt-6 text-left">
            <label className="mb-3 block text-xs font-semibold text-gray-500 dark:text-gray-400">Verification code</label>
            {/* Pill input: fully rounded, grey area only, no border. */}
            <input
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              value={otpCode}
              onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 8))}
              placeholder="000000"
              aria-label="Verification code"
              autoComplete="one-time-code"
              className="h-16 w-full rounded-full bg-gray-200/60 px-5 text-center text-lg font-semibold tracking-[0.5em] outline-none border-0! shadow-none! dark:bg-white/10"
            />
          </div>
          <button
            type="button"
            onClick={() => void handleOtpVerify()}
            disabled={otpCode.trim().length < OTP_MIN_DIGITS || saving}
            className="mt-6 h-16! min-h-16! w-full rounded-full! border-none! bg-orange-500! px-6! py-0! text-lg! font-black! text-white! shadow-[0_8px_30px_rgb(249,115,22,0.3)]! transition-all hover:bg-orange-600! disabled:bg-gray-300! disabled:shadow-none! dark:disabled:bg-gray-800!"
          >
            {saving ? 'Changing…' : 'Verify and change PIN'}
          </button>
          <button
            type="button"
            onClick={() => void handleOtpResend()}
            disabled={resendIn > 0 || saving}
            className="mt-4 w-full bg-transparent! border-0! shadow-none! px-0! py-2! text-sm font-bold text-orange-500 disabled:opacity-40"
          >
            {resendIn > 0 ? `Resend code in ${resendIn}s` : 'Resend code'}
          </button>
        </div>
      ) : (
        <>
          <PinPad pin={pin} onDigit={pressDigit} onBackspace={() => { if (!saving) setPin((p) => p.slice(0, -1)); }} />
          {saving && step === 'confirm' && (
            <p className="mt-4 animate-pulse text-sm font-bold text-gray-500">Sending the code…</p>
          )}
        </>
      )}

      {backLabel && (
        <button
          type="button"
          onClick={handleBack}
          disabled={saving}
          className="mt-6 bg-transparent! border-0! shadow-none! px-0! py-2! text-sm font-bold text-orange-500 disabled:opacity-40"
        >
          {backLabel}
        </button>
      )}
      {saving && step === 'current' && <p className="mt-4 animate-pulse text-sm font-bold text-gray-500">Checking your PIN…</p>}
      {saving && step === 'otp' && <p className="mt-4 animate-pulse text-sm font-bold text-gray-500">Changing your PIN…</p>}
    </div>
  );
}

export default ChangePinPage;
