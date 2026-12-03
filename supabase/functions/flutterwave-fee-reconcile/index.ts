// supabase/functions/flutterwave-fee-reconcile/index.ts
//
// Settles a Flutterwave fee payment (verification or sponsorship). THE
// single writer for fee fulfilment: it verifies the payment with
// Flutterwave, then fulfils it exactly once. A payment can succeed while
// fulfilment fails (listing sold/deleted) — the money is refunded to the
// wallet, never lost.
//
// POST { paymentReference, flutterwaveTransactionId?, cancelled? }.
// Auth: service role key (from the webhook) OR the user JWT (must own the
// row). Returns { paid, kind, ... } / { paid: false, cancelled | dead |
// not_started }.
//
// The gate: the fee row's status moves pending → 'processing' →
// 'successful' / 'failed' exactly once, with conditional updates (only if
// still 'pending'). The row is CLAIMED (pending → processing) BEFORE the
// fee effect is applied — a concurrent reconcile can never write +7 days
// twice for one payment, and a second run sees the new status and returns
// the stored outcome instead of acting.
//
// Security: the verified tx_ref MUST equal our paymentReference —
// otherwise one PAID Flutterwave payment could fulfil many fee rows. The
// verified status must be 'successful', the amount must cover the gateway
// total, and the currency must be NGN.
//
// GET (no body): the landing page Flutterwave redirects the buyer's browser
// to after payment. It bounces the browser back into the app via the
// com.vendi.app://payment-return deep link, and tells the buyer to return
// manually if the bounce doesn't fire.
//
// Env: FLUTTERWAVE_SECRET_KEY, FLUTTERWAVE_BASE_URL (defaults to
// https://api.flutterwave.com; the key itself selects test vs live).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const FLUTTERWAVE_BASE =
  Deno.env.get('FLUTTERWAVE_BASE_URL') ?? 'https://api.flutterwave.com';
const SPONSOR_DAYS = 7;
// Terminal states where the buyer will never complete this payment.
// 'pending' is NOT here — the buyer may still be paying, so a pending
// payment stays pending. Flutterwave statuses: successful, failed,
// cancelled, pending.
const DEAD_STATUSES = ['failed', 'cancelled'];

const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const supabase = createClient(supabaseUrl, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

const round2 = (n: number) => Math.round(n * 100) / 100;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function flutterwaveSecret(): string {
  const key = Deno.env.get('FLUTTERWAVE_SECRET_KEY') ?? '';
  if (!key) throw new Error('Flutterwave secret key is not configured');
  return key;
}

// Verifies a transaction directly with Flutterwave by its numeric id.
// Returns the transaction data: id, tx_ref, amount, currency, status, ...
async function verifyByTransactionId(transactionId: string | number) {
  const res = await fetch(
    `${FLUTTERWAVE_BASE}/v3/transactions/${encodeURIComponent(String(transactionId))}/verify`,
    { method: 'GET', headers: { 'Authorization': `Bearer ${flutterwaveSecret()}` } },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.status !== 'success' || !data?.data) {
    throw new Error(`Flutterwave verify failed: ${data?.message ?? res.status}`);
  }
  return data.data;
}

// Looks transactions up by OUR tx_ref (the one the Inline modal was given).
// The Inline modal starts the payment in the browser, so the server often
// has no Flutterwave transaction id yet — the initialize function never
// called Flutterwave, and the app only learns the id from the callback.
// Returns the first matching transaction, or null when Flutterwave has no
// record of this tx_ref. Throws on a lookup failure, so the caller never
// closes a row it could not verify.
async function verifyByTxRef(txRef: string) {
  const res = await fetch(
    `${FLUTTERWAVE_BASE}/v3/transactions?tx_ref=${encodeURIComponent(txRef)}`,
    { method: 'GET', headers: { 'Authorization': `Bearer ${flutterwaveSecret()}` } },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.status !== 'success') {
    throw new Error(`Flutterwave lookup failed: ${data?.message ?? res.status}`);
  }
  const list = Array.isArray(data?.data) ? data.data : [];
  return list.length > 0 ? list[0] : null;
}

/** Optimistic-lock balance change (same helper as the monnify-webhook). */
async function adjustBalance(walletId: string, delta: number) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const { data: w, error } = await supabase.from('wallets').select('balance').eq('id', walletId).single();
    if (error || !w) throw new Error('Wallet not found');
    const { data: updated, error: updateError } = await supabase
      .from('wallets')
      .update({ balance: round2(Number(w.balance) + delta), updated_at: new Date().toISOString() })
      .eq('id', walletId)
      .eq('balance', w.balance)
      .select('id');
    if (updateError) throw new Error('Failed to update balance');
    if (updated && updated.length > 0) return;
    await sleep(40 * (attempt + 1));
  }
  throw new Error('Wallet busy');
}

