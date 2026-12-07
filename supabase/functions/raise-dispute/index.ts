// supabase/functions/raise-dispute/index.ts
//
// Raise a dispute on a pending escrow_hold transaction. Either party
// may raise it: the buyer (as before) or the seller (new, audit
// round 2). A seller-raised dispute exists so a seller whose money is
// stuck - the buyer never showed up, never confirmed receipt, or went
// silent after the handover - can get the case in front of an admin
// instead of waiting with no path forward. It uses the same disputes
// table and the same statuses as a buyer dispute, and it freezes the
// transaction to 'disputed' in exactly the same way, so the money
// stays held until an admin decides.
//
// How a seller-raised dispute is distinguishable: the insert writes
// raised_by = 'seller' (buyer disputes write 'buyer'). buyer_id and
// seller_id on the row ALWAYS keep their original meaning - buyer_id
// is the transaction buyer (transactions.user_id), seller_id is the
// transaction seller - regardless of who raised it, so resolve-dispute,
// confirm-return and the dispute page keep reading the same columns.
// raised_by is the only new field. It needs the column added by
// supabase_notes/dispute-auto-escalation.sql: RUN THAT FILE BEFORE
// deploying this function, or the INSERT fails and the transaction
// status is rolled back to 'pending' (see step 5 below).
//
// What a seller dispute CANNOT do (the guard against a seller
// disputing their own payout release):
//   * It moves no money. Raising freezes the escrow; only
//     resolve-dispute (admin-only) moves money, and resolve-dispute
//     already refuses 'release' before the buyer confirmed receipt,
//     server-side, for every dispute. A seller raising a dispute
//     cannot pay themselves, before receipt or after it.
//   * It cannot fake buyer consent. The admin sees raised_by =
//     'seller' on the case, so a seller-raised dispute is never
//     mistaken for the buyer agreeing the item was received or the
//     deal should be released.
//   * It cannot use a buyer reason. Seller reasons are a separate
//     list (below); 'Item not as described' and the other buyer
//     reasons are rejected for a seller, so a seller cannot file a
//     complaint in the buyer's name.
//   * It cannot reopen a finished deal. The same guards as a buyer
//     dispute apply: the transaction must still be 'pending', and
//     once the inspection window has ended no dispute can be raised.
//     The partial unique index (dispute-single-open.sql) still
//     allows only one live dispute per order, so a seller cannot open
//     a second dispute while the buyer's is open, or vice versa.
//
// Seller reasons cover the stuck-seller cases only: the buyer did
// not show up, has not confirmed receipt, or is unresponsive. A
// seller who has the item back or wants a refund decision still goes
// through the admin the same way - this function only opens the case.
//
// POST { transactionRef, reason, description, images? } with the
// caller's JWT. Returns { success: true, raised_by }.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

