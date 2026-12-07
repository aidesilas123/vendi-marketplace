// supabase/functions/flutterwave-checkout-reconcile/index.ts
//
// THE single writer for Flutterwave checkout escrows. Both the webhook and
// the app call this function - nobody else creates an escrow from a
// Flutterwave payment, so the money can only go one way.
//
// POST { paymentReference, flutterwaveTransactionId? }:
//   1. Load the PENDING checkout row (type 'debit', reference = our
//      paymentReference, the Flutterwave tx_ref). If it is already
//      'successful' or 'failed', return the stored outcome - calling
//      reconcile twice is safe.
//   2. Verify the payment DIRECTLY with Flutterwave
//      (GET /v3/transactions/{id}/verify). The webhook event alone is never
//      trusted - Flutterwave's own docs say to confirm the status with them
//      before updating your records. When the server has no transaction id
//      (the Inline modal started the payment in the browser), it looks the
//      transaction up by our tx_ref instead
//      (GET /v3/transactions?tx_ref=...).
//   3. If successful: claim the checkout row FIRST (pending → processing),
//      then create the escrow - an 'escrow_hold' row identical in shape to
//      process-escrow's, plus mark the product SOLD. If the item was just
//      sold to someone else, go to (4) instead.
//   4. If the escrow cannot be created: mark the checkout 'failed' and
//      return the ITEM PRICE ONLY to the buyer's Vendi wallet, with a
//      'refund' row. The gateway fee and VAT that Vendi already paid to
//      Flutterwave are NOT returned - they were never Vendi's to give
//      back. The refund is credited to pending_balance (not balance), so
//      it is not immediately withdrawable; it settles into balance via
//      settle_wallet() once its available_at is reached. The buyer gets
//      the item OR the item price back, never both, and never neither.
//
//   A payment that lands AFTER its checkout row was already closed
//   (user cancelled, stale pending row closed by a new initialize,
//   stale price, dead payment) is refunded the same way - item price
//   only, to pending_balance - whenever the caller supplies the
//   Flutterwave transaction id, whatever the close reason was. A failed
//   row with no refund behind it is NEVER answered with a bare
//   already:true: the webhook treats already:true as terminal and stops
//   retrying, which used to strand the money with Flutterwave.
//
// The gate: the checkout row's status moves pending → 'processing' →
// 'successful' / 'failed' exactly once, with conditional updates (only if
// still 'pending'). A second run - webhook retry, app retry, or both at
// once - sees the new status and returns the stored outcome instead of
// acting. Claiming the row BEFORE the product and escrow means a concurrent
// run can never leave an orphan escrow behind a refund.
//
// Security: when verifying by transaction id, the returned tx_ref MUST
// match our paymentReference - otherwise one PAID payment could fund many
// checkout rows. The verified amount must cover the gateway total.
//
// GET: no landing page here (N-L6 - the old deep-link rendering page was
// dead code: no redirect_url is ever passed, and the app reconciles on
// return). GET returns 405.
//
// Auth: EITHER the user's JWT (the app - the caller must own the checkout
// row) OR the Supabase service role key (the flutterwave-webhook, server to
// server). Env: FLUTTERWAVE_SECRET_KEY, FLUTTERWAVE_BASE_URL (defaults to
// https://api.flutterwave.com; the key itself selects test vs live).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const FLUTTERWAVE_BASE =
  Deno.env.get('FLUTTERWAVE_BASE_URL') ?? 'https://api.flutterwave.com';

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
// has no Flutterwave transaction id yet - the initialize function never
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
  // M-20: never trust list order - a failed/pending first entry could close
  // a row dead while a later entry is successful. Prefer a successful
  // transaction, else the latest by created_at.
  const successful = list.filter((t: any) => String(t?.status ?? '').toLowerCase() === 'successful');
  if (successful.length > 0) {
    successful.sort((a: any, b: any) => new Date(b?.created_at ?? 0).getTime() - new Date(a?.created_at ?? 0).getTime());
    return successful[0];
  }
  if (list.length === 0) return null;
  const sorted = [...list].sort((a: any, b: any) => new Date(b?.created_at ?? 0).getTime() - new Date(a?.created_at ?? 0).getTime());
  return sorted[0];
}

/** Optimistic-lock change to pending_balance (same shape as the old
 *  adjustBalance helper, but the held bucket, not the withdrawable
 *  balance). Refunds land here so they are not immediately
 *  withdrawable; the settle_wallet() path moves them into balance once
 *  their available_at is reached. A null pending_balance (a wallet
 *  created before the column existed) is treated as 0 and claimed
 *  without the equality guard on the first attempt. */
