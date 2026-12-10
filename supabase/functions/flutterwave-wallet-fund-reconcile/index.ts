// supabase/functions/flutterwave-wallet-fund-reconcile/index.ts
//
// Settles a Flutterwave wallet-funding payment. THE single writer for
// wallet funding credits: it verifies the payment with Flutterwave,
// then credits the wallet exactly once. A payment can succeed while
// the credit fails - the money is never lost: the credit is retried
// through the same claim, and a payment that lands after its funding
// row was already closed is still credited (see the late-payment path).
//
// This is the user's own money they just paid in — but HOW they paid
// decides which bucket it lands in (security patch, finding 1):
// a BANK TRANSFER settles the same day, so it goes to `balance`
// (withdrawable) directly; a CARD payment can still be charged back,
// so it goes to `pending_balance` (bucket 'pending', settled false,
// available_at the next business day 22:00 WAT — the same settlement
// clock refunds use) and settle_wallet() moves it into balance once
// it matures. An unknown payment method is held like a card: fail
// closed, never instantly withdrawable. The credit row is stamped
// with the bucket, so settle_wallet() — which only moves bucket
// 'pending' rows — never touches a direct balance credit twice.
//
// POST { paymentReference, flutterwaveTransactionId?, cancelled? }.
// Auth: service role key (from the webhook) OR the user JWT (must own
// the row). Returns { paid, credited, funding_amount, ... } /
// { paid: false, cancelled | dead | not_started }.
// A credited answer now also carries `bucket` ('balance' | 'pending')
// and, for a held card credit, `available_at` (ISO), so the wallet
// page can tell the user when the money becomes withdrawable.
//
// The gate: the funding row's status moves pending -> 'processing' ->
// 'successful' / 'failed' exactly once, with conditional updates (only
// if still 'pending'). The row is CLAIMED (pending -> processing)
// BEFORE the wallet is credited - a concurrent reconcile can never
// credit twice for one payment, and a second run sees the new status
// and returns the stored outcome instead of acting. A crash between
// the credit and the final mark is recovered by the credit-row check:
// a credit ledger row already recorded for this payment reference
// proves the wallet was credited, so the retry only marks the funding
// row successful instead of crediting again. Finding 4: the credit
// itself is now ONE database transaction — credit_wallet_atomic()
// moves the balance AND inserts the ledger row together — and the
// partial unique index on payment_reference for wallet-funding credit
// rows stops a retry from inserting a second credit row for the same
// payment, so the crash/timeout gap the old two-step creditFunding
// (balance first, ledger second, best-effort reversal) left open is
// closed at the database, not in application code.
//
// Security: the verified tx_ref MUST equal our paymentReference -
// otherwise one PAID Flutterwave payment could fund many wallets. The
// verified status must be 'successful', the amount must cover the
// gateway total, and the currency must be NGN. The wallet is credited
// the funding amount ONLY - never the gateway fee or VAT, and never
// more than was actually paid. A PARTIAL payment credits only its
// proportional share (finding 3): amountPaid x fundingAmount /
// gatewayTotal, so paying exactly the funding amount no longer
// credits the full amount while Vendi absorbs the gateway fee.
//
// A failed row with no credit behind it is NEVER answered with a bare
// already:true: the webhook treats already:true (and success:true) as
// terminal and stops retrying, which would strand the money with
// Flutterwave. Non-terminal answers carry success:false, so the
// webhook keeps retrying.
//
// GET: no landing page here (N-L6 - the old deep-link rendering page
// was dead code: no redirect_url is ever passed, and the app
// reconciles on return). GET returns 405.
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
// Terminal states where the user will never complete this payment.
// 'pending' is NOT here - the user may still be paying, so a pending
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

// Payment method from a verified Flutterwave transaction, for the
// funding settlement bucket (finding 1). Same mapping as
// flutterwave-checkout-reconcile: 'card' stays a card, bank-transfer
// shapes ('banktransfer', 'account', 'account_transfer') are a
// transfer, anything else is unknown — and unknown is held like a
// card, never instantly withdrawable.
function paymentMethodOf(verified: any): string | null {
  const paymentType = String(verified?.payment_type ?? verified?.paymentMethod ?? '').toLowerCase();
  if (paymentType === 'card') return 'card';
  if (paymentType === 'banktransfer' || paymentType === 'account' || paymentType === 'account_transfer') return 'transfer';
  return null;
}

