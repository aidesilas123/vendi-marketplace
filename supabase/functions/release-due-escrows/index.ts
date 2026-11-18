// supabase/functions/release-due-escrows/index.ts
//
// NEW — scheduled sweep: releases escrows whose 24-hour inspection window
// expired with no dispute. This is the ONLY automatic release path (the
// buyer never releases directly any more — confirm-receipt only starts
// the window, and release-escrow is retired).
//
// Two automatic movements exist in Vendi, and nothing else moves on a
// clock:
//   1. money moves to the SELLER here, when the inspection window expires
//      with no dispute;
//   2. money moves back to the BUYER only when the seller confirms receipt
//      of the returned item in-app (confirm-return).
// A dispute freezes the clock: raise-dispute flips the transaction to
// 'disputed', so this sweep never touches it (and the per-row dispute
// check below is a second guard).
//
// Called on a schedule (pg_cron, every 15 min) with the CRON_SECRET:
// the scheduler sends `Authorization: Bearer <CRON_SECRET>`. The sweep
// is authenticated by that shared secret, NOT by decoding a JWT (a
// decoded JWT claim is not verified — see reconcile-withdrawals). If
// CRON_SECRET is not set, no sweep is possible (fail closed). A user
// token can never trigger it.
//
// The release logic is release-escrow's, adapted for service-role +
// iteration: claim-first (pending -> successful, conditional), the
// seller's pending_balance is credited under an optimistic lock, and
// the ledger row is written before the claim is final. A failure after
// the claim reverses the credit and gives the escrow back, so the next
// run retries cleanly. One bad row never stops the batch.
//
// SCAFFOLDING: run `npx supabase functions new release-due-escrows`
// first, then replace the generated index.ts with this file. Then set
// verify_jwt = false in config.toml for this function (the CLI default
// is true — the CRON_SECRET must pass through to the function, which
// checks it itself). Schedule it with
// supabase_notes/dispute-flow-schedule.sql.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const BATCH_LIMIT = 20;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

const round2 = (n: number) => Math.round(n * 100) / 100;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  let diff = left.length ^ right.length;
  const maxLength = Math.max(left.length, right.length);
  for (let i = 0; i < maxLength; i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

// Monnify settlement (copied from release-escrow): a bank transfer
// settles the same day by 22:00 WAT, a card the next day (T+1,
// excluding weekends), and a wallet-funded escrow at once (the money was
// already settled when the buyer funded their wallet).
// WAT is UTC+1, so 22:00 WAT = 21:00 UTC.
function settlementTime(paymentMethod: string, paidAt: Date): Date {
  const method = String(paymentMethod ?? '').toUpperCase();
  if (method === 'WALLET') {
    // Available at once, not held to 22:00 like a bank transfer. paidAt is
    // the payment time (in the past by release time), so settle_wallet
    // moves the credit to the withdrawable balance on the next wallet load.
    return paidAt;
  }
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

/** Optimistic-lock credit to a seller's pending_balance (same helper as
    release-escrow): the update only applies if pending_balance is still
    what we read, so two concurrent releases can never both add it. */
async function adjustPendingBalance(supabase: any, walletId: string, delta: number) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const { data: w, error } = await supabase.from('wallets').select('pending_balance').eq('id', walletId).single();
    if (error || !w) throw new Error('Seller wallet not found');
    const { data: updated, error: updateError } = await supabase
      .from('wallets')
      .update({ pending_balance: round2(Number(w.pending_balance ?? 0) + delta), updated_at: new Date().toISOString() })
      .eq('id', walletId)
      .eq('pending_balance', w.pending_balance ?? 0)
      .select('id');
    if (updateError) throw new Error('Failed to credit seller');
    if (updated && updated.length > 0) return;
    await sleep(40 * (attempt + 1));
  }
  throw new Error('Seller wallet is busy. Please try again.');
}

/** Best-effort push to one user (service-role call into send-push). */
async function sendPush(
  supabaseUrl: string,
  serviceRoleKey: string,
  args: { userId: string; type: string; title: string; body: string; route: string; data?: Record<string, string> },
) {
  try {
    const res = await fetch(`${supabaseUrl}/functions/v1/send-push`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${serviceRoleKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: args.userId,
        type: args.type,
        title: args.title,
        body: args.body,
        route: args.route,
        data: args.data ?? {},
      }),
    });
    if (!res.ok) console.error('[release-due-escrows] send-push failed:', res.status, await res.text());
  } catch (e) {
    console.error('[release-due-escrows] send-push threw:', e);
  }
}

