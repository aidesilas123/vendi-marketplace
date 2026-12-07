// supabase/functions/flutterwave-fee-reconcile/index.ts
//
// Settles a Flutterwave fee payment (verification or sponsorship). THE
// single writer for fee fulfilment: it verifies the payment with
// Flutterwave, then fulfils it exactly once. A payment can succeed while
// fulfilment fails (listing sold/deleted) - the money is refunded to the
// wallet, never lost. A refund returns the FEE ONLY, never the gateway
// fee or VAT (already paid to Flutterwave), and is credited to
// pending_balance - not balance - so it is not immediately withdrawable;
// it settles into balance via settle_wallet() once its available_at is
// reached.
//
// A payment that lands AFTER its fee row was already closed (user
// cancelled, dead payment) is refunded the same way - fee only, to
// pending_balance - whenever the caller supplies the Flutterwave
// transaction id, whatever the close reason was. A failed row with no
// refund behind it is NEVER answered with a bare already:true: the
// webhook treats already:true (and success:true) as terminal and stops
// retrying, which used to strand the money with Flutterwave.
//
// POST { paymentReference, flutterwaveTransactionId?, cancelled? }.
// Auth: service role key (from the webhook) OR the user JWT (must own the
// row). Returns { paid, kind, ... } / { paid: false, cancelled | dead |
// not_started }.
//
// The gate: the fee row's status moves pending → 'processing' →
// 'successful' / 'failed' exactly once, with conditional updates (only if
// still 'pending'). The row is CLAIMED (pending → processing) BEFORE the
// fee effect is applied - a concurrent reconcile can never write +7 days
// twice for one payment, and a second run sees the new status and returns
// the stored outcome instead of acting.
//
// Security: the verified tx_ref MUST equal our paymentReference -
// otherwise one PAID Flutterwave payment could fulfil many fee rows. The
// verified status must be 'successful', the amount must cover the gateway
// total, and the currency must be NGN.
//
// GET: no landing page here (N-L6 - the old deep-link rendering page was
// dead code: no redirect_url is ever passed, and the app reconciles on
// return). GET returns 405.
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
// 'pending' is NOT here - the buyer may still be paying, so a pending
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

/** Optimistic-lock change to pending_balance. Refunds land here so they
 *  are not immediately withdrawable; the settle_wallet() path moves them
 *  into balance once their available_at is reached. A null
 *  pending_balance (a wallet created before the column existed) is
 *  treated as 0 and claimed without the equality guard on the first
 *  attempt. */
async function adjustPendingBalance(walletId: string, delta: number) {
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
 *  facts: the fee actually refunded, the gateway fee and VAT retained
 *  (already paid to Flutterwave, never returned to the payer), and the
 *  pending-bucket stamp the settle path needs (bucket 'pending',
 *  settled false, available_at).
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
  feeAmount: number,
  amount: number,
  reason: string,
  flutterwaveTxId: string,
  paymentMethod: string | null,
  extra: Record<string, unknown> = {},
) {
  const gatewayFee = Number(meta.gateway_fee ?? 0);
  const gatewayVat = Number(meta.gateway_vat ?? 0);
  return {
    provider: 'flutterwave',
    original_ref: paymentReference,
    payment_reference: paymentReference,
    gateway_total: gatewayTotal,
    fee_amount: feeAmount,
    fee_refunded: amount,
    gateway_fee: gatewayFee,
    gateway_vat: gatewayVat,
    gateway_fee_retained: gatewayFee + gatewayVat,
    gateway_fee_note: 'Gateway fee and VAT were paid to Flutterwave and are not refunded',
    reason,
    flutterwave_transaction_id: flutterwaveTxId,
    bucket: 'pending',
    settled: false,
    available_at: refundAvailableAt(paymentMethod),
    ...extra,
  };
}

