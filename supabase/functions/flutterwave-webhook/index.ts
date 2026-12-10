// supabase/functions/flutterwave-webhook/index.ts
//
// Receives Flutterwave webhook events and hands them to the reconcile
// functions. This webhook NEVER moves money itself - it only verifies the
// request came from Flutterwave, finds the checkout row, and calls the
// right reconcile, which verifies the payment directly with Flutterwave
// before creating an escrow, filing a verification, sponsoring a
// listing, or crediting a wallet funding. The webhook payload alone is
// never trusted.
//
// Flutterwave sends POST with a JSON body:
//   { event: 'charge.completed', data: { id, tx_ref, amount, currency,
//     status, ... } }
// and a 'verif-hash' header. The header must equal the webhook secret
// (FLUTTERWAVE_WEBHOOK_SECRET, set in the Flutterwave dashboard under
// Settings > Webhooks). Flutterwave sends the secret itself as the header
// value - there is no HMAC to compute - so the check is a constant-time
// string comparison against the stored secret. A missing header, a missing
// secret, or a mismatch is rejected. There is no unsigned sandbox
// exception: Flutterwave sends verif-hash in test mode too.
//
// Flow: verify verif-hash FIRST, then rate-limit only the requests that
// failed verification (see below) → parse the event → only
// 'charge.completed' is handled → look the checkout row up by
// data.tx_ref (type 'debit', provider 'flutterwave') → if there is no
// row, or the row is already successful, answer 200 (nothing to do, and
// Flutterwave must not retry) → a failed row is routed to the reconcile
// (the buyer may have paid after closing the checkout) → a 'processing'
// row is skipped (another run owns it; answering 200 avoids a retry
// storm) → otherwise call the reconcile for the row's kind (fee rows go
// to flutterwave-fee-reconcile, checkout rows to
// flutterwave-checkout-reconcile, wallet-funding rows to
// flutterwave-wallet-fund-reconcile) with the service role key → only a
// TERMINAL reconcile outcome is treated as processed (N-M1): a
// paid:false / not-started / still-pending answer throws so Flutterwave
// retries the event later instead of the payment being dropped.
//
// Response codes: 200 once the event has been handled (or ignored), so
// Flutterwave stops retrying. 500 only on a genuine server error - a
// failed database lookup or a failed internal reconcile call - so
// Flutterwave retries the event later instead of the payment being lost.
//
// Env: FLUTTERWAVE_WEBHOOK_SECRET (the secret hash from the Flutterwave
// dashboard), SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
//
// CHANGED 2026-12-07 (audit round 2): the secret is now checked FIRST,
// and the per-IP rate limit applies ONLY to bad / unauthenticated
// requests. The old order rate-limited every request before the secret
// was checked, so a flood of forged requests could burn the shared
// per-IP budget and throttle Flutterwave's own legitimate retries from
// the same egress IPs, and a genuine burst of real events could be
// turned away 429. A request with a valid verif-hash is Flutterwave
// itself and is never rate-limited here. A request with a missing or
// wrong verif-hash is rate-limited per source IP at 300/hour (see
// BAD_REQUEST_RATE_LIMIT_PER_HOUR below) before it gets its 401/403,
// so a forged-request flood is still throttled. The limiter stays
// fail-closed: if the limiter call errors, the bad request gets 503
// instead of being let through.
//
// CHANGED 2026-12-07 (wallet funding): wallet-funding payments
// (reference prefix FLW-WALLET-, metadata kind 'wallet_funding') are
// routed to flutterwave-wallet-fund-reconcile, which credits the
// wallet balance. The funding row is a type 'debit' row like the fee
// and checkout rows, so the lookup below finds it unchanged. The
// terminal-outcome check also accepts credited:true (a partial or
// late funding credit is terminal once the money is in the wallet).
//
// CHANGED 2026-12-09 (permanent virtual account): a transfer to a
// user's permanent Flutterwave virtual account (tx_ref prefix
// FLW-VA-, metadata kind 'virtual_account_funding') has NO checkout
// row — the user just sent money to their account number. When the
// lookup below finds no row and the tx_ref starts with FLW-VA-, the
// wallet that owns that virtual account is found by
// wallets.virtual_account_ref and the payment is handed to
// flutterwave-virtual-account-reconcile, which verifies it with
// Flutterwave and credits the wallet exactly once. The webhook still
// never credits anything itself.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const supabase = createClient(supabaseUrl, supabaseKey);

// Per-IP limit for BAD (unauthenticated) webhook requests, per hour.
// 300/hour: high enough that a single misconfigured sender or a short
// burst of Flutterwave retries with a stale secret is not cut off
// instantly, low enough that a forged-request flood is throttled
// before it can burn verify / reconcile capacity. Valid requests are
// never counted against this bucket (see the handler below).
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
 * takes a uuid, and the IP itself must never be stored - SHA-256 the
 * namespaced value and format the first 16 bytes as a uuid. Same pattern
 * as waitlist-join. */
