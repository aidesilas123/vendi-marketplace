// supabase/functions/flutterwave-webhook/index.ts
//
// Receives Flutterwave webhook events and hands them to the reconcile
// functions. This webhook NEVER moves money itself — it only verifies the
// request came from Flutterwave, finds the checkout row, and calls the
// right reconcile, which verifies the payment directly with Flutterwave
// before creating an escrow, filing a verification, or sponsoring a
// listing. The webhook payload alone is never trusted.
//
// Flutterwave sends POST with a JSON body:
//   { event: 'charge.completed', data: { id, tx_ref, amount, currency,
//     status, ... } }
// and a 'verif-hash' header. The header must equal the webhook secret
// (FLUTTERWAVE_WEBHOOK_SECRET, set in the Flutterwave dashboard under
// Settings > Webhooks). Flutterwave sends the secret itself as the header
// value — there is no HMAC to compute — so the check is a constant-time
// string comparison against the stored secret. A missing header, a missing
// secret, or a mismatch is rejected. There is no unsigned sandbox
// exception: Flutterwave sends verif-hash in test mode too.
//
// Flow: verify verif-hash FIRST, then rate-limit only requests that failed
// verification. Parse the event. A transfer.completed event settles a
// manual payout. A charge.completed event with an FLW-VA- tx_ref is a
// permanent virtual-account top-up and goes to
// flutterwave-virtual-account-reconcile. Other charge.completed events
// look the checkout row up by data.tx_ref (type 'debit', provider
// 'flutterwave'). If there is no row, or the row is already
// successful, answer 200 (nothing to do, and Flutterwave must not retry)
// → a failed row is routed to the reconcile (the buyer may have paid
// after closing the checkout) → a 'processing' row is skipped (another
// run owns it; answering 200 avoids a retry storm) → otherwise call the
// reconcile for the row's kind (fee rows go to
// flutterwave-fee-reconcile, checkout rows to
// flutterwave-checkout-reconcile) with the service role key → only a
// TERMINAL reconcile outcome is treated as processed (N-M1): a
// paid:false / not-started / still-pending answer throws so Flutterwave
// retries the event later instead of the payment being dropped.
//
// TRANSFER EVENTS (manual payouts): a 'transfer.completed' event carries
// the transfer object in data, with data.reference = the VENDI-...
// withdrawal reference (the same reference the manual CSV export writes)
// and data.status = 'SUCCESSFUL' or 'FAILED'. A successful transfer flips
// the withdrawal row to 'successful' (paid); a failed transfer flips a
// 'processing' row back to 'pending' so it appears in the next CSV export
// (the money was never sent, so it is NOT refunded — the withdrawal is
// still owed, it just needs a corrected account and a re-export). The
// reconcile-withdrawals sweep is the backstop: it checks 'processing'
// rows by reference and flips them the same way if this webhook is missed.
//
// Response codes: 200 once the event has been handled (or ignored), so
// Flutterwave stops retrying. 500 only on a genuine server error — a
// failed database lookup or a failed internal reconcile call — so
// Flutterwave retries the event later instead of the payment being lost.
//
// Env: FLUTTERWAVE_WEBHOOK_SECRET (the secret hash from the Flutterwave
// dashboard), SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
//
// Security fix pack 2026-12-11: restored the round-2 webhook order. The
// secret is checked first and only bad requests are rate-limited, so a
// forged flood cannot burn a shared budget and throttle Flutterwave's own
// legitimate retries. Virtual-account charge events are now routed to the
// virtual-account reconcile instead of falling through as no matching
// checkout row.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const supabase = createClient(supabaseUrl, supabaseKey);

// Per-IP limit for BAD (unauthenticated) webhook requests, per hour.
// Valid Flutterwave requests are never counted against this bucket.
const BAD_REQUEST_RATE_LIMIT_PER_HOUR = 300;

/** Constant-time string comparison (for secrets and hashes). Ordinary ===
 *  returns false on the first differing character, leaking timing
 *  information about the secret. */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** Deterministic uuid for a string (here: the client IP). check_rate_limit
 * takes a uuid, and the IP itself must never be stored — SHA-256 the
 * namespaced value and format the first 16 bytes as a uuid. Same pattern
 * as waitlist-join. */
