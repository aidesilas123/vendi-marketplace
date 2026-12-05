// supabase/functions/admin-nudge-dispute/index.ts
//
// NEW — the admin (or the reminder sweep) nudges one party about a
// dispute. "Vendi keeps notifying" is a real mechanism, not a promise:
// the nudge writes a message into the admin thread with that party (so
// the conversation is on the record in the admin chat inbox), sends
// them a push, and stamps disputes.last_nudged_at so the dashboard
// shows "last contacted" and the sweep does not re-nudge daily.
//
// POST { transaction_ref, party: 'seller' | 'buyer', message? }.
// Auth: EITHER an admin's JWT (verify_jwt = false — the function does
// its own getUser + is_admin check, like resolve-dispute) OR the
// service-role key (an internal caller — the dispute-reminder-sweep).
// The admin's own message wins when `message` is given; otherwise a
// default is written from the dispute's status and the party.
//
// The thread is upserted directly (service role bypasses RLS) rather
// than through get_or_create_admin_thread(), because that RPC checks
// auth.uid() — which a service-role call does not have. The thread's
// admin is the calling admin, or the first admin when the sweep calls.
//
// SCAFFOLDING: run `npx supabase functions new admin-nudge-dispute`
// first, then replace the generated index.ts with this file. Then set
// verify_jwt = false in config.toml for this function.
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

// Constant-time string comparison (same helper as broadcast and
// monnify-fee-reconcile). No early return on a length mismatch and no
// trimming: the loop runs over the longer length and the length
// difference is folded into the result, so the time taken does not
// reveal where (or whether) the strings differ.
function constantTimeEqual(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    const ac = i < a.length ? a.charCodeAt(i) : 0;
    const bc = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ac ^ bc;
  }
  return diff === 0;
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
    if (!res.ok) console.error('[admin-nudge-dispute] send-push failed:', res.status, await res.text());
  } catch (e) {
    console.error('[admin-nudge-dispute] send-push threw:', e);
  }
}

/** Get the thread id for (adminId, userId), creating it if missing.
 * N-L9: upsert on the unique (admin_id, user_id) pair instead of
 * insert-then-select — two concurrent nudges can no longer race into
 * two threads for the same pair. The unique constraint lives in the
 * admin_threads table definition (supabase_notes/rls-policies.sql)
 * and is backfilled idempotently by
 * supabase_notes/admin-threads-unique.sql for databases created from
 * an older copy. */
