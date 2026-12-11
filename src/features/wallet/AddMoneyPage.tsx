"use client";
// src/features/wallet/AddMoneyPage.tsx
//
// Add Money: Bank Transfer ONLY. Shows the permanent Flutterwave virtual
// account number, a Copy Number button, a Share Details button, and a
// "Tap bank to copy and open APP" row with five bank icons. Tapping a
// bank copies the permanent account number and opens that bank's app via
// a deep link (Android package). If the app is not installed, a toast
// says so. Auto Top-Up, Cash Deposit and Top-up with Card/Account are
// dropped — the permanent account number is the only way to fund the
// wallet. The "I sent money" check asks the server to reconcile the
// virtual account (the same check the webhook does).

import React, { useState } from 'react';
import IonIcon from '@/shared/Icon/Icon';
import { checkmarkOutline, copyOutline, shareSocialOutline } from 'ionicons/icons';
import { FullScreenPage } from './FullScreenPage';
import { type Wallet } from './useWallet';
import { callEdge, friendlyError } from './walletApi';
import { formatNaira } from './txUtils';
import { showGlobalToast } from '@/shared/Toast/Toast';

// The five banks, with their Android packages (verified from the Play
// Store, 2026-12-10) and their real app icons (bundled in
// public/bank-logos, taken from each app's Play Store listing — no hotlink
// that can break). Tapping one copies the account number and opens the
// bank's app. The package is what the deep link targets.
const BANKS = [
  { name: 'OPay', pkg: 'team.opay.pay', logo: '/bank-logos/opay.png' },
  { name: 'PalmPay', pkg: 'com.transsnet.palmpay', logo: '/bank-logos/palmpay.png' },
  { name: 'Moniepoint', pkg: 'com.moniepoint.personal', logo: '/bank-logos/moniepoint.png' },
  { name: 'Access', pkg: 'com.accessbank.nextgen', logo: '/bank-logos/access.png' },
  { name: 'UBA', pkg: 'com.uba.vericash', logo: '/bank-logos/uba.png' },
];

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    return true;
  } catch {
    return false;
  }
}

// Opens a bank app by its Android package. The number is copied first,
// so the user can paste it in the bank app.
//
// The package names were verified against the Play Store (OPay
// team.opay.pay, PalmPay com.transsnet.palmpay, Moniepoint
// com.moniepoint.personal, Access com.accessbank.nextgen, UBA
// com.uba.vericash) — they were already right. The "not installed" toast
// on installed apps was the LAUNCH, not the package: a programmatic
// window.location assignment to an intent: URL is not reliably treated as
// a navigation in the Capacitor WebView, so the app never opened and the
// timer fired the toast. The intent is now fired through a real anchor
// click (a user navigation), which the WebView's intent handler reliably
// intercepts. The "not installed" detection also listens for pagehide and
// blur as well as visibilitychange, and waits 2500ms instead of 1500ms —
// on a slow phone the app can take longer than 1500ms to come to the
// foreground, and the old single-event timer fired the toast while the app
// was still launching.
function openBankApp(pkg: string, label: string) {
  let opened = false;
  const markOpened = () => {
    opened = true;
  };
  document.addEventListener('visibilitychange', markOpened, { once: true });
  window.addEventListener('pagehide', markOpened, { once: true });
  window.addEventListener('blur', markOpened, { once: true });
  const a = document.createElement('a');
  a.href = `intent://#Intent;package=${pkg};action=android.intent.action.MAIN;category=android.intent.category.LAUNCHER;end`;
  a.style.position = 'fixed';
  a.style.left = '-9999px';
  a.style.opacity = '0';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => {
    document.removeEventListener('visibilitychange', markOpened);
    window.removeEventListener('pagehide', markOpened);
    window.removeEventListener('blur', markOpened);
    if (!opened && !document.hidden) {
      showGlobalToast(`${label} is not installed on this phone`);
    }
  }, 2500);
}

