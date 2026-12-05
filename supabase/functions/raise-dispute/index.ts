import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

/** Best-effort push to one user (service-role call into send-push).
    A failed push is logged, never thrown — the dispute is already
    recorded, so a notification failure must never fail the raise. */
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
    if (!res.ok) console.error('[raise-dispute] send-push failed:', res.status, await res.text());
  } catch (e) {
    console.error('[raise-dispute] send-push threw:', e);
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

    // 2. Parse request + validate caps (audit L4). The reason must be
    // one of the options the app offers — anything else is rejected, so
    // the table only holds known reasons. Description is capped at 2000
    // chars; images at 3 https URLs (the app uploads at most 3 evidence
    // photos, each through upload-media, so a URL here must be one of
    // those — never an arbitrary string or a data: URL).
    const { transactionRef, reason, description, images } = await req.json();
    if (!transactionRef || !reason || !description) {
      throw new Error('Missing required dispute information');
    }
    const ALLOWED_REASONS = [
      'Item not as described',
      'Item is damaged or faulty',
      'Item never received',
      'Seller did not show up',
      'Wrong item delivered',
      'Other',
    ];
    if (typeof reason !== 'string' || !ALLOWED_REASONS.includes(reason)) {
      throw new Error('Please choose a valid reason for the dispute');
    }
    if (typeof description !== 'string' || description.trim().length === 0) {
      throw new Error('Please describe what went wrong');
    }
    const cleanDescription = description.trim().slice(0, 2000);
    const imageList = Array.isArray(images) ? images : [];
    if (imageList.length > 3) {
      throw new Error('At most 3 evidence photos can be attached');
    }
    for (const img of imageList) {
      if (typeof img !== 'string' || img.length > 500 || !img.startsWith('https://')) {
        throw new Error('Evidence photos must be uploaded image URLs');
      }
    }

    // 3. Find the original pending transaction to verify ownership
    const { data: transaction, error: txError } = await supabase
      .from('transactions')
      .select('user_id, seller_id, product_id, status, title, metadata')
      .eq('reference', transactionRef)
      .eq('type', 'escrow_hold')
      .single();

    if (txError || !transaction) {
      throw new Error('Transaction not found');
    }

    // Security check: Only the buyer who made the transaction can dispute it
    if (transaction.user_id !== user.id) {
      throw new Error('You do not have permission to dispute this transaction');
    }

    // You can only dispute a pending transaction
    if (transaction.status !== 'pending') {
      throw new Error(`Cannot dispute a transaction that is already ${transaction.status}`);
    }

    // The inspection window is the only time a dispute can be raised. Without
    // this, a dispute raised in the gap between window end and the release
    // sweep (up to 15 min) would still be accepted — the deal is still
    // 'pending' until the sweep releases it. No window yet (not confirmed)
    // keeps the old behaviour: the button is still shown pre-confirm.
    const inspectionEndsAt = (transaction as any)?.metadata?.inspection_ends_at as string | undefined;
    if (inspectionEndsAt && new Date(inspectionEndsAt).getTime() <= Date.now()) {
      throw new Error('The inspection window has ended. Disputes can only be raised while the window is open.');
    }

    // 4. Update the transaction status to 'disputed' to freeze the auto-cancel timer (atomic: only if still 'pending')
    const { data: updatedTx, error: updateError } = await supabase
      .from('transactions')
      .update({ status: 'disputed', updated_at: new Date().toISOString() })
      .eq('reference', transactionRef)
      .eq('status', 'pending')
      .select('id')
      .maybeSingle();

    if (updateError) throw new Error('Failed to freeze transaction');
    if (!updatedTx) {
      return new Response(
        JSON.stringify({ error: 'Transaction is no longer pending or was already released/cancelled.' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 409 }
      );
    }

    // 5. Insert the dispute record
    const { error: insertError } = await supabase
      .from('disputes')
      .insert({
        transaction_ref: transactionRef,
        buyer_id: user.id,
        seller_id: transaction.seller_id,
        product_id: transaction.product_id,
        reason,
        description: cleanDescription,
        images: JSON.stringify(imageList),
        status: 'open'
      });

    if (insertError) {
      // Rollback the transaction status if the dispute insert fails (atomic: only if still 'disputed')
      await supabase
        .from('transactions')
        .update({ status: 'pending', updated_at: new Date().toISOString() })
        .eq('reference', transactionRef)
        .eq('status', 'disputed');
      throw new Error('Failed to log dispute record');
    }

    // Tell the seller: a dispute was raised, the payout is frozen until
    // an admin decides. Best effort — never fails the raise.
    if (transaction.seller_id && transaction.seller_id !== user.id) {
      const itemTitle = String((transaction as any).title ?? '').replace('Escrow Hold: ', '') || 'your item';
      let buyerName = 'The buyer';
      try {
        const { data: buyer } = await supabase.from('users').select('full_name').eq('id', user.id).maybeSingle();
        if (buyer?.full_name) buyerName = String(buyer.full_name).split(' ')[0];
      } catch { /* name is a nicety, never block the notification */ }
      await sendPush(supabaseUrl, supabaseKey, {
        userId: transaction.seller_id,
        type: 'order',
        title: `A dispute was raised on "${itemTitle}"`,
        body: `${buyerName} raised a dispute on "${itemTitle}". The payout is frozen while an admin reviews it — the money stays held until the admin decides.`,
        route: `/order?ref=${transactionRef}`,
        data: { transaction_ref: transactionRef, reference: transactionRef },
      });
    }

    return new Response(
      JSON.stringify({ success: true, message: 'Dispute submitted and funds frozen.' }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 }
    );

  } catch (error: any) {
    return new Response(
      JSON.stringify({ error: error.message }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 }
    );
  }
});