async function adjustPendingBalance(supabase: any, walletId: string, delta: number) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const { data: w, error } = await supabase.from('wallets').select('pending_balance').eq('id', walletId).single();
    if (error || !w) throw new Error('Wallet not found');
    const current = Number(w.pending_balance ?? 0);
    let q = supabase
      .from('wallets')
      .update({ pending_balance: round2(current + delta), updated_at: new Date().toISOString() })
      .eq('id', walletId);
    if (w.pending_balance != null) q = q.eq('pending_balance', w.pending_balance);
    const { data: updated, error: updateError } = await q.select('id');
    if (updateError) throw new Error('Failed to update pending balance');
    if (updated && updated.length > 0) return;
    await sleep(40 * (attempt + 1));
  }
  throw new Error('Wallet busy');
}

/** When a refund becomes withdrawable, mirroring the escrow settlement
 *  clock: a bank-transfer collection settles the same day at 22:00 WAT,
 *  a card collection the next business day at 22:00 WAT (weekends
 *  skipped). An unknown payment method is held to the next day at
 *  22:00 WAT. WAT is UTC+1 with no daylight saving, so 22:00 WAT is
 *  21:00 UTC. Returns an ISO string for the refund row's available_at. */
function refundAvailableAt(paymentMethod: string | null): string {
  const WAT_MS = 60 * 60 * 1000;
  const nowWat = new Date(Date.now() + WAT_MS);
  const at22Wat = (d: Date) =>
    new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 21, 0, 0, 0)).toISOString();
  const isWeekendWat = (d: Date) => {
    const day = d.getUTCDay();
    return day === 0 || day === 6;
  };
  if (paymentMethod === 'transfer') {
    if (nowWat.getUTCHours() < 22) return at22Wat(nowWat);
    return at22Wat(new Date(nowWat.getTime() + 24 * 60 * 60 * 1000));
  }
  let day = new Date(nowWat.getTime() + 24 * 60 * 60 * 1000);
  if (paymentMethod === 'card') {
    while (isWeekendWat(day)) day = new Date(day.getTime() + 24 * 60 * 60 * 1000);
  }
  return at22Wat(day);
}

/** Shared refund-row metadata, so every refund path records the same
 *  facts: the item price actually refunded, the gateway fee and VAT
 *  retained (already paid to Flutterwave, never returned to the
 *  buyer), and the pending-bucket stamp the settle path needs
 *  (bucket 'pending', settled false, available_at).
 *
 *  NOTE - settle_wallet() as shipped only moves type 'credit' rows
 *  stamped bucket 'pending'. These refund rows are type 'refund', so
 *  before deploying this file settle_wallet must be extended to move
 *  pending 'refund' rows too (type in ('credit', 'refund')); until
 *  then a refund credited to pending_balance will never settle into
 *  balance. The stamp below is written for that extended settle. */
function refundRowMeta(
  meta: any,
  paymentReference: string,
  gatewayTotal: number,
  itemPrice: number,
  amount: number,
  reason: string,
  flutterwaveTxId: string,
  paymentMethod: string | null,
  extra: Record<string, unknown> = {},
) {
  const gatewayFee = Number(meta.gateway_fee ?? 0);
  const gatewayVat = Number(meta.gateway_vat ?? 0);
  const buyerFee = Number(meta.buyer_fee_paid ?? 0);
  return {
    provider: 'flutterwave',
    payment_reference: paymentReference,
    gateway_total: gatewayTotal,
    item_price: itemPrice,
    buyer_fee: buyerFee,
    item_price_refunded: amount,
    buyer_fee_refunded: Math.max(0, amount - itemPrice),
    gateway_fee: gatewayFee,
    gateway_vat: gatewayVat,
    gateway_fee_retained: gatewayFee + gatewayVat,
    gateway_fee_note: 'Gateway fee and VAT were paid to Flutterwave and are not refunded; item price and buyer fee are refunded',
    reason,
    flutterwave_transaction_id: flutterwaveTxId,
    bucket: 'pending',
    settled: false,
    available_at: refundAvailableAt(paymentMethod),
    ...extra,
  };
}

// Terminal states where the buyer will never complete this payment.
// 'pending' is NOT here - the buyer may still be paying, so a pending
// payment stays pending. Flutterwave statuses: successful, failed,
// cancelled, pending.
const DEAD_STATUSES = ['failed', 'cancelled'];

// M-17: never report refunded:true without a refund row. A 'failed'
// checkout row may have been closed with no money moved (cancelled,
// dead payment) or with a real refund (item sold / escrow failed) -
// only a refund row proves which.
async function refundRowExists(supabase: any, paymentReference: string): Promise<boolean> {
  const { data } = await supabase.from('transactions')
    .select('id')
    .eq('type', 'refund')
    .eq('metadata->>payment_reference', paymentReference)
    .limit(1)
    .maybeSingle();
  return !!data;
}

// Payment method from a verified Flutterwave transaction, for the
// refund settlement clock (transfer = same day 22:00 WAT, card = next
// business day 22:00 WAT) and the escrow release sweep. Unknown types
// stay null and take the conservative next-day hold.
function paymentMethodOf(verified: any): string | null {
  const paymentType = String(verified?.payment_type ?? verified?.paymentMethod ?? '').toLowerCase();
  if (paymentType === 'card') return 'card';
  if (paymentType === 'banktransfer' || paymentType === 'account' || paymentType === 'account_transfer') return 'transfer';
  return null;
}

