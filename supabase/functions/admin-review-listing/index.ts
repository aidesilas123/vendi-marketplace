// supabase/functions/admin-review-listing/index.ts
//
// Admin-only manual review for listings the gatekeeper kept for review.
//
// POST { product_id, decision: 'approve' | 'reject', reason? } with the
// admin's JWT. Requires users.is_admin = true for the caller.
//   'approve' — PENDING_REVIEW → ACTIVE (the same status the gatekeeper
//     writes for its own APPROVED decisions).
//   'reject' — PENDING_REVIEW → REJECTED, with ai_flag_reason set to the
//     admin's reason when one is given (otherwise the gatekeeper's reason
//     stays, so the seller still sees why it was flagged).
// Only a PENDING_REVIEW listing can be reviewed. The conditional update
// (.eq('status', 'PENDING_REVIEW')) makes a double-tap — or two admins
// reviewing the same listing — safe: the second call finds no row and is
// told the listing was already reviewed.
// No money moves here, and no seller notification — the gatekeeper does
// not notify on its own decisions either, so manual review matches it.
//
// SCAFFOLDING: run `npx supabase functions new admin-review-listing` first,
// then replace the generated index.ts with this file (no deno.json is
// shipped here — the user scaffolds functions with the CLI).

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
      return json({ ok: false, error: 'Admin access required' }, 403);
    }

    const body = await req.json().catch(() => ({}));
    const productId = String(body?.product_id ?? '');
    const decision = String(body?.decision ?? '');
    const reason = String(body?.reason ?? '').trim();
    if (!productId) throw new Error('product_id is required');
    if (decision !== 'approve' && decision !== 'reject') {
      throw new Error("decision must be 'approve' or 'reject'");
    }

    const { data: product, error: productError } = await supabase
      .from('products')
      .select('id, status, ai_flag_reason')
      .eq('id', productId)
      .maybeSingle();
    if (productError || !product) throw new Error('Listing not found');
    if (product.status !== 'PENDING_REVIEW') {
      return json({ ok: false, error: `This listing is ${product.status}, not waiting for review.` }, 409);
    }

    const newStatus = decision === 'approve' ? 'ACTIVE' : 'REJECTED';
    const { data: updated, error: updateError } = await supabase
      .from('products')
      .update({
        status: newStatus,
        ai_flag_reason:
          decision === 'approve' ? null : reason || product.ai_flag_reason,
        updated_at: new Date().toISOString(),
      })
      .eq('id', productId)
      .eq('status', 'PENDING_REVIEW')
      .select('id');
    if (updateError) throw new Error(`Failed to review listing: ${updateError.message}`);
    if (!updated || updated.length === 0) {
      return json({ ok: false, error: 'This listing was already reviewed.' }, 409);
    }

    return json({ ok: true, product_id: productId, status: newStatus });
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Review failed';
    console.error('[admin-review-listing]', message);
    return json({ ok: false, error: message }, 400);
  }
});
