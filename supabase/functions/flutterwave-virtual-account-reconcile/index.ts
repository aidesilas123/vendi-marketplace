// supabase/functions/flutterwave-virtual-account-reconcile/index.ts
//
// Settles a payment made by bank transfer to a user's PERMANENT
// Flutterwave virtual account. THE single writer for virtual-account
// credits: it verifies the payment with Flutterwave, then credits the
// wallet exactly once. A payment can arrive while the webhook is
// delayed or missed — the wallet page's "Check for a transfer" button
// calls this same function, so the money is never stranded with no
// recourse. The webhook itself never credits: it only routes the
// event here (see flutterwave-webhook).
//
// This is the user's own money they just transferred in, so the credit
// goes to `balance` (withdrawable) DIRECTLY — never to
// `pending_balance`, and never through the escrow settlement clock.
// The credit row is stamped bucket 'balance', settled true, so
// settle_wallet() (which only moves bucket 'pending' rows out of
// pending_balance) never touches it. The wallet is credited the
// verified transfer `amount` in full: the Flutterwave webhook sample
// shows amount 100 / charged_amount 101.4 / app_fee 1.4 — the sender
// pays the fee on top, the merchant receives the full amount
// (merchant_fee 0), so there is no fee to deduct from the credit.
//
// POST { virtualAccountRef, flutterwaveTransactionId? }.
//   virtualAccountRef: the FLW-VA-... tx_ref stored on the wallet
//     (the routing key Flutterwave returns on every transfer).
//   flutterwaveTransactionId: the Flutterwave transaction id — the
//     webhook always passes it, so exactly that payment is settled.
//     Without it (the wallet page's manual check), the latest
//     successful uncredited transfer(s) for the account are settled
//     from Flutterwave's tx_ref lookup.
// Auth: service role key (from the webhook) OR the user JWT (must own
// the wallet with this virtual account).
// Returns { success, paid, credited, credited_amount, credited_count,
//   already, dead, not_started, paymentStatus }.
//
// THE GATE: one debit row per Flutterwave payment, reference
// FLW-VA-PAY-<flutterwave transaction id> (deterministic per payment,
// and transactions.reference is unique — a duplicate insert fails).
// The row moves pending -> 'processing' -> 'successful' / 'failed'
// exactly once, with conditional updates (only if still 'pending').
// The row is CLAIMED (pending -> processing) BEFORE the wallet is
// credited — a concurrent reconcile can never credit twice for one
// payment, and a second run sees the new status and returns the
// stored outcome instead of acting. A crash between the credit and
// the final mark is recovered by the credit-row check: a credit
// ledger row already recorded for this Flutterwave transaction id
// proves the wallet was credited, so the retry only marks the gate
// row successful instead of crediting again. Security patch
// (finding 4): the credit itself is now ONE database transaction —
// credit_wallet_atomic() moves the balance AND inserts the ledger
// row together — so the crash/timeout gap the old two-step credit
// (balance first, ledger second, best-effort reversal) left open is
// closed at the database. The partial unique index
// transactions_va_credit_flw_tx_unique is the backstop: a second
// credit row for the same Flutterwave transaction id cannot be
// inserted.
//
// Security: the verified tx_ref MUST equal the wallet's stored
// virtual_account_ref — otherwise one PAID Flutterwave payment could
// fund many wallets. The verified status must be 'successful', the
// currency must be NGN, the amount must be positive.
//
// DELIBERATE DIFFERENCE from flutterwave-wallet-fund-reconcile: a
// FRESH 'processing' gate row answers 409 (success:false), not
// already:true. The funding webhook can skip a processing row before
// calling the reconcile (it looks the row up by reference); this
// webhook cannot — it looks payments up by the virtual account's
// tx_ref, not by the gate reference — so already:true here would be
// terminal for the webhook and would stop Flutterwave retrying while
// the credit was still in flight. The 409 makes the webhook answer
// 500, so Flutterwave retries the event and the retry finds the
// finished credit.
//
// A failed gate row is terminal ONLY when the payment was verified
// dead (failed/cancelled) — no money moved. A pending verification
// (webhook path) answers success:false so the webhook keeps retrying
// instead of treating "not settled yet" as done.
//
// GET: no landing page here. GET returns 405.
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
// Terminal states where the sender's transfer will never complete.
// 'pending' is NOT here — the transfer may still be settling.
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

