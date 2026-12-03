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
// A wrong code increments the row's attempts and returns the tries
// left; 5 wrong attempts locks the code (further verifies refuse — the
// fallback is the existing confirm-receipt tap, so a lock never bricks
// a deal). The code is single-use: once verified, used_at is set and it
// is never accepted again. A double-tap is harmless: the second call
// sees inspection_ends_at already set and returns 409.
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
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

// The inspection window: 24 hours, flat, for every seller.
// TEST ONLY (2026-11-18, twin of confirm-receipt): 2 minutes so the
// flow can be tested end to end. REVERT BEFORE LAUNCH together with
// confirm-receipt: back to 24 * 60 * 60 * 1000, and restore the
// "24-hour" wording in the buyer push below and in the app
// (src/app/order/confirm/page.tsx, src/app/order/page.tsx,
// src/app/dispute/page.tsx — grep for "2-minute").
const INSPECTION_WINDOW_MS = 2 * 60 * 1000;

const MAX_CODE_ATTEMPTS = 5;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

class UserError extends Error {}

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
      .select('id, code, attempts, used_at')
      .eq('transaction_ref', transactionRef)
      .eq('kind', 'handover')
      .maybeSingle();
    if (codeError || !codeRow) throw new UserError('No handover code for this order yet — the buyer needs to open the order first');
    if (codeRow.used_at) {
      return json({ success: false, error: 'This handover was already confirmed' }, 409);
    }
    if (Number(codeRow.attempts ?? 0) >= MAX_CODE_ATTEMPTS) {
      throw new UserError('Too many wrong codes — this handover code is locked. The buyer can confirm receipt in the app instead');
    }
    if (String(codeRow.code) !== code) {
      const attempts = Number(codeRow.attempts ?? 0) + 1;
      await supabase
        .from('handover_codes')
        .update({ attempts })
        .eq('id', codeRow.id);
      const remaining = MAX_CODE_ATTEMPTS - attempts;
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

    const now = new Date();
    const inspectionEndsAt = new Date(now.getTime() + INSPECTION_WINDOW_MS);

    // Stamp the window — the same stamp confirm-receipt makes. The
    // status stays 'pending' on purpose: raise-dispute only accepts
    // 'pending' transactions, so the buyer can still dispute inside
    // the window, and the sweep only releases rows whose window has
    // expired. The conditional update (still 'pending') is the
    // exactly-once guard against two devices confirming at once.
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
      .select('id');
    if (stampError) throw new UserError(`Could not start the inspection window: ${stampError.message}`);
    if (!stamped || stamped.length === 0) {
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
