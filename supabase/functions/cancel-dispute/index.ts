// Supabase Edge Function: cancel-dispute
// Deploy via: supabase functions deploy cancel-dispute
// (or paste into the Supabase Dashboard > Edge Functions > New Function)
//
// Lets the buyer who raised a dispute cancel it while it is still 'open'.
// Marks the dispute 'withdrawn' and resumes the escrow (transaction -> 'pending').
// Requires: ALTER TYPE dispute_status ADD VALUE 'withdrawn';

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

/** Best-effort push to one user (service-role call into send-push).
    A failed push is logged, never thrown — the dispute is already
    cancelled, so a notification failure must never fail the cancel. */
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
    if (!res.ok) console.error('[cancel-dispute] send-push failed:', res.status, await res.text());
  } catch (e) {
    console.error('[cancel-dispute] send-push threw:', e);
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    // 1. Auth check
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(supabaseUrl, supabaseKey);

    const authHeader = req.headers.get('Authorization')!;
    if (!authHeader) throw new Error('Missing Authorization header');

    const { data: { user }, error: authError } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authError || !user) throw new Error('Unauthorized access');

    // 2. Parse request
    const { transactionRef } = await req.json();
    if (!transactionRef) {
      throw new Error('Missing transaction reference');
    }

    // 3. Find the dispute
    const { data: dispute, error: disputeError } = await supabase
      .from('disputes')
      .select('buyer_id, status')
      .eq('transaction_ref', transactionRef)
      .single();

    if (disputeError || !dispute) {
      throw new Error('Dispute not found');
    }

    // Security check: only the buyer who raised it can cancel it
    if (dispute.buyer_id !== user.id) {
      throw new Error('You do not have permission to cancel this dispute');
    }

    // Only open disputes can be cancelled — under review / resolved are admin territory
    if (dispute.status !== 'open') {
      throw new Error(`Cannot cancel a dispute that is already ${dispute.status}`);
    }

    // 4. Mark the dispute withdrawn (atomic: only if still 'open')
    const { data: updatedDispute, error: withdrawError } = await supabase
      .from('disputes')
      .update({ status: 'withdrawn', updated_at: new Date().toISOString() })
      .eq('transaction_ref', transactionRef)
      .eq('status', 'open')
      .select('id')
      .maybeSingle();

    if (withdrawError) throw new Error('Failed to cancel dispute');
    if (!updatedDispute) {
      return new Response(
        JSON.stringify({ error: 'Dispute is no longer open or was already resolved.' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 409 }
      );
    }

    // 5. Resume the escrow: transaction back to pending (atomic: only if still 'disputed')
    const { data: updatedTx, error: resumeError } = await supabase
      .from('transactions')
      .update({ status: 'pending', updated_at: new Date().toISOString() })
      .eq('reference', transactionRef)
      .eq('status', 'disputed')
      .select('id')
      .maybeSingle();

    if (resumeError || !updatedTx) {
      // Rollback the dispute status if the resume fails or no transaction was matched
      await supabase.from('disputes').update({ status: 'open', updated_at: new Date().toISOString() }).eq('transaction_ref', transactionRef);
      if (resumeError) throw new Error('Failed to resume transaction');
      return new Response(
        JSON.stringify({ error: 'Transaction is no longer disputed or was already resolved.' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 409 }
      );
    }

    // Tell the seller: the dispute is gone, the payout is unfrozen and the
    // deal is back to normal. Best effort — never fails the cancel. The
    // buyer did the cancelling, so they need no notification.
    try {
      const { data: tx } = await supabase.from('transactions').select('seller_id, title').eq('reference', transactionRef).maybeSingle();
      if (tx?.seller_id && tx.seller_id !== user.id) {
        const itemTitle = String((tx as any).title ?? '').replace('Escrow Hold: ', '') || 'your item';
        let buyerName = 'The buyer';
        try {
          const { data: buyer } = await supabase.from('users').select('full_name').eq('id', user.id).maybeSingle();
          if (buyer?.full_name) buyerName = String(buyer.full_name).split(' ')[0];
        } catch { /* name is a nicety, never block the notification */ }
        await sendPush(supabaseUrl, supabaseKey, {
          userId: tx.seller_id,
          type: 'order',
          title: `Dispute withdrawn on "${itemTitle}"`,
          body: `${buyerName} withdrew the dispute on "${itemTitle}". The payout is no longer frozen — the deal is back to normal.`,
          route: `/order?ref=${transactionRef}`,
          data: { transaction_ref: transactionRef, reference: transactionRef },
        });
      }
    } catch { /* notification is best-effort */ }

    return new Response(
      JSON.stringify({ success: true, message: 'Dispute cancelled and escrow resumed.' }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 }
    );

  } catch (error: any) {
    return new Response(
      JSON.stringify({ error: error.message }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 }
    );
  }
});