export default function AddMoneyPage({
  wallet,
  onClosed,
  onCompleted,
}: {
  wallet: Wallet;
  onClosed: () => void;
  /** Called after a successful transfer check so the dashboard refreshes. */
  onCompleted: () => void;
}) {
  const [vaCopied, setVaCopied] = useState(false);
  const [vaChecking, setVaChecking] = useState(false);
  const accountNumber = wallet.virtual_account_number ?? '';

  const copyAccountNumber = async () => {
    if (!accountNumber) return;
    const ok = await copyText(accountNumber);
    if (ok) {
      setVaCopied(true);
      showGlobalToast('Account number copied');
      setTimeout(() => setVaCopied(false), 2000);
    } else {
      showGlobalToast('Could not copy. Long-press the number to copy it.', 'error');
    }
  };

  const shareDetails = async () => {
    if (!accountNumber) return;
    const text = `Vendi wallet account number\nAccount number: ${accountNumber}\nBank: ${wallet.bank_name ?? 'Flutterwave'}${wallet.account_name ? `\nAccount name: ${wallet.account_name}` : ''}\n\nTransfer money to this account from any bank app - it lands in my Vendi wallet.`;
    try {
      if (typeof navigator !== 'undefined' && navigator.share) {
        await navigator.share({ title: 'Vendi wallet account number', text });
        return;
      }
    } catch {
      /* Share dismissed — fall through to copy */
    }
    const ok = await copyText(text);
    showGlobalToast(ok ? 'Account details copied' : 'Could not share the details');
  };

  // A transfer to the account is normally credited by the webhook
  // within seconds. If it has not landed, this asks the server to check
  // Flutterwave directly — the same reconcile the webhook calls.
  const checkVirtualAccountTransfer = async () => {
    const ref = wallet.virtual_account_ref;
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

  const handleBankTap = async (bank: (typeof BANKS)[number]) => {
    if (!accountNumber) return;
    const ok = await copyText(accountNumber);
    if (ok) showGlobalToast('Account number copied');
    openBankApp(bank.pkg, bank.name);
  };

  return (
    <FullScreenPage title="Add Money" onClosed={onClosed}>
      {/* Bottom safe area: the content never hides behind the Android
          3-button navigation bar. */}
      <div className="mx-auto w-full max-w-md px-5 pb-[calc(var(--sab)+48px)]">
        <p className="pt-2 text-sm leading-relaxed text-gray-500 dark:text-gray-400">
          Transfer money to your permanent account number from any bank app. It lands in your wallet.
        </p>

        {/* Permanent account number card */}
        <section className="mt-6 rounded-3xl bg-gray-100 p-5 dark:bg-white/5">
          <p className="text-xs font-semibold text-gray-500 dark:text-gray-400">Your account number</p>
          <p className="mt-3 text-3xl font-black tracking-wide tabular-nums">{accountNumber || 'Not set'}</p>
          <p className="mt-2 text-sm font-semibold">
            {wallet.bank_name ?? 'Flutterwave'}
            {wallet.account_name ? ` · ${wallet.account_name}` : ''}
          </p>

          {/* Copy Number / Share Details: each label stays on ONE line
              (whitespace-nowrap). The buttons were narrow enough that the
              labels wrapped onto two lines. */}
          <div className="mt-6 grid grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => void copyAccountNumber()}
              disabled={!accountNumber}
              className="flex h-14! min-h-14! items-center justify-center gap-1.5 whitespace-nowrap rounded-full! bg-orange-500! px-3! py-0! text-sm! font-bold! text-white! border-0! shadow-none! disabled:opacity-50"
            >
              <IonIcon icon={vaCopied ? checkmarkOutline : copyOutline} className="shrink-0 text-lg" />
              {vaCopied ? 'Copied' : 'Copy Number'}
            </button>
            <button
              type="button"
              onClick={() => void shareDetails()}
              disabled={!accountNumber}
              className="flex h-14! min-h-14! items-center justify-center gap-1.5 whitespace-nowrap rounded-full! bg-gray-200/70! px-3! py-0! text-sm! font-bold! text-gray-900! border-0! shadow-none! dark:bg-white/10! dark:text-white! disabled:opacity-50"
            >
              <IonIcon icon={shareSocialOutline} className="shrink-0 text-lg" />
              Share Details
            </button>
          </div>

          <button
            type="button"
            onClick={() => void checkVirtualAccountTransfer()}
            disabled={vaChecking || !wallet.virtual_account_ref}
            className="mt-4 w-full bg-transparent! border-0! shadow-none! px-0! py-2! text-sm font-bold text-orange-500 disabled:opacity-50"
          >
            {vaChecking ? 'Checking…' : 'I sent money - check for my transfer'}
          </button>
        </section>

        {/* Tap a bank to copy the number and open that bank's app */}
        <section className="mt-8">
          <p className="text-sm font-bold">Tap bank to copy and open APP</p>
          <div className="mt-5 grid grid-cols-5 gap-3">
            {BANKS.map((bank) => (
              <button
                key={bank.pkg}
                type="button"
                onClick={() => void handleBankTap(bank)}
                disabled={!accountNumber}
                className="flex flex-col items-center gap-2 bg-transparent! border-0! shadow-none! p-0! disabled:opacity-50 active:scale-95"
              >
                {/* Real bank logo (bundled local image), not a letter circle. */}
                <span className="flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-full bg-white shadow-sm">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={bank.logo} alt={`${bank.name} logo`} className="h-14 w-14 rounded-full object-cover" />
                </span>
                <span className="text-center text-[11px] font-semibold leading-tight text-gray-700 dark:text-gray-300">
                  {bank.name}
                </span>
              </button>
            ))}
          </div>
          <p className="mt-4 text-xs leading-relaxed text-gray-500 dark:text-gray-400">
            Tapping a bank copies your account number and opens that bank&apos;s app, so you can paste it there.
          </p>
        </section>
      </div>
    </FullScreenPage>
  );
}