// Lists transactions Flutterwave holds for OUR tx_ref (the virtual
// account's FLW-VA-... ref). Returns the raw list (possibly empty).
// Throws on a lookup failure, so the caller never closes a payment it
// could not verify.
async function listByTxRef(txRef: string): Promise<any[]> {
  const res = await fetch(
    `${FLUTTERWAVE_BASE}/v3/transactions?tx_ref=${encodeURIComponent(txRef)}`,
    { method: 'GET', headers: { 'Authorization': `Bearer ${flutterwaveSecret()}` } },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.status !== 'success') {
    throw new Error(`Flutterwave lookup failed: ${data?.message ?? res.status}`);
  }
  return Array.isArray(data?.data) ? data.data : [];
}

// A credit ledger row already recorded for this Flutterwave transaction
// id proves the wallet was credited — no matter what the gate row says.
// The transaction id is globally unique per Flutterwave payment, so no
// kind filter is needed: a funding payment's id can never equal a
// virtual-account payment's id.
async function creditRowExists(flutterwaveTxId: string): Promise<boolean> {
  const { data } = await supabase.from('transactions')
    .select('id')
    .eq('type', 'credit')
    .eq('metadata->>flutterwave_transaction_id', String(flutterwaveTxId))
    .limit(1)
    .maybeSingle();
  return !!data;
}

// Credits the wallet `balance` directly and records the credit ledger
// row — in ONE database transaction, through credit_wallet_atomic()
// (security patch, finding 4: the balance move and the ledger insert
// can no longer be split by a crash or timeout). The credit row is
// stamped bucket 'balance', settled true: it is already in the
// withdrawable bucket, so settle_wallet() — which only moves bucket
// 'pending' rows — never touches it. The credit reference is a fresh
// random UUID, never derived from the payment, which would collide
// on a retry.
// No underpay shape here (finding 3 does not apply): a transfer to
// the permanent account has no pre-agreed funding amount or gateway
// total — the verified transfer amount IS the credit, in full.
// No card hold either (finding 1 does not apply): a transfer to the
// account is a bank transfer by construction, never a card payment.
// A 23505 from the atomic call means a credit row for this Flutterwave
// transaction already exists (the Fix 2 backstop index on
// flutterwave_transaction_id, or a concurrent run won the race):
// that is reported as already-credited, never as an error and never
// as a second credit. Any other failure throws (500, caller retries)
// — the atomic call rolls the balance move back with the failed
// insert, so the old best-effort reversal is gone.
async function creditPayment(
  wallet: any,
  gateReference: string,
  virtualAccountRef: string,
  flutterwaveTxId: string,
  amountPaid: number,
) {
  const amount = round2(amountPaid);
  if (amount <= 0) throw new Error('Virtual account credit amount is not positive');
  const { error: rpcError } = await supabase.rpc('credit_wallet_atomic', {
    p_wallet_id: wallet.id,
    p_user_id: wallet.user_id,
    p_amount: amount,
    p_reference: `CRD-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`,
    p_title: 'Wallet top-up',
    p_metadata: {
      provider: 'flutterwave',
      kind: 'virtual_account_funding',
      payment_reference: gateReference,
      virtual_account_ref: virtualAccountRef,
      flutterwave_transaction_id: String(flutterwaveTxId),
      amount_paid: amountPaid,
      bucket: 'balance',
      settled: true,
    },
    p_bucket: 'balance',
  });
  if (rpcError) {
    if ((rpcError as any)?.code === '23505' && (await creditRowExists(flutterwaveTxId))) {
      return { credited: true, credited_amount: amount };
    }
    console.error('Virtual account credit failed for', gateReference, ':', rpcError);
    throw new Error(`Virtual account credit failed: ${rpcError.message ?? 'unknown error'}`);
  }
  return { credited: true, credited_amount: amount };
}

// The gate row for one Flutterwave payment. Found or created — never
// two rows for one payment: the reference is unique, so a concurrent
// insert fails 23505 and the winner is returned instead.
async function findOrCreateGateRow(wallet: any, gateReference: string, virtualAccountRef: string, flutterwaveTxId: string, amount: number) {
  const { data: existing } = await supabase
    .from('transactions')
    .select('*')
    .eq('reference', gateReference)
    .eq('type', 'debit')
    .maybeSingle();
  if (existing) return existing;
  const { data: inserted, error: insertError } = await supabase.from('transactions').insert({
    user_id: wallet.user_id,
    wallet_id: wallet.id,
    type: 'debit',
    status: 'pending',
    amount: -round2(amount),
    title: 'Wallet top-up',
    reference: gateReference,
    metadata: {
      provider: 'flutterwave',
      kind: 'virtual_account_funding',
      virtual_account_ref: virtualAccountRef,
      flutterwave_transaction_id: String(flutterwaveTxId),
      funded: false,
    },
  }).select().single();
  if (!insertError && inserted) return inserted;
  if ((insertError as any)?.code === '23505') {
    const { data: winner } = await supabase
      .from('transactions')
      .select('*')
      .eq('reference', gateReference)
      .eq('type', 'debit')
      .maybeSingle();
    if (winner) return winner;
  }
  throw new Error(`Could not record the virtual account payment: ${insertError?.message ?? 'unknown error'}`);
}

