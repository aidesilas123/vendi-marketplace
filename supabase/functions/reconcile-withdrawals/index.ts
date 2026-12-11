// supabase/functions/reconcile-withdrawals/index.ts
//
// Re-checks the caller's stuck PENDING and PROCESSING withdrawals against
// the payout provider and settles them. Finding 5: when the disbursement
// call fails with a network error, the withdrawal stays pending with the
// money taken. The webhook only settles it if the provider actually
// received the request — if the request never arrived, nothing ever comes
// back and the money sits locked. This function closes that gap.
//
// How to use it:
//   - Call it from the wallet screen whenever a pending withdrawal is shown
//     (a "Check status" action) with the USER's token: it checks only that
//     user's stale withdrawals, rate-limited to 10 calls/hour.
//   - Call it on a schedule (Supabase cron / pg_cron) with the CRON_SECRET:
//     the scheduler sends `Authorization: Bearer <CRON_SECRET>`, and the
//     function sweeps ALL users' stale withdrawals in one batch (oldest
//     first, capped at 20 per run), with no user identity and no per-user
//     rate limit. Set CRON_SECRET in Supabase dashboard → Edge Functions →
//     Secrets (a long random string, never in chat, never in the frontend).
//     A user token can never trigger the sweep.
//
// Rules:
//   - Only the caller's OWN withdrawals are ever touched (user_id filter).
//   - Only rows older than 5 minutes are checked, so the webhook gets the
//     first chance to settle a fresh withdrawal.
//   - 'pending' AND 'processing' rows are both claimed (the claim RPC
//     returns the row's status and metadata). 'processing' means the row
//     was exported to the manual CSV and is awaiting the dashboard
//     transfer — the webhook is the fast path for those, this sweep is
//     the backstop when the webhook is missed.
//   - Monnify SUCCESS  -> mark the row successful (money already left).
//   - Monnify FAILED   -> refund atomically via refund_failed_withdrawal
//     (failed + wallet credited). FAILED is the ONLY refundable status:
//     PENDING_AUTHORIZATION and OTP_EMAIL_DISPATCH_FAILED are NOT failures
//     — a transfer waiting for authorization could still be authorized
//     later, and an OTP delivery failure may be recoverable. Those stay
//     pending and are re-checked on the next run.
//   - Monnify PENDING / IN_PROGRESS / PENDING_AUTHORIZATION /
//     OTP_EMAIL_DISPATCH_FAILED / lookup failure -> leave it pending;
//     never refund on an unknown outcome (the money might still be in flight).
//   - Flutterwave SUCCESSFUL -> mark the row successful.
//   - Flutterwave FAILED -> a 'pending' row is refunded atomically, same
//     as Monnify FAILED. A 'processing' row (manual CSV payout) is flipped
//     back to 'pending' instead — NOT refunded — so it appears in the next
//     CSV export and can be re-sent with a corrected account. Refunding it
//     would pay the user twice if the transfer then completes, and the
//     refund RPC refuses 'processing' rows anyway.
//   - Flutterwave NEW / PENDING / lookup failure -> leave it pending.
//     A Flutterwave row with no stored transfer id is looked up by the
//     withdrawal reference (GET /v3/transfers?reference=...); only when
//     Flutterwave has no record of that reference either does it stay
//     pending for the webhook or manual review, reported as NO_TRANSFER_ID.
//
// Monnify endpoint (confirmed in Monnify's own docs + Go wrapper):
//   GET /api/v2/disbursements/single/summary?reference=<reference>
//   Bearer <redacted> responseBody.status is SUCCESS, FAILED, PENDING,
//   IN_PROGRESS, PENDING_AUTHORIZATION or OTP_EMAIL_DISPATCH_FAILED.
//
// Flutterwave endpoints (Flutterwave docs):
//   GET /v3/transfers/{id}
//   GET /v3/transfers?reference=<reference> — the `reference` query
//   parameter is documented as "the merchant's unique reference for the
//   transfer"; process-withdrawal sends the withdrawal reference, so a
//   transfer whose create call failed ambiguously is findable this way.
//   Bearer <redacted> key. data.status is NEW, PENDING, SUCCESSFUL or FAILED.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const MONNIFY_BASE = Deno.env.get('MONNIFY_BASE_URL') ?? 'https://sandbox.monnify.com';
// Same proxy rule as process-withdrawal: when FLUTTERWAVE_PROXY_URL is set
// (the Oracle VM carrying the whitelisted static IP), status checks go
// through it; otherwise they hit the Flutterwave API directly.
const FLUTTERWAVE_BASE =
  Deno.env.get('FLUTTERWAVE_PROXY_URL')?.trim() ||
  Deno.env.get('FLUTTERWAVE_BASE_URL')?.trim() ||
  'https://api.flutterwave.com';
