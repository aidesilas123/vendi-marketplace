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
// Flow: verify verif-hash → parse the event → only 'charge.completed' is
// handled → look the checkout row up by data.tx_ref (type 'debit',
// provider 'flutterwave') → if there is no row, or the row is already
// successful, answer 200 (nothing to do, and Flutterwave must not retry)
// → a failed row is routed to the reconcile (the buyer may have paid
// after closing the checkout) → otherwise call the reconcile for the
// row's kind (fee rows go to flutterwave-fee-reconcile, checkout rows to
// flutterwave-checkout-reconcile) with the service role key.
//
// Response codes: 200 once the event has been handled (or ignored), so
// Flutterwave stops retrying. 500 only on a genuine server error — a
// failed database lookup or a failed internal reconcile call — so
// Flutterwave retries the event later instead of the payment being lost.
//
// Env: FLUTTERWAVE_WEBHOOK_SECRET (the secret hash from the Flutterwave
// dashboard), SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const supabase = createClient(supabaseUrl, supabaseKey);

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

Deno.serve(async (req) => {
  try {
    // Only POST is accepted. Any other method is rejected before reading
    // the body.
    if (req.method !== 'POST') {
      return new Response('Method not allowed', { status: 405 });
    }

    // 1. Verify the request came from Flutterwave. The verif-hash header
    // must equal the webhook secret set in the Flutterwave dashboard.
    // Fail closed if the secret is missing: verification must never
    // proceed with an unset secret.
    const webhookSecret = Deno.env.get('FLUTTERWAVE_WEBHOOK_SECRET');
    if (!webhookSecret) {
      console.error('FLUTTERWAVE_WEBHOOK_SECRET is not configured');
      return new Response('Webhook configuration error', { status: 500 });
    }
    const verifHash = req.headers.get('verif-hash');
    if (!verifHash) {
      console.warn('Webhook rejected: missing verif-hash header');
      return new Response('Unauthorized', { status: 401 });
    }
    if (!constantTimeEqual(verifHash.trim(), webhookSecret.trim())) {
      console.warn('Webhook rejected: invalid verif-hash');
      return new Response('Invalid Signature', { status: 403 });
    }

    const payload = await readBodyLimited(req);
    const body = JSON.parse(payload);
    const eventType: string = body.event ?? '';
    const ev = body.data ?? {};
    console.log('Flutterwave webhook received:', eventType, ev.tx_ref ?? '');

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
      // Not one of our payments (or a payment started elsewhere).
      // Acknowledge so Flutterwave stops retrying.
      console.warn('charge.completed matched no checkout row:', txRef);
      return ok('No matching payment — ignored');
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
    console.log(`${feeFn} processed for`, row.reference);
    return ok(feeKind === 'verification' || feeKind === 'sponsorship' ? 'Fee processed' : 'Checkout processed');
  } catch (error) {
    console.error('Webhook Error:', error);
    return new Response('Internal Server Error', { status: 500 });
  }
});