/** Release one due escrow. Returns 'released' | 'skipped' | 'failed'. */
async function releaseOne(supabase: any, supabaseUrl: string, serviceRoleKey: string, tx: any): Promise<string> {
  const ref = tx.reference;
  const meta = (tx.metadata ?? {}) as Record<string, unknown>;

  // Second guard (the query already filters status='pending', and a
  // dispute flips the status to 'disputed' — but if that flip ever
  // failed, this stops a wrong release).
  const { data: openDispute } = await supabase
    .from('disputes')
    .select('id')
    .eq('transaction_ref', ref)
    .in('status', ['open', 'under_review', 'awaiting_return'])
    .maybeSingle();
  if (openDispute) {
    console.error('[release-due-escrows] SKIPPING — open dispute on', ref);
    return 'skipped';
  }

  const itemPrice = Number(meta.item_price ?? 0);
  const sellerFee = Number(meta.seller_fee_owed ?? 0);
  const payoutAmount = itemPrice - sellerFee;
  if (!Number.isFinite(payoutAmount) || payoutAmount <= 0) {
    console.error('[release-due-escrows] SKIPPING — invalid payout on', ref);
    return 'skipped';
  }
  const sellerId = tx.seller_id;
  if (!sellerId) {
    console.error('[release-due-escrows] SKIPPING — no seller on', ref);
    return 'skipped';
  }

  // CLAIM first: pending -> successful, conditional. A second sweep (or
  // a double-run) finds the row already 'successful' and aborts here.
  const { data: claimed, error: claimError } = await supabase
    .from('transactions')
    .update({ status: 'successful', updated_at: new Date().toISOString() })
    .eq('id', tx.id)
    .eq('status', 'pending')
    .select('id');
  if (claimError) {
    console.error('[release-due-escrows] claim failed on', ref, claimError.message);
    return 'failed';
  }
  if (!claimed || claimed.length === 0) return 'skipped'; // already processed

  let credited = false;
  let sellerWallet: any = null;
  try {
    const paymentMethod = String(meta.payment_method ?? '');
    const availableAt = settlementTime(paymentMethod, new Date(tx.created_at));

    const { data: foundWallet, error: walletError } = await supabase.from('wallets').select('*').eq('user_id', sellerId).single();
    sellerWallet = foundWallet;
    if (!sellerWallet || walletError) {
      const { data: newWallet, error: createError } = await supabase.from('wallets').insert({ user_id: sellerId, balance: 0 }).select().single();
      if (createError) throw new Error(`Could not locate or create seller wallet: ${createError.message}`);
      sellerWallet = newWallet;
    }

    await adjustPendingBalance(supabase, sellerWallet.id, payoutAmount);
    credited = true;

    const creditRef = `REL-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`;
    const { error: creditTxError } = await supabase.from('transactions').insert({
      wallet_id: sellerWallet.id,
      user_id: sellerId,
      amount: payoutAmount,
      type: 'credit',
      status: 'successful',
      title: `Payment Received: ${String(tx.title ?? '').replace('Escrow Hold: ', '')}`,
      reference: creditRef,
      metadata: {
        original_ref: ref,
        item_price: itemPrice,
        fee_deducted: sellerFee,
        payment_method: paymentMethod || null,
        available_at: availableAt.toISOString(),
        bucket: 'pending',
        released_by: 'inspection_window',
      },
    });
    if (creditTxError) throw new Error(`Could not record the seller payout: ${creditTxError.message}`);
  } catch (e) {
    // Money did not fully move: take back any pending credit, then give
    // the escrow back so the next run retries.
    if (credited && sellerWallet) {
      try {
        await adjustPendingBalance(supabase, sellerWallet.id, -payoutAmount);
      } catch (reverseError) {
        console.error('[release-due-escrows] CRITICAL — payout credited but could not be reversed; reconcile manually:', ref, reverseError);
      }
    }
    await supabase.from('transactions').update({ status: 'pending' }).eq('id', tx.id);
    console.error('[release-due-escrows] release failed on', ref, (e as any)?.message ?? e);
    return 'failed';
  }

  // Tell the seller the window closed with no dispute and the money is theirs.
  const itemTitle = String(tx.title ?? '').replace('Escrow Hold: ', '') || 'your item';
  await sendPush(supabaseUrl, serviceRoleKey, {
    userId: sellerId,
    type: 'order',
    title: `₦${payoutAmount.toLocaleString()} released to your wallet`,
    body: `The 24-hour inspection window closed with no dispute on "${itemTitle}". The money is now yours.`,
    route: `/order?ref=${ref}`,
    data: { transaction_ref: ref, amount: String(payoutAmount), direction: 'credit', itemTitle, reference: ref },
  });

  return 'released';
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(supabaseUrl, serviceRoleKey);

    // Sweep auth: the shared CRON_SECRET only, constant-time, fail closed.
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json({ error: 'Missing Authorization header' }, 401);
    const cronSecret = Deno.env.get('CRON_SECRET');
    if (!cronSecret || !constantTimeEqual(authHeader, `Bearer ${cronSecret}`)) {
      return json({ error: 'Unauthorized access' }, 401);
    }

    const nowIso = new Date().toISOString();

    // Due escrows: still 'pending', window started, window already over.
    // The PostgREST JSON filter (metadata->>inspection_ends_at) is the
    // first pass; releaseOne() re-checks the timestamp in JS before it
    // moves any money, so a filter quirk can never release early.
    const { data: due, error: dueError } = await supabase
      .from('transactions')
      .select('*')
      .eq('type', 'escrow_hold')
      .eq('status', 'pending')
      .not('metadata->>inspection_ends_at', 'is', null)
      .lt('metadata->>inspection_ends_at', nowIso)
      .order('created_at', { ascending: true })
      .limit(BATCH_LIMIT);
    if (dueError) throw new Error(`Could not list due escrows: ${dueError.message}`);

    let released = 0;
    let skipped = 0;
    let failed = 0;
    for (const tx of due ?? []) {
      // JS re-check of the window (the real guard — see above).
      const endsAt = new Date(String((tx.metadata ?? {}).inspection_ends_at ?? ''));
      if (Number.isNaN(endsAt.getTime()) || endsAt.getTime() > Date.now()) {
        skipped++;
        continue;
      }
      const outcome = await releaseOne(supabase, supabaseUrl, serviceRoleKey, tx);
      if (outcome === 'released') released++;
      else if (outcome === 'skipped') skipped++;
      else failed++;
    }

    return json({ success: true, checked: (due ?? []).length, released, skipped, failed });
  } catch (error: any) {
    console.error('[release-due-escrows] error:', error?.message ?? error);
    return json({ success: false, error: error?.message ?? 'Could not run the release sweep' }, 400);
  }
});