// When a card-funded wallet credit becomes withdrawable: the next
// business day at 22:00 WAT (weekends skipped) — the same clock
// refunds use in flutterwave-checkout-reconcile. WAT is UTC+1 with
// no daylight saving, so 22:00 WAT is 21:00 UTC. Returns an ISO
// string for the credit row's available_at.
function cardAvailableAt(): string {
  const WAT_MS = 60 * 60 * 1000;
  const nowWat = new Date(Date.now() + WAT_MS);
  const at22Wat = (d: Date) =>
    new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 21, 0, 0, 0)).toISOString();
  const isWeekendWat = (d: Date) => {
    const day = d.getUTCDay();
    return day === 0 || day === 6;
  };
  let day = new Date(nowWat.getTime() + 24 * 60 * 60 * 1000);
  while (isWeekendWat(day)) day = new Date(day.getTime() + 24 * 60 * 60 * 1000);
  return at22Wat(day);
}

// The bucket/available_at of the credit row already recorded for this
// payment, so an "already credited" answer still tells the wallet
// page where the money landed (a held card credit must not read as
// withdrawable). Null when no credit row exists.
async function existingCreditOutcome(paymentReference: string): Promise<{ bucket: string; available_at: string | null } | null> {
  const { data } = await supabase.from('transactions')
    .select('metadata')
    .eq('type', 'credit')
    .eq('metadata->>payment_reference', paymentReference)
    .limit(1)
    .maybeSingle();
  if (!data) return null;
  const m = (data as any)?.metadata ?? {};
  return { bucket: String(m.bucket ?? 'balance'), available_at: (m.available_at as string | null) ?? null };
}

// Never report credited:true without a credit row. A 'failed' funding
// row may have been closed with no money moved (cancelled, dead
// payment) or with a real credit (a late payment, a partial payment) -
// only a credit row proves which.
async function creditRowExists(paymentReference: string): Promise<boolean> {
  const { data } = await supabase.from('transactions')
    .select('id')
    .eq('type', 'credit')
    .eq('metadata->>payment_reference', paymentReference)
    .limit(1)
    .maybeSingle();
  return !!data;
}

// Credits the wallet and records the funding credit ledger row —
// in ONE database transaction, through credit_wallet_atomic()
// (finding 4: the balance move and the ledger insert can no longer
// be split by a crash or timeout, and the unique index on
// payment_reference for wallet-funding credit rows stops a retry
// from crediting the same payment twice).
//
// Finding 3 — the amount is PROPORTIONAL, not min(paid, funding):
// amountPaid x fundingAmount / gatewayTotal, capped at the funding
// amount. A full payment still credits the funding amount in full; a
// partial payment credits only its share of the funding, so paying
// exactly the funding amount (and skipping the gateway fee) no longer
// credits the full amount with Vendi absorbing the fee.
//
// Finding 1 — the bucket follows the payment method: a bank transfer
// credits `balance` directly (bucket 'balance', settled true, as
// before); a card — or an unknown method — credits
// `pending_balance` (bucket 'pending', settled false, available_at
// the next business day 22:00 WAT) and settle_wallet() moves it into
// balance once it matures. The credit reference is a fresh random
// UUID, never derived from the payment reference, which would
// collide on a retry.
// A 23505 from the atomic call means a credit row for this payment
// already exists (a concurrent run won the race): that is reported
// as already-credited, never as an error and never as a second
// credit. Any other failure throws (500, caller retries) — the
// atomic call rolls the balance move back with the failed insert, so
// there is nothing to reverse by hand.
async function creditFunding(
  row: any,
  meta: any,
  fundingAmount: number,
  gatewayTotal: number,
  flutterwaveTxId: string,
  amountPaid: number,
  reason: string,
  paymentMethod: string | null,
) {
  if (!Number.isFinite(gatewayTotal) || gatewayTotal <= 0) {
    throw new Error('Funding credit gateway total is not positive');
  }
  const amount = Math.min(fundingAmount, round2((amountPaid * fundingAmount) / gatewayTotal));
  if (amount <= 0) throw new Error('Funding credit amount is not positive');
  const held = paymentMethod !== 'transfer';
  const bucket = held ? 'pending' : 'balance';
  const availableAt = held ? cardAvailableAt() : null;
  const creditMetadata = {
    provider: 'flutterwave',
    kind: 'wallet_funding',
    payment_reference: row.reference,
    funding_amount: fundingAmount,
    gateway_total: gatewayTotal,
    gateway_fee: Number(meta.gateway_fee ?? 0),
    gateway_vat: Number(meta.gateway_vat ?? 0),
    amount_paid: amountPaid,
    reason,
    flutterwave_transaction_id: flutterwaveTxId,
    payment_method: paymentMethod,
    bucket,
    settled: !held,
    ...(availableAt ? { available_at: availableAt } : {}),
  };
  const { error: rpcError } = await supabase.rpc('credit_wallet_atomic', {
    p_wallet_id: row.wallet_id,
    p_user_id: row.user_id,
    p_amount: amount,
    p_reference: `CRD-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`,
    p_title: 'Wallet funding',
    p_metadata: creditMetadata,
    p_bucket: bucket,
  });
  if (rpcError) {
    if ((rpcError as any)?.code === '23505' && (await creditRowExists(row.reference))) {
      return { credited: true, credited_amount: amount, already: true, bucket, available_at: availableAt };
    }
    console.error('Funding credit failed for', row.reference, ':', rpcError);
    throw new Error(`Funding credit failed: ${rpcError.message ?? 'unknown error'}`);
  }
  return { credited: true, credited_amount: amount, bucket, available_at: availableAt };
}