async function markGateSuccessful(gateRow: any, amount: number) {
  const { data: claimed } = await supabase
    .from('transactions')
    .update({
      status: 'successful',
      metadata: { ...(gateRow.metadata ?? {}), funded: true, funded_amount: amount },
    })
    .eq('id', gateRow.id)
    .eq('status', 'processing')
    .select('id');
  return claimed && claimed.length > 0;
}

async function markGateFailed(gateRow: any, reason: string) {
  await supabase
    .from('transactions')
    .update({
      status: 'failed',
      metadata: { ...(gateRow.metadata ?? {}), failure_reason: reason },
    })
    .eq('id', gateRow.id)
    .in('status', ['pending', 'processing']);
}

// Settles ONE verified Flutterwave payment for this wallet. `verified`
// is already checked by the caller (tx_ref matches the wallet's
// virtual account, currency NGN, amount positive). Returns the credit
// outcome for this payment. A stale 'processing' gate (not updated in
// 10 minutes) is reaped back to 'pending' first — a crash between the
// claim and the final mark must never strand a paid transfer.
async function settleOneVerifiedPayment(
  wallet: any,
  virtualAccountRef: string,
  verified: any,
): Promise<{ credited: boolean; credited_amount: number; already: boolean }> {
  const flutterwaveTxId = String(verified.id);
  const amountPaid = Number(verified.amount ?? 0);
  const gateReference = `FLW-VA-PAY-${flutterwaveTxId}`;
  const gateRow = await findOrCreateGateRow(wallet, gateReference, virtualAccountRef, flutterwaveTxId, amountPaid);

  // Already decided — return the stored outcome (safe to call twice).
  if (gateRow.status === 'successful') {
    return { credited: true, credited_amount: amountPaid, already: true };
  }
  if (gateRow.status === 'failed') {
    // A failed gate means an earlier run verified this payment dead —
    // but this run verified it successful, which cannot both be true.
    // Fail closed with a 500 (never credit, never report it done) so
    // a human looks at it instead of the money being decided wrong.
    console.error('Virtual account payment verified successful but its gate row is failed:', gateReference);
    throw new Error('Virtual account payment state conflict — manual review needed');
  }

  const STALE_PROCESSING_MS = 10 * 60 * 1000;
  if (gateRow.status === 'processing') {
    const updatedAt = gateRow.updated_at ? new Date(gateRow.updated_at).getTime() : 0;
    if (Date.now() - updatedAt > STALE_PROCESSING_MS) {
      const staleBefore = new Date(Date.now() - STALE_PROCESSING_MS).toISOString();
      const { data: reaped } = await supabase
        .from('transactions')
        .update({ status: 'pending', updated_at: new Date().toISOString() })
        .eq('id', gateRow.id)
        .eq('status', 'processing')
        .lt('updated_at', staleBefore)
        .select('id');
      if (!reaped || reaped.length === 0) {
        // Another run reaped it first (or it finished) — report its
        // current outcome instead of acting.
        if (await creditRowExists(flutterwaveTxId)) {
          return { credited: true, credited_amount: amountPaid, already: true };
        }
        throw new Error('Payment is being processed by another run');
      }
      // Reaped — fall through as a pending row; the claim below takes it.
    } else {
      // Fresh processing: another run owns the credit. 409, NOT
      // already:true — the webhook treats already:true as terminal and
      // would stop retrying while the credit is still in flight.
      throw new Error('Payment is being processed by another run');
    }
  } else if (gateRow.status !== 'pending') {
    throw new Error(`Unexpected gate row status: ${gateRow.status}`);
  }

  // PAID — claim the row FIRST (pending -> processing) before crediting
  // the wallet. If another run already claimed it, this touches 0 rows
  // and we return that run's outcome instead of acting twice.
  const { data: claimedRow } = await supabase
    .from('transactions')
    .update({
      status: 'processing',
      metadata: { ...(gateRow.metadata ?? {}), flutterwave_transaction_id: flutterwaveTxId },
      updated_at: new Date().toISOString(),
    })
    .eq('id', gateRow.id)
    .eq('status', 'pending')
    .select('id');
  if (!claimedRow || claimedRow.length === 0) {
    if (await creditRowExists(flutterwaveTxId)) {
      return { credited: true, credited_amount: amountPaid, already: true };
    }
    throw new Error('Payment is being processed by another run');
  }

  // Credit exactly once. A credit row already recorded for this payment
  // (a previous run credited and then crashed before marking the gate
  // row successful) means the wallet is already funded — skip the
  // credit and only mark the row successful below. A failure in
  // creditPayment throws (500, caller retries); the atomic call rolls
  // its own balance move back, so there is nothing to reverse by hand.
  try {
    if (!(await creditRowExists(flutterwaveTxId))) {
      await creditPayment(wallet, gateReference, virtualAccountRef, flutterwaveTxId, amountPaid);
    }
  } catch (e: any) {
    // The gate row stays 'processing' (stale after 10 minutes, so the
    // reaper above lets a retry in). Throw, so the caller retries
    // instead of being told the wallet was funded.
    throw new Error(e?.message || 'Virtual account credit failed');
  }

  // Mark the gate row successful — only if it is still processing (it
  // is ours: we claimed it above). If this touches 0 rows, another run
  // already decided it; return that run's outcome.
  const marked = await markGateSuccessful({ ...gateRow, metadata: { ...(gateRow.metadata ?? {}), flutterwave_transaction_id: flutterwaveTxId } }, amountPaid);
  if (!marked) {
    if (await creditRowExists(flutterwaveTxId)) {
      return { credited: true, credited_amount: amountPaid, already: true };
    }
    throw new Error('Virtual account payment outcome is unknown — retry');
  }
  return { credited: true, credited_amount: amountPaid, already: false };
}