async function uuidFromString(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Client IP: first hop of X-Forwarded-For (Supabase sets it), else
 * CF-Connecting-IP, else 'unknown' (all such callers share one bucket -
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

/** Rate-limit for BAD requests only. Returns a Response to send (429
 * when the IP is over the limit, 503 fail-closed when the limiter
 * itself errors) or null when the bad request may proceed to its
 * normal 401/403 answer. This is called ONLY after the verif-hash
 * check has already failed, so a valid Flutterwave request never
 * reaches it and is never throttled. */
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

Deno.serve(async (req) => {
  try {
    // Only POST is accepted. Any other method is rejected before reading
    // the body.
    if (req.method !== 'POST') {
      return new Response('Method not allowed', { status: 405 });
    }

    // 1. Verify the request came from Flutterwave FIRST, before any
    // rate limiting. The verif-hash header must equal the webhook
    // secret set in the Flutterwave dashboard. Fail closed if the
    // secret is missing: verification must never proceed with an
    // unset secret.
    const webhookSecret = Deno.env.get('FLUTTERWAVE_WEBHOOK_SECRET');
    if (!webhookSecret) {
      console.error('FLUTTERWAVE_WEBHOOK_SECRET is not configured');
      return new Response('Webhook configuration error', { status: 500 });
    }
    const verifHash = req.headers.get('verif-hash');
    if (!verifHash) {
      console.warn('Webhook rejected: missing verif-hash header');
      // Bad request: rate-limit it before answering, so a flood of
      // unsigned requests is throttled. A 503 here is fail-closed on
      // a limiter outage; a 429 means this IP already sent too many
      // bad requests this hour.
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

    // The secret matched, so this is Flutterwave. No rate limit
    // applies from here on: legitimate events and Flutterwave's own
    // retries must never be turned away 429.

    const payload = await readBodyLimited(req);
    const body = JSON.parse(payload);
    const eventType: string = body.event ?? '';
    const ev = body.data ?? {};
    console.log('Flutterwave webhook received:', eventType, ev.tx_ref ?? '');

    // Only charge.completed is handled. Every other event is acknowledged
    // (200) and ignored - Flutterwave must not retry it.
    if (eventType !== 'charge.completed') {
      return ok(`Event ${eventType} ignored`);
    }

    const txRef = String(ev.tx_ref ?? '');
    if (!txRef) {
      // A charge.completed event with no tx_ref cannot belong to any of
      // our payments. Acknowledge it so Flutterwave stops retrying, but
      // log it loudly - it is worth investigating.
      console.error('charge.completed event with no tx_ref:', JSON.stringify(ev).slice(0, 500));
      return ok('No tx_ref - ignored');
    }

    // 2. Find the checkout row for this tx_ref. The lookup error MUST be
    // checked: if it fails, the row is unknown - not absent. Falling
    // through on a lookup error would silently drop a payment. A failed
    // lookup throws so Flutterwave retries; only a successful lookup with
    // no matching row returns 200. The provider filter matters: a Monnify
    // row with the same reference must never be settled through
    // Flutterwave (a buyer could otherwise pay Flutterwave with a Monnify
    // tx_ref and underpay the fee). A filtered-out row is simply not
    // found and answered 200 below - a 404 would make Flutterwave retry
    // a permanent mismatch forever. Wallet-funding rows are type
    // 'debit' like fee and checkout rows, so this lookup finds them
    // unchanged - no separate lookup is needed.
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
      // A transfer to a Flutterwave PERMANENT virtual account has no
      // checkout row: the payment was never started in the app — the
      // user just sent money to their account number from their bank.
      // The account's tx_ref (FLW-VA-...) is the routing key: it was
      // stored on the wallet when the account was created. Hand the
      // payment to the virtual-account reconcile, which verifies it
      // directly with Flutterwave and credits the wallet exactly once.
      // This webhook never credits itself — same discipline as every
      // other payment here. A tx_ref with another prefix is not one of
      // our payments: acknowledge it so Flutterwave stops retrying.
      if (txRef.startsWith('FLW-VA-')) {
        const { data: vaWallet, error: vaError } = await supabase.from('wallets')
          .select('id, user_id')
          .eq('virtual_account_ref', txRef)
          .maybeSingle();
        if (vaError) {
          console.error('Virtual account lookup failed:', vaError);
          throw new Error('Virtual account lookup failed');
        }
        if (!vaWallet) {
          console.warn('charge.completed for an unknown virtual account:', txRef);
          return ok('Unknown virtual account - ignored');
        }
        const flwTxId = ev.id != null ? String(ev.id) : '';
        if (!flwTxId) {
          // No transaction id: the payment cannot be verified or
          // settled. 500, so Flutterwave retries the event with it.
          throw new Error('Virtual account payment has no transaction id');
        }
        const vaRes = await fetch(`${supabaseUrl}/functions/v1/flutterwave-virtual-account-reconcile`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${supabaseKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ virtualAccountRef: txRef, flutterwaveTransactionId: flwTxId }),
          signal: AbortSignal.timeout(30000),
        });
        if (!vaRes.ok) {
          const text = await vaRes.text().catch(() => '');
          throw new Error(`flutterwave-virtual-account-reconcile failed (${vaRes.status}): ${text.slice(0, 200)}`);
        }
        const vaBody = await vaRes.json().catch(() => ({}));
        const vaTerminal =
          vaBody?.credited === true ||
          vaBody?.already === true ||
          vaBody?.dead === true ||
          vaBody?.success === true;
        if (!vaTerminal) {
          console.error('Virtual account reconcile outcome not terminal for', txRef, ':', JSON.stringify(vaBody).slice(0, 300));
          throw new Error(`flutterwave-virtual-account-reconcile outcome not terminal for ${txRef}`);
        }
        console.log('flutterwave-virtual-account-reconcile processed for', txRef);
        return ok('Virtual account payment processed');
      }
      // Not one of our payments (or a payment started elsewhere).
      // Acknowledge so Flutterwave stops retrying.
      console.warn('charge.completed matched no checkout row:', txRef);
      return ok('No matching payment - ignored');
    }

    // Already decided - the webhook is a duplicate. Acknowledge it; the
    // reconcile already ran, so there is nothing left to do.
    if (row.status === 'successful') {
      return ok(`Payment already ${row.status}`);
    }
    // A 'failed' row is NOT terminal for a late payment: the buyer may
    // have closed the checkout (user_cancelled) and then paid. Do NOT
    // answer 200 here - route the row to the reconcile with the event's
    // transaction id, and let it verify the payment and refund it (or
    // create the escrow, or credit the wallet funding). Acknowledging a
    // failed row would strand the money with Flutterwave: no escrow, no
    // refund, no credit, no retry.
    // N-M1: a 'processing' row is owned by a run already in flight -
    // skip it (acknowledge, no reconcile call) so a duplicate webhook
    // cannot turn into a reconcile 409 → webhook 500 → retry storm.
    if (row.status === 'processing') {
      return ok('Payment is being processed - ignored');
    }

    // 3. Hand the payment to the reconcile. The reconcile verifies the
    // payment directly with Flutterwave (by transaction id) and creates
    // the escrow / files the verification / sponsors the listing /
    // credits the wallet funding - or refunds. It is the single writer,
    // so this webhook never does any of that itself. A non-200 from
    // reconcile makes this throw, so Flutterwave retries the webhook
    // later.
    //
    // Route by the row's kind (checked first) and, for wallet funding,
    // by the FLW-WALLET- reference prefix as well, so a funding row
    // whose metadata kind was ever written inconsistently still reaches
    // the funding reconcile instead of the checkout reconcile (which
    // would 400 on it and retry forever):
    //   - kind 'wallet_funding' or reference FLW-WALLET-* ->
    //     flutterwave-wallet-fund-reconcile (credits the wallet).
    //   - kind 'verification' / 'sponsorship' ->
    //     flutterwave-fee-reconcile (files a verification / sponsors a
    //     listing, never an escrow).
    //   - anything else -> flutterwave-checkout-reconcile (escrow).
    const kind = row.metadata?.kind;
    const isWalletFunding =
      kind === 'wallet_funding' || String(row.reference ?? '').startsWith('FLW-WALLET-');
    const isFee = kind === 'verification' || kind === 'sponsorship';
    const reconcileFn = isWalletFunding
      ? 'flutterwave-wallet-fund-reconcile'
      : isFee
        ? 'flutterwave-fee-reconcile'
        : 'flutterwave-checkout-reconcile';
    const processedLabel = isWalletFunding
      ? 'Wallet funding processed'
      : isFee
        ? 'Fee processed'
        : 'Checkout processed';
    const reconcileRes = await fetch(`${supabaseUrl}/functions/v1/${reconcileFn}`, {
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
      throw new Error(`${reconcileFn} failed (${reconcileRes.status}): ${text.slice(0, 200)}`);
    }
    // N-M1: only a TERMINAL reconcile outcome counts as processed. The
    // reconciles answer 200 for non-terminal states too (paid:false
    // with paymentStatus pending / not_started) - treating any 2xx as
    // done used to make this webhook log "processed" and stop retrying
    // a payment that was never settled. A non-terminal outcome throws
    // so Flutterwave retries the event later. credited:true is terminal
    // too: a partial or late funding credit has put the money in the
    // wallet, so there is nothing left to retry for.
    const reconcileBody = await reconcileRes.json().catch(() => ({}));
    const terminal =
      reconcileBody?.refunded === true ||
      reconcileBody?.cancelled === true ||
      reconcileBody?.dead === true ||
      reconcileBody?.success === true ||
      reconcileBody?.already === true ||
      reconcileBody?.paid === true ||
      reconcileBody?.credited === true;
    if (!terminal) {
      console.error('Reconcile outcome not terminal for', row.reference, ':', JSON.stringify(reconcileBody).slice(0, 300));
      throw new Error(`${reconcileFn} outcome not terminal for ${row.reference}: ${JSON.stringify(reconcileBody).slice(0, 200)}`);
    }
    console.log(`${reconcileFn} processed for`, row.reference);
    return ok(processedLabel);
  } catch (error) {
    console.error('Webhook Error:', error);
    return new Response('Internal Server Error', { status: 500 });
  }
});
