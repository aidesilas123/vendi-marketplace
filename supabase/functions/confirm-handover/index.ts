// supabase/functions/confirm-handover/index.ts
//
// NEW — the seller confirms the forward handover with the buyer's
// 6-digit code, and the inspection window starts.
//
// Flow: the buyer paid and the two meet up. The buyer shows the code
// from their order page (get_or_create_handover_code minted it when the
// buyer opened the order — the seller never sees the code). The seller
// taps "Confirm handover" and types the code in. Only the code holder
// (the buyer) could have given it, so a match proves the item changed
// hands. On a match this function stamps metadata.confirmed_at +
// metadata.handed_over_at + metadata.inspection_ends_at (now + the
// inspection window) — the SAME stamp confirm-receipt makes, so the
// money releases automatically only when the window expires with no
// dispute (see release-due-escrows). The buyer can no longer cancel
// after this (cancel-escrow refuses once inspection_ends_at is set);
// a dispute raised inside the window still freezes the clock.
//
// A wrong code increments the row's attempts through the atomic
// increment_handover_attempts RPC (audit H-01 — a read-then-write
// counter let parallel guesses bypass the 5-guess lockout) and returns
// the tries left; 5 wrong attempts locks the code (further verifies
// refuse — the fallback is the existing confirm-receipt tap, so a lock
// never bricks a deal). Per-user / per-order / per-IP rate limits via
// check_rate_limit are defence in depth on top of the atomic counter.
// The code is single-use: once verified, used_at is set and it is
// never accepted again. If the window stamp then fails, the code is
// un-burned (audit H-03 symmetry) so a retry can run clean. A
// double-tap is harmless: the second call sees inspection_ends_at
// already set and returns 409. Expired codes (forward: 7 days from
// mint) are refused — the buyer opening the order again mints a fresh
// one.
//
// POST { transactionRef, code } with the seller's JWT (verify_jwt =
// true, the default). Returns { success: true, inspection_ends_at }.
//
// The buyer is told by push (best effort — a failed push never fails
// the confirm). No money moves here.
//
// SCAFFOLDING: run `npx supabase functions new confirm-handover` first,
// then replace the generated index.ts with this file. Do NOT add a
// config.toml block by hand — the CLI adds it. verify_jwt stays true
// (the default) — the function checks the caller is the seller.
// NOTE (M-03): this folder also needs the deno.json the CLI scaffolds
// (copied from a sibling function, e.g. confirm-receipt/deno.json) —
// without it the deployed function has no import map.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

// The inspection window: 24 hours, flat, for every seller.
// TEST ONLY (2026-11-18): 2 minutes so the flow can be tested end to end.
// REVERT BEFORE LAUNCH together with confirm-receipt: back to
// 24 * 60 * 60 * 1000, and restore the "24-hour" wording in the buyer
// push below and in the app (src/app/order/confirm/page.tsx,
// src/app/order/page.tsx, src/app/dispute/page.tsx — grep for "2-minute").
// TWIN FILE (audit A-L3): supabase/functions/confirm-receipt/index.ts
// carries the SAME 2-minute value as its own INSPECTION_WINDOW_MS.
// Change the value in BOTH files together — reverting one and not the
// other silently splits the window by path. Do NOT put this constant in
// a shared module (deploy risk); this twin comment is the link.
const INSPECTION_WINDOW_MS = 2 * 60 * 1000;

const MAX_CODE_ATTEMPTS = 5;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

class UserError extends Error {}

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
    limiter outage must not brick a real handover. The IP is SHA-256
    hashed before it lands in edge_rate_limits; the raw address is never
    stored. */
async function enforceCodeRateLimit(
  supabase: any,
  req: Request,
  userId: string,
  transactionRef: string,
) {
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? '';
  const checks: { fn: string; limit: number }[] = [
    { fn: 'confirm-handover', limit: 10 }, // per user, per hour
    { fn: `confirm-handover:ref:${transactionRef}`, limit: 10 }, // per order, per hour
  ];
  if (ip) {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip));
    const hex = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
    checks.push({ fn: `confirm-handover:ip:${hex}`, limit: 20 }); // per IP, per hour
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
        console.warn(`[confirm-handover] rate-limit RPC error for ${fn} — failing open:`, error.message);
      } else if (allowed === false) {
        throw new UserError('Too many attempts. Please try again later.');
      }
    } catch (e) {
      if (e instanceof UserError) throw e;
      console.warn(`[confirm-handover] rate-limit check failed for ${fn} — failing open:`, (e as any)?.message ?? e);
    }
  }
}