// Payment method from a verified Flutterwave transaction, for the
// refund settlement clock (transfer = same day 22:00 WAT, card = next
// business day 22:00 WAT). Unknown types stay null and take the
// conservative next-day hold.
function paymentMethodOf(verified: any): string | null {
  const paymentType = String(verified?.payment_type ?? verified?.paymentMethod ?? '').toLowerCase();
  if (paymentType === 'card') return 'card';
  if (paymentType === 'banktransfer' || paymentType === 'account' || paymentType === 'account_transfer') return 'transfer';
  return null;
}

// M-17: never report refunded:true without a refund row. A 'failed'
// fee row may have been closed with no money moved (cancelled, dead
// payment) or with a real refund (fulfilment failed) - only a refund
// row proves which.
async function refundRowExists(paymentReference: string): Promise<boolean> {
  const { data } = await supabase.from('transactions')
    .select('id')
    .eq('type', 'refund')
    .eq('metadata->>payment_reference', paymentReference)
    .limit(1)
    .maybeSingle();
  return !!data;
}

// Refunds a PAID fee whose fulfilment is impossible (listing gone) or
// failed after the row was claimed. Moves the fee row pending/processing
// -> failed exactly once, credits pending_balance, records a refund row.
// Only the FEE is refunded - never the gateway fee or VAT, which Vendi
// already paid to Flutterwave. A partial payment refunds only what was
// actually paid, capped at the fee. The refund reference is a fresh
// random UUID - never derived from the payment reference, which would
// collide on a retry.
async function refundFee(row: any, meta: any, gatewayTotal: number, reason: string, flutterwaveTxId: string, paidAmount: number | null = null, paymentMethod: string | null = null) {
  const feeAmount = Number(meta.fee_amount ?? meta.fee ?? 0);
  if (!Number.isFinite(feeAmount) || feeAmount <= 0) {
    throw new Error('Refund fee amount is missing or invalid');
  }
  // paidAmount defaults to the fee; a partial payment (N-L3) refunds
  // only what was actually paid, capped at the fee.
  const amount = paidAmount != null ? Math.min(paidAmount, feeAmount) : feeAmount;
  if (amount <= 0) {
    throw new Error('Refund amount is not positive');
  }
  const { data: claimed } = await supabase
    .from('transactions')
    .update({ status: 'failed', metadata: { ...meta, flutterwave_transaction_id: flutterwaveTxId, failure_reason: reason } })
    .eq('id', row.id)
    .in('status', ['pending', 'processing'])
    .select('id');
  // Another run already decided this row. Throw (500, caller retries)
  // rather than answering refunded:false with success:true - the
  // webhook treats success:true as terminal, so a quiet
  // already:true here could strand the money if the other run's
  // refund fails. The retry then sees the failed row and its refund
  // row (or the late-payment path) instead.
  if (!claimed || claimed.length === 0) throw new Error('Refund already claimed by another run');
  // M-15: if the ledger insert fails after the credit, reverse the
  // credit before throwing - never leave an unaccounted wallet credit
  // with no ledger row.
  try {
    await adjustPendingBalance(row.wallet_id, amount);
  } catch (e: any) {
    throw new Error(`Refund credit failed: ${e?.message ?? 'unknown error'}`);
  }
  const { error: refundInsertError } = await supabase.from('transactions').insert({
    user_id: row.user_id,
    wallet_id: row.wallet_id,
    // N-L4: the fee-row refund carries the product (sponsorships) so the
    // refund is traceable to the listing it was paid for.
    product_id: row.product_id ?? meta.product_id ?? null,
    type: 'refund',
    status: 'successful',
    amount,
    title: `Refund: ${row.title}`,
    reference: `RFND-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`,
    metadata: refundRowMeta(meta, row.reference, gatewayTotal, feeAmount, amount, reason, flutterwaveTxId, paymentMethod, {
      amount_paid: paidAmount ?? gatewayTotal,
    }),
  });
  if (refundInsertError) {
    console.error('Refund ledger insert failed after wallet credit:', refundInsertError, 'for', row.reference);
    try { await adjustPendingBalance(row.wallet_id, -amount); } catch { /* best-effort reversal; the 500 below sends it to manual review */ }
    throw new Error(`Refund ledger failed: ${refundInsertError.message}`);
  }
  return { refunded: true };
}

