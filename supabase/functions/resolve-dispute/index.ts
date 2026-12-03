// supabase/functions/resolve-dispute/index.ts
//
// NEW — admin-only dispute resolution. There was no code for this before:
// frozen money was moved by hand in the dashboard, with no exactly-once
// guard, no audit row, and no check that the resolver is an admin.
//
// POST { transaction_ref, resolution: 'release' | 'refund' | 'dismiss',
// admin_note? } with the admin's JWT. Requires users.is_admin = true
// for the caller. admin_note is the admin's written reason for the
// decision — stored on the dispute (admin_notes) and included in the
// notifications to both parties, so the case has a permanent record of
// what was decided and why.
//
// Two kinds of dispute reach this function, and they are NOT resolved
// the same way — the split is whether the buyer confirmed receipt
// (transaction.metadata.inspection_ends_at is set):
//   BEFORE RECEIPT (no confirmation yet): the buyer paid but says the
//     seller never handed the item over. 'release' is FORBIDDEN here —
//     it would pay a seller who may never have delivered. 'refund'
//     pays the buyer back IN FULL immediately: there is nothing to
//     return, so no awaiting_return step. 'dismiss' rejects the dispute
//     and the deal resumes, still waiting for confirmation.
//   IN INSPECTION (receipt confirmed): the buyer has the item.
//     'release' pays the seller (buyer keeps the item). 'refund' only
//     DECIDES the refund — the dispute goes to 'awaiting_return' and a
//     6-digit return code is minted for the seller; the money moves
//     only when the buyer confirms the return with that code
//     (confirm-return executes it: item price + buyer fee back to the
//     buyer's wallet in full, listing back to ACTIVE). 'dismiss'
//     rejects the dispute and the inspection window continues.
// Nothing moves automatically on a dispute — a human decides, and the
// refund moves only when the buyer confirms the return with the
// seller's code (or an admin forcing it through confirm-return),
// except the before-receipt refund above, where there is no item to
// return.
//
// Atomic money moves (ChatGPT audit: non-atomic money moves). The
// money-moving paths ('release' and the before-receipt 'refund') call
// one Postgres function each (resolve_dispute_release /
// resolve_dispute_refund) that claims the escrow, marks the dispute
// resolved, moves the money and writes the ledger row in ONE database
// transaction — either all of it happens or none does. A failure throws
// before any money moves, so an admin retry runs cleanly. The
// in-inspection 'refund' path claims nothing — it mints the return
// code and only records the decision ('awaiting_return'); the money
// moves in confirm-return.
// 'dismiss' claims nothing either — its dispute update is conditional
// on the row still being 'open' / 'under_review', and that condition is
// its exactly-once guard.
//
// SCAFFOLDING: run `npx supabase functions new resolve-dispute` first,
// then replace the generated index.ts with this file (no deno.json is
// shipped here — the user scaffolds functions with the CLI).
// ASSUMPTION: disputes has resolved_by / resolved_at columns. If they do
// not exist yet, the resolve update errors and the function aborts safely
// (no money moves) — add the columns before use. TEST BEFORE USE: this is
// new code with no production history.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const supabase = createClient(supabaseUrl, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

/**
 * Atomic dispute release (ChatGPT audit: non-atomic money moves). Marks
 * the dispute resolved, marks the escrow successful, credits the seller's
 * pending_balance and inserts the payout row in one database transaction
 * (see supabase_notes/resolve-dispute-release.sql). A failure throws
 * before any money moves.
 */
async function resolveDisputeRelease(args: {
  transactionId: string;
  adminId: string;
  adminNote: string;
  payoutAmount: number;
  itemPrice: number;
  sellerFee: number;
  paymentMethod: string;
  availableAt: string;
  creditReference: string;
}): Promise<{ credit_id: string; credit_ref: string; payout: number; duplicate: boolean }> {
  const { data, error } = await supabase.rpc('resolve_dispute_release', {
    p_transaction_id: args.transactionId,
    p_admin_id: args.adminId,
    p_admin_note: args.adminNote,
    p_payout_amount: args.payoutAmount,
    p_item_price: args.itemPrice,
    p_seller_fee: args.sellerFee,
    p_payment_method: args.paymentMethod,
    p_available_at: args.availableAt,
    p_credit_reference: args.creditReference,
  });
  if (error || !data) throw new Error(error?.message || 'Failed to release payout');
  return data as { credit_id: string; credit_ref: string; payout: number; duplicate: boolean };
}

