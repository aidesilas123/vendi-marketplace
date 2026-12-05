// supabase/functions/cancel-escrow/index.ts
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

// Keep these codes in sync with REASONS in src/app/order/cancel/page.tsx
const REASONS: Record<string, string> = {
  seller_unresponsive: 'Seller is not responding',
  no_meetup: 'We could not agree on a meetup',
  item_unavailable: 'Item is no longer available',
  changed_mind: 'I changed my mind',
  ordered_by_mistake: 'I ordered by mistake',
  other: 'Other',
};

const NOTE_MAX = 300;
// The seller-protection window: an order can only be cancelled once it is
// this old. (The error message below already said 24 hours; the old code
// checked 2 minutes.)
const CANCEL_WAIT_HOURS = 24;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

/**
 * Errors safe to show the buyer as-is (validation / business rules).
 * Anything else is an internal failure and the client only gets a generic
 * message — the detail stays in the server logs (SEC-14).
 */
class UserError extends Error {}

/**
 * Atomic cancel + refund (ChatGPT audit: non-atomic money moves). Claims
 * the hold, credits the wallet, inserts the refund row, records the
 * cancellation and restores the listing in one database transaction (see
 * supabase_notes/cancel-escrow-refund.sql). A failure throws before any
 * money moves. Known business errors from the RPC surface as UserError so
 * the buyer sees the same message as before; anything else is internal.
 */