/** Refunds a verified late payment on an already-failed checkout row.
 *  `late` is the Flutterwave transaction already verified by the
 *  caller (tx_ref matched, currency NGN). The ITEM PRICE plus the
 *  BUYER FEE are refunded - never the gateway fee or VAT - capped at
 *  what was actually paid, so a partial late payment refunds
 *  min(paid, item price + buyer fee). The credit goes to
 *  pending_balance, never balance.
 *
 *  Returns an ok() Response. If the claim is lost to a concurrent run,
 *  the refund row is checked before answering: refunded:true only when
 *  a refund row really exists, otherwise a non-terminal answer so the
 *  caller (webhook) retries instead of treating the payment as done. */
async function refundLateCheckoutPayment(
  supabase: any,
  row: any,
  meta: any,
  gatewayTotal: number,
  late: any,
  lateTxId: string,
) {
  const itemPrice = Number(meta.item_price ?? 0);
  const buyerFee = Number(meta.buyer_fee_paid ?? 0);
  if (!Number.isFinite(itemPrice) || itemPrice <= 0) {
    throw new Error('Late-payment refund item price is missing or invalid');
  }
  if (!Number.isFinite(buyerFee) || buyerFee < 0) {
    throw new Error('Late-payment refund buyer fee is missing or invalid');
  }
  const refundable = itemPrice + buyerFee;
  const lateAmount = Number(late?.amount ?? 0);
  const amount = Math.min(lateAmount, refundable);
  if (amount <= 0) {
    // Verified successful, but nothing was actually paid - there is
    // nothing to refund. Terminal: no late payment exists to strand.
    return ok({ paid: false, failed: true, late_payment: true, already: true });
  }
  const failureReason = String(meta.failure_reason ?? '');
  const reason = failureReason === 'user_cancelled' ? 'late_payment_after_cancel' : 'late_payment';
  // CR-1: claim the refund FIRST, exactly once - a conditional update
  // that only touches the row while late_refund_paid is unset. A repeat
  // call (or a concurrent one) touches 0 rows and returns the stored
  // outcome instead of crediting again: one real payment can never mint
  // two refunds.
  const { data: claimedRefund } = await supabase
    .from('transactions')
    .update({ metadata: { ...meta, late_refund_paid: true } })
    .eq('id', row.id)
    .eq('status', 'failed')
    .is('metadata->>late_refund_paid', null)
    .select('id');
  if (!claimedRefund || claimedRefund.length === 0) {
    // Another run owns the refund. Only claim refunded:true when its
    // refund row really exists; otherwise stay non-terminal so the
    // caller retries instead of dropping a payment that may still be
    // mid-refund.
    if (await refundRowExists(supabase, row.reference)) {
      return ok({ refunded: true, late_payment: true, already: true });
    }
    return ok({ paid: false, late_payment: true, refund_pending: true });
  }
  // We own the refund. Credit pending_balance, then record the ledger
  // row. If either step fails, reverse what was done and release the
  // claim, so a retry can still pay the buyer - never report
  // refunded:true for money with no ledger row.
  const releaseLateRefundClaim = async () => {
    const { late_refund_paid: _claimed, ...metaWithoutClaim } = meta;
    await supabase.from('transactions')
      .update({ metadata: metaWithoutClaim })
      .eq('id', row.id)
      .eq('status', 'failed');
  };
  const paymentMethod = paymentMethodOf(late);
  try {
    await adjustPendingBalance(supabase, row.wallet_id, amount);
  } catch (e: any) {
    await releaseLateRefundClaim();
    throw new Error(`Late-payment refund credit failed: ${e?.message ?? 'unknown error'}`);
  }
  const { error: lateRefundInsertError } = await supabase.from('transactions').insert({
    wallet_id: row.wallet_id,
    user_id: row.user_id,
    product_id: row.product_id,
    seller_id: row.seller_id,
    amount,
    type: 'refund',
    status: 'successful',
    title: `Refund: Flutterwave payment ${row.reference}`,
    reference: `RFND-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`,
    metadata: refundRowMeta(meta, row.reference, gatewayTotal, itemPrice, amount, reason, String(lateTxId), paymentMethod, {
      closed_reason: failureReason || null,
      amount_paid: lateAmount,
    }),
  });
  if (lateRefundInsertError) {
    console.error('Late-payment refund ledger insert failed after wallet credit:', lateRefundInsertError, 'for', row.reference);
    try { await adjustPendingBalance(supabase, row.wallet_id, -amount); } catch { /* best-effort reversal; the 500 below sends it to manual review */ }
    await releaseLateRefundClaim();
    throw new Error(`Late-payment refund ledger failed: ${lateRefundInsertError.message}`);
  }
  return ok({ refunded: true, late_payment: true });
}