/** Best-effort push to one user (service-role call into send-push).
    A failed push is logged, never thrown - the dispute is already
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
    // one of the options the app offers - anything else is rejected, so
    // the table only holds known reasons. Description is capped at 2000
    // chars; images at 3 https URLs (the app uploads at most 3 evidence
    // photos, each through upload-media, so a URL here must be one of
    // those - never an arbitrary string or a data: URL).
    // The reason list is split by raiser (step 3): a buyer reason
    // from a seller, or a seller reason from a buyer, is rejected.
    // The union check here only rejects reasons that belong to
    // neither list; the per-role check runs once the transaction
    // shows which party the caller is.
    const { transactionRef, reason, description, images } = await req.json();
    if (!transactionRef || !reason || !description) {
      throw new Error('Missing required dispute information');
    }
    const BUYER_REASONS = [
      'Item not as described',
      'Item is damaged or faulty',
      'Item never received',
      'Seller did not show up',
      'Wrong item delivered',
      'Other',
    ];
    const SELLER_REASONS = [
      'Buyer did not show up',
      'Buyer has not confirmed receipt',
      'Buyer is unresponsive',
      'Other',
    ];
    if (typeof reason !== 'string' || ![...BUYER_REASONS, ...SELLER_REASONS].includes(reason)) {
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

    // Security check: only a party to the transaction can dispute it -
    // the buyer (transactions.user_id) or the seller
    // (transactions.seller_id). A stranger, and a party disputing
    // their own payout release as if they were the other side, are
    // both rejected here: the raiser is whichever party the caller
    // actually is, and the reason list is that party's list.
    const isBuyer = transaction.user_id === user.id;
    const isSeller = transaction.seller_id === user.id;
    if (!isBuyer && !isSeller) {
      throw new Error('You do not have permission to dispute this transaction');
    }
    // A self-deal (buyer and seller the same user) cannot exist - the
    // checkout blocks buying your own listing - but if one ever did,
    // the caller is treated as the buyer, never as the seller raising
    // against themselves.
    const raisedBy = isBuyer ? 'buyer' : 'seller';
    const allowedReasons = raisedBy === 'buyer' ? BUYER_REASONS : SELLER_REASONS;
    if (!allowedReasons.includes(reason)) {
      throw new Error('Please choose a valid reason for the dispute');
    }

    // You can only dispute a pending transaction
    if (transaction.status !== 'pending') {
      throw new Error(`Cannot dispute a transaction that is already ${transaction.status}`);
    }

    // The inspection window is the only time a dispute can be raised. Without
    // this, a dispute raised in the gap between window end and the release
    // sweep (up to 15 min) would still be accepted - the deal is still
    // 'pending' until the sweep releases it. No window yet (not confirmed)
    // keeps the old behaviour: the button is still shown pre-confirm.
    // The same window rule applies to a seller dispute: a seller cannot
    // reopen a deal after the window ended to block a release.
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

    // 5. Insert the dispute record. buyer_id / seller_id keep their
    // original meaning regardless of who raised it; raised_by is what
    // tells the admin (and resolve-dispute) which side opened the
    // case. The column comes from dispute-auto-escalation.sql - if
    // that file has not been run yet, this INSERT fails and the
    // transaction status is rolled back below.
    const { error: insertError } = await supabase
      .from('disputes')
      .insert({
        transaction_ref: transactionRef,
        buyer_id: transaction.user_id,
        seller_id: transaction.seller_id,
        product_id: transaction.product_id,
        reason,
        description: cleanDescription,
        images: JSON.stringify(imageList),
        status: 'open',
        raised_by: raisedBy,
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

    // Tell the other party: a dispute was raised, the payout is frozen
    // until an admin decides. Best effort - never fails the raise.
    // Buyer-raised notifies the seller (as before); seller-raised
    // notifies the buyer, so the buyer knows the seller has asked an
    // admin to look at the order. Neither message promises a release:
    // the admin decides, and a seller-raised dispute is not buyer
    // consent to release.
    const otherPartyId = raisedBy === 'buyer' ? transaction.seller_id : transaction.user_id;
    if (otherPartyId && otherPartyId !== user.id) {
      const itemTitle = String((transaction as any).title ?? '').replace('Escrow Hold: ', '') || 'your item';
      let raiserName = raisedBy === 'buyer' ? 'The buyer' : 'The seller';
      try {
        const { data: raiser } = await supabase.from('users').select('full_name').eq('id', user.id).maybeSingle();
        if (raiser?.full_name) raiserName = String(raiser.full_name).split(' ')[0];
      } catch { /* name is a nicety, never block the notification */ }
      await sendPush(supabaseUrl, supabaseKey, {
        userId: otherPartyId,
        type: 'order',
        title: `A dispute was raised on "${itemTitle}"`,
        body: `${raiserName} raised a dispute on "${itemTitle}". The payout is frozen while an admin reviews it - the money stays held until the admin decides.`,
        route: `/order?ref=${transactionRef}`,
        data: { transaction_ref: transactionRef, reference: transactionRef },
      });
    }

    return new Response(
      JSON.stringify({ success: true, message: 'Dispute submitted and funds frozen.', raised_by: raisedBy }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 }
    );

  } catch (error: any) {
    return new Response(
      JSON.stringify({ error: error.message }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 }
    );
  }
});
