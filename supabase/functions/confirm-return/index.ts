// supabase/functions/confirm-return/index.ts
//
// NEW — the buyer confirms the returned item is back with the seller
// (or an admin forces the release), and the refund finally moves.
//
// Flow: the admin decided 'refund' (resolve-dispute marked the dispute
// 'awaiting_return' and the money stayed held, and minted a 6-digit
// return code for the seller). The seller collects the item and reads
// the code out; the buyer types it in here — the code is the proof the
// item is back, because only the seller holding it could have given it.
// On a match the refund executes: item_price + buyer_fee_paid +
// gateway fee back to the buyer's wallet IN FULL (Vendi takes nothing
// on a refund — the terms promise the provider fee back too, Vendi
// absorbs it), the listing returns to ACTIVE, the dispute is resolved
// and the transaction is cancelled. If the buyer never shows up, the
// money stays held and nothing moves automatically — the admin keeps
// following up, and only the admin can force the release through this
// same function (with an admin_note, so the reason is on the record).
//
// This is the SECOND of the two automatic movements: money moves back to
// the buyer ONLY on the buyer's code confirmation (or an admin forcing
// it). No clock ever moves a refund.
//
// The money move is ATOMIC (audit M-05): one Postgres function,
// confirm_return_refund (supabase_notes/confirm-return-refund.sql),
// locks the hold + dispute + code rows, verifies the refund against
// the escrow snapshot, and does dispute-resolve + escrow-cancel +
// wallet credit + refund row + listing restore in ONE database
// transaction. The old multi-call flow with manual revert flags
// (txClaimed / disputeResolved / creditedBalance / ledgerWritten) is
// gone — a failure rolls everything back, so a retry runs cleanly and
// there is no "money moved but no ledger row" state to reconcile by
// hand.
//
// A wrong code increments attempts through the atomic
// increment_handover_attempts RPC (audit H-01) and returns the tries
// left; 5 wrong attempts locks the code — the fallback is an admin
// forcing the release, so a lock never bricks the deal. Return codes
// expire 30 days after mint. If the refund RPC fails after the code
// was marked used, the code is un-burned (audit H-03) so a retry can
// run clean.
//
// POST { transaction_ref, code?, admin_note? } with the buyer's JWT
// (confirming with the seller's return code) or an admin's JWT.
// verify_jwt = false — the function does its own getUser + buyer-or-
// admin check, like resolve-dispute.
//
// SCAFFOLDING: run `npx supabase functions new confirm-return` first,
// then replace the generated index.ts with this file. Then set
// verify_jwt = false in config.toml for this function (the CLI default
// is true — the function validates the JWT itself).
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const supabase = createClient(supabaseUrl, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

const MAX_CODE_ATTEMPTS = 5;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

/** Constant-time code compare (audit A-L2, optional hardening): no early
    exit on length or on the first differing digit. The "N tries left"
    message stays — it is deliberate UX, and the 5-attempt atomic lockout
    is the real defence. */
function constantTimeEqual(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/** Defence in depth for the 5-guess lockout (audit H-01): per-user,
    per-order and per-IP rate limits via the check_rate_limit RPC
    (supabase_notes/rate-limit.sql). Fail-open on RPC error, same pattern
    as resolve-account — the atomic increment is the real guard; a
    limiter outage must not brick a real return. The IP is SHA-256
    hashed before it lands in edge_rate_limits; the raw address is never
    stored. */
async function enforceCodeRateLimit(
  req: Request,
  userId: string,
  transactionRef: string,
) {
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? '';
  const checks: { fn: string; limit: number }[] = [
    { fn: 'confirm-return', limit: 10 }, // per user, per hour
    { fn: `confirm-return:ref:${transactionRef}`, limit: 10 }, // per order, per hour
  ];
  if (ip) {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip));
    const hex = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
    checks.push({ fn: `confirm-return:ip:${hex}`, limit: 20 }); // per IP, per hour
  }
  for (const { fn, limit } of checks) {
    try {
      const { data: allowed, error } = await supabase.rpc('check_rate_limit', {
        p_user_id: userId,
        p_fn: fn,
        p_limit: limit,
        p_window_minutes: 60,
      });
      if (error) {
        console.warn(`[confirm-return] rate-limit RPC error for ${fn} — failing open:`, error.message);
      } else if (allowed === false) {
        throw new Error('Too many attempts. Please try again later.');
      }
    } catch (e: any) {
      if (e?.message === 'Too many attempts. Please try again later.') throw e;
      console.warn(`[confirm-return] rate-limit check failed for ${fn} — failing open:`, e?.message ?? e);
    }
  }
}

