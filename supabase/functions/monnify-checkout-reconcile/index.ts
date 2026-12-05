// supabase/functions/monnify-checkout-reconcile/index.ts
//
// THE single writer for Monnify checkout escrows. Both the webhook and the
// app call this function — nobody else creates an escrow from a Monnify
// payment, so the money can only go one way.
//
// POST { paymentReference, monnifyTransactionReference? }:
//   1. Load the PENDING checkout row (type 'debit', reference = our
//      paymentReference). If it is already 'successful' or 'failed', return
//      the stored outcome — calling reconcile twice is safe.
//   2. Verify the payment DIRECTLY with Monnify
//      (GET /api/v2/transactions/{transactionReference}). The webhook event
//      alone is never trusted — Monnify's own docs say to confirm the status
//      with them before updating your records. When the server has no
//      transaction reference (the SDK started the payment in the browser),
//      it looks the transaction up by our paymentReference instead
//      (GET /api/v2/merchant/transactions/query?paymentReference=...).
//   3. If PAID (or OVERPAID): claim the checkout row FIRST
//      (pending → processing), then create the escrow — an 'escrow_hold'
//      row identical in shape to process-escrow's, plus mark the product
//      SOLD. If the item was just sold to someone else, go to (4) instead.
//   4. If the escrow cannot be created: mark the checkout 'failed' and
//      return the FULL amount the buyer paid (total + gateway fee) to their
//      Vendi wallet, with a 'refund' row. The buyer gets the item OR the
//      money back, never both, and never neither.
//
// The gate: the checkout row's status moves pending → 'processing' →
// 'successful' / 'failed' exactly once, with conditional updates (only if
// still 'pending'). Claiming the row BEFORE the product and escrow means a
// concurrent run can never leave an orphan escrow behind a refund. A
// second run — webhook retry, app retry, or both at once — sees the new
// status and returns the stored outcome instead of acting. A row stuck in
// 'processing' (a crash between the claim and the final mark) is reaped
// back to 'pending' after 10 minutes without an update, so it can be
// retried instead of stranding.
//
// Security: when verifying by transaction reference, the returned
// paymentReference MUST match our paymentReference — otherwise one PAID
// Monnify payment could fund many checkout rows. The verified amount must
// cover the gateway total.
//
// Notifications: the buyer ("Payment secured in escrow") and seller
// ("Your ... has been sold!") notifications are sent HERE, once, by the
// run that claims the escrow (see notifyEscrowParties) — never from the
// app. The app used to notify on every reconcile, but reconcile returns
// success for an ALREADY-paid checkout too, so a re-run (payment-return
// deep link, back navigation) re-sent both notifications. The claim
// update below is the single-writer point, so notifying right after it
// is exactly-once; re-runs return already:true and notify nobody. The
// checkout row's metadata.notified records whether the server push
// landed, so the app can cover a failed server push (see the buy page).
//
// GET: no landing page here (N-L6 — the old deep-link rendering page was
// dead code, and the app reconciles on return). GET returns 405.
//
// Auth: EITHER the user's JWT (the app — the caller must own the checkout
// row) OR the Supabase service role key (the monnify-webhook, server to
// server). Env: MONNIFY_API_KEY, MONNIFY_SECRET_KEY, MONNIFY_CONTRACT_CODE,
// MONNIFY_BASE_URL (full API base; falls back to MONNIFY_MODE 'test'|'live').

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

// SEC-09: MONNIFY_BASE_URL wins when set (same as the webhook and
// process-withdrawal); MONNIFY_MODE is only the fallback, so a go-live
// that sets the base URL cannot leave this function on sandbox.
const MONNIFY_BASE =
  Deno.env.get('MONNIFY_BASE_URL') ??
  (Deno.env.get('MONNIFY_MODE') === 'live' ? 'https://api.monnify.com' : 'https://sandbox.monnify.com');

