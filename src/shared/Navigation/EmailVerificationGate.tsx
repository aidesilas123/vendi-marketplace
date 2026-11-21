// src/shared/Navigation/EmailVerificationGate.tsx
// The app-level email verification gate. Rendered by AppShell when
// there is a signed-in session but the user's email is not confirmed
// (session.user.email_confirmed_at is null).
//
// Why the app needs this at all: the signup page trusts whatever
// Supabase returns — if "Confirm email" is off in the Supabase
// dashboard, signUp returns a session immediately and no link is
// ever sent, so the user walks straight in unverified. The dashboard
// toggle is the real gate, but this screen is the backstop: any
// session that got in without confirming (signed up while the toggle
// was off, or any other path) cannot use the app until the email is
// confirmed. It also covers the users who already signed up
// unverified — they see this instead of the feed.
//
// How it clears: tapping the confirmation link opens the app at
// /auth/callback, Supabase confirms the email and issues a fresh
// session, onAuthStateChange fires, AppShell re-fetches the user,
// email_confirmed_at is now set, and the gate disappears. The "I've
// verified — continue" button covers confirming in a browser
// instead: it re-reads the session and, if confirmed, asks AppShell
// to re-fetch the user. Resend uses the same 60-second per-user
// cooldown as the signup page (supabase.auth.resend, type 'signup').

"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { IonIcon } from "@/shared/Icon/Icon";
import { mailOutline } from "ionicons/icons";
import { showGlobalToast } from "@/shared/Toast/Toast";

export default function EmailVerificationGate({ email }: { email: string }) {
  const router = useRouter();
  const [resendCooldown, setResendCooldown] = useState(0);
  const [isResending, setIsResending] = useState(false);
  const [isChecking, setIsChecking] = useState(false);
  const [isSigningOut, setIsSigningOut] = useState(false);

  // 60-second resend cooldown, same as the signup page.
  useEffect(() => {
    if (resendCooldown <= 0) return;
    const t = setTimeout(() => setResendCooldown((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [resendCooldown]);

  const handleResend = async () => {
    if (resendCooldown > 0 || isResending) return;
    setIsResending(true);
    try {
      const { error } = await supabase.auth.resend({
        type: "signup",
        email: email.trim(),
      });
      if (error) {
        showGlobalToast(error.message, "error");
      } else {
        showGlobalToast("A new confirmation link is on its way to your email.");
        setResendCooldown(60);
      }
    } catch {
      showGlobalToast("Could not reach the server. Check your connection and try again.", "error");
    } finally {
      setIsResending(false);
    }
  };

  // The user confirmed in a browser (not via the app link), so the
  // app's session may not know yet. Re-read the session: if the
  // email is confirmed now, ask AppShell to re-fetch the user and
  // the gate clears. If not, say so instead of looping.
  const handleCheckAgain = async () => {
    if (isChecking) return;
    setIsChecking(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (session?.user?.email_confirmed_at) {
        window.dispatchEvent(new Event("refresh-profile"));
      } else {
        showGlobalToast("Still not verified — tap the link in your email.", "error");
      }
    } catch {
      showGlobalToast("Could not reach the server. Check your connection and try again.", "error");
    } finally {
      setIsChecking(false);
    }
  };

  const handleSignOut = async () => {
    if (isSigningOut) return;
    setIsSigningOut(true);
    await supabase.auth.signOut();
    router.replace("/login");
  };

  return (
    <div className="fixed inset-0 z-[100] flex w-full flex-col items-center justify-center bg-gray-50 px-6 text-center dark:bg-background">
      <div className="mb-5 flex h-16 w-16 items-center justify-center rounded-full bg-orange-500/10 text-orange-500">
        <IonIcon icon={mailOutline} className="text-3xl" />
      </div>
      <h1 className="mb-2 text-2xl font-black text-gray-900 dark:text-white">
        Verify your email
      </h1>
      <p className="mb-1 max-w-sm text-sm leading-relaxed text-gray-600 dark:text-gray-400">
        We sent a confirmation link to{" "}
        <span className="font-black text-gray-900 dark:text-white">{email}</span>.
        Tap the link in your email to continue using Vendi.
      </p>
      <p className="mb-6 max-w-sm text-xs text-gray-500 dark:text-gray-500">
        Didn&apos;t get it? Check your spam folder, then resend the link.
      </p>

      <button
        type="button"
        onClick={handleResend}
        disabled={resendCooldown > 0 || isResending}
        className="w-full max-w-xs rounded-full bg-orange-500 py-3.5 text-base font-black text-white transition-colors hover:bg-orange-600 disabled:cursor-not-allowed disabled:bg-gray-300 disabled:text-gray-500 dark:disabled:bg-gray-800"
      >
        {resendCooldown > 0
          ? `Resend link in 0:${String(resendCooldown).padStart(2, "0")}`
          : isResending
            ? "Sending…"
            : "Resend link"}
      </button>

      <button
        type="button"
        onClick={handleCheckAgain}
        disabled={isChecking}
        className="mt-3 w-full max-w-xs rounded-full border border-orange-500 py-3.5 text-base font-black text-orange-500 transition-colors hover:bg-orange-500 hover:text-white disabled:opacity-50"
      >
        {isChecking ? "Checking…" : "I've verified — continue"}
      </button>

      <button
        type="button"
        onClick={handleSignOut}
        disabled={isSigningOut}
        className="mt-4 text-sm font-bold text-gray-500 hover:underline disabled:opacity-50"
      >
        {isSigningOut ? "Signing out…" : "Sign out"}
      </button>
    </div>
  );
}