/** Best-effort push to one user (service-role call into send-push). */
async function sendPush(
  args: { userId: string; type: string; title: string; body: string; route: string; data?: Record<string, string> },
) {
  try {
    const res = await fetch(`${supabaseUrl}/functions/v1/send-push`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        user_id: args.userId,
        type: args.type,
        title: args.title,
        body: args.body,
        route: args.route,
        data: args.data ?? {},
      }),
    });
    if (!res.ok) console.error('[confirm-return] send-push failed:', res.status, await res.text());
  } catch (e) {
    console.error('[confirm-return] send-push threw:', e);
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  // codeBurned tracks whether THIS call marked the return code used: if
  // the refund RPC then fails, the code is un-burned (H-03) so a retry
  // can run clean instead of hitting "already confirmed".
  let codeBurned = false;
  let codeRowId: string | null = null;
  let transactionRef = '';

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new Error('Missing Authorization header');
    const { data: { user }, error: authError } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authError || !user) throw new Error('Unauthorized access');

    const body = await req.json().catch(() => ({}));
    transactionRef = String(body?.transaction_ref ?? body?.transactionRef ?? '');
    const adminNote = String(body?.admin_note ?? '').trim();
    if (!transactionRef) throw new Error('transaction_ref is required');

    // Load the escrow and its dispute. Only a disputed escrow whose
    // dispute is awaiting the return can be confirmed.
    const { data: transaction, error: txError } = await supabase
      .from('transactions')
      .select('*')
      .eq('reference', transactionRef)
      .eq('type', 'escrow_hold')
      .single();
    if (txError || !transaction) throw new Error('Transaction not found');
    if (transaction.status !== 'disputed') {
      throw new Error(`Cannot confirm a return on a transaction that is ${transaction.status}`);
    }

    // H-02: select the dispute by status (latest non-terminal one),
    // never maybeSingle() — a second dispute on the same order (raised
    // after a dismiss) used to make maybeSingle error and wedge the
    // whole refund path. The partial unique index in
    // dispute-single-open.sql guarantees at most one live dispute per
    // order, but the ordered select stays correct even before it runs.
    const { data: disputeRows, error: disputeError } = await supabase
      .from('disputes')
      .select('status')
      .eq('transaction_ref', transactionRef)
      .in('status', ['open', 'under_review', 'awaiting_return'])
      .order('created_at', { ascending: false })
      .limit(1);
    if (disputeError) throw new Error('Dispute not found');
    const dispute = disputeRows?.[0];
    if (!dispute) throw new Error('Dispute not found');
    if (dispute.status !== 'awaiting_return') {
      throw new Error(`This dispute is ${dispute.status} — the admin has not decided a refund yet`);
    }

    // Caller must be the buyer of this deal (confirming with the
    // seller's return code) or an admin (forcing the release after
    // follow-up). Anyone else — including the seller — is refused: the
    // code is the proof the item is back, and only the seller holding
    // it could have given the code to the buyer.
    const code = String(body?.code ?? '').trim();
    const isBuyer = user.id === transaction.user_id;
    let isAdmin = false;
    if (!isBuyer) {
      const { data: caller } = await supabase
        .from('users')
        .select('is_admin')
        .eq('id', user.id)
        .maybeSingle();
      isAdmin = !!caller?.is_admin;
      if (!isAdmin) throw new Error('Only the buyer (with the seller\'s code) or an admin can confirm the return');
      if (!adminNote) throw new Error('An admin forcing the release must give a reason (admin_note)');
    }
    const confirmedBy = isBuyer ? 'buyer_code' : 'admin';

    // Verify the return code BEFORE any money moves (buyer path only).
    // The code row was minted by resolve-dispute when the admin decided
    // the refund. A wrong code increments attempts through the atomic
    // RPC and errors; 5 wrong attempts locks the code — the fallback is
    // an admin forcing the release, so a lock never bricks the deal. On
    // a match the code is marked used (conditionally — still unused)
    // before the refund RPC runs.
    if (isBuyer) {
      if (!code) throw new Error('Return code is required — ask the seller to read it out');

      // Defence in depth (H-01): rate-limit verify attempts per user /
      // per order / per IP before the code is even read.
      await enforceCodeRateLimit(req, user.id, transactionRef);

      const { data: codeRow, error: codeError } = await supabase
        .from('handover_codes')
        .select('id, code, attempts, used_at, expires_at')
        .eq('transaction_ref', transactionRef)
        .eq('kind', 'return')
        .maybeSingle();
      if (codeError || !codeRow) throw new Error('No return code for this order yet');
      codeRowId = codeRow.id;
      if (codeRow.used_at) throw new Error('This return was already confirmed');
      // M-02: return codes expire 30 days after mint. An expired code is
      // refused — the admin force path is the fallback.
      if (codeRow.expires_at && new Date(codeRow.expires_at).getTime() <= Date.now()) {
        throw new Error('This return code has expired. Contact the admin — they can force the release');
      }
      if (Number(codeRow.attempts ?? 0) >= MAX_CODE_ATTEMPTS) {
        throw new Error('Too many wrong codes — this return code is locked. Contact the admin');
      }
      if (!constantTimeEqual(String(codeRow.code), code)) {
        // H-01: the increment is ONE atomic UPDATE inside the
        // increment_handover_attempts RPC. The lock is checked with the
        // RETURNED count, never with the value read above.
        const { data: attemptsAfter, error: incError } = await supabase.rpc('increment_handover_attempts', { p_code_id: codeRow.id });
        if (incError) throw new Error(`Could not verify the code: ${incError.message}`);
        if (attemptsAfter === null || attemptsAfter === undefined) {
          throw new Error('Too many wrong codes — this return code is locked. Contact the admin');
        }
        const remaining = MAX_CODE_ATTEMPTS - Number(attemptsAfter);
        throw new Error(
          remaining > 0
            ? `Wrong code — ${remaining} ${remaining === 1 ? 'try' : 'tries'} left`
            : 'Wrong code — this return code is now locked. Contact the admin',
        );
      }
      const { data: used, error: useError } = await supabase
        .from('handover_codes')
        .update({ used_at: new Date().toISOString() })
        .eq('id', codeRow.id)
        .is('used_at', null)
        .select('id');
      if (useError) throw new Error(`Could not confirm the return: ${useError.message}`);
      if (!used || used.length === 0) throw new Error('This return was already confirmed');
      codeBurned = true;
    }

    // Refund the buyer in FULL: item price + the fee they paid on top +
    // the gateway fee (M-16 — the terms promise the provider fee back in
    // full, Vendi absorbs it). gateway_total comes from the escrow
    // metadata; wallet-funded holds carry none, so it falls back to 0
    // and the refund is item price + buyer fee. The RPC re-verifies this
    // amount against the snapshot and rejects on mismatch.
    const meta = transaction.metadata ?? {};
    const gatewayTotal = Number(meta.gateway_total ?? 0);
    const refundAmount = Number(meta.item_price ?? 0) + Number(meta.buyer_fee_paid ?? 0) + (Number.isFinite(gatewayTotal) ? gatewayTotal : 0);
    if (!Number.isFinite(refundAmount) || refundAmount <= 0) {
      throw new Error('This escrow has an invalid amount. Contact support.');
    }

    // Atomic refund (M-05): the confirm_return_refund RPC does
    // dispute-resolve + escrow-cancel + wallet credit + refund row +
    // listing restore in ONE database transaction. A failure means
    // nothing moved and a retry runs cleanly — there is nothing to
    // revert here. The refund reference is random per call (L5), never
    // the deterministic RFND-<transactionRef>.
    const refundRef = `RFND-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`;
    const { data: refunded, error: rpcError } = await supabase.rpc('confirm_return_refund', {
      p_transaction_id: transaction.id,
      p_resolver_id: user.id,
      p_admin_note: isAdmin ? adminNote : '',
      p_refund_amount: refundAmount,
      p_refund_reference: refundRef,
      p_confirmed_by: confirmedBy,
    });
    if (rpcError || !refunded) {
      // H-03: the RPC failed after the code was burned — un-burn it so
      // a retry can run clean instead of hitting "already confirmed".
      if (codeBurned && codeRowId) {
        await supabase.from('handover_codes').update({ used_at: null }).eq('id', codeRowId);
        codeBurned = false;
      }
      throw new Error(rpcError?.message || 'Failed to process the refund');
    }

    // Tell both parties the case is closed.
    const itemTitle = String(transaction.title ?? '').replace('Escrow Hold: ', '') || 'the item';
    await sendPush({
      userId: transaction.user_id,
      type: 'dispute',
      title: `₦${refundAmount.toLocaleString()} refunded to your wallet`,
      body: confirmedBy === 'buyer_code'
        ? `You confirmed the return of "${itemTitle}" with the seller's code. You have been refunded in full.`
        : `The seller confirmed "${itemTitle}" is back with them. You have been refunded in full.`,
      route: `/dispute?ref=${transactionRef}`,
      data: { transaction_ref: transactionRef, reference: transactionRef },
    });
    if (transaction.seller_id) {
      await sendPush({
        userId: transaction.seller_id,
        type: 'dispute',
        title: 'Return confirmed — dispute closed',
        body: confirmedBy === 'buyer_code'
          ? `The buyer confirmed the return of "${itemTitle}" with your code. The buyer has been refunded in full and the case is closed.`
          : `Thanks for confirming "${itemTitle}" is back with you. The buyer has been refunded in full and the case is closed.`,
        route: `/dispute?ref=${transactionRef}`,
        data: { transaction_ref: transactionRef, reference: transactionRef },
      });
    }

    return json({ success: true, resolution: 'refund', refund: refundAmount, confirmed_by: confirmedBy });
  } catch (error: any) {
    console.error('[confirm-return] error:', error?.message ?? error);
    return json({ success: false, error: error?.message ?? 'Could not confirm the return' }, 400);
  }
});
