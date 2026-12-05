// supabase/functions/claim-handover/index.ts
//
// NEW (audit H-09) — the seller records that the item has been handed
// over, WITHOUT the buyer's code.
//
// The hole this closes: a buyer could meet the seller, take the item
// without ever using the handover code or confirming receipt, wait 24h,
// tap cancel, and get every naira back while keeping the item. Cancel
// was blocked only once inspection_ends_at existed, and only the buyer
// could create that stamp.
//
// This function is the seller-side signal: the seller taps "I handed
// over the item" on the order page, and the function stamps
// metadata.seller_handover_claimed_at on the escrow. From then on
// cancel-escrow (edge + the cancel_escrow_refund RPC) refuses the
// self-serve cancel and tells the buyer to raise a dispute or contact
// an admin instead. The dispute path stays open — a buyer with a real
// problem is never locked out, and the admin can still decide either
// way. The claim does NOT start the inspection window and does NOT move
// money: the payout clock still starts only when the buyer confirms
// receipt (or the seller confirms with the buyer's code).
//
// PRODUCT BEHAVIOUR CHANGE (flagged for Aide): before this, a seller
// who handed the item over outside the code flow had no protection at
// all; after this, a seller who taps the button blocks the buyer's
// self-serve cancel. The button is the seller's choice — an order
// where the seller never taps it behaves exactly as before.
//
// POST { transactionRef } with the seller's JWT (verify_jwt = true,
// the default). Idempotent: a second claim is a no-op success
// ({ success: true, already: true }). Returns
// { success: true, claimed_at }.
//
// No push is sent — the buyer learns the cancel is blocked from the
// cancel error itself, which points at the dispute path.
//
// SCAFFOLDING: run `npx supabase functions new claim-handover` first,
// then replace the generated index.ts with this file. Do NOT add a
// config.toml block by hand — the CLI adds it. verify_jwt stays true
// (the default) — the function checks the caller is the seller.
// NOTE (M-03): this folder also needs the deno.json the CLI scaffolds
// (copied from a sibling function, e.g. confirm-receipt/deno.json).
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

class UserError extends Error {}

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

    // Only a real paid escrow hold can be claimed, and only by its seller.
    const { data: transaction, error: txError } = await supabase
      .from('transactions')
      .select('*')
      .eq('reference', transactionRef)
      .eq('type', 'escrow_hold')
      .single();
    if (txError || !transaction) throw new UserError('Transaction not found');
    if (transaction.seller_id !== user.id) {
      throw new UserError('Only the seller can record the handover of this order');
    }
    if (transaction.status !== 'pending') {
      throw new UserError(`This order is already ${transaction.status} — it cannot be claimed`);
    }

    const meta = (transaction.metadata ?? {}) as Record<string, unknown>;

    // Idempotent: already claimed — a second tap is a no-op success.
    if (meta.seller_handover_claimed_at) {
      return json({ success: true, already: true, claimed_at: meta.seller_handover_claimed_at });
    }
    // Receipt already confirmed: cancel is already blocked by
    // inspection_ends_at, so the claim adds nothing — also a no-op.
    if (meta.inspection_ends_at) {
      return json({ success: true, already: true, claimed_at: meta.confirmed_at ?? null });
    }

    // Stamp the claim. The conditional update (still 'pending' AND no
    // claim stamped yet) is the exactly-once guard against two devices
    // claiming at once.
    const claimedAt = new Date().toISOString();
    const { data: stamped, error: stampError } = await supabase
      .from('transactions')
      .update({
        metadata: {
          ...meta,
          seller_handover_claimed_at: claimedAt,
        },
        updated_at: claimedAt,
      })
      .eq('id', transaction.id)
      .eq('status', 'pending')
      .is('metadata->>seller_handover_claimed_at', null)
      .select('id');
    if (stampError) throw new UserError(`Could not record the handover: ${stampError.message}`);
    if (!stamped || stamped.length === 0) {
      // The stamp lost a race: re-read — a claim stamped by the other
      // call is still a success, anything else is a real conflict.
      const { data: fresh } = await supabase
        .from('transactions')
        .select('metadata')
        .eq('id', transaction.id)
        .maybeSingle();
      const freshClaimedAt = (fresh?.metadata as Record<string, unknown> | undefined)?.seller_handover_claimed_at;
      if (freshClaimedAt) {
        return json({ success: true, already: true, claimed_at: freshClaimedAt });
      }
      return json({ success: false, error: 'This order was already confirmed or processed' }, 409);
    }

    return json({ success: true, claimed_at: claimedAt });
  } catch (error: any) {
    console.error('[claim-handover] error:', error?.message ?? error);
    if (error instanceof UserError) return json({ success: false, error: error.message }, 400);
    return json({ success: false, error: 'Something went wrong. Please try again.' }, 400);
  }
});