const ok = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

Deno.serve(async (req) => {
  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const supabase = createClient(supabaseUrl, supabaseKey);

  // N-L6: the GET deep-link landing page was dead code (no redirect_url
  // is ever passed) and claimed "Payment complete" unconditionally. GET
  // is not a reconcile - reject it.
  if (req.method === 'GET') {
    return new Response('Method not allowed', { headers: corsHeaders, status: 405 });
  }

  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {

    // Auth: service role key = internal call from the flutterwave-webhook;
    // anything else must be the buyer's own JWT.
    const authHeader = req.headers.get('Authorization') ?? '';
    const token = authHeader.replace('Bearer ', '');
    const isInternal = token !== '' && token === supabaseKey;
    let callerUserId: string | null = null;
    if (!isInternal) {
      if (!token) throw new Error('Missing Authorization header');
      const { data: { user }, error: authError } = await supabase.auth.getUser(token);
      if (authError || !user) throw new Error('Unauthorized access');
      callerUserId = user.id;
    }

    const body = await req.json().catch(() => ({}));
    const paymentReference = String(body.paymentReference ?? '');
    if (!paymentReference) throw new Error('paymentReference is missing');

    // M-21: fail-closed per-user rate limit (60/hour) on the caller path.
    // Bank-transfer buyers poll this endpoint while they wait, so the
    // old 20/hour cap locked them out mid-payment. The internal webhook
    // path is exempt (the webhook itself is rate limited). A limiter
    // outage is a 503, never an open door - each call can trigger a
    // Flutterwave verify call and move money.
    if (!isInternal && callerUserId) {
      let rlAllowed: boolean;
      try {
        const { data: rlData, error: rlError } = await supabase.rpc('check_rate_limit', {
          p_user_id: callerUserId,
          p_fn: 'flutterwave-checkout-reconcile',
          p_limit: 60,
          p_window_minutes: 60,
        });
        if (rlError) throw rlError;
        rlAllowed = rlData === true;
      } catch (e) {
        console.error('[flutterwave-checkout-reconcile] rate-limit check failed:', e);
        return new Response(JSON.stringify({ error: 'Reconcile is temporarily unavailable. Please try again shortly.' }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          status: 503,
        });
      }
      if (!rlAllowed) {
        return new Response(JSON.stringify({ error: 'Too many reconcile attempts. Please try again later.' }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          status: 429,
        });
      }
    }

    // 1. The checkout row is the gate. Only the buyer who started it (or
    // the webhook, internally) may reconcile it. The provider filter
    // matters: a Monnify row with the same reference must never be
    // settled through Flutterwave (a buyer could otherwise pay
    // Flutterwave with a Monnify tx_ref and underpay the fee). A
    // filtered-out row is simply not found (404).
    const { data: row, error: rowError } = await supabase
      .from('transactions')
      .select('*')
      .eq('reference', paymentReference)
      .eq('type', 'debit')
      .eq('metadata->>provider', 'flutterwave')
      .maybeSingle();
    if (rowError) throw new Error(`Database Error: ${rowError.message}`);
    if (!row) return ok({ error: 'Payment not found' }, 404);
    if (callerUserId && row.user_id !== callerUserId) {
      return ok({ error: 'This payment belongs to another buyer' }, 403);
    }

    const meta = row.metadata ?? {};
    const gatewayTotal = Number(meta.gateway_total ?? 0);
    const totalCharge = Number(meta.item_price ?? 0) + Number(meta.buyer_fee_paid ?? 0);
    const sellerNet = Number(meta.item_price ?? 0) - Number(meta.seller_fee_owed ?? 0);

    // Already decided - return the stored outcome (safe to call twice).
    if (row.status === 'successful') {
      return ok({
        success: true,
        already: true,
        reference: meta.escrow_reference ?? paymentReference,
        total_charge: totalCharge,
        seller_net: sellerNet,
      });
    }
    if (row.status === 'failed') {
      // HIGH 2: a failed row is NOT terminal for a late payment. The row
      // may have been closed by the buyer (user_cancelled), by a new
      // initialize closing a stale pending row (stale_pending), by a
      // price change (stale_price), or by a dead Flutterwave status -
      // and the buyer may have paid AFTER the close. The old code only
      // checked for a late payment when the reason was user_cancelled,
      // so a late payment on a stale-closed row returned
      // {failed, already} - which the webhook treats as terminal and
      // stops retrying - and the money stranded with Flutterwave.
      //
      // The late-payment path below now runs for ANY close reason when
      // the caller supplies a Flutterwave transaction id (the webhook
      // always does). A refund already recorded is reported, never
      // credited twice. A failed row with no refund behind it is never
      // answered with a bare already:true: without a transaction id the
      // payment is looked up by tx_ref, and if no successful payment
      // is found the answer stays non-terminal so the webhook keeps
      // retrying.
      const failureReason = String(meta.failure_reason ?? '');
      const lateTxId = body.flutterwaveTransactionId ?? body.transactionId ?? null;
      // A refund already recorded is the stored outcome - report it,
      // never credit a second refund for the same payment.
      if (await refundRowExists(supabase, paymentReference)) {
        return ok({ refunded: true, already: true });
      }
      if (lateTxId) {
        // CR-1: verification failures are NOT swallowed - a failed
        // verify means the payment state is unknown, so 500 (the caller
        // retries) instead of silently reporting the stored outcome
        // while a real payment may exist.
        let late: any;
        try {
          late = await verifyByTransactionId(lateTxId);
        } catch (e: any) {
          console.error('Late-payment verify failed for', paymentReference, e);
          throw new Error(`Flutterwave verify failed: ${e?.message ?? 'unknown error'}`);
        }
        const lateStatus = String(late?.status ?? '').toLowerCase();
        const lateCurrency = String(late?.currency ?? 'NGN').toUpperCase();
        if (String(late?.tx_ref ?? '') !== paymentReference || lateCurrency !== 'NGN') {
          throw new Error('Late payment reference or currency does not match this payment');
        }
        if (lateStatus === 'successful') {
          return await refundLateCheckoutPayment(supabase, row, meta, gatewayTotal, late, String(lateTxId));
        }
        if (DEAD_STATUSES.includes(lateStatus)) {
          // The late payment itself is dead - no money moved. Terminal.
          return ok({ paid: false, dead: true, late_payment: true, paymentStatus: lateStatus });
        }
        // Still pending (or another non-terminal state) - do not call
        // it done. Non-terminal, so the webhook retries the event later.
        return ok({ paid: false, late_payment: true, paymentStatus: lateStatus });
      }
      if (failureReason === 'user_cancelled') {
        // An explicit cancel with no transaction id supplied: no money
        // moved as far as anyone knows. Terminal. (If a payment lands
        // later, the webhook supplies its transaction id and the late
        // path above refunds it.)
        return ok({ paid: false, cancelled: true, already: true });
      }
      // No transaction id, no refund row, and not an explicit cancel:
      // a late payment may still exist on this row (stale_pending,
      // stale_price, dead close). Look it up by tx_ref before answering.
      // A lookup failure throws (500, caller retries) rather than
      // reporting a stored outcome while a real payment may exist.
      let byRef: any = null;
      try {
        byRef = await verifyByTxRef(paymentReference);
      } catch (e: any) {
        console.error('Late-payment tx_ref lookup failed for', paymentReference, e);
        throw new Error(`Flutterwave lookup failed: ${e?.message ?? 'unknown error'}`);
      }
      if (byRef) {
        const refStatus = String(byRef?.status ?? '').toLowerCase();
        const refCurrency = String(byRef?.currency ?? 'NGN').toUpperCase();
        if (refStatus === 'successful' && refCurrency === 'NGN' && Number(byRef?.amount ?? 0) > 0) {
          return await refundLateCheckoutPayment(supabase, row, meta, gatewayTotal, byRef, String(byRef.id));
        }
        if (DEAD_STATUSES.includes(refStatus)) {
          return ok({ paid: false, dead: true, late_payment: true, paymentStatus: refStatus });
        }
      }
      // No successful late payment found. Non-terminal - no already:true
      // - so the webhook keeps retrying instead of treating a failed row
      // with no refund as done.
      return ok({ paid: false, failed: true, late_payment_check: 'no_successful_payment_found' });
    }
    // H-16 / CR-4: a row stuck in 'processing' is a terminal trap - a
    // crash between the pending → processing claim and the final mark
    // strands a paid row forever, because this gate rejects it and no
    // sweep reaps it. Allow re-entry for a STALE processing row (not
    // updated in 10 minutes): the reaper below moves it back to
    // 'pending' (only if it is still 'processing' and still stale in
    // the database), and this run then claims it through the normal
    // path, reusing the existingEscrow recovery. A fresh processing row
    // is still being worked by another run, so it keeps the 400.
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
          // Another run reaped it first (or it finished) - report its
          // current outcome instead of acting.
          const { data: fresh } = await supabase.from('transactions').select('status, metadata').eq('id', row.id).single();
          if (fresh?.status === 'successful') {
            return ok({
              success: true,
              already: true,
              reference: fresh.metadata?.escrow_reference ?? paymentReference,
              total_charge: totalCharge,
              seller_net: sellerNet,
            });
          }
          if (fresh?.status === 'failed') {
            if (await refundRowExists(supabase, paymentReference)) return ok({ refunded: true, already: true });
            // No refund row behind this failed row: a bare already:true
            // would be terminal for the webhook. Stay non-terminal so
            // the retry reaches the failed-row late-payment path.
            return ok({ paid: false, failed: true });
          }
          return ok({ error: 'Payment is being processed by another run' }, 409);
        }
        // Reaped - fall through as a pending row; the claim below takes it.
      } else {
        return ok({ error: `Payment is ${row.status}` }, 400);
      }
    } else if (row.status !== 'pending') {
      return ok({ error: `Payment is ${row.status}` }, 400);
    }

    // 2. Verify the payment directly with Flutterwave. The webhook event
    // alone is never trusted, and the app never decides on its own.
    //
    // The Inline modal starts the payment in the browser, so the server
    // often has no Flutterwave transaction id yet - the initialize function
    // never called Flutterwave, and the app only learns the id from the
    // callback. When there is no id, look the transaction up by OUR tx_ref
    // instead, so cancel / re-check still work. If Flutterwave has no
    // record of it, the payment never started: a cancelled attempt can be
    // closed, anything else just stays pending for the webhook.
    let flutterwaveTxId = String(body.flutterwaveTransactionId ?? body.transactionId ?? meta.flutterwave_transaction_id ?? '');
    let verified: any = null;
    if (flutterwaveTxId) {
      verified = await verifyByTransactionId(flutterwaveTxId);
    } else {
      verified = await verifyByTxRef(paymentReference);
      if (verified?.id) flutterwaveTxId = String(verified.id);
    }
    if (!verified) {
      if (body.cancelled === true) {
        await supabase.from('transactions').update({
          status: 'failed',
          metadata: { ...meta, failure_reason: 'user_cancelled' },
        }).eq('id', row.id).eq('status', 'pending');
        return ok({ paid: false, cancelled: true });
      }
      return ok({ paid: false, not_started: true, error: 'Payment was not started with Flutterwave yet' });
    }

    // The verified tx_ref MUST match our paymentReference. Without this,
    // one PAID Flutterwave payment could fund many checkout rows.
    const verifiedTxRef = String(verified.tx_ref ?? '');
    if (verifiedTxRef !== paymentReference) {
      throw new Error('Transaction reference does not match this payment');
    }
    const paymentStatus = String(verified.status ?? 'pending').toLowerCase();
    const amountPaid = Number(verified.amount ?? 0);
    const currency = String(verified.currency ?? 'NGN').toUpperCase();
    if (currency !== 'NGN') throw new Error(`Unexpected currency: ${currency}`);

    // Not paid (yet). A dead payment is closed without a refund - no money
    // moved, so there is nothing to return. Pending stays pending.
    if (paymentStatus !== 'successful') {
      if (DEAD_STATUSES.includes(paymentStatus)) {
        await supabase.from('transactions').update({
          status: 'failed',
          metadata: { ...meta, failure_reason: paymentStatus },
        }).eq('id', row.id).eq('status', 'pending');
        return ok({ paid: false, paymentStatus, dead: true });
      }
      // The buyer closed the checkout without paying. Close the row so it
      // stops showing as a pending payment - no money moved, so there is
      // nothing to refund. (A successful payment never reaches here: the
      // verify above sends it to the escrow path first.)
      if (body.cancelled === true) {
        await supabase.from('transactions').update({
          status: 'failed',
          metadata: { ...meta, failure_reason: 'user_cancelled' },
        }).eq('id', row.id).eq('status', 'pending');
        return ok({ paid: false, cancelled: true });
      }
      return ok({ paid: false, paymentStatus });
    }
    // M-19: stamp payment_method from the verified payment type - the
    // release sweep reads it to pick the settlement time (transfer =
    // same day 22:00, card = T+1); without it every FLW payout fell
    // through to the card schedule. It is also the refund settlement
    // clock (refundAvailableAt), so it is computed once here and reused
    // by the refund paths below and the escrow RPC.
    const paymentMethod = paymentMethodOf(verified);
    // N-L3: a partial payment used to leave the row pending forever with
    // no refund path. Close it as failed and refund what was actually
    // paid, capped at the item price - never the gateway fee or VAT.
    // Nothing was paid when amountPaid is 0 - then there is nothing to
    // refund.
    if (amountPaid < gatewayTotal) {
      if (amountPaid > 0) {
        return await refundBuyer(supabase, row, meta, gatewayTotal, 'partial_payment', flutterwaveTxId, amountPaid, paymentMethod);
      }
      return ok({ paid: false, paymentStatus: 'partial' });
    }
    // Overpayment: the escrow below is built from the initialize-time
    // snapshot (gatewayTotal), never from what was paid - the excess is
    // capped out of the escrow. Log it loudly so it can be reconciled
    // by hand; the buyer overpaid Flutterwave, the extra is not Vendi's.
    if (amountPaid > gatewayTotal) {
      console.error('Flutterwave overpayment for', paymentReference, ': paid', amountPaid, 'expected', gatewayTotal, 'excess', round2(amountPaid - gatewayTotal));
    }

    // 3. Paid. Claim the checkout row FIRST (pending → processing) before
    // touching the product or the escrow. If another run already claimed
    // it, this touches 0 rows and we return that run's outcome instead of
    // acting twice - so a concurrent run can never leave an orphan escrow
    // behind a refund.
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
        return ok({
          success: true,
          already: true,
          reference: fresh.metadata?.escrow_reference ?? paymentReference,
          total_charge: totalCharge,
          seller_net: sellerNet,
        });
      }
      if (fresh?.status === 'failed') {
        if (await refundRowExists(supabase, paymentReference)) return ok({ refunded: true, already: true });
        // No refund row behind this failed row: a bare already:true
        // would be terminal for the webhook. Stay non-terminal so
        // the retry reaches the failed-row late-payment path.
        return ok({ paid: false, failed: true });
      }
      return ok({ paid: false, error: 'Payment is being processed by another run' }, 409);
    }

    const { data: product } = await supabase
      .from('products')
      .select('id, title, status')
      .eq('id', row.product_id)
      .maybeSingle();

    // Idempotency: a previous run may have created the escrow but crashed
    // before marking this row. Never create a second one.
    const { data: existingEscrow } = await supabase
      .from('transactions')
      .select('reference')
      .eq('type', 'escrow_hold')
      .eq('metadata->>payment_reference', paymentReference)
      .maybeSingle();

    if (existingEscrow) {
      // An escrow row only exists when the product was claimed for this
      // payment (the claim runs before the insert below), so this is ours.
      // Mark this row successful now.
      await supabase.from('transactions').update({
        status: 'successful',
        metadata: { ...meta, flutterwave_transaction_id: flutterwaveTxId, escrow_created: true, escrow_reference: existingEscrow.reference },
      }).eq('id', row.id).eq('status', 'processing');
      return ok({
        success: true,
        already: true,
        reference: existingEscrow.reference,
        total_charge: totalCharge,
        seller_net: sellerNet,
      });
    }

    // M-18: treat the item as gone unless it is still for sale. A listing
    // rejected, drafted, or still in review after the buyer paid is
    // refunded instead of being sold and flipped SOLD.
    const itemGone = !product || (product.status !== 'ACTIVE' && product.status !== 'APPROVED');
    if (itemGone) {
      // Item is gone - refund the item price only (not the gateway fee
      // or VAT) to pending_balance, with a refund row.
      return await refundBuyer(supabase, row, meta, gatewayTotal, 'item_sold', flutterwaveTxId, null, paymentMethod);
    }

    // CR-4: the escrow is created through create_provider_escrow_hold -
    // ONE database transaction that claims the product SOLD, inserts the
    // escrow_hold row, and marks this checkout row successful. The old
    // code did those three steps in separate PostgREST calls, so a
    // crash between them stranded a paid order with no recovery. The
    // wallet RPC (create_escrow_hold) cannot be used here: it debits the
    // wallet and hardcodes payment_method 'wallet', but this buyer paid
    // Flutterwave, not the wallet - there is nothing to debit. A failure
    // inside the RPC rolls everything back, so there is no product to
    // restore and no partial escrow to clean up: refund the buyer.
    // M-19: stamp payment_method from the verified payment type - the
    // release sweep reads it to pick the settlement time (transfer =
    // same day 22:00, card = T+1); without it every FLW payout fell
    // through to the card schedule. paymentMethod was computed from the
    // verified payment above and is reused here.
    // Random ref, not Date-based - two reconciles in the same millisecond
    // used to build the same ref and collide on the unique
    // transactions.reference index.
    const orderRef = `ESC-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`;
    const { data: hold, error: holdError } = await supabase.rpc('create_provider_escrow_hold', {
      p_wallet_id: row.wallet_id,
      p_user_id: row.user_id,
      p_product_id: row.product_id,
      p_seller_id: row.seller_id,
      p_total_charge: totalCharge,
      p_item_price: Number(meta.item_price ?? 0),
      p_buyer_fee: Number(meta.buyer_fee_paid ?? 0),
      p_seller_fee: Number(meta.seller_fee_owed ?? 0),
      p_platform_revenue: Number(meta.platform_revenue ?? 0),
      p_platform_fee_percent: Number(meta.platform_fee_percentage ?? 0),
      p_is_promo: meta.is_promo ?? null,
      p_was_negotiated: meta.was_negotiated ?? null,
      p_title: `Escrow Hold: ${product.title}`,
      p_reference: orderRef,
      p_checkout_id: row.id,
      p_payment_reference: paymentReference,
      p_provider: 'flutterwave',
      p_payment_method: paymentMethod,
      p_gateway_fee: Number(meta.gateway_fee ?? 0),
      p_gateway_vat: Number(meta.gateway_vat ?? 0),
      p_gateway_total: gatewayTotal,
      p_provider_transaction_id: flutterwaveTxId,
    });
    if (holdError || !hold) {
      const msg = String(holdError?.message ?? 'Failed to create escrow hold');
      console.error('Provider escrow hold failed for', paymentReference, ':', msg);
      const reason = /already been sold|not for sale/i.test(msg) ? 'item_sold' : 'escrow_failed';
      return await refundBuyer(supabase, row, meta, gatewayTotal, reason, flutterwaveTxId, null, paymentMethod);
    }

    return ok({ success: true, reference: orderRef, total_charge: totalCharge, seller_net: sellerNet });
  } catch (error: any) {
    console.error('Flutterwave checkout reconcile error:', error);
    return new Response(JSON.stringify({ error: error.message }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 500,
    });
  }
});

