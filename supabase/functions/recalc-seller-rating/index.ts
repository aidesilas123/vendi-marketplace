// supabase/functions/recalc-seller-rating/index.ts
//
// NEW — recompute a seller's average_rating / total_reviews from
// seller_reviews and write them to users with the service-role key.
//
// WHY THIS EXISTS: rating a seller inserts into seller_reviews, and the
// live database had a trigger that recalculated the seller's rating and
// updated users.average_rating / total_reviews as the CALLER (the buyer).
// That write is blocked by the users privilege-escalation trigger
// (rls-policies.sql: only the service role may change is_admin /
// is_verified / average_rating / total_reviews), so the block rolled the
// whole rating insert back and the buyer saw
// "users: is_admin / is_verified / average_rating / total_reviews can only
// be changed by the service role". The live trigger must be DROPPED (see
// supabase_notes/drop-broken-rating-trigger.sql); this function replaces
// it, running as the service role so the write is allowed.
//
// POST { seller_id } with the caller's JWT (verify_jwt = true).
// Returns { success: true, average_rating, total_reviews }.
//
// SECURITY: the recompute reads the TRUE average from seller_reviews, so
// it cannot fake a rating — but the caller must still have reviewed this
// seller (or be the seller), so the function cannot be spammed for
// arbitrary sellers. A caller with no review for this seller gets 403.
//
// SCAFFOLDING: run `npx supabase functions new recalc-seller-rating`
// first, then replace the generated index.ts with this file. verify_jwt
// stays true (the default) — the function checks the caller reviewed
// this seller.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

class UserError extends Error {}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(supabaseUrl, serviceRoleKey);

    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new UserError('Missing Authorization header');
    const { data: { user }, error: authError } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authError || !user) throw new UserError('Unauthorized access');

    const body = await req.json().catch(() => ({}));
    const sellerId = String(body?.seller_id ?? body?.sellerId ?? '').trim();
    if (!sellerId) throw new UserError('seller_id is required');

    // Caller must have reviewed this seller, or be the seller — otherwise
    // anyone could trigger recalcs for arbitrary sellers.
    if (user.id !== sellerId) {
      const { data: ownReview } = await supabase
        .from('seller_reviews')
        .select('id')
        .eq('buyer_id', user.id)
        .eq('seller_id', sellerId)
        .maybeSingle();
      if (!ownReview) {
        return json({ success: false, error: 'Only a buyer who reviewed this seller (or the seller) can recalculate their rating' }, 403);
      }
    }

    // True average + count straight from the reviews table. No review rows
    // yet (all deleted) -> 0.0 / 0, the same default a new user has.
    const { data: reviews, error: reviewsError } = await supabase
      .from('seller_reviews')
      .select('rating')
      .eq('seller_id', sellerId);
    if (reviewsError) throw new Error(`Failed to read reviews: ${reviewsError.message}`);

    const total = reviews?.length ?? 0;
    const sum = (reviews ?? []).reduce((acc, r) => acc + Number(r.rating ?? 0), 0);
    // One decimal, like the 5.0 / 4.5 the feed and profile show.
    const average = total === 0 ? 0 : Math.round((sum / total) * 10) / 10;

    // Service-role write: this is the ONLY path that may change
    // average_rating / total_reviews (the privilege-escalation trigger
    // allows the service role through).
    const { error: updateError } = await supabase
      .from('users')
      .update({ average_rating: average, total_reviews: total })
      .eq('id', sellerId);
    if (updateError) throw new Error(`Failed to update seller rating: ${updateError.message}`);

    return json({ success: true, average_rating: average, total_reviews: total });
  } catch (e) {
    if (e instanceof UserError) return json({ success: false, error: e.message }, 400);
    console.error('[recalc-seller-rating] failed:', e);
    return json({ success: false, error: 'Failed to recalculate rating' }, 500);
  }
});
