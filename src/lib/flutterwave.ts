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
// No secret keys in this file: only the PUBLIC key is passed in (it is a
// public client credential, like Monnify's apiKey). The SECRET key stays
// only in Supabase secrets (webhook + reconcile).
declare global {
  interface Window {
    FlutterwaveCheckout?: (config: Record<string, unknown>) => void;
  }
}

let scriptPromise: Promise<void> | null = null;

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
  await loadFlutterwaveScript();
  return new Promise((resolve) => {
    let completed = false;
    window.FlutterwaveCheckout!({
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
        resolve({ completed: true, transactionId: Number.isFinite(rawId) ? String(rawId) : null });
      },
      onclose: () => {
        if (completed) return;
        resolve({ completed: false, transactionId: null });
      },
    });
  });
}