// M-17: guarded late-payment refund for a fee row closed before the
// payment landed, for ANY close reason - not just user_cancelled.
// Same claim-first shape as the checkout reconcile: claim
// late_refund_paid exactly once, credit only if the claim touched a
// row, reverse the credit and release the claim if the ledger insert
// fails, 500 (throw) on any failure so the caller retries instead of
// being told the money was returned. `late` is the Flutterwave
// transaction already verified by the caller (tx_ref matched,
// currency NGN). Only the FEE is refunded - never the gateway fee or
// VAT - capped at what was actually paid, and credited to
// pending_balance, never balance.
async function refundLateFeePayment(row: any, meta: any, gatewayTotal: number, late: any, flutterwaveTxId: string) {
  const lateStatus = String(late?.status ?? '').toLowerCase();
  const lateAmount = Number(late?.amount ?? 0);
  if (lateStatus !== 'successful' || lateAmount <= 0) {
    return { refunded: false, late_payment: false };
  }
  const feeAmount = Number(meta.fee_amount ?? meta.fee ?? 0);
  if (!Number.isFinite(feeAmount) || feeAmount <= 0) {
    throw new Error('Late-payment refund fee amount is missing or invalid');
  }
  const amount = Math.min(lateAmount, feeAmount);
  const failureReason = String(meta.failure_reason ?? '');
  const reason = failureReason === 'user_cancelled' ? 'late_payment_after_cancel' : 'late_payment';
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
    if (await refundRowExists(row.reference)) {
      return { refunded: true, late_payment: true, already: true };
    }
    return { refunded: false, late_payment: true, refund_pending: true };
  }
  const releaseLateRefundClaim = async () => {
    const { late_refund_paid: _claimed, ...metaWithoutClaim } = meta;
    await supabase.from('transactions')
      .update({ metadata: metaWithoutClaim })
      .eq('id', row.id)
      .eq('status', 'failed');
  };
  try {
    await adjustPendingBalance(row.wallet_id, amount);
  } catch (e: any) {
    await releaseLateRefundClaim();
    throw new Error(`Late-payment refund credit failed: ${e?.message ?? 'unknown error'}`);
  }
  const { error: lateRefundInsertError } = await supabase.from('transactions').insert({
    wallet_id: row.wallet_id,
    user_id: row.user_id,
    product_id: row.product_id ?? meta.product_id ?? null,
    type: 'refund',
    status: 'successful',
    amount,
    title: `Refund: ${row.title}`,
    reference: `RFND-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`,
    metadata: refundRowMeta(meta, row.reference, gatewayTotal, feeAmount, amount, reason, flutterwaveTxId, paymentMethodOf(late), {
      closed_reason: failureReason || null,
      amount_paid: lateAmount,
    }),
  });
  if (lateRefundInsertError) {
    console.error('Late-payment refund ledger insert failed after wallet credit:', lateRefundInsertError, 'for', row.reference);
    try { await adjustPendingBalance(row.wallet_id, -amount); } catch { /* best-effort reversal; the 500 below sends it to manual review */ }
    await releaseLateRefundClaim();
    throw new Error(`Late-payment refund ledger failed: ${lateRefundInsertError.message}`);
  }
  return { refunded: true, late_payment: true };
}

