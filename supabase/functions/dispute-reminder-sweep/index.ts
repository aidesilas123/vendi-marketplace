// supabase/functions/dispute-reminder-sweep/index.ts
//
// NEW - scheduled sweep: the automatic half of "Vendi keeps notifying".
// Every run it finds disputes stuck in 'awaiting_return' - the admin
// decided the buyer should be refunded, and the seller has not collected
// the item or confirmed it back - where it has been more than 24 hours
// since the decision (or the last reminder), and nudges the seller
// through admin-nudge-dispute (a message in the admin thread + a push).
// The money never moves here; the sweep only reminds. The refund moves
// only when the seller confirms (confirm-return) or the admin forces it.
//
// Audit round 2: the sweep also escalates stale disputes. Each run it
// calls public.escalate_stale_disputes() (see
// supabase_notes/dispute-auto-escalation.sql), which flags open or
// under_review disputes left without resolution for more than 7 days
// for admin review. Escalation moves no money and changes no status;
// it only stamps escalated_at so the admin queue can surface them.
// Run dispute-auto-escalation.sql BEFORE deploying this file, or the
// escalation call finds no function and is skipped (logged in the
// response as escalateError); the nudges above still run either way.
//
// Called on a schedule (pg_cron, every 6 hours) with the CRON_SECRET.
// Same auth as reconcile-withdrawals: the shared secret, constant-time,
// fail closed if CRON_SECRET is not set. A user token can never trigger
// it. One bad row never stops the batch.
//
// SCAFFOLDING: run `npx supabase functions new dispute-reminder-sweep`
// first, then replace the generated index.ts with this file. Then set
// verify_jwt = false in config.toml for this function. Schedule it with
// supabase_notes/dispute-flow-schedule.sql.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const BATCH_LIMIT = 20;
const REMIND_AFTER_MS = 24 * 60 * 60 * 1000;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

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

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(supabaseUrl, serviceRoleKey);

    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json({ error: 'Missing Authorization header' }, 401);
    const cronSecret = Deno.env.get('CRON_SECRET');
    if (!cronSecret || !constantTimeEqual(authHeader, `Bearer ${cronSecret}`)) {
      return json({ error: 'Unauthorized access' }, 401);
    }

    const cutoffIso = new Date(Date.now() - REMIND_AFTER_MS).toISOString();

    // Stuck returns: decided (or last nudged) more than 24h ago, and the
    // dispute itself has not been touched in that time either (so a
    // freshly-decided case is never nudged on the first run).
    const { data: stuck, error: listError } = await supabase
      .from('disputes')
      .select('transaction_ref')
      .eq('status', 'awaiting_return')
      .lt('updated_at', cutoffIso)
      .or(`last_nudged_at.is.null,last_nudged_at.lt.${cutoffIso}`)
      .order('updated_at', { ascending: true })
      .limit(BATCH_LIMIT);
    if (listError) throw new Error(`Could not list stuck disputes: ${listError.message}`);

    let nudged = 0;
    let failed = 0;
    for (const row of stuck ?? []) {
      try {
        const res = await fetch(`${supabaseUrl}/functions/v1/admin-nudge-dispute`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${serviceRoleKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ transaction_ref: row.transaction_ref, party: 'seller' }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data?.success === false) {
          console.error('[dispute-reminder-sweep] nudge failed for', row.transaction_ref, data?.error ?? res.status);
          failed++;
        } else {
          nudged++;
        }
      } catch (e) {
        console.error('[dispute-reminder-sweep] nudge threw for', row.transaction_ref, e);
        failed++;
      }
    }

    // Audit round 2: escalate stale disputes for admin review. The RPC
    // is idempotent and moves no money; a failure here is logged and
    // reported but never blocks the nudges above, which already ran.
    let escalated = 0;
    let escalateError: string | null = null;
    try {
      const { data: escalatedCount, error: escalateRpcError } = await supabase.rpc('escalate_stale_disputes');
      if (escalateRpcError) throw new Error(escalateRpcError.message);
      escalated = Number(escalatedCount ?? 0);
    } catch (e: any) {
      escalateError = e?.message ?? 'escalation failed';
      console.error('[dispute-reminder-sweep] escalation failed:', escalateError);
    }

    return json({ success: true, checked: (stuck ?? []).length, nudged, failed, escalated, escalateError });
  } catch (error: any) {
    console.error('[dispute-reminder-sweep] error:', error?.message ?? error);
    return json({ success: false, error: error?.message ?? 'Could not run the reminder sweep' }, 400);
  }
});
