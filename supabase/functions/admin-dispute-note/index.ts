// supabase/functions/admin-dispute-note/index.ts
//
// NEW — the admin's private scratchpad on a dispute. Saves the admin's
// internal note (e.g. "Called seller at 2 PM, agreed to meet buyer at
// the library tomorrow") on disputes.internal_notes. The note is NEVER
// sent to the buyer or seller — it is only shown on the admin disputes
// page. It is separate from admin_notes, which is the written reason
// for a decision (resolve-dispute) and can be quoted to the parties.
//
// POST { transaction_ref, notes } with the admin's JWT. Requires
// users.is_admin = true for the caller.
//
// SCAFFOLDING: run `npx supabase functions new admin-dispute-note`
// first, then replace the generated index.ts with this file (the CLI
// adds the [functions.admin-dispute-note] block to config.toml — set
// verify_jwt = false there, the function does its own getUser +
// is_admin check, like resolve-dispute). SQL first:
// supabase_notes/add-dispute-internal-notes.sql adds the column.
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

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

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
    const transactionRef = String(body?.transaction_ref ?? '');
    // Empty string clears the note. Cap the length — a scratchpad, not
    // a document.
    const notes = String(body?.notes ?? '').slice(0, 2000);
    if (!transactionRef) throw new Error('transaction_ref is required');

    const { data: updated, error: updateError } = await supabase
      .from('disputes')
      .update({ internal_notes: notes, updated_at: new Date().toISOString() })
      .eq('transaction_ref', transactionRef)
      .select('id');
    if (updateError) throw new Error(`Failed to save note: ${updateError.message}`);
    if (!updated || updated.length === 0) throw new Error('Dispute not found');

    return json({ success: true });
  } catch (error: any) {
    console.error('[admin-dispute-note] error:', error?.message ?? error);
    return json({ success: false, error: error?.message ?? 'Could not save note' }, 400);
  }
});