const STALE_AFTER_MS = 5 * 60 * 1000; // only check withdrawals older than 5 minutes
const MAX_ROWS = 20;
// Per-user rate limit: a "Check status" tap is cheap, but each call queries
// the provider once per stale withdrawal. 10 calls/hour per user is plenty for a
// manual check and stops a script hammering the provider's status endpoint.
const RATE_LIMIT_PER_HOUR = 10;
const RATE_LIMIT_FN = 'reconcile-withdrawals';

const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const supabase = createClient(supabaseUrl, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

/** Atomic rate-limit check (check_rate_limit RPC): counts AND records the
 * call in one database transaction, serialized per (user, fn) by an
 * advisory lock, so two simultaneous requests cannot both slip under the
 * cap. Fail-CLOSED on a DB error: for a production financial endpoint, a
 * broken rate-limit table must not silently allow unlimited provider
 * requests. The caller returns 503 when this throws. */
async function checkRateLimit(userId: string): Promise<boolean> {
  const { data, error } = await supabase.rpc('check_rate_limit', {
    p_user_id: userId,
    p_fn: RATE_LIMIT_FN,
    p_limit: RATE_LIMIT_PER_HOUR,
    p_window_minutes: 60,
  });
  if (error) throw new Error(`Rate-limit check failed: ${error.message}`);
  return data === true;
}

async function monnifyLogin(): Promise<string> {
  const base64Auth = btoa(`${Deno.env.get('MONNIFY_API_KEY')!}:${Deno.env.get('MONNIFY_SECRET_KEY')!}`);
  const res = await fetch(`${MONNIFY_BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { Authorization: `Basic ${base64Auth}` },
    signal: AbortSignal.timeout(15000),
  });
  // HTTP success does not guarantee successful authentication. Validate the
  // response body: requestSuccessful must be true and the access token must
  // be a non-empty string.
  const data = await res.json().catch(() => null);
  if (
    !res.ok ||
    data?.requestSuccessful !== true ||
    typeof data?.responseBody?.accessToken !== 'string' ||
    !data.responseBody.accessToken
  ) {
    throw new Error('Banking provider authentication failed.');
  }
  return data.responseBody.accessToken;
}

/** Flutterwave uses the secret key directly as a Bearer <redacted> — no login
 * call. Returns the key, or throws (mapped to 503) when it is not set.
 * The key is never logged and never returned to the caller. */
function flutterwaveSecret(): string {
  const key = Deno.env.get('FLUTTERWAVE_SECRET_KEY')?.trim() ?? '';
  if (!key) throw new Error('Banking provider authentication failed.');
  return key;
}

/** Asks Monnify for the current status of one disbursement reference. */
async function queryDisbursementStatus(accessToken: string, reference: string): Promise<string> {
  try {
    const res = await fetch(
      `${MONNIFY_BASE}/api/v2/disbursements/single/summary?reference=${encodeURIComponent(reference)}`,
      { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15000) },
    );
    const data = await res.json().catch(() => null);
    // Monnify explicitly identifies D02 as "Transaction does not exist.
    // Treat as Failed." This is different from a network error or an
    // unrecognised response: the provider is positively saying it has no
    // record of this reference, so the transfer was never registered and
    // a refund cannot double-pay. Only the exact D02 code takes this path.
    if (String(data?.responseCode ?? '').toUpperCase() === 'D02') {
      return 'NOT_FOUND';
    }
    // Exact check: only requestSuccessful === true counts as a confirmed
    // answer. A falsy-but-not-false value, or a malformed body, is UNKNOWN.
    if (!res.ok || data?.requestSuccessful !== true) return 'UNKNOWN';
    return String(data?.responseBody?.status ?? '').toUpperCase() || 'UNKNOWN';
  } catch {
    return 'UNKNOWN';
  }
}

/** Asks Flutterwave for the current status of one transfer by its numeric
 * id. Returns the status (NEW, PENDING, SUCCESSFUL, FAILED) or 'UNKNOWN'
 * when Flutterwave cannot be reached or answers ambiguously — never refund
 * on an unknown outcome (the money might still be in flight). */
async function queryFlutterwaveTransferStatus(secretKey: string, transferId: string | number): Promise<string> {
  try {
    const res = await fetch(
      `${FLUTTERWAVE_BASE}/v3/transfers/${encodeURIComponent(String(transferId))}`,
      { headers: { Authorization: `Bearer ${secretKey}` }, signal: AbortSignal.timeout(15000) },
    );
    const data = await res.json().catch(() => null);
    if (!res.ok || data?.status !== 'success' || !data?.data) return 'UNKNOWN';
    return String(data.data.status ?? '').toUpperCase() || 'UNKNOWN';
  } catch {
    return 'UNKNOWN';
  }
}

/** Looks a Flutterwave transfer up by the merchant reference
 * (GET /v3/transfers?reference=... — the `reference` query parameter is
 * documented in Flutterwave's API reference as "the merchant's unique
 * reference for the transfer"). process-withdrawal sends the withdrawal
 * reference as the transfer reference, so a transfer whose create call
 * failed ambiguously is findable this way. Returns the first transfer
 * whose reference matches EXACTLY, or null when Flutterwave has no record
 * of it. The list response carries the transfers in data.transfers (with
 * page_info); a bare array in data is also accepted. Throws on a lookup
 * failure, so the caller never settles a row it could not verify — a
 * failed lookup is reported as LOOKUP_FAILED, not guessed. */
async function queryFlutterwaveTransferByReference(secretKey: string, reference: string): Promise<any | null> {
  const res = await fetch(
    `${FLUTTERWAVE_BASE}/v3/transfers?reference=${encodeURIComponent(reference)}`,
    { headers: { Authorization: `Bearer ${secretKey}` }, signal: AbortSignal.timeout(15000) },
  );
  const data = await res.json().catch(() => null);
  if (!res.ok || data?.status !== 'success' || !data?.data) {
    throw new Error('Flutterwave transfer lookup failed');
  }
  const list = Array.isArray(data.data?.transfers)
    ? data.data.transfers
    : Array.isArray(data.data)
      ? data.data
      : [];
  return list.find((t: any) => String(t?.reference ?? '') === reference) ?? null;
}

/** Constant-time string comparison (for secrets). Ordinary === returns
 * false on the first differing character, leaking timing information. */
function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  let diff = left.length ^ right.length;
  const maxLength = Math.max(left.length, right.length);
  for (let i = 0; i < maxLength; i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  // Only POST is accepted.
  if (req.method !== 'POST') {
    return new Response('Method not allowed', { status: 405 });
  }

  try {
    // 1. Two modes. A normal user checks ONLY their own stale withdrawals
    //    (rate-limited). A scheduled sweep checks ALL users' stale
    //    withdrawals in one batch, with no user identity and no per-user
    //    rate limit — but ONLY when the caller presents the CRON_SECRET.
    //    The sweep is authenticated by a shared secret, NOT by decoding a
    //    JWT: a decoded JWT claim is not verified, so anyone could forge a
    //    token with role 'service_role' and trigger the global sweep. The
    //    secret lives in Edge Function secrets (CRON_SECRET) and is sent
    //    by the scheduler as `Authorization: Bearer <CRON_SECRET>`; it is
    //    never exposed to the frontend. If CRON_SECRET is not set, no
    //    sweep is possible (fail closed). A user token can never trigger it.
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json({ error: 'Missing Authorization header' }, 401);
    const cronSecret = Deno.env.get('CRON_SECRET');
    // Constant-time comparison: a normal === would leak how many leading
    // characters of the secret are correct. If CRON_SECRET is not set, no
    // sweep is possible (fail closed).
    const isSweep = !!cronSecret && constantTimeEqual(authHeader, `Bearer ${cronSecret}`);

    let userId: string | null = null;
    if (!isSweep) {
      // User mode: authenticate, then scope everything to their own rows.
      // Auth failures are 401, not 400.
      const {
        data: { user },
        error: authError,
      } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
      if (authError || !user) return json({ error: 'Unauthorized access' }, 401);
      userId = user.id;

      // Rate limit: 10 calls/hour per user, so a script cannot hammer
      // the provider's status endpoint through this function. A rate-limit
      // database failure is a 503 (fail closed), not an open door.
      let allowed: boolean;
      try {
        allowed = await checkRateLimit(user.id);
      } catch (e: any) {
        console.error('[reconcile-withdrawals] rate-limit check failed:', e);
        return json({ error: 'Status checks are temporarily unavailable. Try again shortly.' }, 503);
      }
      if (!allowed) {
        return json({ error: 'Too many status checks. Try again in an hour.' }, 429);
      }
    }

    // Optional: check one specific reference instead of sweeping all stale ones.
    const body = await req.json().catch(() => ({}));
    const onlyReference = String(body?.reference ?? '').trim();

    // 2. Claim stale pending AND processing withdrawals atomically. The
    //    RPC stamps each claimed row as checked, so the next run moves on
    //    to the next batch instead of re-selecting the same unresolved 20
    //    forever. A forced check (one user, one reference) may re-check
    //    sooner. User mode scopes to the caller's rows; sweep mode takes
    //    every user's. The RPC returns the row's status and metadata, so
    //    the loop below knows whether the row was 'pending' (refund on
    //    FAILED) or 'processing' (manual CSV payout — flip back to
    //    'pending' on FAILED, never refund) and which provider to ask.
    const { data: pending, error: pendingError } = await supabase.rpc(
      'claim_withdrawals_for_reconciliation',
      {
        p_user_id: userId,
        p_reference: onlyReference || null,
        p_limit: MAX_ROWS,
        p_force: Boolean(userId && onlyReference),
      },
    );
    if (pendingError) {
      console.error('Could not claim reconciliation rows:', pendingError);
      throw new Error('Could not claim pending withdrawals');
    }
    if (!pending || pending.length === 0) {
      return json({ checked: 0, settled: 0, refunded: 0, reopened: 0, stillPending: 0, results: [] });
    }

    // Provider credentials are fetched lazily, on the first row that needs
    // each provider — a run that only checks Flutterwave rows must not fail
    // because Monnify is down, and vice versa.
    let monnifyToken: string | null = null;
    let flutterwaveKey: string | null = null;
    let settled = 0;
    let refunded = 0;
    let reopened = 0;
    let stillPending = 0;
    const results: Array<Record<string, unknown>> = [];

    for (const tx of pending) {
      const meta = (tx as any).metadata ?? {};
      // The row's status when claimed: 'pending' (automated / not yet
      // exported) or 'processing' (exported to the manual CSV). A FAILED
      // outcome means different things for the two — see the FAILED branch.
      const rowStatus = String((tx as any).status ?? 'pending').toLowerCase();
      const wasProcessing = rowStatus === 'processing';
      // Provider is recorded by process-withdrawal in the row metadata;
      // rows written before the Flutterwave branch existed have no
      // provider field and are Monnify rows, so the default is 'monnify'.
      const provider = String(meta.provider ?? 'monnify').trim().toLowerCase();
      let providerStatus: string;

      if (provider === 'flutterwave') {
        // Flutterwave is checked by its numeric transfer id, stored in the
        // row metadata by process-withdrawal. When the create call failed
        // ambiguously (network error after send) there is no stored id —
        // look the transfer up by the withdrawal reference instead
        // (GET /v3/transfers?reference=...; process-withdrawal sends the
        // withdrawal reference as the transfer reference, so a transfer
        // that was created is findable). If Flutterwave has no record of
        // it, the transfer never happened: leave the row pending for the
        // webhook or a later check — never refund on a lookup that found
        // nothing, because a later check may find it.
        let transferId = meta.flutterwave_transfer_id != null ? String(meta.flutterwave_transfer_id) : '';
        let fwStatus: string;
        if (!transferId) {
          if (!flutterwaveKey) flutterwaveKey = flutterwaveSecret();
          let found: any = null;
          try {
            found = await queryFlutterwaveTransferByReference(flutterwaveKey, tx.reference);
          } catch (e) {
            console.error('Flutterwave transfer lookup by reference failed:', tx.reference, e);
            stillPending++;
            results.push({ reference: tx.reference, outcome: 'still_pending', providerStatus: 'LOOKUP_FAILED', provider: 'flutterwave' });
            continue;
          }
          if (!found || found.id == null) {
            stillPending++;
            results.push({ reference: tx.reference, outcome: 'still_pending', providerStatus: 'NO_TRANSFER_ID', provider: 'flutterwave' });
            continue;
          }
          transferId = String(found.id);
          // Store the id so future checks use the direct endpoint, and
          // use the status the lookup already returned — it is current.
          await supabase.from('transactions').update({
            metadata: { ...meta, flutterwave_transfer_id: transferId },
          }).eq('id', tx.id).in('status', ['pending', 'processing']);
          fwStatus = String(found.status ?? '').toUpperCase() || 'UNKNOWN';
        } else {
          if (!flutterwaveKey) flutterwaveKey = flutterwaveSecret();
          fwStatus = await queryFlutterwaveTransferStatus(flutterwaveKey, transferId);
        }
        // Normalize to the Monnify vocabulary the branches below use:
        // SUCCESSFUL -> SUCCESS (settle), FAILED -> FAILED (refund or
        // reopen), NEW / PENDING / UNKNOWN -> anything else (still pending).
        providerStatus = fwStatus === 'SUCCESSFUL' ? 'SUCCESS' : fwStatus;
      } else {
        if (!monnifyToken) monnifyToken = await monnifyLogin();
        providerStatus = await queryDisbursementStatus(monnifyToken, tx.reference);
      }

      // SUCCESS and COMPLETED are both successful (Monnify's status
      // reference). AWAITING_PROCESSING / IN_PROGRESS are still processing.
      // Flutterwave SUCCESSFUL is normalized to SUCCESS above.
      if (['SUCCESS', 'COMPLETED'].includes(providerStatus)) {
        // The money reached the bank. Mark it successful; nothing to refund.
        // Check the database error: a failed update is NOT "already
        // settled" — it means the row could not be written, and reporting
        // it as settled would hide the failure. Only count it when the
        // update actually changed a row. Matches both 'pending' and
        // 'processing' rows: a manual payout that succeeded is paid
        // either way.
        const { data: settledRow, error: settleError } = await supabase
          .from('transactions')
          .update({ status: 'successful' })
          .eq('id', tx.id)
          .in('status', ['pending', 'processing'])
          .select('id')
          .maybeSingle();
        if (settleError) {
          // Log the database error server-side; do not expose it in the
          // result — raw errors leak implementation details.
          console.error('Could not settle withdrawal:', tx.reference, settleError);
          stillPending++;
          results.push({ reference: tx.reference, outcome: 'settle_failed', providerStatus });
        } else if (settledRow) {
          settled++;
          results.push({ reference: tx.reference, outcome: 'settled', providerStatus });
        } else {
          // No row changed — but that does not mean it was settled. The
          // webhook may have refunded it or marked it failed. Fetch its
          // actual status before reporting, just as the refund branch does.
          // A failed read is reported as a lookup failure, not guessed.
          const { data: currentTx, error: currentLookupError } = await supabase
            .from('transactions')
            .select('status')
            .eq('id', tx.id)
            .maybeSingle();
          if (currentLookupError) {
            console.error('Could not read current withdrawal:', tx.reference, currentLookupError);
            stillPending++;
            results.push({ reference: tx.reference, outcome: 'status_lookup_failed', providerStatus });
            continue;
          }
          const currentStatus = currentTx?.status ?? 'unknown';
          results.push({
            reference: tx.reference,
            outcome: currentStatus === 'successful' ? 'already_settled' : 'already_' + currentStatus,
            providerStatus,
            currentStatus,
          });
        }
      } else if (['FAILED', 'REVERSED', 'EXPIRED', 'NOT_FOUND'].includes(providerStatus)) {
        // Terminal outcomes only. FAILED / REVERSED / EXPIRED mean the
        // transfer cannot complete. NOT_FOUND is Monnify's explicit D02 —
        // "Transaction does not exist" — so the transfer was never
        // registered and a refund cannot double-pay. PENDING_AUTHORIZATION
        // and OTP_EMAIL_DISPATCH_FAILED are NOT refunded here: a transfer
        // waiting for authorization could still be authorized later, and
        // an OTP delivery failure may be recoverable. Refunding either
        // would pay the user twice if the transfer then completes. Those
        // stay pending and are re-checked on the next run.
        //
        // MANUAL PAYOUTS: a 'processing' row that FAILED is flipped back
        // to 'pending' instead of refunded, so the next CSV export picks
        // it up again (Aide fixes the account and re-exports). The money
        // was never sent, the withdrawal is still owed, and the refund RPC
        // refuses 'processing' rows anyway — refunding one would pay the
        // user twice if the transfer then completes.
        if (wasProcessing) {
          const { data: reopenedRow, error: reopenError } = await supabase
            .from('transactions')
            .update({ status: 'pending' })
            .eq('id', tx.id)
            .eq('status', 'processing')
            .select('id')
            .maybeSingle();
          if (reopenError) {
            console.error('Could not reopen failed payout:', tx.reference, reopenError);
            stillPending++;
            results.push({ reference: tx.reference, outcome: 'reopen_failed', providerStatus });
          } else if (reopenedRow) {
            reopened++;
            results.push({ reference: tx.reference, outcome: 'reopened', providerStatus });
          } else {
            stillPending++;
            results.push({ reference: tx.reference, outcome: 'still_pending', providerStatus });
          }
          continue;
        }
        // 'pending' rows: refund atomically — row -> failed AND wallet
        // credited in one transaction.
        const { data: refundedTx, error: refundError } = await supabase.rpc('refund_failed_withdrawal', {
          p_reference: tx.reference,
          p_from_statuses: ['pending'],
        });
        if (!refundError && refundedTx) {
          refunded++;
          results.push({ reference: tx.reference, outcome: 'refunded', providerStatus });
        } else if (!refundError && !refundedTx) {
          // The RPC returned null without an error: the row was already
          // settled by the webhook (or another run). Fetch its actual
          // status and report it precisely — do not describe every
          // non-success status as already refunded.
          const { data: currentTx, error: currentTxError } = await supabase
            .from('transactions')
            .select('status')
            .eq('id', tx.id)
            .maybeSingle();
          if (currentTxError) {
            console.error('Could not read current transaction:', tx.reference, currentTxError);
            stillPending++;
            results.push({ reference: tx.reference, outcome: 'status_lookup_failed', providerStatus });
            continue;
          }
          const currentStatus = currentTx?.status ?? 'unknown';
          if (currentStatus === 'successful') {
            results.push({ reference: tx.reference, outcome: 'already_settled', providerStatus, currentStatus });
          } else if (currentStatus === 'failed') {
            refunded++;
            results.push({ reference: tx.reference, outcome: 'already_refunded', providerStatus, currentStatus });
          } else {
            stillPending++;
            results.push({ reference: tx.reference, outcome: 'still_pending', providerStatus, currentStatus });
          }
        } else {
          // Log the database error server-side; do not expose it in the
          // result — raw errors leak implementation details.
          console.error('Could not refund withdrawal:', tx.reference, refundError);
          stillPending++;
          results.push({ reference: tx.reference, outcome: 'refund_failed', providerStatus });
        }
      } else {
        // PENDING / IN_PROGRESS / UNKNOWN — leave it. The money might still
        // be in flight, and the webhook or a later check settles it.
        stillPending++;
        results.push({ reference: tx.reference, outcome: 'still_pending', providerStatus });
      }
    }

    return json({ checked: pending.length, settled, refunded, reopened, stillPending, results });
  } catch (error: any) {
    // Internal failures (provider, database) are 503, not 400: they may be
    // retried, and they are not client errors. Auth (401) and rate-limit
    // (429) responses are returned before this catch, so they keep their
    // own statuses. The message is generic — raw error details are logged
    // server-side only.
    console.error('Reconcile withdrawals error:', error);
    return json({ error: 'Unable to reconcile withdrawals. Try again shortly.' }, 503);
  }
});