// Refunds a PAID fee whose fulfilment is impossible (listing gone) or
// failed after the row was claimed. Moves the fee row pending/processing
// -> failed exactly once, credits the wallet, records a refund row. The
// refund reference is a fresh random UUID — never derived from the payment
// reference, which would collide on a retry.
async function refundFee(row: any, meta: any, gatewayTotal: number, reason: string, flutterwaveTxId: string) {
  const { data: claimed } = await supabase
    .from('transactions')
    .update({ status: 'failed', metadata: { ...meta, flutterwave_transaction_id: flutterwaveTxId, failure_reason: reason } })
    .eq('id', row.id)
    .in('status', ['pending', 'processing'])
    .select('id');
  if (!claimed || claimed.length === 0) return { refunded: false, already: true };
  await adjustBalance(row.wallet_id, gatewayTotal);
  const { error: refundInsertError } = await supabase.from('transactions').insert({
    user_id: row.user_id,
    wallet_id: row.wallet_id,
    type: 'refund',
    status: 'successful',
    amount: gatewayTotal,
    title: `Refund: ${row.title}`,
    reference: `RFND-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`,
    metadata: {
      provider: 'flutterwave',
      original_ref: row.reference,
      payment_reference: row.reference,
      gateway_total: gatewayTotal,
      reason,
      flutterwave_transaction_id: flutterwaveTxId,
    },
  });
  if (refundInsertError) {
    console.error('Refund ledger insert failed after wallet credit:', refundInsertError, 'for', row.reference);
    throw new Error(`Refund ledger failed: ${refundInsertError.message}`);
  }
  return { refunded: true };
}