/**
 * Atomic before-receipt dispute refund (ChatGPT audit: non-atomic money
 * moves). Marks the dispute resolved, cancels the escrow, credits the
 * buyer, inserts the refund row and restores the listing in one database
 * transaction (see supabase_notes/resolve-dispute-refund.sql). A failure
 * throws before any money moves.
 */
async function resolveDisputeRefund(args: {
  transactionId: string;
  adminId: string;
  adminNote: string;
  refundAmount: number;
  itemPrice: number;
  buyerFee: number;
}): Promise<{ refund_id: string; refund_ref: string; refund: number; duplicate: boolean }> {
  const { data, error } = await supabase.rpc('resolve_dispute_refund', {
    p_transaction_id: args.transactionId,
    p_admin_id: args.adminId,
    p_admin_note: args.adminNote,
    p_refund_amount: args.refundAmount,
    p_item_price: args.itemPrice,
    p_buyer_fee: args.buyerFee,
  });
  if (error || !data) throw new Error(error?.message || 'Failed to refund buyer');
  return data as { refund_id: string; refund_ref: string; refund: number; duplicate: boolean };
}

// Monnify settlement (copied from release-escrow): a bank transfer settles
// the same day by 22:00 WAT, a card the next day (T+1, excluding weekends),
// and a wallet-funded payout at once (the money was already settled when
// the buyer funded their wallet).
// Disputes are usually resolved days after payment, so available_at is
// normally already in the past — the payout is withdrawable at once.
function settlementTime(paymentMethod: string, paidAt: Date): Date {
  const method = String(paymentMethod ?? '').toUpperCase();
  if (method === 'WALLET') return paidAt;
  const isTransfer = method.includes('TRANSFER');
  if (isTransfer) {
    const today = new Date(Date.UTC(paidAt.getUTCFullYear(), paidAt.getUTCMonth(), paidAt.getUTCDate(), 21, 0, 0));
    return paidAt.getTime() >= today.getTime() ? paidAt : today;
  }
  const next = new Date(Date.UTC(paidAt.getUTCFullYear(), paidAt.getUTCMonth(), paidAt.getUTCDate() + 1, 21, 0, 0));
  const day = next.getUTCDay();
  if (day === 6) next.setUTCDate(next.getUTCDate() + 2);
  else if (day === 0) next.setUTCDate(next.getUTCDate() + 1);
  return next;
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
    if (!res.ok) console.error('[resolve-dispute] send-push failed:', res.status, await res.text());
  } catch (e) {
    console.error('[resolve-dispute] send-push threw:', e);
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  // disputeOriginalStatus is kept for the 'dismiss' rollback below; the
  // money-moving paths no longer need bookkeeping — the RPCs are atomic,
  // so a failure means nothing moved and an admin retry runs cleanly.
  let disputeOriginalStatus: string | null = null;
  let payoutAmount = 0;
  let refundAmount = 0;
  let transactionRef = '';

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new Error('Missing Authorization header');
    const { data: { user }, error: authError } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authError || !user) throw new Error('Unauthorized access');

    // Admin-only: the caller's users row must have is_admin = true.
    const { data: caller, error: callerError } = await supabase
      .from('users')
      .select('is_admin')
      .eq('id', user.id)
      .maybeSingle();
    if (callerError || !caller?.is_admin) {
      return json({ success: false, error: 'Admin access required' }, 403);
    }

    const body = await req.json().catch(() => ({}));
    transactionRef = String(body?.transaction_ref ?? '');
    const resolution = String(body?.resolution ?? '');
    // The admin's written reason (max 500 chars). Stored on the dispute
    // and quoted in the notifications, so the decision is on the record.
    const adminNote = String(body?.admin_note ?? '').trim().slice(0, 500);
    const withNote = (s: string) => adminNote ? `${s} (Admin note: ${adminNote})` : s;
    if (!transactionRef) throw new Error('transaction_ref is required');
    if (resolution !== 'release' && resolution !== 'refund' && resolution !== 'dismiss') {
      throw new Error("resolution must be 'release', 'refund' or 'dismiss'");
    }

    // Load the escrow and its dispute. Only a disputed escrow can be resolved.
    const { data: transaction, error: txError } = await supabase
      .from('transactions')
      .select('*')
      .eq('reference', transactionRef)
      .eq('type', 'escrow_hold')
      .single();
    if (txError || !transaction) throw new Error('Transaction not found');
    if (transaction.status !== 'disputed') {
      throw new Error(`Cannot resolve a transaction that is ${transaction.status}`);
    }

    const { data: dispute, error: disputeError } = await supabase
      .from('disputes')
      .select('status')
      .eq('transaction_ref', transactionRef)
      .maybeSingle();
    if (disputeError || !dispute) throw new Error('Dispute not found');
    disputeOriginalStatus = dispute.status;

    const meta = transaction.metadata ?? {};
    // Before receipt = the buyer never confirmed (no inspection window
    // was ever stamped). In inspection = receipt confirmed, window set.
    const isPreConfirm = !meta.inspection_ends_at;
    // Releasing payment before receipt is forbidden, server-side: the
    // seller may never have handed the item over. The dashboard hides
    // the option, but the guard lives here — an admin calling the
    // function directly cannot pay a seller for an undelivered item.
    if (resolution === 'release' && isPreConfirm) {
      throw new Error('Cannot release payment — the buyer has not confirmed receipt yet. Refund the buyer or dismiss the dispute instead.');
    }
    payoutAmount = Number(meta.item_price ?? 0) - Number(meta.seller_fee_owed ?? 0);
    refundAmount = Number(meta.item_price ?? 0) + Number(meta.buyer_fee_paid ?? 0);
    // 'dismiss' moves no money, so it needs no valid amount; release and
    // refund do.
    const amount = resolution === 'release' ? payoutAmount : refundAmount;
    if (resolution !== 'dismiss' && (!Number.isFinite(amount) || amount <= 0)) {
      throw new Error('This escrow has an invalid amount. Contact support.');
    }

    // 'refund' IN INSPECTION — the buyer has the item, but NO money moves
    // here. A 6-digit return code is minted for the seller and the
    // dispute is marked 'awaiting_return' (the decision record); only
    // the buyer confirming the return with the seller's code
    // (confirm-return) moves the refund. The transaction stays
    // 'disputed' (money held) and the listing stays SOLD until the
    // refund executes. (A BEFORE-RECEIPT refund does not come here — it
    // goes through the claim flow below and pays out immediately, because
    // there is no item to return.) The conditional update (only from
    // 'open' / 'under_review') is the exactly-once guard: a second admin
    // deciding the same dispute aborts here. Notifications are best
    // effort — a failed push never fails the decision.
    if (resolution === 'refund' && !isPreConfirm) {
      // Mint the return code FIRST, before the decision is recorded:
      // the seller shows it to the buyer when the item is handed back,
      // and the buyer confirming with it (confirm-return) is what moves
      // the refund. A failed insert aborts before the dispute is
      // marked — an orphan code row is harmless if the dispute update
      // then fails.
      const returnCode = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
      const { error: codeError } = await supabase
        .from('handover_codes')
        .insert({
          transaction_id: transaction.id,
          transaction_ref: transactionRef,
          kind: 'return',
          buyer_id: transaction.user_id,
          seller_id: transaction.seller_id,
          code: returnCode,
        });
      if (codeError) throw new Error(`Failed to create the return code: ${codeError.message}`);

      const nowIso = new Date().toISOString();
      const awaitingUpdate: Record<string, unknown> = {
        status: 'awaiting_return',
        updated_at: nowIso,
      };
      if (adminNote) awaitingUpdate.admin_notes = adminNote;
      const { data: awaiting, error: awaitingError } = await supabase
        .from('disputes')
        .update(awaitingUpdate)
        .eq('transaction_ref', transactionRef)
        .in('status', ['open', 'under_review'])
        .select('id');
      if (awaitingError) throw new Error(`Failed to record the refund decision: ${awaitingError.message}`);
      if (!awaiting || awaiting.length === 0) {
        throw new Error('This dispute has already been decided');
      }

      const itemTitle = String(transaction.title ?? '').replace('Escrow Hold: ', '') || 'the item';
      if (transaction.seller_id) {
        await sendPush({
          userId: transaction.seller_id,
          type: 'dispute',
          title: 'Return requested — collect your item',
          body: withNote(`The admin decided the buyer should be refunded ₦${refundAmount.toLocaleString()} in full. Please arrange to collect "${itemTitle}" — your 6-digit return code is shown in the app. Read it out to the buyer once you have the item back; the buyer confirming with it is what moves the refund.`),
          route: `/dispute?ref=${transactionRef}`,
          data: { transaction_ref: transactionRef, reference: transactionRef },
        });
      }
      await sendPush({
        userId: transaction.user_id,
        type: 'dispute',
        title: 'Dispute decided in your favour',
        body: withNote(`The admin decided you should be refunded ₦${refundAmount.toLocaleString()} in full. The seller has been asked to collect "${itemTitle}" — once you confirm the return with the seller's code, the refund goes straight to your wallet.`),
        route: `/dispute?ref=${transactionRef}`,
        data: { transaction_ref: transactionRef, reference: transactionRef },
      });

      return json({ success: true, resolution: 'refund', awaiting_return: true, refund: refundAmount });
    }

    // 'dismiss' — the dispute was baseless: the deal resumes as if it
    // never happened, and no money moves. The dispute update is the
    // exactly-once guard; if the transaction cannot be resumed after it,
    // the dispute is rolled back so the case is never left half-decided.
    // Before receipt the deal waits for confirmation again; in inspection
    // the window simply continues.
    if (resolution === 'dismiss') {
      const nowIso = new Date().toISOString();
      const dismissUpdate: Record<string, unknown> = {
        status: 'resolved',
        resolved_by: user.id,
        resolved_at: nowIso,
        updated_at: nowIso,
      };
      if (adminNote) dismissUpdate.admin_notes = adminNote;
      const { data: dismissed, error: dismissError } = await supabase
        .from('disputes')
        .update(dismissUpdate)
        .eq('transaction_ref', transactionRef)
        .in('status', ['open', 'under_review'])
        .select('id');
      if (dismissError) throw new Error(`Failed to dismiss dispute: ${dismissError.message}`);
      if (!dismissed || dismissed.length === 0) {
        throw new Error('This dispute has already been decided');
      }
      const { data: resumed, error: resumeError } = await supabase
        .from('transactions')
        .update({ status: 'pending', updated_at: nowIso })
        .eq('id', transaction.id)
        .eq('status', 'disputed')
        .select('id');
      if (resumeError || !resumed || resumed.length === 0) {
        await supabase
          .from('disputes')
          .update({ status: disputeOriginalStatus, resolved_by: null, resolved_at: null, updated_at: new Date().toISOString() })
          .eq('transaction_ref', transactionRef);
        throw new Error('Failed to resume the transaction');
      }

      const itemTitle = String(transaction.title ?? '').replace('Escrow Hold: ', '') || 'the item';
      await sendPush({
        userId: transaction.user_id,
        type: 'dispute',
        title: 'Dispute dismissed — transaction resumed',
        body: withNote(isPreConfirm
          ? `The admin reviewed your dispute on "${itemTitle}" and decided the transaction should continue. Please confirm receipt in the app once the seller hands the item over.`
          : `The admin reviewed your dispute on "${itemTitle}" and decided the transaction should continue. The inspection window is still running.`),
        route: `/dispute?ref=${transactionRef}`,
        data: { transaction_ref: transactionRef, reference: transactionRef },
      });
      if (transaction.seller_id) {
        await sendPush({
          userId: transaction.seller_id,
          type: 'dispute',
          title: 'Dispute dismissed — transaction resumed',
          body: withNote(isPreConfirm
            ? `The admin reviewed the dispute on "${itemTitle}" and decided the transaction should continue. Please hand the item over so the buyer can confirm receipt.`
            : `The admin reviewed the dispute on "${itemTitle}" and decided the transaction should continue. The inspection window is still running.`),
          route: `/dispute?ref=${transactionRef}`,
          data: { transaction_ref: transactionRef, reference: transactionRef },
        });
      }

      return json({ success: true, resolution: 'dismiss' });
    }

    // Money moves are atomic (ChatGPT audit: non-atomic money moves).
    // The claim, the dispute resolution, the credit and the ledger row
    // now happen in ONE database transaction inside the RPC — either all
    // of them happen or none do. A failure throws before any money moves,
    // so there is nothing to revert here and an admin retry runs cleanly.
    // The in-inspection 'refund' and 'dismiss' paths above move no money
    // and are unchanged.
    if (resolution === 'release') {
      // Seller was right: pay the seller from escrow.
      const sellerId = transaction.seller_id;
      if (!sellerId) throw new Error('Transaction record is missing the seller ID.');
      const paymentMethod = String(meta.payment_method ?? '');
      const availableAt = settlementTime(paymentMethod, new Date(transaction.created_at));

      // L10: the credit reference used to be a Date.now() substring
      // (guessable). It is now 32 random hex chars (crypto.randomUUID,
      // 122 bits).
      const creditRef = `REL-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`;
      await resolveDisputeRelease({
        transactionId: transaction.id,
        adminId: user.id,
        adminNote,
        payoutAmount,
        itemPrice: Number(meta.item_price ?? 0),
        sellerFee: Number(meta.seller_fee_owed ?? 0),
        paymentMethod,
        availableAt: availableAt.toISOString(),
        creditReference: creditRef,
      });
      return json({ success: true, resolution: 'release', payout: payoutAmount });
    }

    // Only the before-receipt 'refund' reaches here: the buyer never
    // received the item, so there is nothing to return — refund in full
    // NOW, no awaiting_return. The RPC marks the dispute resolved,
    // cancels the escrow, credits the buyer, writes the refund row and
    // restores the listing in one transaction.
    const refunded = await resolveDisputeRefund({
      transactionId: transaction.id,
      adminId: user.id,
      adminNote,
      refundAmount,
      itemPrice: Number(meta.item_price ?? 0),
      buyerFee: Number(meta.buyer_fee_paid ?? 0),
    });

    const itemTitle = String(transaction.title ?? '').replace('Escrow Hold: ', '') || 'the item';
    await sendPush({
      userId: transaction.user_id,
      type: 'dispute',
      title: `₦${refundAmount.toLocaleString()} refunded to your wallet`,
      body: withNote(`The admin refunded you in full for "${itemTitle}" — the seller never handed the item over, so there is nothing to return. The money is back in your wallet.`),
      route: `/dispute?ref=${transactionRef}`,
      data: { transaction_ref: transactionRef, reference: transactionRef },
    });
    if (transaction.seller_id) {
      await sendPush({
        userId: transaction.seller_id,
        type: 'dispute',
        title: 'Dispute closed — buyer refunded',
        body: withNote(`The admin refunded the buyer in full for "${itemTitle}" because the item was never handed over. The listing is back on sale and the case is closed.`),
        route: `/dispute?ref=${transactionRef}`,
        data: { transaction_ref: transactionRef, reference: transactionRef },
      });
    }

    return json({ success: true, resolution: 'refund', refunded_immediately: true, refund: refunded.refund });
  } catch (error: any) {
    console.error('[resolve-dispute] error:', error?.message ?? error);
    return json({ success: false, error: error?.message ?? 'Could not resolve dispute' }, 400);
  }
});