/** Marks the checkout 'failed' (exactly once, from 'pending' or
 *  'processing') and returns the ITEM PRICE ONLY to the buyer's Vendi
 *  wallet, with a refund row. The gateway fee and VAT are NOT refunded:
 *  The ITEM PRICE plus the BUYER FEE are refunded - never the
 *  gateway fee or VAT - capped at what was actually paid for
 *  partials. A partial payment refunds only what was actually paid,
 *  capped at item price + buyer fee
 *  (min(paidAmount, itemPrice + buyerFee)). The credit goes to pending_balance,
 *  never balance, so it is not immediately withdrawable; it settles
 *  into balance via settle_wallet() once its available_at is reached.
 *  The buyer gets the item OR the item price plus buyer fee back, never both. */
async function refundBuyer(supabase: any, row: any, meta: any, gatewayTotal: number, reason: string, flutterwaveTxId: string, paidAmount: number | null = null, paymentMethod: string | null = null) {
  const itemPrice = Number(meta.item_price ?? 0);
  const buyerFee = Number(meta.buyer_fee_paid ?? 0);
  if (!Number.isFinite(itemPrice) || itemPrice <= 0) {
    throw new Error('Refund item price is missing or invalid');
  }
  if (!Number.isFinite(buyerFee) || buyerFee < 0) {
    throw new Error('Refund buyer fee is missing or invalid');
  }
  const refundable = itemPrice + buyerFee;
  // paidAmount defaults to the refundable total; a partial payment (N-L3)
  // refunds only what was actually paid, capped at item price + buyer fee.
  const amount = paidAmount != null ? Math.min(paidAmount, refundable) : refundable;
  if (amount <= 0) {
    throw new Error('Refund amount is not positive');
  }
  const { data: claimed } = await supabase
    .from('transactions')
    .update({ status: 'failed', metadata: { ...meta, flutterwave_transaction_id: flutterwaveTxId, failure_reason: reason } })
    .eq('id', row.id)
    .in('status', ['pending', 'processing'])
    .select('id');
  if (!claimed || claimed.length === 0) {
    const { data: fresh } = await supabase.from('transactions').select('status, metadata').eq('id', row.id).single();
    if (fresh?.status === 'successful') {
      return ok({
        success: true,
        already: true,
        reference: fresh.metadata?.escrow_reference ?? row.reference,
        total_charge: Number(meta.item_price ?? 0) + Number(meta.buyer_fee_paid ?? 0),
        seller_net: Number(meta.item_price ?? 0) - Number(meta.seller_fee_owed ?? 0),
      });
    }
    // M-17: no refund row, no refunded:true.
    if (await refundRowExists(supabase, row.reference)) return ok({ refunded: true, already: true });
    // No refund row behind this failed row: a bare already:true
    // would be terminal for the webhook. Stay non-terminal so
    // the retry reaches the failed-row late-payment path.
    return ok({ paid: false, failed: true });
  }

  // M-15: if the ledger insert fails after the credit, reverse the
  // credit before throwing - never leave an unaccounted wallet credit
  // with no ledger row (a retry used to return already:true and never
  // repair it).
  try {
    await adjustPendingBalance(supabase, row.wallet_id, amount);
  } catch (e: any) {
    throw new Error(`Refund credit failed: ${e?.message ?? 'unknown error'}`);
  }
  const { error: refundInsertError } = await supabase.from('transactions').insert({
    wallet_id: row.wallet_id,
    user_id: row.user_id,
    product_id: row.product_id,
    seller_id: row.seller_id,
    amount,
    type: 'refund',
    status: 'successful',
    title: `Refund: Flutterwave payment ${row.reference}`,
    reference: `RFND-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`,
    metadata: refundRowMeta(meta, row.reference, gatewayTotal, itemPrice, amount, reason, flutterwaveTxId, paymentMethod, {
      amount_paid: paidAmount ?? gatewayTotal,
    }),
  });
  if (refundInsertError) {
    console.error('Refund ledger insert failed after wallet credit:', refundInsertError, 'for', row.reference);
    try { await adjustPendingBalance(supabase, row.wallet_id, -amount); } catch { /* best-effort reversal; the 500 below sends it to manual review */ }
    throw new Error(`Refund ledger failed: ${refundInsertError.message}`);
  }
  console.log('Refunded', amount, 'to pending balance for', row.reference);
  return ok({ refunded: true });
}