// Guarded late-payment credit for a funding row closed before the
// payment landed, for ANY close reason - not just user_cancelled.
// Same claim-first shape as the fee/checkout late refunds: claim
// late_funding_credited exactly once, credit only if the claim
// touched a row, release the claim if the credit fails (the atomic
// credit rolls its own balance move back, so there is no reversal to
// do here), 500 (throw) on any failure so the caller retries instead
// of being told the money was credited. `late` is the
// Flutterwave transaction already verified by the caller (tx_ref
// matched, currency NGN). The credit follows the payment method like
// every other funding credit: a bank transfer goes to `balance`, a
// card (or unknown method) goes to `pending_balance` until its
// available_at (finding 1) — it is the user's own money, but a card
// payment can still be charged back, so it is not instantly
// withdrawable.
async function creditLateFundingPayment(row: any, meta: any, fundingAmount: number, gatewayTotal: number, late: any, flutterwaveTxId: string) {
  const lateStatus = String(late?.status ?? '').toLowerCase();
  const lateAmount = Number(late?.amount ?? 0);
  if (lateStatus !== 'successful' || lateAmount <= 0) {
    return { credited: false, late_payment: false };
  }
  const failureReason = String(meta.failure_reason ?? '');
  const reason = failureReason === 'user_cancelled' ? 'late_payment_after_cancel' : 'late_payment';
  const { data: claimedCredit } = await supabase
    .from('transactions')
    .update({ metadata: { ...meta, late_funding_credited: true } })
    .eq('id', row.id)
    .eq('status', 'failed')
    .is('metadata->>late_funding_credited', null)
    .select('id');
  if (!claimedCredit || claimedCredit.length === 0) {
    // Another run owns the credit. Only claim credited:true when its
    // credit row really exists; otherwise stay non-terminal so the
    // caller retries instead of dropping a payment that may still be
    // mid-credit.
    if (await creditRowExists(row.reference)) {
      const outcome = await existingCreditOutcome(row.reference);
      return { credited: true, late_payment: true, already: true, bucket: outcome?.bucket ?? 'balance', available_at: outcome?.available_at ?? null };
    }
    return { credited: false, late_payment: true, credit_pending: true };
  }
  const releaseLateFundingClaim = async () => {
    const { late_funding_credited: _claimed, ...metaWithoutClaim } = meta;
    await supabase.from('transactions')
      .update({ metadata: metaWithoutClaim })
      .eq('id', row.id)
      .eq('status', 'failed');
  };
  try {
    const r = await creditFunding(row, meta, fundingAmount, gatewayTotal, flutterwaveTxId, lateAmount, reason, paymentMethodOf(late));
    return { credited: true, late_payment: true, credited_amount: r.credited_amount, bucket: r.bucket, available_at: r.available_at };
  } catch (e: any) {
    // The atomic credit rolls its own balance move back on failure,
    // so there is nothing to reverse here — only release the claim so
    // a retry can still credit.
    await releaseLateFundingClaim();
    throw e;
  }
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
    // anything else must be the funder's own JWT.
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
    // Bank-transfer users poll this endpoint while they wait, so a
    // 20/hour cap would lock them out mid-payment. The internal webhook
    // path is exempt (the webhook itself is rate limited). A limiter
    // outage is a 503, never an open door.
    if (!isServiceRole && callerId) {
      let rlAllowed: boolean;
      try {
        const { data: rlData, error: rlError } = await supabase.rpc('check_rate_limit', {
          p_user_id: callerId,
          p_fn: 'flutterwave-wallet-fund-reconcile',
          p_limit: 60,
          p_window_minutes: 60,
        });
        if (rlError) throw rlError;
        rlAllowed = rlData === true;
      } catch (e) {
        console.error('[flutterwave-wallet-fund-reconcile] rate-limit check failed:', e);
        return json({ success: false, error: 'Reconcile is temporarily unavailable. Please try again shortly.' }, 503);
      }
      if (!rlAllowed) {
        return json({ success: false, error: 'Too many reconcile attempts. Please try again later.' }, 429);
      }
    }

    // The funding row is the gate. Only the funder who started it (or
    // the webhook, internally) may reconcile it. The provider filter
    // matters: a Monnify funding row with the same reference must never
    // be settled by this function.
    const { data: row, error: rowError } = await supabase
      .from('transactions')
      .select('*')
      .eq('reference', paymentReference)
      .eq('type', 'debit')
      .eq('metadata->>provider', 'flutterwave')
      .maybeSingle();
    if (rowError || !row) return json({ success: false, error: 'Wallet funding not found' }, 404);
    const meta = row.metadata ?? {};
    if (meta.kind !== 'wallet_funding') {
      return json({ success: false, error: 'Not a wallet funding payment' }, 400);
    }
    if (callerId && row.user_id !== callerId) return json({ success: false, error: 'Forbidden' }, 403);
    const fundingAmount = Number(meta.funding_amount ?? 0);
    const gatewayTotal = Number(meta.gateway_total ?? Math.abs(Number(row.amount)));
    if (!Number.isFinite(fundingAmount) || fundingAmount <= 0) {
      throw new Error('Funding amount is missing or invalid');
    }
    if (!Number.isFinite(gatewayTotal) || gatewayTotal <= 0) {
      throw new Error('Gateway total is missing or invalid');
    }

    // Already decided - return the stored outcome (safe to call twice).
    // The bucket comes from the credit row itself, so a held card
    // credit still reads as held on a repeat call.
    if (row.status === 'successful') {
      const outcome = await existingCreditOutcome(paymentReference);
      return json({ success: true, paid: true, credited: true, funding_amount: fundingAmount, already: true, bucket: outcome?.bucket ?? 'balance', available_at: outcome?.available_at ?? null });
    }
    if (row.status === 'failed') {
      // HIGH 2: a failed row is NOT terminal for a late payment. The row
      // may have been closed by the user (user_cancelled), by a dead
      // Flutterwave status, or by a partial payment - and the user may
      // have paid AFTER the close. A failed row with no credit behind
      // it is never answered with a bare already:true: the webhook
      // treats already:true as terminal and stops retrying, which would
      // strand the money with Flutterwave.
      //
      // The late-payment path below now runs for ANY close reason when
      // the caller supplies a Flutterwave transaction id (the webhook
      // always does). A credit already recorded is reported, never
      // credited twice. A non-terminal answer here must carry
      // success:false, or the webhook stops retrying anyway.
      const failureReason = String(meta.failure_reason ?? '');
      const lateTxId = String(body?.flutterwaveTransactionId ?? body?.transactionId ?? '');
      // A credit already recorded is the stored outcome - report it,
      // never credit a second time for the same payment.
      if (await creditRowExists(paymentReference)) {
        const outcome = await existingCreditOutcome(paymentReference);
        return json({ success: true, paid: false, credited: true, funding_amount: fundingAmount, already: true, bucket: outcome?.bucket ?? 'balance', available_at: outcome?.available_at ?? null });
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
            // there is nothing to credit. Terminal.
            return json({ success: true, paid: false, credited: false, funding_amount: fundingAmount, failed: true, late_payment: true, already: true });
          }
          const r = await creditLateFundingPayment(row, meta, fundingAmount, gatewayTotal, late, lateTxId);
          if (r.credited) return json({ success: true, paid: false, credited: true, funding_amount: r.credited_amount ?? fundingAmount, late_payment: true, already: !!r.already, bucket: (r as any).bucket, available_at: (r as any).available_at ?? null });
          // Claim lost to a concurrent run with no credit row yet:
          // non-terminal (success:false) so the webhook retries.
          return json({ success: false, paid: false, credited: false, late_payment: true, credit_pending: true });
        }
        if (DEAD_STATUSES.includes(lateStatus)) {
          // The late payment itself is dead - no money moved. Terminal.
          return json({ success: true, paid: false, credited: false, dead: true, late_payment: true, paymentStatus: lateStatus });
        }
        // Still pending (or another non-terminal state) - do not call
        // it done. Non-terminal (success:false), so the webhook retries
        // the event later.
        return json({ success: false, paid: false, credited: false, late_payment: true, paymentStatus: lateStatus });
      }
      if (failureReason === 'user_cancelled') {
        // An explicit cancel with no transaction id supplied: no money
        // moved as far as anyone knows. Terminal. (If a payment lands
        // later, the webhook supplies its transaction id and the late
        // path above credits it.)
        return json({ success: true, paid: false, credited: false, cancelled: true, already: true });
      }
      // No transaction id, no credit row, and not an explicit cancel:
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
          const r = await creditLateFundingPayment(row, meta, fundingAmount, gatewayTotal, byRef, String(byRef.id));
          if (r.credited) return json({ success: true, paid: false, credited: true, funding_amount: r.credited_amount ?? fundingAmount, late_payment: true, already: !!r.already, bucket: (r as any).bucket, available_at: (r as any).available_at ?? null });
          return json({ success: false, paid: false, credited: false, late_payment: true, credit_pending: true });
        }
        if (DEAD_STATUSES.includes(refStatus)) {
          return json({ success: true, paid: false, credited: false, dead: true, late_payment: true, paymentStatus: refStatus });
        }
      }
      // No successful late payment found. Non-terminal - success:false
      // and no already:true - so the webhook keeps retrying instead of
      // treating a failed row with no credit as done.
      return json({ success: false, paid: false, credited: false, failed: true, late_payment_check: 'no_successful_payment_found' });
    }
    // H-16: a row stuck in 'processing' is a terminal trap - a crash
    // between the pending -> processing claim and the final mark strands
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
            const outcome = await existingCreditOutcome(paymentReference);
            return json({ success: true, paid: true, credited: true, funding_amount: fundingAmount, already: true, bucket: outcome?.bucket ?? 'balance', available_at: outcome?.available_at ?? null });
          }
          if (fresh?.status === 'failed') {
            if (await creditRowExists(paymentReference)) {
              const outcome = await existingCreditOutcome(paymentReference);
              return json({ success: true, paid: false, credited: true, funding_amount: fundingAmount, already: true, bucket: outcome?.bucket ?? 'balance', available_at: outcome?.available_at ?? null });
            }
            // No credit row behind this failed row: success:true would
            // be terminal for the webhook. Stay non-terminal so the
            // retry reaches the failed-row late-payment path.
            return json({ success: false, paid: false, credited: false, failed: true });
          }
          return json({ success: false, error: 'Payment is being processed by another run' }, 409);
        }
        // Reaped - fall through as a pending row; the claim below takes it.
      } else {
        return json({ success: true, paid: false, credited: false, already: true });
      }
    } else if (row.status !== 'pending') {
      return json({ success: true, paid: false, credited: false, already: true });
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
      // paid yet", which is decided below, not here.
      console.error('Flutterwave wallet funding verify failed for', paymentReference, e);
      return json({ success: false, paid: false, credited: false, error: e?.message || 'Flutterwave lookup failed' }, 500);
    }

    if (!verified) {
      if (body?.cancelled === true) {
        await supabase
          .from('transactions')
          .update({ status: 'failed', metadata: { ...meta, failure_reason: 'user_cancelled' } })
          .eq('id', row.id)
          .eq('status', 'pending');
        return json({ success: true, paid: false, credited: false, cancelled: true });
      }
      return json({ success: true, paid: false, credited: false, not_started: true, error: 'Flutterwave has no record of this payment yet' });
    }

    // The verified tx_ref MUST match our paymentReference. Without this,
    // one PAID Flutterwave payment could fund many wallets.
    const verifiedTxRef = String(verified.tx_ref ?? '');
    if (verifiedTxRef !== paymentReference) {
      throw new Error('Transaction reference does not match this payment');
    }
    const status = String(verified.status ?? 'pending').toLowerCase();
    const amountPaid = Number(verified.amount ?? 0);
    const currency = String(verified.currency ?? 'NGN').toUpperCase();
    if (currency !== 'NGN') throw new Error(`Unexpected currency: ${currency}`);

    // Not paid (yet). A dead payment is closed without a credit - no money
    // moved, so there is nothing to return. Pending stays pending.
    if (status !== 'successful') {
      if (DEAD_STATUSES.includes(status)) {
        await supabase
          .from('transactions')
          .update({ status: 'failed', metadata: { ...meta, flutterwave_transaction_id: flutterwaveTxId, failure_reason: status } })
          .eq('id', row.id)
          .eq('status', 'pending');
        return json({ success: true, paid: false, credited: false, dead: true, paymentStatus: status });
      }
      if (body?.cancelled === true) {
        await supabase
          .from('transactions')
          .update({ status: 'failed', metadata: { ...meta, flutterwave_transaction_id: flutterwaveTxId, failure_reason: 'user_cancelled' } })
          .eq('id', row.id)
          .eq('status', 'pending');
        return json({ success: true, paid: false, credited: false, cancelled: true, paymentStatus: status });
      }
      return json({ success: true, paid: false, credited: false, paymentStatus: status });
    }
    // N-L3: a partial payment used to leave the row pending forever with
    // no path for the money. Close it as failed and credit its
    // PROPORTIONAL share (finding 3: paid x funding / gateway total,
    // capped at the funding amount) — the user paid real money, so it
    // belongs in their wallet, never stranded with Flutterwave. The
    // bucket still follows the payment method (finding 1): a card
    // partial credit is held in pending_balance until its
    // available_at, a bank-transfer one is withdrawable at once.
    // Nothing was paid when amountPaid is 0 - then there is nothing
    // to credit.
    if (amountPaid < gatewayTotal) {
      if (amountPaid > 0) {
        const { data: claimedPartial } = await supabase
          .from('transactions')
          .update({ status: 'failed', metadata: { ...meta, flutterwave_transaction_id: flutterwaveTxId, failure_reason: 'partial_payment' } })
          .eq('id', row.id)
          .eq('status', 'pending')
          .select('id');
        if (!claimedPartial || claimedPartial.length === 0) {
          // Another run decided this row while we verified - report its
          // outcome instead of crediting twice.
          if (await creditRowExists(paymentReference)) {
            const outcome = await existingCreditOutcome(paymentReference);
            return json({ success: true, paid: false, credited: true, funding_amount: fundingAmount, already: true, bucket: outcome?.bucket ?? 'balance', available_at: outcome?.available_at ?? null });
          }
          return json({ success: false, paid: false, credited: false, failed: true });
        }
        const r = await creditFunding(row, meta, fundingAmount, gatewayTotal, flutterwaveTxId, amountPaid, 'partial_payment', paymentMethodOf(verified));
        return json({ success: true, paid: false, credited: true, funding_amount: r.credited_amount, paymentStatus: 'partial', partial_amount: amountPaid, bucket: r.bucket, available_at: r.available_at });
      }
      return json({ success: true, paid: false, credited: false, paymentStatus: 'partial' });
    }
    // Overpayment: the wallet is credited the funding amount ONLY,
    // never what was paid - the excess is capped out of the funding.
    // Log it loudly so it can be reconciled by hand.
    if (amountPaid > gatewayTotal) {
      console.error('Flutterwave wallet funding overpayment for', paymentReference, ': paid', amountPaid, 'expected', gatewayTotal, 'excess', amountPaid - gatewayTotal);
    }

    // PAID - claim the row FIRST (pending -> processing) before crediting
    // the wallet. If another run already claimed it, this touches 0
    // rows and we return that run's outcome instead of acting twice - so
    // a concurrent reconcile can never credit one payment twice.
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
        const outcome = await existingCreditOutcome(paymentReference);
        return json({ success: true, paid: true, credited: true, funding_amount: fundingAmount, already: true, bucket: outcome?.bucket ?? 'balance', available_at: outcome?.available_at ?? null });
      }
      if (fresh?.status === 'failed') {
        if (await creditRowExists(paymentReference)) {
          const outcome = await existingCreditOutcome(paymentReference);
          return json({ success: true, paid: false, credited: true, funding_amount: fundingAmount, already: true, bucket: outcome?.bucket ?? 'balance', available_at: outcome?.available_at ?? null });
        }
        // No credit row behind this failed row: success:true would be
        // terminal for the webhook. Stay non-terminal so the retry
        // reaches the failed-row late-payment path.
        return json({ success: false, paid: false, credited: false, failed: true });
      }
      return json({ success: false, error: 'Payment is being processed by another run' }, 409);
    }

    // Credit exactly once. A credit row already recorded for this
    // payment (a previous run credited and then crashed before marking
    // the funding row successful) means the wallet is already funded -
    // skip the credit and only mark the row successful below. A
    // failure in creditFunding throws (500, caller retries); the
    // atomic call rolls its own balance move back, so there is
    // nothing to reverse by hand.
    let creditOutcome: { bucket: string; available_at: string | null } | null = null;
    try {
      if (!(await creditRowExists(paymentReference))) {
        const r = await creditFunding(row, meta, fundingAmount, gatewayTotal, flutterwaveTxId, amountPaid, 'wallet_funding', paymentMethodOf(verified));
        creditOutcome = { bucket: r.bucket, available_at: r.available_at };
      } else {
        // A previous run already credited, then crashed before marking
        // the row successful: read the bucket that credit used, so
        // this answer still tells the wallet page where the money
        // landed (a held card credit must not read as withdrawable).
        creditOutcome = await existingCreditOutcome(paymentReference)
          ?? { bucket: 'balance', available_at: null };
      }
    } catch (e: any) {
      // The funding row stays 'processing' (stale after 10 minutes, so
      // the reaper above lets a retry in). Throw, so the caller
      // retries instead of being told the wallet was funded.
      throw new Error(e?.message || 'Wallet funding credit failed');
    }

    // Mark the funding row successful - only if it is still processing
    // (it is ours: we claimed it above). If this touches 0 rows, another
    // run already decided it; return that run's outcome.
    const { data: claimed } = await supabase
      .from('transactions')
      .update({
        status: 'successful',
        metadata: {
          ...meta,
          flutterwave_transaction_id: flutterwaveTxId,
          funded: true,
          funded_amount: fundingAmount,
        },
      })
      .eq('id', row.id)
      .eq('status', 'processing')
      .select('id');
    if (!claimed || claimed.length === 0) {
      const { data: fresh } = await supabase.from('transactions').select('status').eq('id', row.id).single();
      if (fresh?.status === 'successful') {
        const outcome = await existingCreditOutcome(paymentReference);
        return json({ success: true, paid: true, credited: true, funding_amount: fundingAmount, already: true, bucket: outcome?.bucket ?? 'balance', available_at: outcome?.available_at ?? null });
      }
      if (await creditRowExists(paymentReference)) {
        const outcome = await existingCreditOutcome(paymentReference);
        return json({ success: true, paid: false, credited: true, funding_amount: fundingAmount, already: true, bucket: outcome?.bucket ?? 'balance', available_at: outcome?.available_at ?? null });
      }
      // No credit row behind this failed row: success:true would be
      // terminal for the webhook. Stay non-terminal so the retry
      // reaches the failed-row late-payment path.
      return json({ success: false, paid: false, credited: false, failed: true });
    }
    return json({ success: true, paid: true, credited: true, funding_amount: fundingAmount, paymentStatus: status, bucket: creditOutcome?.bucket ?? 'balance', available_at: creditOutcome?.available_at ?? null });
  } catch (e: any) {
    return json({ success: false, error: e?.message || 'Wallet funding reconcile failed' }, 500);
  }
});