Deno.serve(async (req) => {
  // N-L6 shape: GET is not a reconcile — reject it.
  if (req.method === 'GET') {
    return new Response('Method not allowed', { headers: corsHeaders, status: 405 });
  }

  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const body = await req.json().catch(() => ({}));
    const virtualAccountRef = String(body?.virtualAccountRef ?? body?.virtual_account_ref ?? '');
    const flutterwaveTransactionId = body?.flutterwaveTransactionId ?? body?.transactionId ?? null;
    if (!virtualAccountRef || !virtualAccountRef.startsWith('FLW-VA-')) {
      throw new Error('Missing virtualAccountRef');
    }

    // Auth: service role key = internal call from the flutterwave-webhook;
    // anything else must be the wallet owner's own JWT.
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
    // The wallet page's "Check for a transfer" button calls this, so a
    // 20/hour cap would lock the user out mid-check. The internal webhook
    // path is exempt (the webhook itself is rate limited). A limiter
    // outage is a 503, never an open door.
    if (!isServiceRole && callerId) {
      let rlAllowed: boolean;
      try {
        const { data: rlData, error: rlError } = await supabase.rpc('check_rate_limit', {
          p_user_id: callerId,
          p_fn: 'flutterwave-virtual-account-reconcile',
          p_limit: 60,
          p_window_minutes: 60,
        });
        if (rlError) throw rlError;
        rlAllowed = rlData === true;
      } catch (e) {
        console.error('[flutterwave-virtual-account-reconcile] rate-limit check failed:', e);
        return json({ success: false, error: 'Reconcile is temporarily unavailable. Please try again shortly.' }, 503);
      }
      if (!rlAllowed) {
        return json({ success: false, error: 'Too many reconcile attempts. Please try again later.' }, 429);
      }
    }

    // The wallet is the gate: only the wallet that owns this virtual
    // account can be credited for its payments.
    const { data: wallet, error: walletError } = await supabase
      .from('wallets')
      .select('id, user_id, virtual_account_number')
      .eq('virtual_account_ref', virtualAccountRef)
      .maybeSingle();
    if (walletError || !wallet) return json({ success: false, error: 'Virtual account not found' }, 404);
    if (callerId && wallet.user_id !== callerId) return json({ success: false, error: 'Forbidden' }, 403);
    if (!wallet.virtual_account_number) {
      return json({ success: false, error: 'Virtual account not found' }, 404);
    }

    // Verify the payment directly with Flutterwave. The webhook event
    // alone is never trusted, and the app never decides on its own.
    // With a transaction id (the webhook path) exactly that payment is
    // verified. Without one (the manual check) the transfers Flutterwave
    // holds for this account are listed, and every successful one not
    // yet credited is settled below.
    let candidates: any[] = [];
    let latestStatus = '';
    let single: any = null;
    try {
      if (flutterwaveTransactionId) {
        single = await verifyByTransactionId(flutterwaveTransactionId);
      } else {
        const list = await listByTxRef(virtualAccountRef);
        if (list.length === 0) {
          return json({ success: true, paid: false, credited: false, not_started: true, error: 'No transfer to this account yet' });
        }
        const sorted = [...list].sort((a: any, b: any) => new Date(b?.created_at ?? 0).getTime() - new Date(a?.created_at ?? 0).getTime());
        latestStatus = String(sorted[0]?.status ?? '').toLowerCase();
        candidates = list.filter((t: any) => String(t?.status ?? '').toLowerCase() === 'successful');
      }
    } catch (e: any) {
      // Verification itself failed (network, 5xx, bad key) — 500 so the
      // webhook retries. 200 paid:false is reserved for "verified, not
      // paid yet", which is decided below, not here.
      console.error('Flutterwave virtual account verify failed for', virtualAccountRef, e);
      return json({ success: false, paid: false, credited: false, error: e?.message || 'Flutterwave lookup failed' }, 500);
    }

    // Webhook path: the one verified payment decides. A dead payment is
    // terminal (no money moved). Anything not successful and not dead
    // is still settling — success:false so the webhook keeps retrying
    // the event instead of treating "not settled yet" as done.
    if (single) {
      const onlyStatus = String(single?.status ?? '').toLowerCase();
      if (onlyStatus !== 'successful') {
        if (DEAD_STATUSES.includes(onlyStatus)) {
          return json({ success: true, paid: false, credited: false, dead: true, paymentStatus: onlyStatus });
        }
        return json({ success: false, paid: false, credited: false, paymentStatus: onlyStatus || 'pending' });
      }
      candidates = [single];
    }

    // Manual path with no successful payment: the latest transfer is
    // dead (terminal, no money moved) or still pending. The manual
    // answer is success:true — the user can tap "Check for a transfer"
    // again; there is no webhook retry loop to keep alive here.
    if (candidates.length === 0) {
      if (DEAD_STATUSES.includes(latestStatus)) {
        return json({ success: true, paid: false, credited: false, dead: true, paymentStatus: latestStatus });
      }
      return json({ success: true, paid: false, credited: false, paymentStatus: latestStatus || 'pending' });
    }

    // Settle each successful candidate, oldest first. Every candidate is
    // checked before it is credited: the verified tx_ref MUST match this
    // wallet's virtual account, the currency must be NGN, the amount
    // must be positive. A candidate that fails a check aborts the whole
    // run with 500 — one PAID Flutterwave payment must never fund the
    // wrong wallet, and a half-settled batch must be retried, not
    // reported as done.
    let totalCredited = 0;
    let creditedCount = 0;
    let alreadyCount = 0;
    // Oldest first, so an earlier transfer is never left behind a later one.
    const ordered = [...candidates].sort((a: any, b: any) => new Date(a?.created_at ?? 0).getTime() - new Date(b?.created_at ?? 0).getTime());
    for (const verified of ordered) {
      const verifiedTxRef = String(verified?.tx_ref ?? '');
      if (verifiedTxRef !== virtualAccountRef) {
        throw new Error('Transaction reference does not match this virtual account');
      }
      const currency = String(verified?.currency ?? 'NGN').toUpperCase();
      if (currency !== 'NGN') throw new Error(`Unexpected currency: ${currency}`);
      const amountPaid = Number(verified?.amount ?? 0);
      if (amountPaid <= 0) {
        throw new Error('Verified virtual account payment has no amount');
      }
      const r = await settleOneVerifiedPayment(wallet, virtualAccountRef, verified);
      if (r.credited) {
        creditedCount += 1;
        if (!r.already) totalCredited = round2(totalCredited + r.credited_amount);
        else alreadyCount += 1;
      }
    }

    if (creditedCount === 0) {
      return json({ success: true, paid: false, credited: false, not_started: true, error: 'No new transfer to this account yet' });
    }
    return json({
      success: true,
      paid: true,
      credited: true,
      credited_amount: totalCredited,
      credited_count: creditedCount,
      funding_amount: totalCredited,
      already: alreadyCount > 0 && totalCredited === 0,
    });
  } catch (e: any) {
    return json({ success: false, error: e?.message || 'Virtual account reconcile failed' }, 500);
  }
});
