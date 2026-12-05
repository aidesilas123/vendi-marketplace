// supabase/functions/confirm-receipt/index.ts
//
// NEW — buyer confirms receipt and STARTS the 24-hour inspection window.
// This replaces the old confirm behaviour (the confirm page used to call
// release-escrow, paying the seller the moment the buyer tapped confirm).
// Under the new flow, confirming does NOT move any money:
//
//   buyer confirms -> the escrow stays 'pending', the function stamps
//   metadata.confirmed_at + metadata.inspection_ends_at (now + 24h, the
//   same window for every seller — verified or not) -> the money releases
//   automatically only when the window expires with no dispute (see
//   release-due-escrows, run by cron). A dispute raised inside the window
//   freezes the clock (raise-dispute flips the transaction to 'disputed',
//   so the sweep skips it).
//
// POST { transactionRef } with the buyer's JWT (verify_jwt = true).
// Returns { success: true, inspection_ends_at }.
//
// The seller is told by push (best effort — a failed push never fails
// the confirm). No money moves here, so a double-tap is harmless: the
// second call sees inspection_ends_at already set and returns 409.
//
// SCAFFOLDING: run `npx supabase functions new confirm-receipt` first,
// then replace the generated index.ts with this file. verify_jwt stays
// true (the default) — the function checks the caller is the buyer.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

// The inspection window: 24 hours, flat, for every seller.
// TEST ONLY (2026-11-18): 2 minutes so the flow can be tested end to end.
// REVERT BEFORE LAUNCH: back to 24 * 60 * 60 * 1000, and restore the
// "24-hour" wording in the seller push below and in the app
// (src/app/order/confirm/page.tsx, src/app/order/page.tsx,
// src/app/dispute/page.tsx — grep for "2-minute").
// TWIN FILE (audit A-L3): supabase/functions/confirm-handover/index.ts
// carries the SAME 2-minute value as its own INSPECTION_WINDOW_MS.
// Change the value in BOTH files together — reverting one and not the
// other silently splits the window by path. Do NOT put this constant in
// a shared module (deploy risk); this twin comment is the link.
const INSPECTION_WINDOW_MS = 2 * 60 * 1000;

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
    if (!res.ok) console.error('[confirm-receipt] send-push failed:', res.status, await res.text());
  } catch (e) {
    console.error('[confirm-receipt] send-push threw:', e);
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
    if (!transactionRef) throw new UserError('Transaction reference is required');

    // Only a real paid escrow hold can be confirmed (same guard as
    // release-escrow C3: a pending Monnify checkout 'debit' row is not
    // an escrow and must never start a window).
    const { data: transaction, error: txError } = await supabase
      .from('transactions')
      .select('*')
      .eq('reference', transactionRef)
      .eq('type', 'escrow_hold')
      .single();
    if (txError || !transaction) throw new UserError('Transaction not found');
    if (transaction.user_id !== user.id) {
      throw new UserError('Only the buyer can confirm receipt of this order');
    }
    if (transaction.status !== 'pending') {
      throw new UserError(`This order is already ${transaction.status} — it cannot be confirmed`);
    }

    const meta = (transaction.metadata ?? {}) as Record<string, unknown>;
    if (meta.inspection_ends_at) {
      return json({ success: false, error: 'Receipt was already confirmed — the inspection window is running' }, 409);
    }

    // A dispute already open on this order freezes everything: the buyer
    // cannot confirm while the admin is reviewing.
    const { data: openDispute } = await supabase
      .from('disputes')
      .select('id')
      .eq('transaction_ref', transactionRef)
      .in('status', ['open', 'under_review', 'awaiting_return'])
      .maybeSingle();
    if (openDispute) {
      throw new UserError('A dispute is open on this order — the admin is reviewing it');
    }

    const now = new Date();
    const inspectionEndsAt = new Date(now.getTime() + INSPECTION_WINDOW_MS);

    // Stamp the window. The status stays 'pending' on purpose: raise-dispute
    // only accepts 'pending' transactions, so the buyer can still dispute
    // inside the window, and the sweep only releases rows whose window has
    // expired. The conditional update (still 'pending' AND no window
    // stamped yet — A-L1) is the exactly-once guard against two devices
    // confirming at once: the last writer no longer silently extends the
    // window.
    const { data: stamped, error: stampError } = await supabase
      .from('transactions')
      .update({
        metadata: {
          ...meta,
          confirmed_at: now.toISOString(),
          inspection_ends_at: inspectionEndsAt.toISOString(),
        },
        updated_at: now.toISOString(),
      })
      .eq('id', transaction.id)
      .eq('status', 'pending')
      .is('metadata->>inspection_ends_at', null)
      .select('id');
    if (stampError) throw new UserError(`Could not start the inspection window: ${stampError.message}`);
    if (!stamped || stamped.length === 0) {
      // The stamp lost a race: re-read so the error says which — a window
      // already running, or the order already processed.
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

    // Tell the seller: the buyer confirmed, the 2-minute clock is running
    // (TEST ONLY — normally 24 hours), and the payout lands automatically
    // if no dispute is raised.
    const itemTitle = String(transaction.title ?? '').replace('Escrow Hold: ', '') || 'your item';
    if (transaction.seller_id) {
      await sendPush(supabaseUrl, serviceRoleKey, {
        userId: transaction.seller_id,
        type: 'order',
        title: 'Buyer confirmed receipt',
        body: `The 2-minute inspection window has started for "${itemTitle}". Your payout releases automatically if no dispute is raised.`,
        route: `/order?ref=${transactionRef}`,
        data: { transaction_ref: transactionRef, reference: transactionRef },
      });
    }

    return json({ success: true, inspection_ends_at: inspectionEndsAt.toISOString() });
  } catch (error: any) {
    console.error('[confirm-receipt] error:', error?.message ?? error);
    if (error instanceof UserError) return json({ success: false, error: error.message }, 400);
    return json({ success: false, error: 'Something went wrong. Please try again.' }, 400);
  }
});
