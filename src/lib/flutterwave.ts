// src/lib/flutterwave.ts
//
// Shared Flutterwave Inline JS helper. Loads the Inline script on demand
// and opens Flutterwave's own modal over the app. The buyer never leaves
// Vendi.
//
// payWithFlutterwave resolves when the modal closes:
//   { completed: true, transactionId } — the buyer paid (callback).
//   { completed: false } — the buyer closed the modal without paying.
// The caller must still reconcile the payment server-side (the webhook
// usually settles it first; the reconcile is the safety net). A paid payment
// that is closed before the callback still counts — reconcile finds out.
//
// Closing the modal from the app (the hardware back button) goes through
// closeFlutterwaveCheckout() below, which resolves the same promise with
// { completed: false } — exactly as if the buyer had tapped Flutterwave's
// own close button. The caller's reconcile then runs with cancelled=true,
// which closes the row; a payment that still lands afterwards is refunded
// by the webhook's late-payment path. Never reach into the cross-origin
// iframe content: only the iframe element itself is ever removed.
//
// No secret keys in this file: only the PUBLIC key is passed in (it is a
// public client credential, like Monnify's apiKey). The SECRET key stays
// only in Supabase secrets (webhook + reconcile).
declare global {
  interface Window {
    FlutterwaveCheckout?: (config: Record<string, unknown>) => { close?: () => void } | void;
  }
}

let scriptPromise: Promise<void> | null = null;

// The checkout that is currently open (if any): its promise resolver and
// the modal handle FlutterwaveCheckout() returned. Flutterwave's docs say
// the call returns an object with a close() method; close() does NOT fire
// onclose, so closing through the handle alone would leave the caller's
// promise pending forever — closeFlutterwaveCheckout() resolves it too.
type PendingCheckout = {
  resolve: (result: { completed: boolean; transactionId?: string | null }) => void;
  close: (() => void) | null;
};
let pendingCheckout: PendingCheckout | null = null;

// Set when back asked to close the checkout before it had finished
// opening (no promise to resolve yet): payWithFlutterwave closes the
// modal the moment it opens, instead of leaving it on screen after a
// back press that already happened.
let closeRequested = false;

/** Closes the open Flutterwave checkout, if one is open, and resolves its
 *  promise as cancelled (the buyer closed it without paying). Returns true
 *  when a checkout was open (or opening) and the press is consumed.
 *
 *  Preferred path first: the modal handle's close(), the mechanism
 *  Flutterwave documents. Fallback second: remove the checkout iframe
 *  (#flwpugpaidid) and Flutterwave's spinner (#rve_spinner_container_0999)
 *  from the DOM — the same two nodes the buy page already watches to know
 *  the checkout has taken over the screen. Either way the promise
 *  resolves, so the caller reconciles with cancelled=true exactly as it
 *  does when the buyer taps Flutterwave's own close button. */
export function closeFlutterwaveCheckout(): boolean {
  if (typeof document !== 'undefined') {
    for (const id of ['flwpugpaidid', 'rve_spinner_container_0999']) {
      document.getElementById(id)?.remove();
    }
  }
  const pending = pendingCheckout;
  pendingCheckout = null;
  if (pending) {
    try {
      pending.close?.();
    } catch {
      /* already closed — the DOM removal above is the fallback */
    }
    closeRequested = false;
    pending.resolve({ completed: false, transactionId: null });
    return true;
  }
  // No checkout promise yet: the checkout is still opening. Remember the
  // request so payWithFlutterwave closes the modal as soon as it opens.
  closeRequested = true;
  return true;
}

export function loadFlutterwaveScript(): Promise<void> {
  if (typeof window !== 'undefined' && window.FlutterwaveCheckout) return Promise.resolve();
  if (scriptPromise) return scriptPromise;
  const src = 'https://checkout.flutterwave.com/v3.js';
  scriptPromise = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      scriptPromise = null;
      reject(new Error('Could not load the Flutterwave checkout. Check your connection and try again.'));
    };
    document.head.appendChild(script);
  });
  return scriptPromise;
}

export async function payWithFlutterwave(opts: {
  publicKey: string;
  txRef: string; // paymentReference from the initialize function
  amount: number; // total in naira (fee + gateway fee + VAT)
  customerName: string;
  customerEmail: string;
  paymentOptions?: string; // e.g. 'card, banktransfer' (default)
}): Promise<{ completed: boolean; transactionId?: string | null }> {
  // A close requested against an earlier checkout must not leak into
  // this one: a stale flag would close a checkout the buyer just opened.
  closeRequested = false;
  await loadFlutterwaveScript();
  return new Promise((resolve) => {
    let completed = false;
    let settled = false;
    // Resolve exactly once, clearing the pending checkout first so a
    // later closeFlutterwaveCheckout() finds nothing to resolve.
    const finish = (result: { completed: boolean; transactionId?: string | null }) => {
      if (settled) return;
      settled = true;
      pendingCheckout = null;
      resolve(result);
    };
    const modal = window.FlutterwaveCheckout!({
      public_key: opts.publicKey,
      tx_ref: opts.txRef,
      amount: opts.amount,
      currency: 'NGN',
      payment_options: opts.paymentOptions ?? 'card, banktransfer',
      customer: {
        email: opts.customerEmail,
        name: opts.customerName,
      },
      callback: (data: any) => {
        completed = true;
        const rawId =
          typeof data?.transaction_id === 'number'
            ? data.transaction_id
            : data?.transaction_id != null
              ? Number(data.transaction_id)
              : null;
        // String: every caller (and the edge functions) treats the id as a
        // string. Flutterwave ids are numeric, so stringify here once
        // instead of at every call site.
        finish({ completed: true, transactionId: Number.isFinite(rawId) ? String(rawId) : null });
      },
      onclose: () => {
        if (completed) return;
        finish({ completed: false, transactionId: null });
      },
    });
    pendingCheckout = {
      resolve: finish,
      close:
        modal && typeof modal.close === 'function' ? () => modal.close!() : null,
    };
    // Back was pressed while the checkout was still opening: close it now
    // instead of leaving it on screen after a press that already happened.
    if (closeRequested) {
      closeRequested = false;
      closeFlutterwaveCheckout();
    }
  });
}