Deno.serve(async (req) => {
  // N-L6: the GET deep-link landing page was dead code (no redirect_url
  // is ever passed) and claimed "Payment complete" unconditionally. GET
  // is not a reconcile - reject it.
  if (req.method === 'GET') {
    return new Response('Method not allowed', { headers: corsHeaders, status: 405 });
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

    // M-21: fail-closed per-user rate limit (60/hour) on the caller path.
    // Bank-transfer buyers poll this endpoint while they wait, so the
    // old 20/hour cap locked them out mid-payment. The internal webhook
    // path is exempt (the webhook itself is rate limited). A limiter
    // outage is a 503, never an open door.
    if (!isServiceRole && callerId) {
      let rlAllowed: boolean;
      try {
        const { data: rlData, error: rlError } = await supabase.rpc('check_rate_limit', {
          p_user_id: callerId,
          p_fn: 'flutterwave-fee-reconcile',
          p_limit: 60,
          p_window_minutes: 60,
        });
        if (rlError) throw rlError;
        rlAllowed = rlData === true;
      } catch (e) {
        console.error('[flutterwave-fee-reconcile] rate-limit check failed:', e);
        return json({ success: false, error: 'Reconcile is temporarily unavailable. Please try again shortly.' }, 503);
      }
      if (!rlAllowed) {
        return json({ success: false, error: 'Too many reconcile attempts. Please try again later.' }, 429);
      }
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
    const gatewayTotal = Number(meta.gateway_total ?? Math.abs(Number(row.amount)));

    // Already decided - return the stored outcome (safe to call twice).
    if (row.status === 'successful') {
      return json({ success: true, paid: true, kind, already: true });
    }
    if (row.status === 'failed') {
      // HIGH 2: a failed row is NOT terminal for a late payment. The row
      // may have been closed by the buyer (user_cancelled) or by a dead
      // Flutterwave status - and the payer may have paid AFTER the
      // close. The old code only checked for a late payment when the
      // reason was user_cancelled, and answered every other failed row
      // with a bare already:true - which the webhook treats as terminal
      // and stops retrying - so the money stranded with Flutterwave.
      //
      // The late-payment path below now runs for ANY close reason when
      // the caller supplies a Flutterwave transaction id (the webhook
      // always does). A refund already recorded is reported, never
      // credited twice. A failed row with no refund behind it is never
      // answered terminal: without a transaction id the payment is
      // looked up by tx_ref, and if no successful payment is found the
      // answer stays non-terminal so the webhook keeps retrying.
      // NOTE: this function answers success:true on almost every
      // return, and the webhook treats success:true as terminal - so a
      // NON-terminal answer here must carry success:false, or the
      // webhook stops retrying anyway.
      const failureReason = String(meta.failure_reason ?? '');
      const lateTxId = String(body?.flutterwaveTransactionId ?? body?.transactionId ?? '');
      // A refund already recorded is the stored outcome - report it,
      // never credit a second refund for the same payment.
      if (await refundRowExists(paymentReference)) {
        return json({ success: true, paid: false, kind, refunded: true, already: true });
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
          console.error('Late-payment verify failed for', row.reference, e);
          throw new Error(`Flutterwave verify failed: ${e?.message ?? 'unknown error'}`);
        }
        const lateStatus = String(late?.status ?? '').toLowerCase();
        const lateCurrency = String(late?.currency ?? 'NGN').toUpperCase();
        if (String(late?.tx_ref ?? '') !== row.reference || lateCurrency !== 'NGN') {
          throw new Error('Late payment reference or currency does not match this payment');
        }
        if (lateStatus === 'successful') {
          if (Number(late?.amount ?? 0) <= 0) {
            // Verified successful, but nothing was actually paid -
            // there is nothing to refund. Terminal.
            return json({ success: true, paid: false, kind, failed: true, late_payment: true, already: true });
          }
          const r = await refundLateFeePayment(row, meta, gatewayTotal, late, lateTxId);
          if (r.refunded) return json({ success: true, paid: false, kind, refunded: true, late_payment: true, already: !!r.already });
          // Claim lost to a concurrent run with no refund row yet:
          // non-terminal (success:false) so the webhook retries.
          return json({ success: false, paid: false, kind, late_payment: true, refund_pending: true });
        }
        if (DEAD_STATUSES.includes(lateStatus)) {
          // The late payment itself is dead - no money moved. Terminal.
          return json({ success: true, paid: false, kind, dead: true, late_payment: true, paymentStatus: lateStatus });
        }
        // Still pending (or another non-terminal state) - do not call
        // it done. Non-terminal (success:false), so the webhook retries
        // the event later.
        return json({ success: false, paid: false, kind, late_payment: true, paymentStatus: lateStatus });
      }
      if (failureReason === 'user_cancelled') {
        // An explicit cancel with no transaction id supplied: no money
        // moved as far as anyone knows. Terminal. (If a payment lands
        // later, the webhook supplies its transaction id and the late
        // path above refunds it.)
        return json({ success: true, paid: false, kind, cancelled: true, already: true });
      }
      // No transaction id, no refund row, and not an explicit cancel:
      // a late payment may still exist on this row. Look it up by tx_ref
      // before answering. A lookup failure throws (500, caller retries)
      // rather than reporting a stored outcome while a real payment may
      // exist.
      let byRef: any = null;
      try {
        byRef = await verifyByTxRef(paymentReference);
      } catch (e: any) {
        console.error('Late-payment tx_ref lookup failed for', row.reference, e);
        throw new Error(`Flutterwave lookup failed: ${e?.message ?? 'unknown error'}`);
      }
      if (byRef) {
        const refStatus = String(byRef?.status ?? '').toLowerCase();
        const refCurrency = String(byRef?.currency ?? 'NGN').toUpperCase();
        if (refStatus === 'successful' && refCurrency === 'NGN' && Number(byRef?.amount ?? 0) > 0) {
          const r = await refundLateFeePayment(row, meta, gatewayTotal, byRef, String(byRef.id));
          if (r.refunded) return json({ success: true, paid: false, kind, refunded: true, late_payment: true, already: !!r.already });
          return json({ success: false, paid: false, kind, late_payment: true, refund_pending: true });
        }
        if (DEAD_STATUSES.includes(refStatus)) {
          return json({ success: true, paid: false, kind, dead: true, late_payment: true, paymentStatus: refStatus });
        }
      }
      // No successful late payment found. Non-terminal - success:false
      // and no already:true - so the webhook keeps retrying instead of
      // treating a failed row with no refund as done.
      return json({ success: false, paid: false, kind, failed: true, late_payment_check: 'no_successful_payment_found' });
    }
    // H-16: a row stuck in 'processing' is a terminal trap - a crash
    // between the pending → processing claim and the final mark strands
    // a paid row forever, because this gate rejects it and no sweep
    // reaps it. Allow re-entry for a STALE processing row (not updated
    // in 10 minutes): the reaper below moves it back to 'pending'
    // (only if it is still 'processing' and still stale in the
    // database), and this run then claims it through the normal path. A
    // fresh processing row is still being worked by another run, so it
    // keeps the stored outcome.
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
          const { data: fresh } = await supabase.from('transactions').select('status').eq('id', row.id).single();
          if (fresh?.status === 'successful') {
            return json({ success: true, paid: true, kind, already: true });
          }
          if (fresh?.status === 'failed') {
            if (await refundRowExists(paymentReference)) return json({ success: true, paid: false, kind, refunded: true, already: true });
            // No refund row behind this failed row: success:true would
            // be terminal for the webhook. Stay non-terminal so the
            // retry reaches the failed-row late-payment path.
            return json({ success: false, paid: false, kind, failed: true });
          }
          return json({ success: false, error: 'Payment is being processed by another run' }, 409);
        }
        // Reaped - fall through as a pending row; the claim below takes it.
      } else {
        return json({ success: true, paid: false, kind, already: true });
      }
    } else if (row.status !== 'pending') {
      return json({ success: true, paid: false, kind, already: true });
    }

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
      // Verification itself failed (network, 5xx, bad key) - 500 so the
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
    // Payment method from the verified payment: the refund settlement
    // clock (transfer = same day 22:00 WAT, card = next business day
    // 22:00 WAT). Computed once and reused by the refund paths below.
    const paymentMethod = paymentMethodOf(verified);

    // Not paid (yet). A dead payment is closed without a refund - no money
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
    // N-L3: a partial payment used to leave the row pending forever with
    // no refund path. Close it as failed and refund what was actually
    // paid, capped at the fee - never the gateway fee or VAT.
    if (amountPaid < gatewayTotal) {
      if (amountPaid > 0) {
        const r = await refundFee(row, meta, gatewayTotal, 'partial_payment', flutterwaveTxId, amountPaid, paymentMethod);
        return json({ success: true, paid: false, kind, paymentStatus: 'partial', refunded: r.refunded, partial_amount: amountPaid });
      }
      return json({ success: true, paid: false, kind, paymentStatus: 'partial' });
    }
    // Overpayment: fulfilment is for the fee amount (gatewayTotal), never
    // for what was paid - the excess is capped out of the fee. Log it
    // loudly so it can be reconciled by hand.
    if (amountPaid > gatewayTotal) {
      console.error('Flutterwave fee overpayment for', paymentReference, ': paid', amountPaid, 'expected', gatewayTotal, 'excess', amountPaid - gatewayTotal);
    }

    // PAID - claim the row FIRST (pending → processing) before applying
    // the fee effect. If another run already claimed it, this touches 0
    // rows and we return that run's outcome instead of acting twice - so
    // a concurrent reconcile can never give 14 days for one sponsorship
    // payment or file two verifications.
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
      if (fresh?.status === 'failed') {
        if (await refundRowExists(paymentReference)) return json({ success: true, paid: false, kind, refunded: true, already: true });
        // No refund row behind this failed row: success:true would be
        // terminal for the webhook. Stay non-terminal so the retry
        // reaches the failed-row late-payment path.
        return json({ success: false, paid: false, kind, failed: true });
      }
      return json({ success: false, error: 'Payment is being processed by another run' }, 409);
    }

    // Fulfil exactly once. A failure here refunds the fee -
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
        // money kept.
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
          // This payment bought nothing - refund the fee (not the gateway
          // fee or VAT) instead of marking it successful and keeping
          // the money. (When the prior
          // row's fee_reference IS this payment, this is a retry finishing
          // an interrupted fulfilment, so it falls through and the fee row
          // is marked successful below.)
          const r = await refundFee(row, meta, gatewayTotal, 'already_fulfilled', flutterwaveTxId, null, paymentMethod);
          return json({ success: true, paid: false, kind, refunded: r.refunded, already_fulfilled: true });
        }
        // else: the application was already filed by THIS payment - fall
        // through and mark the fee row successful.
      } else {
        const productId = meta.product_id;
        const { data: product } = await supabase
          .from('products')
          .select('id, status, sponsored_until')
          .eq('id', productId)
          .maybeSingle();
        if (!product || (product.status !== 'ACTIVE' && product.status !== 'APPROVED')) {
          const r = await refundFee(row, meta, gatewayTotal, 'listing_unavailable', flutterwaveTxId, null, paymentMethod);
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
          const r = await refundFee(row, meta, gatewayTotal, 'listing_unavailable', flutterwaveTxId, null, paymentMethod);
          return json({ success: true, paid: true, kind, refunded: r.refunded });
        }
      }
    } catch (e: any) {
      // Fulfilment failed after the claim - refund the fee.
      const r = await refundFee(row, meta, gatewayTotal, 'fulfilment_failed', flutterwaveTxId, null, paymentMethod);
      return json({ success: true, paid: true, kind, refunded: r.refunded, error: e?.message || 'Fulfilment failed' });
    }

    // Mark the fee row successful - only if it is still processing (it is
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
      if (await refundRowExists(paymentReference)) return json({ success: true, paid: false, kind, refunded: true, already: true });
      // No refund row behind this failed row: success:true would be
      // terminal for the webhook. Stay non-terminal so the retry
      // reaches the failed-row late-payment path.
      return json({ success: false, paid: false, kind, failed: true });
    }
    return json({ success: true, paid: true, kind, paymentStatus: status });
  } catch (e: any) {
    return json({ success: false, error: e?.message || 'Fee reconcile failed' }, 500);
  }
});