async function cancelEscrowRefund(supabase: any, args: {
  transactionId: string;
  userId: string;
  refundAmount: number;
  refundReference: string;
  reasonCode: string;
  reasonLabel: string;
  note: string;
}): Promise<{ refund_id: string; refund_ref: string; refund_amount: number; duplicate: boolean }> {
  const { data, error } = await supabase.rpc('cancel_escrow_refund', {
    p_transaction_id: args.transactionId,
    p_user_id: args.userId,
    p_refund_amount: args.refundAmount,
    p_refund_reference: args.refundReference,
    p_reason_code: args.reasonCode,
    p_reason_label: args.reasonLabel,
    p_note: args.note,
  });
  if (error || !data) {
    const msg = error?.message || 'Failed to process refund';
    const BUSINESS_ERRORS = [
      'Receipt was already confirmed',
      'The seller has confirmed handing this item over',
      'You must wait 24 hours',
      'This transaction has already been processed or cancelled',
      'Wallet not found',
      'You do not have permission',
      'This order cannot be refunded automatically',
      'Refund amount does not match',
    ];
    if (BUSINESS_ERRORS.some((m) => msg.includes(m))) throw new UserError(msg);
    throw new Error(msg);
  }
  return data as { refund_id: string; refund_ref: string; refund_amount: number; duplicate: boolean };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(supabaseUrl, supabaseKey);

    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new UserError('Missing Authorization header');

    const { data: { user }, error: authError } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authError || !user) throw new UserError('Unauthorized access');

    const { transactionRef, reason, note } = await req.json();

    if (!transactionRef) throw new UserError('Transaction reference is required');

    // The buyer must say why. Unknown codes are rejected, so the table only holds known reasons.
    const reasonLabel = REASONS[String(reason)];
    if (!reasonLabel) throw new UserError('Please choose a reason for cancelling.');

    const cleanNote = String(note ?? '').trim().slice(0, NOTE_MAX);
    if (reason === 'other' && cleanNote.length < 3) throw new UserError('Please tell us why you are cancelling.');

    console.log(`[cancel-escrow] start ref=${transactionRef} user=${user.id} reason=${reason}`);

    // C2: only a real paid escrow hold can be cancelled. A pending Monnify
    // checkout row (type 'debit') has the same shape — reference, product,
    // seller, pending status — but no money was ever held for it, so
    // refunding it would mint free withdrawable money.
    const { data: transaction, error: txError } = await supabase
      .from('transactions')
      .select('*')
      .eq('reference', transactionRef)
      .eq('type', 'escrow_hold')
      .single();

    if (txError) {
      console.error('[cancel-escrow] transaction lookup failed:', txError.message);
      throw new UserError('Could not load this transaction. Please try again.');
    }
    if (!transaction) throw new UserError('Transaction not found');
    if (transaction.status !== 'pending') throw new UserError('This transaction has already been processed or cancelled');

    const meta = transaction.metadata ?? {};
    // High 4 (ChatGPT audit): receipt already confirmed means the buyer
    // has the item — the order can no longer be cancelled. Confirming
    // receipt starts the inspection window; cancelling after that would
    // let a buyer take the item and get a full refund. The RPC enforces
    // this too; this check gives the buyer the clear error up front. If
    // there is a problem with the item, the buyer must raise a dispute
    // inside the inspection window instead.
    if (meta.inspection_ends_at) {
      throw new UserError('Receipt was already confirmed for this order, so it can no longer be cancelled. If there is a problem with the item, raise a dispute instead.');
    }

    // H-09: the seller confirmed handing the item over (claim-handover
    // stamped seller_handover_claimed_at) — the buyer can no longer
    // self-serve cancel and keep the item. The cancel_escrow_refund RPC
    // enforces this too; this check gives the buyer the clear error up
    // front. If there is a problem with the item, the buyer must raise
    // a dispute instead (the dispute path stays open) or contact an
    // admin.
    if (meta.seller_handover_claimed_at) {
      throw new UserError('The seller has confirmed handing this item over, so it can no longer be cancelled. If there is a problem with the item, raise a dispute instead or contact an admin.');
    }

    const { data: buyerWallet, error: buyerWalletError } = await supabase
      .from('wallets')
      .select('*')
      .eq('id', transaction.wallet_id)
      .single();
    if (buyerWalletError || buyerWallet?.user_id !== user.id) {
      throw new UserError('You do not have permission to modify this transaction');
    }

    const hoursPassed = (Date.now() - new Date(transaction.created_at).getTime()) / (1000 * 60 * 60);
    if (hoursPassed < CANCEL_WAIT_HOURS) {
      throw new UserError('You must wait 24 hours before you can cancel this order.');
    }

    const productId = transaction.product_id;
    if (!productId) throw new UserError('Transaction record is missing the product ID.');

    // FULL REFUND: the buyer gets back exactly what the original hold took
    // (item price + platform fee), read from the escrow metadata — never
    // abs(amount) of an arbitrary row. A hold row without that snapshot is
    // refused rather than refunded blind.
    const refundAmount = Number(meta.item_price ?? 0) + Number(meta.buyer_fee_paid ?? 0);
    if (!Number.isFinite(refundAmount) || refundAmount <= 0) {
      console.error('[cancel-escrow] refusing refund: escrow metadata has no item_price/buyer_fee_paid', transactionRef);
      throw new UserError('This order cannot be refunded automatically. Contact support.');
    }

    // Atomic cancel + refund (ChatGPT audit: non-atomic money moves).
    // The claim, the wallet credit, the refund row, the cancellation
    // record and the listing restore now happen in ONE database
    // transaction inside cancel_escrow_refund — either all happen or
    // none do. A failure throws before any money moves, so the buyer can
    // retry cleanly. The reference is the idempotency key: a retried
    // call with the same reference returns the existing refund instead
    // of paying twice.
    // L10: the refund reference used to be a Date.now() substring
    // (guessable). It is now 32 random hex chars (crypto.randomUUID,
    // 122 bits).
    const refundRef = `REF-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`;
    await cancelEscrowRefund(supabase, {
      transactionId: transaction.id,
      userId: user.id,
      refundAmount,
      refundReference: refundRef,
      reasonCode: reason,
      reasonLabel,
      note: cleanNote,
    });

    console.log(`[cancel-escrow] done ref=${transactionRef} refund=${refundAmount} refundRef=${refundRef}`);

    return json({ success: true, refundAmount, refundRef });

  } catch (error: any) {
    console.error('Cancel Escrow Error:', error?.message ?? error);
    if (error instanceof UserError) {
      return json({ error: error.message }, 400);
    }
    return json({ error: 'Something went wrong. Please try again.' }, 400);
  }
});