async function uuidFromString(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Client IP: first hop of X-Forwarded-For (Supabase sets it), else
 * CF-Connecting-IP, else 'unknown' (all such callers share one bucket —
 * still rate-limited, just together). */
function clientIp(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  const cf = req.headers.get('cf-connecting-ip')?.trim();
  if (cf) return cf;
  return 'unknown';
}

/** Reads the request body as text, enforcing a 1 MB size limit. */
const MAX_WEBHOOK_BYTES = 1024 * 1024; // 1 MB
async function readBodyLimited(req: Request): Promise<string> {
  const contentLength = Number(req.headers.get('content-length') ?? 0);
  if (contentLength > MAX_WEBHOOK_BYTES) {
    throw new Error('Webhook body too large');
  }
  const reader = req.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_WEBHOOK_BYTES) {
        await reader.cancel();
        throw new Error('Webhook body too large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(result);
}

const ok = (message: string) =>
  new Response(JSON.stringify({ message }), {
    headers: { 'Content-Type': 'application/json' },
    status: 200,
  });

/** Rate-limit for BAD requests only. Returns a Response to send, or null
 * when the bad request may proceed to its normal 401 or 403 answer. This
 * is called only after the verif-hash check has failed, so a valid
 * Flutterwave request is never throttled by a forged-request flood. The
 * limiter stays fail-closed: if it errors, the bad request gets 503. */
async function limitBadRequest(req: Request): Promise<Response | null> {
  try {
    const bucketId = await uuidFromString(`flutterwave-webhook:bad:${clientIp(req)}`);
    const { data: rlData, error: rlError } = await supabase.rpc('check_rate_limit', {
      p_user_id: bucketId,
      p_fn: 'flutterwave-webhook-bad',
      p_limit: BAD_REQUEST_RATE_LIMIT_PER_HOUR,
      p_window_minutes: 60,
    });
    if (rlError) throw rlError;
    if (rlData !== true) {
      return new Response('Too many webhook attempts', { status: 429 });
    }
    return null;
  } catch (e) {
    console.error('[flutterwave-webhook] rate-limit check failed:', e);
    return new Response('Webhook temporarily unavailable', { status: 503 });
  }
}

/** Routes one permanent virtual-account top-up to its reconcile. The
 * reconcile verifies the payment directly with Flutterwave and credits
 * exactly once. A non-terminal answer throws so Flutterwave retries the
 * event instead of the top-up being dropped. */
async function handleVirtualAccountCharge(txRef: string, flutterwaveTransactionId: unknown): Promise<Response> {
  const reconcileRes = await fetch(`${supabaseUrl}/functions/v1/flutterwave-virtual-account-reconcile`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${supabaseKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      virtualAccountRef: txRef,
      flutterwaveTransactionId: flutterwaveTransactionId ?? null,
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (!reconcileRes.ok) {
    const text = await reconcileRes.text().catch(() => '');
    throw new Error(`flutterwave-virtual-account-reconcile failed (${reconcileRes.status}): ${text.slice(0, 200)}`);
  }
  const reconcileBody = await reconcileRes.json().catch(() => ({}));
  const terminal =
    reconcileBody?.success === true &&
    reconcileBody?.not_started !== true &&
    (
      reconcileBody?.credited === true ||
      reconcileBody?.already === true ||
      reconcileBody?.dead === true ||
      reconcileBody?.paid === true
    );
  if (!terminal) {
    console.error('Virtual account reconcile outcome not terminal for', txRef, ':', JSON.stringify(reconcileBody).slice(0, 300));
    throw new Error(`flutterwave-virtual-account-reconcile outcome not terminal for ${txRef}: ${JSON.stringify(reconcileBody).slice(0, 200)}`);
  }
  console.log('flutterwave-virtual-account-reconcile processed for', txRef);
  return ok('Virtual account top-up processed');
}

/** Settles one manual-payout transfer event. The reference is the VENDI-...
 *  withdrawal reference from the CSV export. SUCCESSFUL flips the row to
 *  'successful'; FAILED flips a 'processing' row back to 'pending' so the
 *  next export picks it up again (never a refund — the money was not sent,
 *  the withdrawal is still owed). Unknown references and rows already in a
 *  terminal state are acknowledged without a write, so Flutterwave stops
 *  retrying a duplicate. A database error throws so Flutterwave retries. */
async function handleTransferCompleted(ev: Record<string, unknown>): Promise<Response> {
  const reference = String(ev.reference ?? '').trim();
  const transferStatus = String(ev.status ?? '').toUpperCase();
  const transferId = ev.id != null ? String(ev.id) : null;

  if (!reference) {
    console.error('transfer.completed event with no reference:', JSON.stringify(ev).slice(0, 500));
    return ok('No reference — ignored');
  }
  if (!reference.startsWith('VENDI-')) {
    // Not one of our withdrawal references (e.g. a transfer started
    // elsewhere). Acknowledge so Flutterwave stops retrying.
    console.warn('transfer.completed matched no VENDI- reference:', reference);
    return ok('No matching payout — ignored');
  }

  const { data: row, error: lookupError } = await supabase
    .from('transactions')
    .select('id, reference, status, metadata')
    .eq('reference', reference)
    .eq('type', 'debit')
    .eq('metadata->>transaction_kind', 'withdrawal')
    .eq('metadata->>provider', 'flutterwave')
    .maybeSingle();
  if (lookupError) {
    console.error('Withdrawal lookup failed for transfer:', reference, lookupError);
    throw new Error('Withdrawal lookup failed');
  }
  if (!row) {
    console.warn('transfer.completed matched no withdrawal row:', reference);
    return ok('No matching payout — ignored');
  }

  // Already decided — the webhook is a duplicate. Acknowledge it.
  if (row.status === 'successful') {
    return ok(`Payout already ${row.status}`);
  }

  if (transferStatus === 'SUCCESSFUL') {
    // The money reached the bank. Only flip a row that is still awaiting
    // settlement ('pending' or 'processing'); the conditional update means
    // a concurrent settle cannot double-apply it.
    const meta = (row.metadata ?? {}) as Record<string, unknown>;
    const nextMeta = transferId ? { ...meta, flutterwave_transfer_id: transferId } : meta;
    const { data: settled, error: settleError } = await supabase
      .from('transactions')
      .update({ status: 'successful', metadata: nextMeta, updated_at: new Date().toISOString() })
      .eq('id', row.id)
      .in('status', ['pending', 'processing'])
      .select('id')
      .maybeSingle();
    if (settleError) {
      console.error('Could not mark payout successful:', reference, settleError);
      throw new Error('Could not mark payout successful');
    }
    if (!settled) {
      // No row changed — it moved on while we were looking (e.g. the
      // reconcile settled it first). Acknowledge; nothing is left to do.
      return ok('Payout already settled');
    }
    console.log('Manual payout paid:', reference);
    return ok('Payout marked successful');
  }

  if (transferStatus === 'FAILED') {
    // The transfer did not go through, so the money was never sent. A
    // 'processing' row goes back to 'pending' so the next CSV export picks
    // it up again (Aide fixes the account and re-exports). It is NOT
    // refunded: the withdrawal is still owed, and refunding it would let
    // the user spend money that is about to be sent again. A 'pending' row
    // (never exported, failed through the API path) is left alone — the
    // reconcile refunds those, and this webhook must not pre-empt it.
    if (row.status === 'processing') {
      const { data: reopened, error: reopenError } = await supabase
        .from('transactions')
        .update({ status: 'pending', updated_at: new Date().toISOString() })
        .eq('id', row.id)
        .eq('status', 'processing')
        .select('id')
        .maybeSingle();
      if (reopenError) {
        console.error('Could not reopen failed payout:', reference, reopenError);
        throw new Error('Could not reopen failed payout');
      }
      if (!reopened) return ok('Payout already moved on');
      console.log('Manual payout failed, back to pending:', reference);
      return ok('Payout back to pending');
    }
    return ok('Payout failed — left pending for reconcile');
  }

  // NEW / PENDING / anything else: the transfer is still in flight.
  // Acknowledge it; the reconcile settles it when it lands.
  return ok(`Transfer ${transferStatus} — still in flight`);
}

Deno.serve(async (req) => {
  try {
    // Only POST is accepted. Any other method is rejected before reading
    // the body.
    if (req.method !== 'POST') {
      return new Response('Method not allowed', { status: 405 });
    }

    // 1. Verify the request came from Flutterwave FIRST, before any rate
    // limiting. The verif-hash header must equal the webhook secret set in
    // the Flutterwave dashboard. Fail closed if the secret is missing.
    // Only missing or wrong verif-hash requests are rate-limited, before
    // their 401 or 403 answer. A valid request is Flutterwave itself and
    // must never be turned away 429 because forged requests burned a
    // shared per-IP budget.
    const webhookSecret = Deno.env.get('FLUTTERWAVE_WEBHOOK_SECRET');
    if (!webhookSecret) {
      console.error('FLUTTERWAVE_WEBHOOK_SECRET is not configured');
      return new Response('Webhook configuration error', { status: 500 });
    }
    const verifHash = req.headers.get('verif-hash');
    if (!verifHash) {
      console.warn('Webhook rejected: missing verif-hash header');
      const limited = await limitBadRequest(req);
      if (limited) return limited;
      return new Response('Unauthorized', { status: 401 });
    }
    if (!constantTimeEqual(verifHash.trim(), webhookSecret.trim())) {
      console.warn('Webhook rejected: invalid verif-hash');
      const limited = await limitBadRequest(req);
      if (limited) return limited;
      return new Response('Invalid Signature', { status: 403 });
    }

    const payload = await readBodyLimited(req);
    const body = JSON.parse(payload);
    const eventType: string = body.event ?? '';
    const ev = body.data ?? {};
    console.log('Flutterwave webhook received:', eventType, ev.tx_ref ?? ev.reference ?? '');

    // Manual payouts: a transfer.completed event settles one withdrawal
    // by its VENDI- reference. Handled before the charge.completed gate
    // below — it is a different event with a different payload shape
    // (data.reference, not data.tx_ref).
    if (eventType === 'transfer.completed') {
      return await handleTransferCompleted(ev as Record<string, unknown>);
    }

    // Only charge.completed is handled. Every other event is acknowledged
    // (200) and ignored — Flutterwave must not retry it.
    if (eventType !== 'charge.completed') {
      return ok(`Event ${eventType} ignored`);
    }

    const txRef = String(ev.tx_ref ?? '');
    if (!txRef) {
      // A charge.completed event with no tx_ref cannot belong to any of
      // our payments. Acknowledge it so Flutterwave stops retrying, but
      // log it loudly — it is worth investigating.
      console.error('charge.completed event with no tx_ref:', JSON.stringify(ev).slice(0, 500));
      return ok('No tx_ref — ignored');
    }

    // Permanent virtual-account top-up: Flutterwave returns our FLW-VA-
    // tx_ref on every transfer to the account. There is no checkout debit
    // row before the payment, so this must route before the checkout
    // lookup below. The reconcile verifies the payment and credits once.
    if (txRef.startsWith('FLW-VA-')) {
      return await handleVirtualAccountCharge(txRef, ev.id ?? null);
    }

    // 2. Find the checkout row for this tx_ref. The lookup error MUST be
    // checked: if it fails, the row is unknown — not absent. Falling
    // through on a lookup error would silently drop a payment. A failed
    // lookup throws so Flutterwave retries; only a successful lookup with
    // no matching row returns 200. The provider filter matters: a Monnify
    // row with the same reference must never be settled through
    // Flutterwave (a buyer could otherwise pay Flutterwave with a Monnify
    // tx_ref and underpay the fee). A filtered-out row is simply not
    // found and answered 200 below — a 404 would make Flutterwave retry
    // a permanent mismatch forever.
    const { data: row, error: lookupError } = await supabase.from('transactions')
      .select('id, reference, status, metadata')
      .eq('reference', txRef)
      .eq('type', 'debit')
      .eq('metadata->>provider', 'flutterwave')
      .maybeSingle();
    if (lookupError) {
      console.error('Checkout lookup failed:', lookupError);
      throw new Error('Checkout lookup failed');
    }
    if (!row) {
      // Fallback for a virtual-account event whose tx_ref does not carry
      // the FLW-VA- prefix: if a wallet owns this exact virtual_account_ref,
      // it is a top-up, not a checkout. A lookup error throws so
      // Flutterwave retries instead of the payment being dropped.
      const { data: vaWallet, error: vaLookupError } = await supabase
        .from('wallets')
        .select('id')
        .eq('virtual_account_ref', txRef)
        .maybeSingle();
      if (vaLookupError) {
        console.error('Virtual account lookup failed:', vaLookupError);
        throw new Error('Virtual account lookup failed');
      }
      if (vaWallet) {
        return await handleVirtualAccountCharge(txRef, ev.id ?? null);
      }
      // Not one of our payments (or a payment started elsewhere).
      // Acknowledge so Flutterwave stops retrying.
      console.warn('charge.completed matched no checkout row:', txRef);
      return ok('No matching payment - ignored');
    }

    // Already decided — the webhook is a duplicate. Acknowledge it; the
    // reconcile already ran, so there is nothing left to do.
    if (row.status === 'successful') {
      return ok(`Payment already ${row.status}`);
    }
    // A 'failed' row is NOT terminal for a late payment: the buyer may
    // have closed the checkout (user_cancelled) and then paid. Do NOT
    // answer 200 here — route the row to the reconcile with the event's
    // transaction id, and let it verify the payment and refund it (or
    // create the escrow). Acknowledging a failed row would strand the
    // money with Flutterwave: no escrow, no refund, no retry.
    // N-M1: a 'processing' row is owned by a run already in flight —
    // skip it (acknowledge, no reconcile call) so a duplicate webhook
    // cannot turn into a reconcile 409 → webhook 500 → retry storm.
    if (row.status === 'processing') {
      return ok('Payment is being processed — ignored');
    }

    // 3. Hand the payment to the reconcile. The reconcile verifies the
    // payment directly with Flutterwave (by transaction id) and creates
    // the escrow / files the verification / sponsors the listing — or
    // refunds. It is the single writer, so this webhook never does any of
    // that itself. A non-200 from reconcile makes this throw, so
    // Flutterwave retries the webhook later.
    //
    // Fee payment (verification / sponsorship)? Route it to the fee
    // reconcile, not the checkout reconcile — the fulfilment is different
    // (file a verification / sponsor a listing, never an escrow).
    const feeKind = row.metadata?.kind;
    const feeFn = feeKind === 'verification' || feeKind === 'sponsorship'
      ? 'flutterwave-fee-reconcile'
      : 'flutterwave-checkout-reconcile';
    const reconcileRes = await fetch(`${supabaseUrl}/functions/v1/${feeFn}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${supabaseKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        paymentReference: row.reference,
        flutterwaveTransactionId: ev.id ?? null,
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (!reconcileRes.ok) {
      const text = await reconcileRes.text().catch(() => '');
      throw new Error(`${feeFn} failed (${reconcileRes.status}): ${text.slice(0, 200)}`);
    }
    // N-M1: only a TERMINAL reconcile outcome counts as processed. The
    // reconciles answer 200 for non-terminal states too (paid:false
    // with paymentStatus pending / not_started) — treating any 2xx as
    // done used to make this webhook log "processed" and stop retrying
    // a payment that was never settled. A non-terminal outcome throws
    // so Flutterwave retries the event later.
    const reconcileBody = await reconcileRes.json().catch(() => ({}));
    const terminal =
      reconcileBody?.refunded === true ||
      reconcileBody?.cancelled === true ||
      reconcileBody?.dead === true ||
      reconcileBody?.success === true ||
      reconcileBody?.already === true ||
      reconcileBody?.paid === true;
    if (!terminal) {
      console.error('Reconcile outcome not terminal for', row.reference, ':', JSON.stringify(reconcileBody).slice(0, 300));
      throw new Error(`${feeFn} outcome not terminal for ${row.reference}: ${JSON.stringify(reconcileBody).slice(0, 200)}`);
    }
    console.log(`${feeFn} processed for`, row.reference);
    return ok(feeKind === 'verification' || feeKind === 'sponsorship' ? 'Fee processed' : 'Checkout processed');
  } catch (error) {
    console.error('Webhook Error:', error);
    return new Response('Internal Server Error', { status: 500 });
  }
});
