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
// On a match this function executes the refund: item_price +
// buyer_fee_paid back to the buyer's wallet IN FULL (Vendi takes nothing
// on a refund), the listing returns to ACTIVE, the dispute is resolved
// and the transaction is cancelled. If the buyer never shows up, the
// money stays held and nothing moves automatically — the admin keeps
// following up, and only the admin can force the release through this
// same function (with an admin_note, so the reason is on the record).
//
// This is the SECOND of the two automatic movements: money moves back to
// the buyer ONLY on the buyer's code confirmation (or an admin forcing
// it). No clock ever moves a refund.
//
// POST { transaction_ref, code?, admin_note? } with the buyer's JWT
// (confirming with the seller's return code) or an admin's JWT.
// verify_jwt = false — the function does its own getUser + buyer-or-
// admin check, like resolve-dispute.
//
// Claim-first: the transaction is claimed disputed → processing BEFORE
// any money moves, and the dispute row is marked resolved
// (conditionally, only from 'awaiting_return') before the payout. A
// failure before the money moves reverts both claims so a retry can run
// clean; a failure after the money moves is logged loudly for manual
// reconciliation and never silently retried (a retry could double-pay).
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

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

const round2 = (n: number) => Math.round(n * 100) / 100;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Optimistic-lock balance change (same helper as process-withdrawal). */
async function adjustBalance(walletId: string, delta: number) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const { data: w, error } = await supabase.from('wallets').select('balance').eq('id', walletId).single();
    if (error || !w) throw new Error('Wallet not found');
    const { data: updated, error: updateError } = await supabase
      .from('wallets')
      .update({ balance: round2(Number(w.balance) + delta), updated_at: new Date().toISOString() })
      .eq('id', walletId)
      .eq('balance', w.balance)
      .select('id');
    if (updateError) throw new Error('Failed to update balance');
    if (updated && updated.length > 0) return;
    await sleep(40 * (attempt + 1));
  }
  throw new Error('Wallet busy');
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

  // Bookkeeping: what this call has already changed, so a failure can
  // revert the claims (but never un-move money that already moved).
  let txClaimed = false;
  let disputeResolved = false;
  let disputeOriginalStatus: string | null = null;
  let creditedBalance = false;
  let ledgerWritten = false;
  let buyerWalletId: string | null = null;
  let refundAmount = 0;
  let transactionRef = '';
  let transactionId: string | null = null;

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
    transactionId = transaction.id;

    const { data: dispute, error: disputeError } = await supabase
      .from('disputes')
      .select('status, seller_id')
      .eq('transaction_ref', transactionRef)
      .maybeSingle();
    if (disputeError || !dispute) throw new Error('Dispute not found');
    if (dispute.status !== 'awaiting_return') {
      throw new Error(`This dispute is ${dispute.status} — the admin has not decided a refund yet`);
    }
    disputeOriginalStatus = dispute.status;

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

    // Verify the return code BEFORE the claim (buyer path only). The
    // code row was minted by resolve-dispute when the admin decided the
    // refund. A wrong code increments attempts and errors; 5 wrong
    // attempts locks the code — the fallback is an admin forcing the
    // release, so a lock never bricks the deal. On a match the code is
    // marked used (conditionally — still unused) before any money moves.
    if (isBuyer) {
      if (!code) throw new Error('Return code is required — ask the seller to read it out');
      const { data: codeRow, error: codeError } = await supabase
        .from('handover_codes')
        .select('id, code, attempts, used_at')
        .eq('transaction_ref', transactionRef)
        .eq('kind', 'return')
        .maybeSingle();
      if (codeError || !codeRow) throw new Error('No return code for this order yet');
      if (codeRow.used_at) throw new Error('This return was already confirmed');
      if (Number(codeRow.attempts ?? 0) >= 5) {
        throw new Error('Too many wrong codes — this return code is locked. Contact the admin');
      }
      if (String(codeRow.code) !== code) {
        const attempts = Number(codeRow.attempts ?? 0) + 1;
        await supabase
          .from('handover_codes')
          .update({ attempts })
          .eq('id', codeRow.id);
        const remaining = 5 - attempts;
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
    }

    const meta = transaction.metadata ?? {};
    refundAmount = Number(meta.item_price ?? 0) + Number(meta.buyer_fee_paid ?? 0);
    if (!Number.isFinite(refundAmount) || refundAmount <= 0) {
      throw new Error('This escrow has an invalid amount. Contact support.');
    }

    // 1) CLAIM the escrow FIRST (disputed → processing). A second caller
    //    (or a double-tap) confirming the same return aborts here.
    const { data: claimed, error: claimError } = await supabase
      .from('transactions')
      .update({ status: 'processing' })
      .eq('id', transaction.id)
      .eq('status', 'disputed')
      .select('id');
    if (claimError) throw new Error(`Failed to claim dispute: ${claimError.message}`);
    if (!claimed || claimed.length === 0) {
      throw new Error('This return is already being confirmed');
    }
    txClaimed = true;

    const revertClaims = async () => {
      if (disputeResolved) {
        const { error } = await supabase
          .from('disputes')
          .update({ status: disputeOriginalStatus, resolved_by: null, resolved_at: null, updated_at: new Date().toISOString() })
          .eq('transaction_ref', transactionRef);
        if (error) console.error('[confirm-return] could not revert dispute resolution:', error.message);
        disputeResolved = false;
      }
      if (txClaimed) {
        const { error } = await supabase
          .from('transactions')
          .update({ status: 'disputed' })
          .eq('id', transaction.id);
        if (error) console.error('[confirm-return] could not revert claim:', error.message);
        txClaimed = false;
      }
    };

    // 2) Mark the dispute resolved BEFORE any money moves. If the row is
    //    already resolved, this fails and the claims revert — no money moves.
    const nowIso = new Date().toISOString();
    const disputeUpdate: Record<string, unknown> = {
      status: 'resolved',
      resolved_by: user.id,
      resolved_at: nowIso,
      updated_at: nowIso,
    };
    if (isAdmin && adminNote) disputeUpdate.admin_notes = adminNote;
    const { data: resolved, error: resolveError } = await supabase
      .from('disputes')
      .update(disputeUpdate)
      .eq('transaction_ref', transactionRef)
      .eq('status', 'awaiting_return')
      .select('id');
    if (resolveError) throw new Error(`Failed to mark dispute resolved: ${resolveError.message}`);
    if (!resolved || resolved.length === 0) {
      await revertClaims();
      throw new Error('This dispute has already been resolved');
    }
    disputeResolved = true;

    try {
      // Refund the buyer in FULL: item price + the fee they paid on top.
      // Vendi takes nothing on a refund — the buyer is the wronged party.
      const { data: buyerWallet, error: buyerWalletError } = await supabase
        .from('wallets')
        .select('id')
        .eq('id', transaction.wallet_id)
        .single();
      if (buyerWalletError || !buyerWallet) throw new Error('Buyer wallet not found');
      buyerWalletId = buyerWallet.id;

      await adjustBalance(buyerWallet.id, refundAmount);
      creditedBalance = true;

      const refundRef = `RFND-${transactionRef}`;
      const { error: refundTxError } = await supabase.from('transactions').insert({
        wallet_id: buyerWallet.id,
        user_id: transaction.user_id,
        amount: refundAmount,
        type: 'refund',
        status: 'successful',
        title: `Refund: ${String(transaction.title ?? '').replace('Escrow Hold: ', '')}`,
        reference: refundRef,
        product_id: transaction.product_id,
        seller_id: transaction.seller_id,
        metadata: {
          original_ref: transactionRef,
          dispute_resolution: 'refund',
          resolved_by: user.id,
          return_confirmed_by: confirmedBy,
        },
      });
      if (refundTxError) throw new Error(`Failed to record refund: ${refundTxError.message}`);
      ledgerWritten = true;

      // The item returns to sale (best effort — never blocks the refund).
      if (transaction.product_id) {
        const { error: productError } = await supabase
          .from('products')
          .update({ status: 'ACTIVE' })
          .eq('id', transaction.product_id);
        if (productError) console.error('[confirm-return] could not restore listing:', productError.message);
      }

      const { data: done, error: doneError } = await supabase
        .from('transactions')
        .update({ status: 'cancelled' })
        .eq('id', transaction.id)
        .eq('status', 'processing')
        .select('id');
      if (doneError || !done || done.length === 0) {
        console.error('[confirm-return] CRITICAL — buyer refunded but escrow could not be marked cancelled; reconcile manually:', transactionRef);
        throw new Error('Failed to finalize the refund. The refund was recorded — reconcile manually before retrying.');
      }
      txClaimed = false;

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
    } catch (e) {
      // A failure after the money moved is NOT auto-reverted: reverting
      // the claims would let a retry pay twice. Only reverse money that
      // moved WITHOUT a ledger row behind it, then revert the claims.
      // Once the ledger row is written, the money stays moved and the row
      // stays 'processing' with the dispute resolved, for manual fix.
      if (creditedBalance && !ledgerWritten && buyerWalletId) {
        try {
          await adjustBalance(buyerWalletId, -refundAmount);
          creditedBalance = false;
        } catch (reverseError) {
          console.error('[confirm-return] CRITICAL — refund credited but could not be reversed; reconcile manually:', transactionRef, reverseError);
        }
      }
      if (!creditedBalance) await revertClaims();
      throw e;
    }
  } catch (error: any) {
    console.error('[confirm-return] error:', error?.message ?? error);
    return json({ success: false, error: error?.message ?? 'Could not confirm the return' }, 400);
  }
});