Deno.serve(async (req) => {
  // Landing page for the browser Flutterwave redirects to after payment.
  // Flutterwave only accepts http(s) redirect URLs, so this page is the
  // bridge back into the app: it bounces the browser to the
  // com.vendi.app://payment-return deep link (the same scheme the Google
  // sign-in return uses). If the bounce doesn't fire, the page tells the
  // buyer to return to the app manually — the app reconciles on return.
  // The reference in the query is attacker-controlled, so it is escaped
  // before it is rendered and encoded before it goes into the deep link.
  if (req.method === 'GET') {
    const url = new URL(req.url);
    const ref = url.searchParams.get('paymentReference') ?? '';
    const esc = (s: string) =>
      s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    let productId = '';
    if (ref) {
      try {
        const { data } = await supabase.from('transactions')
          .select('product_id, metadata')
          .eq('reference', ref).eq('type', 'debit').maybeSingle();
        productId = data?.product_id ?? data?.metadata?.product_id ?? '';
      } catch { /* no product — show the manual page below */ }
    }
    const deepLink = ref
      ? `com.vendi.app://payment-return?paymentReference=${encodeURIComponent(ref)}${productId ? `&productId=${encodeURIComponent(productId)}` : ''}`
      : '';
    const openLine = deepLink
      ? `<p>If the app didn't open, <a href="${deepLink}">tap here to return to Vendi</a>, or switch back to the app — your fee is applied once the payment is confirmed.</p>`
      : `<p>Switch back to the Vendi app — your fee is applied once the payment is confirmed.</p>`;
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Payment complete — Vendi</title><style>body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#fff;color:#111;display:flex;min-height:100vh;align-items:center;justify-content:center;text-align:center;padding:24px}h1{font-size:22px;margin:0 0 8px}p{color:#666;font-size:15px;line-height:1.5;margin:0 0 4px}.ref{color:#999;font-size:12px;margin-top:16px}.dot{width:56px;height:56px;border-radius:50%;background:#f97316;color:#fff;font-size:28px;line-height:56px;margin:0 auto 16px}a{color:#f97316;font-weight:700}</style></head><body><div><div class="dot">✓</div><h1>Payment complete</h1><p>Your payment was received. Opening the Vendi app…</p>${openLine}${ref ? `<p class="ref">Reference: ${esc(ref)}</p>` : ''}</div>${deepLink ? `<script>window.location.replace(${JSON.stringify(deepLink)});</script>` : ''}</body></html>`;
    return new Response(html, { headers: { 'Content-Type': 'text/html' }, status: 200 });
  }

  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const body = await req.json().catch(() => ({}));
    const paymentReference = body?.paymentReference;
    if (!paymentReference) throw new Error('Missing paymentReference');

    // Auth: service role key = internal call from the flutterwave-webhook;
    // anything else must be the fee payer's own JWT.
    const authHeader = req.headers.get('Authorization') ?? '';
    const token = authHeader.replace('Bearer ', '');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const isServiceRole = token !== '' && token === supabaseKey;
    let callerId: string | null = null;
    if (!isServiceRole) {
      if (!token) throw new Error('Missing Authorization header');
      const { data: { user }, error: authError } = await supabase.auth.getUser(token);
      if (authError || !user) throw new Error('Unauthorized');
      callerId = user.id;
    }

    // The fee row is the gate. Only the payer who started it (or the
    // webhook, internally) may reconcile it. The provider filter matters:
    // a Monnify fee row with the same reference must never be settled by
    // this function.
    const { data: row, error: rowError } = await supabase
      .from('transactions')
      .select('*')
      .eq('reference', paymentReference)
      .eq('type', 'debit')
      .eq('metadata->>provider', 'flutterwave')
      .maybeSingle();
    if (rowError || !row) return json({ success: false, error: 'Fee payment not found' }, 404);
    const meta = row.metadata ?? {};
    const kind = meta.kind;
    if (kind !== 'verification' && kind !== 'sponsorship') {
      return json({ success: false, error: 'Not a fee payment' }, 400);
    }
    if (callerId && row.user_id !== callerId) return json({ success: false, error: 'Forbidden' }, 403);

    // Already decided — return the stored outcome (safe to call twice).
    if (row.status === 'successful') {
      return json({ success: true, paid: true, kind, already: true });
    }
    if (row.status === 'failed' && meta.failure_reason === 'user_cancelled') {
      return json({ success: true, paid: false, kind, cancelled: true, already: true });
    }
    // A row stuck in 'processing' is a terminal trap: a crash between the
    // pending → processing claim and the final mark strands a paid row
    // forever, because this gate rejects it and no sweep reaps it. Allow
    // re-entry for a STALE processing row (not updated in 10 minutes):
    // the reaper below moves it back to 'pending' (only if it is still
    // 'processing' and still stale in the database), and this run then
    // claims it through the normal path. A fresh processing row is still
    // being worked by another run, so it keeps the stored outcome.
    const STALE_PROCESSING_MS = 10 * 60 * 1000;
    if (row.status === 'processing') {
      const updatedAt = row.updated_at ? new Date(row.updated_at).getTime() : 0;
      if (Date.now() - updatedAt > STALE_PROCESSING_MS) {
        const staleBefore = new Date(Date.now() - STALE_PROCESSING_MS).toISOString();
        const { data: reaped } = await supabase
          .from('transactions')
          .update({ status: 'pending', updated_at: new Date().toISOString() })
          .eq('id', row.id)
          .eq('status', 'processing')
          .lt('updated_at', staleBefore)
          .select('id');
        if (!reaped || reaped.length === 0) {
          // Another run reaped it first (or it finished) — report its
          // current outcome instead of acting.
          const { data: fresh } = await supabase.from('transactions').select('status').eq('id', row.id).single();
          if (fresh?.status === 'successful') {
            return json({ success: true, paid: true, kind, already: true });
          }
          if (fresh?.status === 'failed') return json({ success: true, paid: false, kind, already: true });
          return json({ success: false, error: 'Payment is being processed by another run' }, 409);
        }
        // Reaped — fall through as a pending row; the claim below takes it.
      } else {
        return json({ success: true, paid: false, kind, already: true });
      }
    } else if (row.status !== 'pending') {
      return json({ success: true, paid: false, kind, already: true });
    }

    const gatewayTotal = Number(meta.gateway_total ?? Math.abs(Number(row.amount)));
    let flutterwaveTxId = String(body?.flutterwaveTransactionId ?? body?.transactionId ?? meta.flutterwave_transaction_id ?? '');

    // Verify the payment directly with Flutterwave. The webhook event
    // alone is never trusted, and the app never decides on its own. When
    // there is no transaction id (the Inline modal started the payment in
    // the browser), look the transaction up by OUR tx_ref instead. If
    // Flutterwave has no record of it, the payment never started: a
    // cancelled attempt can be closed, anything else just stays pending
    // for the webhook.
    let verified: any = null;
    try {
      verified = flutterwaveTxId
        ? await verifyByTransactionId(flutterwaveTxId)
        : await verifyByTxRef(paymentReference);
      if (verified?.id) flutterwaveTxId = String(verified.id);
    } catch (e: any) {
      // Verification itself failed (network, 5xx, bad key) — 500 so the
      // webhook retries. 200 paid:false is reserved for "verified, not
      // paid yet", which is decided below, not here. Returning 200 here
      // used to make the webhook log "Fee processed" and stop retrying a
      // payment that was never settled.
      console.error('Flutterwave fee verify failed for', paymentReference, e);
      return json({ success: false, paid: false, kind, error: e?.message || 'Flutterwave lookup failed' }, 500);
    }

    if (!verified) {
      if (body?.cancelled === true) {
        await supabase
          .from('transactions')
          .update({ status: 'failed', metadata: { ...meta, failure_reason: 'user_cancelled' } })
          .eq('id', row.id)
          .eq('status', 'pending');
        return json({ success: true, paid: false, kind, cancelled: true });
      }
      return json({ success: true, paid: false, kind, not_started: true, error: 'Flutterwave has no record of this payment yet' });
    }

    // The verified tx_ref MUST match our paymentReference. Without this,
    // one PAID Flutterwave payment could fulfil many fee rows.
    const verifiedTxRef = String(verified.tx_ref ?? '');
    if (verifiedTxRef !== paymentReference) {
      throw new Error('Transaction reference does not match this payment');
    }
    const status = String(verified.status ?? 'pending').toLowerCase();
    const amountPaid = Number(verified.amount ?? 0);
    const currency = String(verified.currency ?? 'NGN').toUpperCase();
    if (currency !== 'NGN') throw new Error(`Unexpected currency: ${currency}`);

    // Not paid (yet). A dead payment is closed without a refund — no money
    // moved, so there is nothing to return. Pending stays pending.
    if (status !== 'successful') {
      if (DEAD_STATUSES.includes(status)) {
        await supabase
          .from('transactions')
          .update({ status: 'failed', metadata: { ...meta, flutterwave_transaction_id: flutterwaveTxId, failure_reason: status } })
          .eq('id', row.id)
          .eq('status', 'pending');
        return json({ success: true, paid: false, kind, dead: true, paymentStatus: status });
      }
      if (body?.cancelled === true) {
        await supabase
          .from('transactions')
          .update({ status: 'failed', metadata: { ...meta, flutterwave_transaction_id: flutterwaveTxId, failure_reason: 'user_cancelled' } })
          .eq('id', row.id)
          .eq('status', 'pending');
        return json({ success: true, paid: false, kind, cancelled: true, paymentStatus: status });
      }
      return json({ success: true, paid: false, kind, paymentStatus: status });
    }
    if (amountPaid < gatewayTotal) {
      return json({ success: true, paid: false, kind, paymentStatus: 'partial' });
    }

    // PAID — claim the row FIRST (pending → processing) before applying
    // the fee effect. If another run already claimed it, this touches 0
    // rows and we return that run's outcome instead of acting twice — so
    // a concurrent reconcile can never give 14 days for one sponsorship
    // payment or file two verifications. updated_at is stamped here so
    // the stale-processing re-entry above measures from the claim, not
    // from row creation.
    const { data: claimedRow } = await supabase
      .from('transactions')
      .update({
        status: 'processing',
        metadata: { ...meta, flutterwave_transaction_id: flutterwaveTxId },
        updated_at: new Date().toISOString(),
      })
      .eq('id', row.id)
      .eq('status', 'pending')
      .select('id');
    if (!claimedRow || claimedRow.length === 0) {
      const { data: fresh } = await supabase.from('transactions').select('status, metadata').eq('id', row.id).single();
      if (fresh?.status === 'successful') {
        return json({ success: true, paid: true, kind, already: true });
      }
      if (fresh?.status === 'failed') return json({ success: true, paid: false, kind, already: true });
      return json({ success: false, error: 'Payment is being processed by another run' }, 409);
    }

    // Fulfil exactly once. A failure here refunds the buyer in full —
    // the money is never kept for an unapplied fee.
    try {
      if (kind === 'verification') {
        const { data: prior } = await supabase
          .from('verifications')
          .select('id, status, fee_reference')
          .eq('user_id', row.user_id)
          .limit(1);
        // The admin writes 'stopped' on rejection; older code calls it
        // 'rejected'. Accept both spellings, so a rejected application
        // paid through another path is re-filed instead of having the
        // money kept. The DB check constraint (supabase_notes/
        // add-verification-status-constraint.sql) pins the allowed
        // spellings so they cannot drift again.
        const isRejected = prior && prior.length > 0 &&
          ['stopped', 'rejected'].includes(String(prior[0].status ?? '').toLowerCase());
        if (!prior || prior.length === 0) {
          const { error: insertError } = await supabase.from('verifications').insert({
            user_id: row.user_id,
            document_type: meta.document_type ?? 'id',
            document_url: meta.document_url ?? null,
            selfie_url: meta.selfie_url ?? null,
            status: 'pending',
            fee_paid: true,
            fee_reference: paymentReference,
          });
          if (insertError) {
            // Re-check: another path may have filed it in the meantime.
            const { data: recheck } = await supabase
              .from('verifications')
              .select('id')
              .eq('user_id', row.user_id)
              .limit(1);
            if (!recheck || recheck.length === 0) throw new Error('Could not file the verification');
          }
        } else if (isRejected) {
          // A rejected application paid through another path is re-filed
          // as pending with the new documents. An approved or pending
          // application is left alone.
          const { error: updateError } = await supabase.from('verifications').update({
            document_type: meta.document_type ?? 'id',
            document_url: meta.document_url ?? null,
            selfie_url: meta.selfie_url ?? null,
            status: 'pending',
            fee_paid: true,
            fee_reference: paymentReference,
          }).eq('id', prior[0].id);
          if (updateError) throw new Error('Could not re-file the verification');
        } else if (prior[0].fee_reference !== paymentReference) {
          // A pending/approved application already exists, filed by a
          // DIFFERENT payment (the cross-provider double-pay: the fee was
          // already bought through Monnify, or another Flutterwave row).
          // This payment bought nothing — refund it in full instead of
          // marking it successful and keeping the money. (When the prior
          // row's fee_reference IS this payment, this is a retry finishing
          // an interrupted fulfilment, so it falls through and the fee row
          // is marked successful below.)
          const r = await refundFee(row, meta, gatewayTotal, 'already_fulfilled', flutterwaveTxId);
          return json({ success: true, paid: false, kind, refunded: r.refunded, already_fulfilled: true });
        }
        // else: the application was already filed by THIS payment — fall
        // through and mark the fee row successful.
      } else {
        const productId = meta.product_id;
        const { data: product } = await supabase
          .from('products')
          .select('id, status, sponsored_until')
          .eq('id', productId)
          .maybeSingle();
        if (!product || (product.status !== 'ACTIVE' && product.status !== 'APPROVED')) {
          const r = await refundFee(row, meta, gatewayTotal, 'listing_unavailable', flutterwaveTxId);
          return json({ success: true, paid: true, kind, refunded: r.refunded });
        }
        // Renewing extends from the later of now and the current expiry,
        // so a seller who renews early never loses days.
        const base = product.sponsored_until && new Date(product.sponsored_until).getTime() > Date.now()
          ? new Date(product.sponsored_until).getTime()
          : Date.now();
        const sponsoredUntil = new Date(base + SPONSOR_DAYS * 24 * 60 * 60 * 1000).toISOString();
        const { data: sponsored } = await supabase
          .from('products')
          .update({ sponsored_until: sponsoredUntil })
          .eq('id', productId)
          .in('status', ['ACTIVE', 'APPROVED'])
          .select('id');
        if (!sponsored || sponsored.length === 0) {
          const r = await refundFee(row, meta, gatewayTotal, 'listing_unavailable', flutterwaveTxId);
          return json({ success: true, paid: true, kind, refunded: r.refunded });
        }
      }
    } catch (e: any) {
      // Fulfilment failed after the claim — refund the buyer in full.
      const r = await refundFee(row, meta, gatewayTotal, 'fulfilment_failed', flutterwaveTxId);
      return json({ success: true, paid: true, kind, refunded: r.refunded, error: e?.message || 'Fulfilment failed' });
    }

    // Mark the fee row successful — only if it is still processing (it is
    // ours: we claimed it above). If this touches 0 rows, another run
    // already decided it; return that run's outcome.
    const { data: claimed } = await supabase
      .from('transactions')
      .update({
        status: 'successful',
        metadata: {
          ...meta,
          flutterwave_transaction_id: flutterwaveTxId,
          fee_paid: true,
        },
      })
      .eq('id', row.id)
      .eq('status', 'processing')
      .select('id');
    if (!claimed || claimed.length === 0) {
      const { data: fresh } = await supabase.from('transactions').select('status').eq('id', row.id).single();
      if (fresh?.status === 'successful') {
        return json({ success: true, paid: true, kind, already: true });
      }
      return json({ success: true, paid: false, kind, already: true });
    }
    return json({ success: true, paid: true, kind, paymentStatus: status });
  } catch (e: any) {
    return json({ success: false, error: e?.message || 'Fee reconcile failed' }, 500);
  }
});
