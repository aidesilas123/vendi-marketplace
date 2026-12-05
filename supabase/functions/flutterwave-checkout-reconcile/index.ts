// supabase/functions/flutterwave-checkout-reconcile/index.ts
//
// THE single writer for Flutterwave checkout escrows. Both the webhook and
// the app call this function — nobody else creates an escrow from a
// Flutterwave payment, so the money can only go one way.
//
// POST { paymentReference, flutterwaveTransactionId? }:
//   1. Load the PENDING checkout row (type 'debit', reference = our
//      paymentReference, the Flutterwave tx_ref). If it is already
//      'successful' or 'failed', return the stored outcome — calling
//      reconcile twice is safe.
//   2. Verify the payment DIRECTLY with Flutterwave
//      (GET /v3/transactions/{id}/verify). The webhook event alone is never
//      trusted — Flutterwave's own docs say to confirm the status with them
//      before updating your records. When the server has no transaction id
//      (the Inline modal started the payment in the browser), it looks the
//      transaction up by our tx_ref instead
//      (GET /v3/transactions?tx_ref=...).
//   3. If successful: claim the checkout row FIRST (pending → processing),
//      then create the escrow — an 'escrow_hold' row identical in shape to
//      process-escrow's, plus mark the product SOLD. If the item was just
//      sold to someone else, go to (4) instead.
//   4. If the escrow cannot be created: mark the checkout 'failed' and
//      return the FULL amount the buyer paid (total + gateway fee + VAT) to
//      their Vendi wallet, with a 'refund' row. The buyer gets the item OR
//      the money back, never both, and never neither.
//
// The gate: the checkout row's status moves pending → 'processing' →
// 'successful' / 'failed' exactly once, with conditional updates (only if
// still 'pending'). A second run — webhook retry, app retry, or both at
// once — sees the new status and returns the stored outcome instead of
// acting. Claiming the row BEFORE the product and escrow means a concurrent
// run can never leave an orphan escrow behind a refund.
//
// Security: when verifying by transaction id, the returned tx_ref MUST
// match our paymentReference — otherwise one PAID payment could fund many
// checkout rows. The verified amount must cover the gateway total.
//
// GET: no landing page here (N-L6 — the old deep-link rendering page was
// dead code: no redirect_url is ever passed, and the app reconciles on
// return). GET returns 405.
//
// Auth: EITHER the user's JWT (the app — the caller must own the checkout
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
  // M-20: never trust list order — a failed/pending first entry could close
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