/** Best-effort push to one user (service-role call into send-push).
    A failed push is logged, never thrown — the confirm must not fail
    because a notification could not be delivered. */
async function sendPush(
  supabaseUrl: string,
  serviceRoleKey: string,
  args: { userId: string; type: string; title: string; body: string; route: string; data?: Record<string, string> },
) {
  try {
    const res = await fetch(`${supabaseUrl}/functions/v1/send-push`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${serviceRoleKey}`,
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
    if (!res.ok) console.error('[confirm-handover] send-push failed:', res.status, await res.text());
  } catch (e) {
    console.error('[confirm-handover] send-push threw:', e);
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  // codeBurned tracks whether THIS call marked the code used: if the
  // window stamp then fails, the code is un-burned (H-03 symmetry) so
  // a retry can run clean instead of hitting "already confirmed".
  let codeBurned = false;
  let codeRowId: string | null = null;

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(supabaseUrl, serviceRoleKey);

    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new UserError('Missing Authorization header');
    const { data: { user }, error: authError } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authError || !user) throw new UserError('Unauthorized access');

    const body = await req.json().catch(() => ({}));
    const transactionRef = String(body?.transactionRef ?? body?.transaction_ref ?? '').trim();
    const code = String(body?.code ?? '').trim();
    if (!transactionRef) throw new UserError('Transaction reference is required');
    if (!code) throw new UserError('Handover code is required');

    // Defence in depth (H-01): rate-limit verify attempts per user /
    // per order / per IP before the code is even read.
    await enforceCodeRateLimit(supabase, req, user.id, transactionRef);

    // Only a real paid escrow hold can be handed over (same guard as
    // confirm-receipt: a pending Monnify checkout 'debit' row is not
    // an escrow and must never start a window).
    const { data: transaction, error: txError } = await supabase
      .from('transactions')
      .select('*')
      .eq('reference', transactionRef)
      .eq('type', 'escrow_hold')
      .single();
    if (txError || !transaction) throw new UserError('Transaction not found');
    if (transaction.seller_id !== user.id) {
      throw new UserError('Only the seller can confirm the handover of this order');
    }
    if (transaction.status !== 'pending') {
      throw new UserError(`This order is already ${transaction.status} — it cannot be confirmed`);
    }

    const meta = (transaction.metadata ?? {}) as Record<string, unknown>;
    if (meta.inspection_ends_at) {
      return json({ success: false, error: 'Receipt was already confirmed — the inspection window is running' }, 409);
    }

    // A dispute already open on this order freezes everything: the
    // seller cannot confirm while the admin is reviewing.
    const { data: openDispute } = await supabase
      .from('disputes')
      .select('id')
      .eq('transaction_ref', transactionRef)
      .in('status', ['open', 'under_review', 'awaiting_return'])
      .maybeSingle();
    if (openDispute) {
      throw new UserError('A dispute is open on this order — the admin is reviewing it');
    }

    // The forward code row: minted by get_or_create_handover_code when
    // the buyer opened the order. No row means the buyer has not opened
    // it yet — the seller cannot confirm a code that does not exist.
    const { data: codeRow, error: codeError } = await supabase
      .from('handover_codes')
      .select('id, code, attempts, used_at, expires_at')
      .eq('transaction_ref', transactionRef)
      .eq('kind', 'handover')
      .maybeSingle();
    if (codeError || !codeRow) throw new UserError('No handover code for this order yet — the buyer needs to open the order first');
    codeRowId = codeRow.id;
    if (codeRow.used_at) {
      return json({ success: false, error: 'This handover was already confirmed' }, 409);
    }
    // M-02: forward codes expire 7 days after mint. An expired code is
    // refused — the buyer opening the order again mints a fresh one.
    if (codeRow.expires_at && new Date(codeRow.expires_at).getTime() <= Date.now()) {
      throw new UserError('This handover code has expired. Ask the buyer to open the order again — a fresh code is shown there');
    }
    if (Number(codeRow.attempts ?? 0) >= MAX_CODE_ATTEMPTS) {
      throw new UserError('Too many wrong codes — this handover code is locked. The buyer can confirm receipt in the app instead');
    }
    if (!constantTimeEqual(String(codeRow.code), code)) {
      // H-01: the increment is ONE atomic UPDATE (attempts = attempts + 1
      // WHERE attempts < 5 RETURNING attempts) inside the
      // increment_handover_attempts RPC. The lock is checked with the
      // RETURNED count, never with the value read above — parallel wrong
      // guesses can no longer all read the same counter and write back
      // the same +1.
      const { data: attemptsAfter, error: incError } = await supabase.rpc('increment_handover_attempts', { p_code_id: codeRow.id });
      if (incError) throw new UserError(`Could not verify the code: ${incError.message}`);
      if (attemptsAfter === null || attemptsAfter === undefined) {
        throw new UserError('Too many wrong codes — this handover code is locked. The buyer can confirm receipt in the app instead');
      }
      const remaining = MAX_CODE_ATTEMPTS - Number(attemptsAfter);
      throw new UserError(
        remaining > 0
          ? `Wrong code — ${remaining} ${remaining === 1 ? 'try' : 'tries'} left`
          : 'Wrong code — this handover code is now locked. The buyer can confirm receipt in the app instead',
      );
    }

    // Mark the code used FIRST (conditionally — still unused), so a
    // second caller verifying the same code aborts here instead of
    // stamping a second window.
    const { data: used, error: useError } = await supabase
      .from('handover_codes')
      .update({ used_at: new Date().toISOString() })
      .eq('id', codeRow.id)
      .is('used_at', null)
      .select('id');
    if (useError) throw new UserError(`Could not confirm the handover: ${useError.message}`);
    if (!used || used.length === 0) {
      return json({ success: false, error: 'This handover was already confirmed' }, 409);
    }
    codeBurned = true;

    const now = new Date();
    const inspectionEndsAt = new Date(now.getTime() + INSPECTION_WINDOW_MS);

    // Stamp the window — the same stamp confirm-receipt makes. The
    // status stays 'pending' on purpose: raise-dispute only accepts
    // 'pending' transactions, so the buyer can still dispute inside
    // the window, and the sweep only releases rows whose window has
    // expired. The conditional update (still 'pending' AND no window
    // stamped yet — A-L1) is the exactly-once guard against two devices
    // confirming at once: the last writer no longer silently extends
    // the window.
    const { data: stamped, error: stampError } = await supabase
      .from('transactions')
      .update({
        metadata: {
          ...meta,
          confirmed_at: now.toISOString(),
          handed_over_at: now.toISOString(),
          inspection_ends_at: inspectionEndsAt.toISOString(),
        },
        updated_at: now.toISOString(),
      })
      .eq('id', transaction.id)
      .eq('status', 'pending')
      .is('metadata->>inspection_ends_at', null)
      .select('id');
    if (stampError || !stamped || stamped.length === 0) {
      // H-03 symmetry: the stamp failed after the code was burned —
      // un-burn it so a retry can run clean.
      if (codeBurned && codeRowId) {
        await supabase.from('handover_codes').update({ used_at: null }).eq('id', codeRowId);
        codeBurned = false;
      }
      if (stampError) throw new UserError(`Could not start the inspection window: ${stampError.message}`);
      // The stamp lost a race: re-read so the error says which — a
      // window already running, or the order already processed.
      const { data: fresh } = await supabase
        .from('transactions')
        .select('metadata')
        .eq('id', transaction.id)
        .maybeSingle();
      if ((fresh?.metadata as Record<string, unknown> | undefined)?.inspection_ends_at) {
        return json({ success: false, error: 'Receipt was already confirmed — the inspection window is running' }, 409);
      }
      return json({ success: false, error: 'This order was already confirmed or processed' }, 409);
    }

    // Tell the buyer: the handover is confirmed, the 2-minute clock is
    // running (TEST ONLY — normally 24 hours), and the seller is paid
    // automatically if no dispute is raised.
    const itemTitle = String(transaction.title ?? '').replace('Escrow Hold: ', '') || 'your item';
    if (transaction.user_id) {
      await sendPush(supabaseUrl, serviceRoleKey, {
        userId: transaction.user_id,
        type: 'order',
        title: 'Handover confirmed — inspection started',
        body: `The seller confirmed the handover of "${itemTitle}". The 2-minute inspection window has started — raise a dispute in the app if the item is not as described.`,
        route: `/order?ref=${transactionRef}`,
        data: { transaction_ref: transactionRef, reference: transactionRef },
      });
    }

    return json({ success: true, inspection_ends_at: inspectionEndsAt.toISOString() });
  } catch (error: any) {
    console.error('[confirm-handover] error:', error?.message ?? error);
    if (error instanceof UserError) return json({ success: false, error: error.message }, 400);
    return json({ success: false, error: 'Something went wrong. Please try again.' }, 400);
  }
});