const round2 = (n: number) => Math.round(n * 100) / 100;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function monnifyAccessToken(): Promise<string> {
  const apiKey = Deno.env.get('MONNIFY_API_KEY')!;
  const secretKey = Deno.env.get('MONNIFY_SECRET_KEY')!;
  if (!apiKey || !secretKey) throw new Error('Monnify API keys are not configured');
  const credentials = btoa(`${apiKey}:${secretKey}`);
  const res = await fetch(`${MONNIFY_BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Authorization': `Basic ${credentials}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  const data = await res.json().catch(() => ({}));
  const token = data?.responseBody?.accessToken;
  if (!res.ok || !data?.requestSuccessful || !token) {
    throw new Error(`Monnify login failed: ${data?.responseMessage ?? res.status}`);
  }
  return token as string;
}

// Asks Monnify directly for the payment's status. Returns the raw
// responseBody: paymentStatus, amountPaid, settlementAmount, ...
async function verifyWithMonnify(transactionReference: string) {
  const token = await monnifyAccessToken();
  const res = await fetch(
    `${MONNIFY_BASE}/api/v2/transactions/${encodeURIComponent(transactionReference)}`,
    { method: 'GET', headers: { 'Authorization': `Bearer ${token}` } },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.requestSuccessful || !data?.responseBody) {
    throw new Error(`Monnify status check failed: ${data?.responseMessage ?? res.status}`);
  }
  return data.responseBody;
}

// Looks a transaction up by OUR paymentReference (the one the SDK was
// given). The SDK starts the payment in the browser, so the server often
// has no Monnify transaction reference yet — the initialize function never
// called Monnify, and the app only learns the reference from onComplete.
// Returns the responseBody (paymentStatus, amountPaid,
// transactionReference, ...) or null when Monnify has no record of this
// reference. Throws on a lookup failure, so the caller never closes a row
// it could not verify.
async function verifyByPaymentReference(paymentReference: string) {
  const token = await monnifyAccessToken();
  const res = await fetch(
    `${MONNIFY_BASE}/api/v2/merchant/transactions/query?paymentReference=${encodeURIComponent(paymentReference)}`,
    { method: 'GET', headers: { 'Authorization': `Bearer ${token}` } },
  );
  // 404 = Monnify has no transaction for this reference yet.
  if (res.status === 404) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.requestSuccessful) {
    throw new Error(`Monnify lookup failed: ${data?.responseMessage ?? res.status}`);
  }
  return data.responseBody ?? null;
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

// Terminal states where the buyer will never complete this payment. PENDING
// is NOT here — the buyer may still be paying (the checkout URL lives for
// 40 minutes), so a PENDING payment stays pending.
const DEAD_STATUSES = ['FAILED', 'EXPIRED', 'ABANDONED', 'CANCELLED', 'REVERSED'];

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

/** One send-push call (server-to-server, service-role auth). Returns true
 *  when the notification row was stored. Never throws. */
async function pushOnce(supabaseUrl: string, supabaseKey: string, payload: Record<string, unknown>): Promise<boolean> {
  try {
    const res = await fetch(`${supabaseUrl}/functions/v1/send-push`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${supabaseKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      console.warn('Escrow notify failed:', res.status, (await res.text().catch(() => '')).slice(0, 200));
      return false;
    }
    const body = await res.json().catch(() => ({}));
    return body?.stored === true;
  } catch (e) {
    console.warn('Escrow notify threw:', e);
    return false;
  }
}

/** Notifies the buyer ("Payment secured in escrow") and, when the seller is
 *  someone else, the seller ("Your ... has been sold!") — the same words
 *  the buy page used to send. Call only from the run that claims the
 *  escrow, so each party is notified exactly once. Returns true when both
 *  notifications were stored. Never throws — a failed push must never fail
 *  the reconcile (the money already moved; the app covers a false return
 *  when it sees notified: false). */
async function notifyEscrowParties(
  supabase: any,
  supabaseUrl: string,
  supabaseKey: string,
  args: { buyerId: string; sellerId: string | null; product: any; totalCharge: number; sellerNet: number; orderRef: string },
): Promise<boolean> {
  try {
    const { buyerId, sellerId, product, totalCharge, sellerNet, orderRef } = args;
    if (!product?.title) return false;
    let buyerName = 'A buyer';
    try {
      const { data: buyer } = await supabase.from('users').select('full_name').eq('id', buyerId).maybeSingle();
      if (buyer?.full_name) buyerName = String(buyer.full_name).split(' ')[0];
    } catch { /* name is a nicety, never block the notification */ }
    const naira = (n: number) => `₦${Number(n).toLocaleString()}`;
    const buyerOk = await pushOnce(supabaseUrl, supabaseKey, {
      user_id: buyerId,
      type: 'wallet',
      title: 'Payment secured in escrow',
      body: `Your ${naira(totalCharge)} for "${product.title}" is held safely. It goes to the seller only after you confirm receipt.`,
      route: `/order?ref=${orderRef}`,
      data: { amount: String(totalCharge), direction: 'debit', itemTitle: product.title, reference: orderRef },
    });
    let sellerOk = true;
    if (sellerId && sellerId !== buyerId) {
      sellerOk = await pushOnce(supabaseUrl, supabaseKey, {
        user_id: sellerId,
        type: 'order',
        title: `Your "${product.title}" has been sold!`,
        body: `${buyerName} has paid — your payout of ${naira(sellerNet)} is secured in escrow. Chat them to arrange inspection and delivery; once they confirm receipt, the payout will be released to your wallet.`,
        route: `/order?ref=${orderRef}`,
        data: { amount: String(sellerNet), itemTitle: product.title, counterparty: buyerName, reference: orderRef, transaction_ref: orderRef, detail: `Your payout is ${naira(sellerNet)}` },
      });
    }
    return buyerOk && sellerOk;
  } catch (e) {
    console.warn('Escrow notify threw:', e);
    return false;
  }
}

Deno.serve(async (req) => {
  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const supabase = createClient(supabaseUrl, supabaseKey);

  // N-L6: the GET deep-link landing page was dead code and claimed
  // "Payment complete" unconditionally. GET is not a reconcile — reject it.
  if (req.method === 'GET') {
    return new Response('Method not allowed', { headers: corsHeaders, status: 405 });
  }

  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {

    // Auth: service role key = internal call from the monnify-webhook;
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

    // 1. The checkout row is the gate. Only the buyer who started it (or
    // the webhook, internally) may reconcile it.
    const { data: row, error: rowError } = await supabase
      .from('transactions')
      .select('*')
      .eq('reference', paymentReference)
      .eq('type', 'debit')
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
    // `notified` is the server-push flag from the claiming run (absent on
    // rows claimed before this deploy): the app notifies only when the
    // server says it tried and failed, never on a re-run.
    if (row.status === 'successful') {
      return ok({
        success: true,
        already: true,
        reference: meta.escrow_reference ?? paymentReference,
        total_charge: totalCharge,
        seller_net: sellerNet,
        notified: meta.notified,
      });
    }
    if (row.status === 'failed') {
      // A row closed because the buyer cancelled is not a refund — no money
      // moved, so the app must not say "your payment was returned".
      // EXCEPT: if the caller now supplies a Monnify transaction
      // reference, the buyer may have paid AFTER closing the checkout.
      // Verify it — a successful late payment is refunded in full below
      // (guarded, exactly once) instead of being silently dropped.
      const lateTxRef = String(body.monnifyTransactionReference ?? body.transactionReference ?? '');
      if (meta.failure_reason === 'user_cancelled' && lateTxRef) {
        let late: any;
        try {
          late = await verifyWithMonnify(lateTxRef);
        } catch (e: any) {
          console.error('Late-payment verify failed for', paymentReference, e);
          throw new Error(`Monnify verify failed: ${e?.message ?? 'unknown error'}`);
        }
        const lateStatus = String(late?.paymentStatus ?? '').toUpperCase();
        const lateAmount = Number(late?.amountPaid ?? 0);
        if (
          (lateStatus === 'PAID' || lateStatus === 'OVERPAID') &&
          String(late?.paymentReference ?? '') === paymentReference &&
          lateAmount >= gatewayTotal
        ) {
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
            title: `Refund: Monnify payment ${row.reference}`,
            reference: `RFND-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`,
            metadata: {
              provider: 'monnify',
              payment_reference: row.reference,
              gateway_total: gatewayTotal,
              reason: 'late_payment_after_cancel',
              monnify_transaction_reference: lateTxRef,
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
      // M-17: never claim a refund that never happened.
      if (await refundRowExists(supabase, paymentReference)) {
        return ok({ refunded: true, already: true });
      }
      return ok({ paid: false, failed: true, already: true });
    }
    // A row stuck in 'processing' is a terminal trap: a crash between the
    // pending → processing claim and the final mark strands a paid row
    // forever, because this gate rejects it and no sweep reaps it. Allow
    // re-entry for a STALE processing row (not updated in 10 minutes):
    // the reaper below moves it back to 'pending' (only if it is still
    // 'processing' and still stale in the database), and this run then
    // claims it through the normal path, reusing the existingEscrow
    // recovery. A fresh processing row is still being worked by another
    // run, so it keeps the 400.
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

    // 2. Verify the payment directly with Monnify. The webhook event alone
    // is never trusted, and the app never decides on its own.
    //
    // The SDK starts the payment in the browser, so the server often has no
    // Monnify transaction reference yet — the initialize function never
    // called Monnify, and the app only learns the reference from onComplete.
    // When there is no reference, look the transaction up by OUR
    // paymentReference instead, so cancel / re-check still work. If Monnify
    // has no record of it, the payment never started: a cancelled attempt
    // can be closed, anything else just stays pending for the webhook.
    let monnifyTxRef = String(body.monnifyTransactionReference ?? meta.monnify_transaction_reference ?? '');
    let verified: any = null;
    if (monnifyTxRef) {
      verified = await verifyWithMonnify(monnifyTxRef);
    } else {
      verified = await verifyByPaymentReference(paymentReference);
      if (verified?.transactionReference) monnifyTxRef = String(verified.transactionReference);
    }
    if (!verified) {
      if (body.cancelled === true) {
        await supabase.from('transactions').update({
          status: 'failed',
          metadata: { ...meta, failure_reason: 'user_cancelled' },
        }).eq('id', row.id).eq('status', 'pending');
        return ok({ paid: false, cancelled: true });
      }
      return ok({ paid: false, not_started: true, error: 'Payment was not started with Monnify yet' });
    }
    // The verified payment must belong to THIS checkout row. Without this,
    // one PAID Monnify payment could fund many checkout rows: pay once for
    // a cheap item, then reconcile an expensive unpaid row with the same
    // transaction reference. The response carries the paymentReference the
    // payment was made for — it must equal our paymentReference. When the
    // caller supplied a Monnify transaction reference, the response must
    // also carry that same transaction reference.
    const verifiedPaymentRef = String(verified.paymentReference ?? '');
    if (verifiedPaymentRef !== paymentReference) {
      throw new Error('Transaction reference does not match this payment');
    }
    const suppliedTxRef = String(body.monnifyTransactionReference ?? meta.monnify_transaction_reference ?? '');
    if (suppliedTxRef && verified.transactionReference && String(verified.transactionReference) !== suppliedTxRef) {
      throw new Error('Transaction reference does not match this payment');
    }
    const paymentStatus = String(verified.paymentStatus ?? 'PENDING').toUpperCase();
    const amountPaid = Number(verified.amountPaid ?? 0);

    // Not paid (yet). A dead payment is closed without a refund — no money
    // moved, so there is nothing to return. PENDING stays pending.
    if (paymentStatus !== 'PAID' && paymentStatus !== 'OVERPAID') {
      if (DEAD_STATUSES.includes(paymentStatus)) {
        await supabase.from('transactions').update({
          status: 'failed',
          metadata: { ...meta, failure_reason: paymentStatus },
        }).eq('id', row.id).eq('status', 'pending');
        return ok({ paid: false, paymentStatus, dead: true });
      }
      // N-L3: a partial payment used to leave the row pending forever
      // with no refund path. PARTIALLY_PAID is terminal (the payment
      // session ended short), so close it as failed and refund what was
      // actually paid (amountPaid, not the full gateway total). Any
      // other non-paid status (e.g. PENDING mid-payment) may still
      // complete, so it stays pending below.
      if (paymentStatus === 'PARTIALLY_PAID') {
        if (amountPaid > 0) {
          return await refundBuyer(supabase, row, meta, gatewayTotal, 'partial_payment', monnifyTxRef, amountPaid);
        }
        await supabase.from('transactions').update({
          status: 'failed',
          metadata: { ...meta, failure_reason: 'PARTIALLY_PAID' },
        }).eq('id', row.id).eq('status', 'pending');
        return ok({ paid: false, paymentStatus: 'PARTIALLY_PAID', dead: true });
      }
      if (amountPaid > 0 && amountPaid < gatewayTotal) {
        return ok({ paid: false, paymentStatus: 'PARTIALLY_PAID' });
      }
      // The buyer closed the checkout without paying. Close the row so it
      // stops showing as a pending payment — no money moved, so there is
      // nothing to refund. (A PAID payment never reaches here: the verify
      // above sends it to the escrow path first.)
      if (body.cancelled === true) {
        await supabase.from('transactions').update({
          status: 'failed',
          metadata: { ...meta, failure_reason: 'user_cancelled' },
        }).eq('id', row.id).eq('status', 'pending');
        return ok({ paid: false, cancelled: true });
      }
      return ok({ paid: false, paymentStatus });
    }
    if (amountPaid < gatewayTotal) {
      if (amountPaid > 0) {
        return await refundBuyer(supabase, row, meta, gatewayTotal, 'partial_payment', monnifyTxRef, amountPaid);
      }
      return ok({ paid: false, paymentStatus: 'PARTIALLY_PAID' });
    }
    // Overpayment: the escrow below is built from the initialize-time
    // snapshot (gatewayTotal), never from what was paid — the excess is
    // capped out of the escrow. Log it loudly so it can be reconciled
    // by hand.
    if (amountPaid > gatewayTotal) {
      console.error('Monnify overpayment for', paymentReference, ': paid', amountPaid, 'expected', gatewayTotal, 'excess', round2(amountPaid - gatewayTotal));
    }

    // 3. Paid. Claim the checkout row FIRST (pending → processing) before
    // touching the product or the escrow. If another run already claimed
    // it, this touches 0 rows and we return that run's outcome instead of
    // acting twice — so a concurrent run can never leave an orphan escrow
    // behind a refund. updated_at is stamped here so the stale-processing
    // re-entry above measures from the claim, not from row creation.
    const { data: claimedRow } = await supabase
      .from('transactions')
      .update({
        status: 'processing',
        metadata: { ...meta, monnify_transaction_reference: monnifyTxRef },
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
      .select('id, title, status, images')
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
      // Mark this row successful now — only if it is still processing
      // (it is ours: we claimed it above). A previous run crashed after
      // creating the escrow but before marking it, so no notification
      // was sent yet — notify here.
      const { data: claimedExisting } = await supabase.from('transactions').update({
        status: 'successful',
        metadata: { ...meta, monnify_transaction_reference: monnifyTxRef, escrow_created: true, escrow_reference: existingEscrow.reference },
      }).eq('id', row.id).eq('status', 'processing').select('id');
      let notifiedExisting: boolean | undefined;
      if (claimedExisting && claimedExisting.length > 0 && product) {
        notifiedExisting = await notifyEscrowParties(supabase, supabaseUrl, supabaseKey, {
          buyerId: row.user_id,
          sellerId: row.seller_id,
          product,
          totalCharge,
          sellerNet,
          orderRef: existingEscrow.reference,
        });
        if (notifiedExisting) {
          await supabase.from('transactions').update({
            metadata: { ...meta, monnify_transaction_reference: monnifyTxRef, escrow_created: true, escrow_reference: existingEscrow.reference, notified: true },
          }).eq('id', row.id);
        }
      }
      return ok({
        success: true,
        already: true,
        reference: existingEscrow.reference,
        total_charge: totalCharge,
        seller_net: sellerNet,
        notified: notifiedExisting,
      });
    }

    // M-18: treat the item as gone unless it is still for sale. A listing
    // rejected, drafted, or still in review after the buyer paid is
    // refunded instead of being sold and flipped SOLD.
    const itemGone = !product || (product.status !== 'ACTIVE' && product.status !== 'APPROVED');
    if (itemGone) {
      // Item is gone — full refund (total + gateway fee) to the wallet.
      return await refundBuyer(supabase, row, meta, gatewayTotal, 'item_sold', monnifyTxRef);
    }

    // Claim the item FIRST (only if it is still for sale). If another buyer
    // took it in the meantime this touches 0 rows and we refund instead.
    const { data: sold } = await supabase
      .from('products')
      .update({ status: 'SOLD' })
      .eq('id', product.id)
      .neq('status', 'SOLD')
      .select('id');
    if (!sold || sold.length === 0) {
      return await refundBuyer(supabase, row, meta, gatewayTotal, 'item_sold', monnifyTxRef);
    }

    // L10 (same as process-escrow): random ref, not Date-based — two
    // reconciles in the same millisecond used to build the same ref and
    // collide on the unique transactions.reference index.
    const orderRef = `ESC-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`;
    const { error: escrowError } = await supabase.from('transactions').insert({
      wallet_id: row.wallet_id,
      user_id: row.user_id,
      product_id: row.product_id,
      seller_id: row.seller_id,
      amount: -totalCharge,
      type: 'escrow_hold',
      status: 'pending',
      title: `Escrow Hold: ${product.title}`,
      reference: orderRef,
      metadata: {
        item_price: meta.item_price,
        buyer_fee_paid: meta.buyer_fee_paid,
        seller_fee_owed: meta.seller_fee_owed,
        platform_revenue: meta.platform_revenue,
        platform_fee_percentage: meta.platform_fee_percentage,
        is_promo: meta.is_promo,
        was_negotiated: meta.was_negotiated,
        provider: 'monnify',
        // The release sweep reads this to pick the settlement time
        // (transfer = same day 22:00, card = T+1). Without it a reconciled
        // escrow falls through to the card branch and the seller waits a
        // day longer. The webhook stamps the same field from its event;
        // the verify response carries it too.
        // N-L5: the `paymentMethod` field name comes from the Monnify
        // verify response shape as implemented here — it has NOT been
        // confirmed against a real live Monnify response (no live call
        // was made). If the field is absent the value is null and the
        // sweep safely falls back to the card (T+1) schedule, which is
        // the conservative side: the seller waits longer, never shorter.
        payment_method: typeof verified.paymentMethod === 'string' ? verified.paymentMethod : null,
        payment_reference: paymentReference,
        gateway_fee: meta.gateway_fee,
        gateway_total: gatewayTotal,
        monnify_transaction_reference: monnifyTxRef,
      },
    });
    // If this insert fails after the product was marked SOLD, restore the
    // product and refund the buyer — the money is always safe.
    // N-L4: restore only the pre-sale status (ACTIVE or APPROVED — the
    // M-18 gate above guarantees one of those), never blindly ACTIVE:
    // an APPROVED listing must not be downgraded to ACTIVE by a failed
    // escrow, and a listing an admin pulled meanwhile must not be
    // resurrected.
    if (escrowError) {
      await supabase.from('products').update({ status: product.status }).eq('id', product.id).eq('status', 'SOLD');
      return await refundBuyer(supabase, row, meta, gatewayTotal, 'escrow_failed', monnifyTxRef);
    }

    // Mark the checkout row successful — only if it is still processing
    // (it is ours: we claimed it above). If this touches 0 rows, another
    // run already decided it; return that run's outcome.
    const { data: claimed } = await supabase
      .from('transactions')
      .update({
        status: 'successful',
        metadata: { ...meta, monnify_transaction_reference: monnifyTxRef, escrow_created: true, escrow_reference: orderRef },
      })
      .eq('id', row.id)
      .eq('status', 'processing')
      .select('id');
    if (!claimed || claimed.length === 0) {
      const { data: fresh } = await supabase.from('transactions').select('status, metadata').eq('id', row.id).single();
      if (fresh?.status === 'successful') {
        return ok({
          success: true,
          already: true,
          reference: fresh.metadata?.escrow_reference ?? orderRef,
          total_charge: totalCharge,
          seller_net: sellerNet,
          notified: fresh.metadata?.notified,
        });
      }
      if (await refundRowExists(supabase, paymentReference)) return ok({ refunded: true, already: true });
      return ok({ paid: false, failed: true, already: true });
    }

    // This run claimed the escrow — notify both parties exactly once, here.
    // A re-run sees the row as successful and returns already:true without
    // notifying, so the buy page can never re-send these (the duplicate
    // "Payment secured in escrow" bug). Best-effort: a failed push never
    // fails the reconcile — the row's notified flag stays unset and the app
    // covers it when it sees notified: false.
    const notified = await notifyEscrowParties(supabase, supabaseUrl, supabaseKey, {
      buyerId: row.user_id,
      sellerId: row.seller_id,
      product,
      totalCharge,
      sellerNet,
      orderRef,
    });
    if (notified) {
      await supabase.from('transactions').update({
        metadata: { ...meta, monnify_transaction_reference: monnifyTxRef, escrow_created: true, escrow_reference: orderRef, notified: true },
      }).eq('id', row.id);
    }

    return ok({ success: true, reference: orderRef, total_charge: totalCharge, seller_net: sellerNet, notified });
  } catch (error: any) {
    console.error('Monnify checkout reconcile error:', error);
    return new Response(JSON.stringify({ error: error.message }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 500,
    });
  }
});

/** Marks the checkout 'failed' (exactly once) and returns the full amount
 *  the buyer paid — total + gateway fee — to their Vendi wallet, with a
 *  refund row. The buyer gets the item OR the money back, never both. */
async function refundBuyer(supabase: any, row: any, meta: any, gatewayTotal: number, reason: string, monnifyTxRef: string, refundAmount: number | null = null) {
  // refundAmount defaults to the full gateway total; a partial payment
  // (N-L3) refunds only what was actually paid.
  const amount = refundAmount ?? gatewayTotal;
  const { data: claimed } = await supabase
    .from('transactions')
    .update({ status: 'failed', metadata: { ...meta, monnify_transaction_reference: monnifyTxRef, failure_reason: reason } })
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

  // M-15: the refund reference is a fresh random UUID — the old
  // deterministic `RFND-<reference>` collided on a retry (unique index)
  // and the insert error was never even captured. If the ledger insert
  // fails after the credit, reverse the credit before throwing — never
  // leave an unaccounted wallet credit with no ledger row.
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
    title: `Refund: Monnify payment ${row.reference}`,
    reference: `RFND-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`,
    metadata: {
      provider: 'monnify',
      payment_reference: row.reference,
      gateway_total: gatewayTotal,
      reason,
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