/** Optimistic-lock balance change (same helper as the monnify-webhook). */
async function adjustBalance(supabase: any, walletId: string, delta: number) {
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

// Terminal states where the buyer will never complete this payment.
// 'pending' is NOT here — the buyer may still be paying, so a pending
// payment stays pending. Flutterwave statuses: successful, failed,
// cancelled, pending.
const DEAD_STATUSES = ['failed', 'cancelled'];

// M-17: never report refunded:true without a refund row. A 'failed'
// checkout row may have been closed with no money moved (cancelled,
// dead payment) or with a real refund (item sold / escrow failed) —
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
  // is not a reconcile — reject it.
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

    // M-21: fail-closed per-user rate limit (20/hour) on the caller path.
    // The internal webhook path is exempt (the webhook itself is rate
    // limited). A limiter outage is a 503, never an open door — each call
    // can trigger a Flutterwave verify call and move money.
    if (!isInternal && callerUserId) {
      let rlAllowed: boolean;
      try {
        const { data: rlData, error: rlError } = await supabase.rpc('check_rate_limit', {
          p_user_id: callerUserId,
          p_fn: 'flutterwave-checkout-reconcile',
          p_limit: 20,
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

    // Already decided — return the stored outcome (safe to call twice).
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
      // A row closed because the buyer cancelled is not a refund — no money
      // moved, so the app must not say "your payment was returned".
      // EXCEPT: if the caller now supplies a Flutterwave transaction id,
      // the buyer may have paid AFTER closing the checkout. Verify it —
      // a successful late payment is refunded in full below instead of
      // being silently dropped.
      const lateTxId = body.flutterwaveTransactionId ?? body.transactionId ?? null;
      if (meta.failure_reason === 'user_cancelled' && lateTxId) {
        // CR-1: verification failures are NOT swallowed — a failed verify
        // means the payment state is unknown, so 500 (the caller retries)
        // instead of silently reporting the stored outcome while a real
        // payment may exist.
        let late: any;
        try {
          late = await verifyByTransactionId(lateTxId);
        } catch (e: any) {
          console.error('Late-payment verify failed for', paymentReference, e);
          throw new Error(`Flutterwave verify failed: ${e?.message ?? 'unknown error'}`);
        }
        const lateStatus = String(late?.status ?? '').toLowerCase();
        const lateAmount = Number(late?.amount ?? 0);
        const lateCurrency = String(late?.currency ?? 'NGN').toUpperCase();
        if (
          lateStatus === 'successful' &&
          String(late?.tx_ref ?? '') === paymentReference &&
          lateAmount >= gatewayTotal &&
          lateCurrency === 'NGN'
        ) {
          // CR-1: claim the refund FIRST, exactly once — a conditional
          // update that only touches the row while late_refund_paid is
          // unset. A repeat call (or a concurrent one) touches 0 rows
          // and returns the stored outcome instead of crediting again:
          // one real payment can never mint two refunds.
          const { data: claimedRefund } = await supabase
            .from('transactions')
            .update({ metadata: { ...meta, late_refund_paid: true } })
            .eq('id', row.id)
            .eq('status', 'failed')
            .is('metadata->>late_refund_paid', null)
            .select('id');
          if (!claimedRefund || claimedRefund.length === 0) {
            return ok({ refunded: true, late_payment: true, already: true });
          }
          // We own the refund. Credit, then record the ledger row. If
          // either step fails, reverse what was done and release the
          // claim, so a retry can still pay the buyer — never report
          // refunded:true for money with no ledger row.
          const releaseLateRefundClaim = async () => {
            const { late_refund_paid: _claimed, ...metaWithoutClaim } = meta;
            await supabase.from('transactions')
              .update({ metadata: metaWithoutClaim })
              .eq('id', row.id)
              .eq('status', 'failed');
          };
          try {
            await adjustBalance(supabase, row.wallet_id, gatewayTotal);
          } catch (e: any) {
            await releaseLateRefundClaim();
            throw new Error(`Late-payment refund credit failed: ${e?.message ?? 'unknown error'}`);
          }
          const { error: lateRefundInsertError } = await supabase.from('transactions').insert({
            wallet_id: row.wallet_id,
            user_id: row.user_id,
            product_id: row.product_id,
            seller_id: row.seller_id,
            amount: gatewayTotal,
            type: 'refund',
            status: 'successful',
            title: `Refund: Flutterwave payment ${row.reference}`,
            reference: `RFND-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`,
            metadata: {
              provider: 'flutterwave',
              payment_reference: row.reference,
              gateway_total: gatewayTotal,
              reason: 'late_payment_after_cancel',
              flutterwave_transaction_id: lateTxId,
            },
          });
          if (lateRefundInsertError) {
            console.error('Late-payment refund ledger insert failed after wallet credit:', lateRefundInsertError, 'for', row.reference);
            try { await adjustBalance(supabase, row.wallet_id, -gatewayTotal); } catch { /* best-effort reversal; the 500 below sends it to manual review */ }
            await releaseLateRefundClaim();
            throw new Error(`Late-payment refund ledger failed: ${lateRefundInsertError.message}`);
          }
          return ok({ refunded: true, late_payment: true });
        }
      }
      if (meta.failure_reason === 'user_cancelled') {
        return ok({ paid: false, cancelled: true, already: true });
      }
      // M-17: never claim a refund that never happened. A failed row
      // with no refund row behind it closed with no money moved.
      if (await refundRowExists(supabase, paymentReference)) {
        return ok({ refunded: true, already: true });
      }
      return ok({ paid: false, failed: true, already: true });
    }
    // H-16 / CR-4: a row stuck in 'processing' is a terminal trap — a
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
          // Another run reaped it first (or it finished) — report its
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
            return ok({ paid: false, failed: true, already: true });
          }
          return ok({ error: 'Payment is being processed by another run' }, 409);
        }
        // Reaped — fall through as a pending row; the claim below takes it.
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
    // often has no Flutterwave transaction id yet — the initialize function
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

    // Not paid (yet). A dead payment is closed without a refund — no money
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
      // stops showing as a pending payment — no money moved, so there is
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
    // N-L3: a partial payment used to leave the row pending forever with
    // no refund path. Close it as failed and refund what was actually
    // paid (amountPaid, not the full gateway total). Nothing was paid
    // when amountPaid is 0 — then there is nothing to refund.
    if (amountPaid < gatewayTotal) {
      if (amountPaid > 0) {
        return await refundBuyer(supabase, row, meta, gatewayTotal, 'partial_payment', flutterwaveTxId, amountPaid);
      }
      return ok({ paid: false, paymentStatus: 'partial' });
    }
    // Overpayment: the escrow below is built from the initialize-time
    // snapshot (gatewayTotal), never from what was paid — the excess is
    // capped out of the escrow. Log it loudly so it can be reconciled
    // by hand; the buyer overpaid Flutterwave, the extra is not Vendi's.
    if (amountPaid > gatewayTotal) {
      console.error('Flutterwave overpayment for', paymentReference, ': paid', amountPaid, 'expected', gatewayTotal, 'excess', round2(amountPaid - gatewayTotal));
    }

    // 3. Paid. Claim the checkout row FIRST (pending → processing) before
    // touching the product or the escrow. If another run already claimed
    // it, this touches 0 rows and we return that run's outcome instead of
    // acting twice — so a concurrent run can never leave an orphan escrow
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
        return ok({ paid: false, failed: true, already: true });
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
      // Item is gone — full refund (total + gateway fee + VAT) to the wallet.
      return await refundBuyer(supabase, row, meta, gatewayTotal, 'item_sold', flutterwaveTxId);
    }

    // CR-4: the escrow is created through create_provider_escrow_hold —
    // ONE database transaction that claims the product SOLD, inserts the
    // escrow_hold row, and marks this checkout row successful. The old
    // code did those three steps in separate PostgREST calls, so a
    // crash between them stranded a paid order with no recovery. The
    // wallet RPC (create_escrow_hold) cannot be used here: it debits the
    // wallet and hardcodes payment_method 'wallet', but this buyer paid
    // Flutterwave, not the wallet — there is nothing to debit. A failure
    // inside the RPC rolls everything back, so there is no product to
    // restore and no partial escrow to clean up: refund the buyer.
    // M-19: stamp payment_method from the verified payment type — the
    // release sweep reads it to pick the settlement time (transfer =
    // same day 22:00, card = T+1); without it every FLW payout fell
    // through to the card schedule.
    const paymentType = String(verified.payment_type ?? verified.paymentMethod ?? '').toLowerCase();
    const paymentMethod = paymentType === 'card'
      ? 'card'
      : (paymentType === 'banktransfer' || paymentType === 'account' || paymentType === 'account_transfer' ? 'transfer' : null);
    // Random ref, not Date-based — two reconciles in the same millisecond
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
      return await refundBuyer(supabase, row, meta, gatewayTotal, reason, flutterwaveTxId);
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

/** Marks the checkout 'failed' (exactly once, from 'processing') and returns
 *  the full amount the buyer paid — total + gateway fee + VAT — to their
 *  Vendi wallet, with a refund row. The buyer gets the item OR the money
 *  back, never both. */
async function refundBuyer(supabase: any, row: any, meta: any, gatewayTotal: number, reason: string, flutterwaveTxId: string, refundAmount: number | null = null) {
  // refundAmount defaults to the full gateway total; a partial payment
  // (N-L3) refunds only what was actually paid.
  const amount = refundAmount ?? gatewayTotal;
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
    return ok({ paid: false, failed: true, already: true });
  }

  // M-15: if the ledger insert fails after the credit, reverse the
  // credit before throwing — never leave an unaccounted wallet credit
  // with no ledger row (a retry used to return already:true and never
  // repair it).
  try {
    await adjustBalance(supabase, row.wallet_id, amount);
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
    metadata: {
      provider: 'flutterwave',
      payment_reference: row.reference,
      gateway_total: gatewayTotal,
      reason,
      flutterwave_transaction_id: flutterwaveTxId,
    },
  });
  if (refundInsertError) {
    console.error('Refund ledger insert failed after wallet credit:', refundInsertError, 'for', row.reference);
    try { await adjustBalance(supabase, row.wallet_id, -amount); } catch { /* best-effort reversal; the 500 below sends it to manual review */ }
    throw new Error(`Refund ledger failed: ${refundInsertError.message}`);
  }
  console.log('Refunded', amount, 'to wallet for', row.reference);
  return ok({ refunded: true });
}