async function getOrCreateThread(adminId: string, userId: string): Promise<string> {
  const { error: upsertError } = await supabase
    .from('admin_threads')
    .upsert({ admin_id: adminId, user_id: userId }, { onConflict: 'admin_id,user_id', ignoreDuplicates: true });
  if (upsertError) throw new Error('Could not open the admin thread');
  const { data: existing, error } = await supabase
    .from('admin_threads')
    .select('id')
    .eq('admin_id', adminId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error || !existing?.id) throw new Error('Could not open the admin thread');
  return existing.id;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json({ error: 'Missing Authorization header' }, 401);
    const token = authHeader.replace('Bearer ', '');
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    const isInternal = serviceRoleKey !== '' && constantTimeEqual(token, serviceRoleKey);

    let adminId: string | null = null;
    if (isInternal) {
      // The reminder sweep has no admin user — attribute the thread to
      // the first admin (the "admin team").
      const { data: admin } = await supabase
        .from('users')
        .select('id')
        .eq('is_admin', true)
        .limit(1)
        .maybeSingle();
      adminId = admin?.id ?? null;
      if (!adminId) throw new Error('No admin user found');
    } else {
      const { data: { user }, error: authError } = await supabase.auth.getUser(token);
      if (authError || !user) return json({ error: 'Unauthorized access' }, 401);
      const { data: caller } = await supabase
        .from('users')
        .select('is_admin')
        .eq('id', user.id)
        .maybeSingle();
      if (!caller?.is_admin) return json({ error: 'Admin access required' }, 403);
      adminId = user.id;
    }

    const body = await req.json().catch(() => ({}));
    const transactionRef = String(body?.transaction_ref ?? body?.transactionRef ?? '').trim();
    const party = String(body?.party ?? '').trim();
    const customMessage = String(body?.message ?? '').trim();
    // N-L9: the admin's custom message is stored verbatim in messages
    // and pushed — cap it at 2000 characters instead of accepting an
    // unbounded body. Over-long input is rejected, not silently cut,
    // so the admin knows the message did not go out as written.
    const MAX_CUSTOM_MESSAGE_LENGTH = 2000;
    if (customMessage.length > MAX_CUSTOM_MESSAGE_LENGTH) {
      throw new Error(`message must be at most ${MAX_CUSTOM_MESSAGE_LENGTH} characters`);
    }
    if (!transactionRef) throw new Error('transaction_ref is required');
    if (party !== 'seller' && party !== 'buyer') throw new Error("party must be 'seller' or 'buyer'");

    const { data: transaction, error: txError } = await supabase
      .from('transactions')
      .select('user_id, seller_id, title')
      .eq('reference', transactionRef)
      .eq('type', 'escrow_hold')
      .single();
    if (txError || !transaction) throw new Error('Transaction not found');

    const { data: dispute, error: disputeError } = await supabase
      .from('disputes')
      .select('status')
      .eq('transaction_ref', transactionRef)
      .maybeSingle();
    if (disputeError || !dispute) throw new Error('Dispute not found');
    if (dispute.status === 'resolved' || dispute.status === 'withdrawn') {
      throw new Error(`This dispute is ${dispute.status} — there is nothing to follow up on`);
    }

    const partyUserId = party === 'seller' ? transaction.seller_id : transaction.user_id;
    if (!partyUserId) throw new Error('Could not find that party');
    if (partyUserId === adminId) throw new Error('Cannot nudge yourself');

    const itemTitle = String(transaction.title ?? '').replace('Escrow Hold: ', '') || 'the item';
    const message = customMessage || (
      party === 'seller' && dispute.status === 'awaiting_return'
        ? `Hi, this is Vendi. The admin decided the buyer should be refunded for "${itemTitle}". Please arrange to collect the item and confirm in the app once you have it back — the refund moves only after your confirmation. Reply here if you need help arranging the handover.`
        : party === 'seller'
          ? `Hi, this is Vendi. A buyer raised a dispute on "${itemTitle}". Please reply here so the admin can review it — the funds stay held until the admin decides.`
          : dispute.status === 'awaiting_return'
            ? `Hi, this is Vendi. The seller has been asked to collect "${itemTitle}" back. We will update you here once they confirm they have it — then your refund goes straight to your wallet.`
            : `Hi, this is Vendi. Your dispute on "${itemTitle}" is under review. The admin will update you here.`
    );

    const threadId = await getOrCreateThread(adminId, partyUserId);

    const { error: msgError } = await supabase.from('messages').insert({
      sender_id: adminId,
      receiver_id: partyUserId,
      content: message,
      message_type: 'text',
      status: 'sent',
      transaction_ref: null,
      admin_thread_id: threadId,
    });
    if (msgError) throw new Error(`Could not write the nudge message: ${msgError.message}`);

    await sendPush({
      userId: partyUserId,
      type: 'dispute',
      title: 'A message from Vendi about your dispute',
      body: message.length > 120 ? message.slice(0, 117) + '…' : message,
      route: `/chats?ref=${threadId}`,
      data: { transaction_ref: transactionRef, reference: transactionRef, thread_id: threadId },
    });

    const nowIso = new Date().toISOString();
    await supabase
      .from('disputes')
      .update({ last_nudged_at: nowIso, updated_at: nowIso })
      .eq('transaction_ref', transactionRef);

    return json({ success: true, thread_id: threadId });
  } catch (error: any) {
    console.error('[admin-nudge-dispute] error:', error?.message ?? error);
    return json({ success: false, error: error?.message ?? 'Could not send the nudge' }, 400);
  }
});
